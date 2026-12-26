/**
 * 動態補 FPS 主程序管理服務：
 *   - RIFE .onnx 模型檔下載（支援 HuggingFace 主源與鏡像備援、進度回報、取消下載、手動匯入本機 .onnx）
 *   - 延遲啟動 Electron UtilityProcess（fpsWorker.js）執行 DirectML GPU 推論
 */

import { app, BrowserWindow, dialog, utilityProcess, type UtilityProcess } from 'electron'
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, copyFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { Readable } from 'node:stream'
import { IPC } from '@shared/ipc'
import type { FpsInferRequest, FpsInferResult, FpsModelStatus, FpsModelVariant } from '@shared/types'

const MODEL_CATALOG: Record<FpsModelVariant, { filename: string; urls: string[] }> = {
  rife425_lite: {
    filename: 'rife_v425_lite.onnx',
    urls: [
      'https://huggingface.co/Gaurox/frameshift-models/resolve/main/rife/rife_v425_lite.onnx',
      'https://hf-mirror.com/Gaurox/frameshift-models/resolve/main/rife/rife_v425_lite.onnx'
    ]
  },
  rife426: {
    filename: 'rife_v426_x2.onnx',
    urls: [
      'https://huggingface.co/Gaurox/frameshift-models/resolve/main/rife/rife_v426_x2.onnx',
      'https://hf-mirror.com/Gaurox/frameshift-models/resolve/main/rife/rife_v426_x2.onnx'
    ]
  }
}

const DEFAULT_VARIANT: FpsModelVariant = 'rife425_lite'
const DEFAULT_MODEL_FILENAME = MODEL_CATALOG[DEFAULT_VARIANT].filename

let worker: UtilityProcess | null = null
let workerReadyPath = ''
let workerProvider: 'dml' | 'cpu' | 'none' = 'none'
let nextMsgId = 1
/** 閒置 2 分鐘自動釋放 DirectML Worker 以回收 GPU 顯存 */
const IDLE_SHUTDOWN_MS = 2 * 60_000
let idleTimer: NodeJS.Timeout | null = null

function touchIdleTimer(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    idleTimer = null
    void shutdownFpsWorker()
  }, IDLE_SHUTDOWN_MS)
}

const pendingCalls = new Map<
  number,
  { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
>()

let downloading = false
let downloadingVariant: FpsModelVariant | undefined = undefined
let downloadProgress = 0
let downloadedBytes = 0
let totalBytes = 0
let downloadError = ''
let downloadAbort: AbortController | null = null

function modelsDir(): string {
  const dir = join(app.getPath('userData'), 'models', 'rife')
  mkdirSync(dir, { recursive: true })
  return dir
}

function activeModelMarkerPath(): string {
  return join(modelsDir(), '.active-model')
}

function readPreferredModelName(): string {
  try {
    const p = activeModelMarkerPath()
    if (existsSync(p)) return readFileSync(p, 'utf8').trim()
  } catch {
    /* ignore */
  }
  return ''
}

function writePreferredModelName(name: string): void {
  try {
    writeFileSync(activeModelMarkerPath(), name, 'utf8')
  } catch {
    /* ignore */
  }
}

function listInstalledModels(): string[] {
  const dir = modelsDir()
  try {
    return readdirSync(dir)
      .filter((f) => f.toLowerCase().endsWith('.onnx'))
      .filter((f) => {
        try {
          return statSync(join(dir, f)).size > 100_000
        } catch {
          return false
        }
      })
  } catch {
    return []
  }
}

/** 找出本機快取目錄中生效的 .onnx 檔（優先使用者選用 → v4.25-lite → v4.26 → 其他已存在舊模型） */
function findLocalModel(): { path: string; name: string } | null {
  const dir = modelsDir()
  const installed = listInstalledModels()
  if (!installed.length) return null

  const preferred = readPreferredModelName()
  if (preferred && installed.includes(preferred)) {
    return { path: join(dir, preferred), name: preferred }
  }
  for (const name of [MODEL_CATALOG.rife425_lite.filename, MODEL_CATALOG.rife426.filename]) {
    if (installed.includes(name)) return { path: join(dir, name), name }
  }
  return { path: join(dir, installed[0]), name: installed[0] }
}

function broadcastStatus(): FpsModelStatus {
  const status = getFpsModelStatus()
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(IPC.fpsModelProgress, status)
    }
  }
  return status
}

export function getFpsModelStatus(): FpsModelStatus {
  const found = findLocalModel()
  const installedModels = listInstalledModels()
  return {
    ready: Boolean(found) && !downloading,
    downloading,
    downloadingVariant: downloading ? downloadingVariant : undefined,
    progress: downloading ? downloadProgress : found ? 100 : 0,
    downloadedBytes,
    totalBytes,
    modelName: found?.name ?? DEFAULT_MODEL_FILENAME,
    modelPath: found?.path ?? join(modelsDir(), DEFAULT_MODEL_FILENAME),
    installedModels,
    provider: workerProvider,
    error: downloadError || undefined
  }
}

export function selectFpsModel(fileName: string): FpsModelStatus {
  const installed = listInstalledModels()
  if (installed.includes(fileName)) {
    writePreferredModelName(fileName)
    // 重置已載入路徑，讓下次推論自動切換到新選模型
    workerReadyPath = ''
  }
  return broadcastStatus()
}

function rejectAllPending(reason: string): void {
  for (const [, p] of pendingCalls) {
    clearTimeout(p.timer)
    p.reject(new Error(reason))
  }
  pendingCalls.clear()
}

function ensureWorker(): UtilityProcess {
  if (worker) return worker
  const workerPath = join(__dirname, 'fpsWorker.js')
  const child = utilityProcess.fork(workerPath, [], {
    serviceName: 'tvbox-fps-worker'
  })

  child.on('message', (msg: { id?: number; type?: string; result?: unknown; ok?: boolean; provider?: 'dml' | 'cpu' | 'none'; error?: string }) => {
    if (!msg || typeof msg.id !== 'number') return
    const pending = pendingCalls.get(msg.id)
    if (!pending) return
    pendingCalls.delete(msg.id)
    clearTimeout(pending.timer)
    if (msg.type === 'infer-result') {
      pending.resolve(msg.result)
    } else {
      pending.resolve(msg)
    }
  })

  child.on('exit', () => {
    if (worker === child) {
      worker = null
      workerReadyPath = ''
      workerProvider = 'none'
      rejectAllPending('推論工作程序已結束')
    }
  })

  worker = child
  return child
}

function sendWorkerCall<T>(payload: Record<string, unknown>, timeoutMs: number): Promise<T> {
  const child = ensureWorker()
  const id = nextMsgId++
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCalls.delete(id)
      reject(new Error(`推論逾時（>${timeoutMs}ms）`))
    }, timeoutMs)
    pendingCalls.set(id, {
      resolve: (v) => resolve(v as T),
      reject,
      timer
    })
    child.postMessage({ ...payload, id })
  })
}

async function ensureModelLoaded(): Promise<{ ok: boolean; error?: string }> {
  const found = findLocalModel()
  if (!found) {
    return { ok: false, error: '尚未下載或匯入 RIFE .onnx 模型檔' }
  }
  if (worker && workerReadyPath === found.path) {
    return { ok: true }
  }
  try {
    const res = await sendWorkerCall<{ ok: boolean; provider?: 'dml' | 'cpu' | 'none'; error?: string }>(
      { type: 'load', modelPath: found.path },
      25_000
    )
    if (!res.ok) {
      workerProvider = 'none'
      return { ok: false, error: res.error ?? '模型載入失敗' }
    }
    workerReadyPath = found.path
    workerProvider = res.provider ?? 'cpu'
    broadcastStatus()
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function downloadFpsModel(variant: FpsModelVariant = DEFAULT_VARIANT): Promise<FpsModelStatus> {
  if (downloading) return getFpsModelStatus()
  const spec = MODEL_CATALOG[variant] ?? MODEL_CATALOG[DEFAULT_VARIANT]
  const targetPath = join(modelsDir(), spec.filename)
  const tmpPath = `${targetPath}.tmp`

  downloading = true
  downloadingVariant = variant
  downloadProgress = 0
  downloadedBytes = 0
  totalBytes = 0
  downloadError = ''
  const abortCtrl = new AbortController()
  downloadAbort = abortCtrl
  broadcastStatus()

  let lastErr = ''
  try {
    for (const url of spec.urls) {
      if (abortCtrl.signal.aborted) break
      try {
        const resp = await fetch(url, {
          redirect: 'follow',
          signal: abortCtrl.signal,
          headers: { 'User-Agent': 'TVBox-Desktop/1.0' }
        })
        if (!resp.ok || !resp.body) {
          lastErr = `HTTP ${resp.status}`
          continue
        }

        const lenHeader = resp.headers.get('content-length')
        totalBytes = lenHeader ? parseInt(lenHeader, 10) || 0 : 0
        downloadedBytes = 0

        if (existsSync(tmpPath)) rmSync(tmpPath, { force: true })
        const out = createWriteStream(tmpPath)
        const nodeStream = Readable.fromWeb(resp.body as unknown as import('node:stream/web').ReadableStream)

        let lastEmit = 0
        await new Promise<void>((resolve, reject) => {
          nodeStream.on('data', (chunk: Buffer) => {
            downloadedBytes += chunk.length
            if (totalBytes > 0) {
              downloadProgress = Math.min(99, Math.round((downloadedBytes / totalBytes) * 100))
            }
            const now = Date.now()
            if (now - lastEmit >= 120) {
              lastEmit = now
              broadcastStatus()
            }
          })
          nodeStream.on('error', reject)
          out.on('error', reject)
          out.on('finish', resolve)
          nodeStream.pipe(out)
        })

        if (statSync(tmpPath).size < 100_000) {
          rmSync(tmpPath, { force: true })
          lastErr = '下載檔案不完整'
          continue
        }

        renameSync(tmpPath, targetPath)
        writePreferredModelName(spec.filename)
        downloading = false
        downloadingVariant = undefined
        downloadProgress = 100
        downloadError = ''
        downloadAbort = null
        // 重置已載入狀態，讓下次推論載入新模型
        workerReadyPath = ''
        return broadcastStatus()
      } catch (err) {
        if (existsSync(tmpPath)) {
          try {
            rmSync(tmpPath, { force: true })
          } catch {
            /* 忽略清理錯誤 */
          }
        }
        if (downloadAbort?.signal.aborted) {
          lastErr = '已取消下載'
          break
        }
        lastErr = err instanceof Error ? err.message : String(err)
      }
    }

    downloading = false
    downloadingVariant = undefined
    downloadAbort = null
    downloadError = lastErr || '下載失敗，請檢查網路或改用手動匯入 .onnx 模型'
    return broadcastStatus()
  } catch (err) {
    downloading = false
    downloadingVariant = undefined
    downloadAbort = null
    downloadError = err instanceof Error ? err.message : String(err)
    return broadcastStatus()
  }
}

export function cancelFpsModelDownload(): FpsModelStatus {
  if (downloadAbort) {
    downloadAbort.abort()
    downloadAbort = null
  }
  downloading = false
  downloadingVariant = undefined
  downloadError = ''
  return broadcastStatus()
}

export async function importFpsModel(win: BrowserWindow | null): Promise<FpsModelStatus> {
  const result = await dialog.showOpenDialog(win ?? undefined as unknown as BrowserWindow, {
    title: '選擇 RIFE ONNX 模型檔（.onnx）',
    filters: [{ name: 'ONNX 模型', extensions: ['onnx'] }],
    properties: ['openFile']
  })
  if (result.canceled || !result.filePaths[0]) {
    return getFpsModelStatus()
  }

  const src = result.filePaths[0]
  const name = basename(src)
  const dir = modelsDir()
  const dst = join(dir, name)

  try {
    // 清理舊的 .onnx，確保只有目前匯入的這一份生效
    for (const f of readdirSync(dir)) {
      if (f.toLowerCase().endsWith('.onnx')) {
        rmSync(join(dir, f), { force: true })
      }
    }
    copyFileSync(src, dst)
    downloadError = ''
    workerReadyPath = ''
    return broadcastStatus()
  } catch (err) {
    downloadError = `匯入失敗：${err instanceof Error ? err.message : String(err)}`
    return broadcastStatus()
  }
}

export async function removeFpsModel(): Promise<FpsModelStatus> {
  await shutdownFpsWorker()
  const dir = modelsDir()
  try {
    for (const f of readdirSync(dir)) {
      if (f.toLowerCase().endsWith('.onnx') || f.toLowerCase().endsWith('.tmp')) {
        rmSync(join(dir, f), { force: true })
      }
    }
  } catch {
    /* 忽略 */
  }
  downloadError = ''
  downloadProgress = 0
  downloadedBytes = 0
  totalBytes = 0
  return broadcastStatus()
}

export async function inferFpsFrame(req: FpsInferRequest): Promise<FpsInferResult> {
  touchIdleTimer()
  const loaded = await ensureModelLoaded()
  if (!loaded.ok) {
    return {
      seq: req.seq,
      ok: false,
      kind: 'rgb',
      width: req.width,
      height: req.height,
      ms: 0,
      provider: workerProvider,
      error: loaded.error
    }
  }

  try {
    // 首幀編譯 shader / DirectML 快取可能需要較久，後續幀由前端動態保護判定超時
    return await sendWorkerCall<FpsInferResult>({ type: 'infer', req }, 4000)
  } catch (err) {
    return {
      seq: req.seq,
      ok: false,
      kind: 'rgb',
      width: req.width,
      height: req.height,
      ms: 0,
      provider: workerProvider,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

export async function shutdownFpsWorker(): Promise<void> {
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
  if (!worker) return
  const child = worker
  worker = null
  workerReadyPath = ''
  workerProvider = 'none'
  rejectAllPending('推論服務已關閉')
  try {
    child.kill()
  } catch {
    /* 忽略 */
  }
}
