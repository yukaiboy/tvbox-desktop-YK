/**
 * 字幕系統主程序服務：
 *   1. PaddleOCR v4（det + rec + keys）模型檔下載（HuggingFace 主源＋鏡像備援）、匯入與刪除
 *   2. 延遲啟動 Electron UtilityProcess（ocrWorker.js）執行 PaddleOCR ONNX 推論；未下載時自動退回 Windows 原生 OCR
 *   3. OpenCC 繁體轉換（cn→twp 台灣用語 / cn→tw 僅字形）
 *   4. 本機外掛字幕檔（.srt / .ass / .vtt）選取與自動編碼偵測（UTF-8 / GB18030 / Big5）
 */

import { app, BrowserWindow, dialog, utilityProcess, type UtilityProcess } from 'electron'
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { Readable } from 'node:stream'
import iconv from 'iconv-lite'
import * as OpenCC from 'opencc-js'
import { IPC } from '@shared/ipc'
import type {
  LocalSubtitleFile,
  OcrLineBox,
  OcrModelStatus,
  OcrRecognizeRequest,
  OcrRecognizeResult,
  SubZhMode
} from '@shared/types'
import { recognizeWithWinOcr, shutdownWinOcr } from './winOcr'

const OCR_FILES = [
  {
    name: 'ch_PP-OCRv4_det_infer.onnx',
    minSize: 500_000,
    urls: [
      'https://huggingface.co/SWHL/RapidOCR/resolve/main/PP-OCRv4/ch_PP-OCRv4_det_infer.onnx',
      'https://hf-mirror.com/SWHL/RapidOCR/resolve/main/PP-OCRv4/ch_PP-OCRv4_det_infer.onnx'
    ]
  },
  {
    name: 'ch_PP-OCRv4_rec_infer.onnx',
    minSize: 500_000,
    urls: [
      'https://huggingface.co/SWHL/RapidOCR/resolve/main/PP-OCRv4/ch_PP-OCRv4_rec_infer.onnx',
      'https://hf-mirror.com/SWHL/RapidOCR/resolve/main/PP-OCRv4/ch_PP-OCRv4_rec_infer.onnx'
    ]
  },
  {
    name: 'ppocr_keys_v1.txt',
    minSize: 10_000,
    urls: [
      'https://raw.githubusercontent.com/PaddlePaddle/PaddleOCR/main/ppocr/utils/ppocr_keys_v1.txt',
      'https://cdn.jsdelivr.net/gh/PaddlePaddle/PaddleOCR@main/ppocr/utils/ppocr_keys_v1.txt'
    ]
  }
] as const

const convertTwp = OpenCC.Converter({ from: 'cn', to: 'twp' })
const convertTw = OpenCC.Converter({ from: 'cn', to: 'tw' })

export function convertSubtitleText(text: string, mode: SubZhMode): string {
  if (!text || mode === 'raw') return text
  try {
    return mode === 'twp' ? convertTwp(text) : convertTw(text)
  } catch {
    return text
  }
}

let worker: UtilityProcess | null = null
let workerLoaded = false
let activeEngine: 'paddle_dml' | 'paddle_cpu' | 'winocr' | 'none' = 'none'
let nextMsgId = 1
/** 閒置 2 分鐘自動釋放 OCR Worker 與常駐 WinOCR 程序以回收顯存／記憶體 */
const IDLE_SHUTDOWN_MS = 2 * 60_000
let idleTimer: NodeJS.Timeout | null = null

function touchIdleTimer(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    idleTimer = null
    void shutdownOcrEngine()
  }, IDLE_SHUTDOWN_MS)
}

const pendingCalls = new Map<
  number,
  { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
>()

let downloading = false
let downloadProgress = 0
let downloadedBytes = 0
let totalBytes = 0
let downloadError = ''
let downloadAbort: AbortController | null = null

function ocrDir(): string {
  const dir = join(app.getPath('userData'), 'models', 'ocr')
  mkdirSync(dir, { recursive: true })
  return dir
}

function areModelsReady(): boolean {
  const dir = ocrDir()
  for (const f of OCR_FILES) {
    const p = join(dir, f.name)
    if (!existsSync(p) || statSync(p).size < f.minSize) return false
  }
  return true
}

function broadcastStatus(): OcrModelStatus {
  const st = getOcrModelStatus()
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(IPC.ocrModelProgress, st)
  }
  return st
}

export function getOcrModelStatus(): OcrModelStatus {
  const ready = areModelsReady() && !downloading
  return {
    ready,
    downloading,
    progress: downloading ? downloadProgress : ready ? 100 : 0,
    downloadedBytes,
    totalBytes,
    activeEngine,
    modelDir: ocrDir(),
    error: downloadError || undefined
  }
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
  const child = utilityProcess.fork(join(__dirname, 'ocrWorker.js'), [], {
    serviceName: 'tvbox-ocr-worker'
  })
  child.on('message', (msg: { id?: number; type?: string; result?: unknown }) => {
    if (!msg || typeof msg.id !== 'number') return
    const pending = pendingCalls.get(msg.id)
    if (!pending) return
    pendingCalls.delete(msg.id)
    clearTimeout(pending.timer)
    pending.resolve(msg.type === 'infer-result' ? msg.result : msg)
  })
  child.on('exit', () => {
    if (worker === child) {
      worker = null
      workerLoaded = false
      if (activeEngine === 'paddle_dml' || activeEngine === 'paddle_cpu') activeEngine = 'none'
      rejectAllPending('OCR 工作程序已結束')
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
      reject(new Error(`OCR 逾時（>${timeoutMs}ms）`))
    }, timeoutMs)
    pendingCalls.set(id, { resolve: (v) => resolve(v as T), reject, timer })
    child.postMessage({ ...payload, id })
  })
}

async function ensurePaddleLoaded(): Promise<boolean> {
  if (!areModelsReady()) return false
  if (worker && workerLoaded) return true
  const dir = ocrDir()
  try {
    const res = await sendWorkerCall<{
      ok: boolean
      engine?: 'paddle_dml' | 'paddle_cpu' | 'none'
    }>(
      {
        type: 'load',
        detPath: join(dir, OCR_FILES[0].name),
        recPath: join(dir, OCR_FILES[1].name),
        keysPath: join(dir, OCR_FILES[2].name)
      },
      25_000
    )
    if (!res.ok) return false
    workerLoaded = true
    activeEngine = res.engine ?? 'paddle_cpu'
    broadcastStatus()
    return true
  } catch {
    return false
  }
}

export async function downloadOcrModels(): Promise<OcrModelStatus> {
  if (downloading) return getOcrModelStatus()
  const dir = ocrDir()
  downloading = true
  downloadProgress = 0
  downloadedBytes = 0
  totalBytes = 15_800_000 // 約 15.8 MB（det 4.7MB + rec 10.9MB + keys 26KB）
  downloadError = ''
  const abortCtrl = new AbortController()
  downloadAbort = abortCtrl
  broadcastStatus()

  let completedFilesBytes = 0
  try {
    for (let i = 0; i < OCR_FILES.length; i++) {
      if (abortCtrl.signal.aborted) break
      const spec = OCR_FILES[i]
      const target = join(dir, spec.name)
      if (existsSync(target) && statSync(target).size >= spec.minSize) {
        completedFilesBytes += statSync(target).size
        downloadedBytes = completedFilesBytes
        downloadProgress = Math.min(99, Math.round(((i + 1) / OCR_FILES.length) * 95))
        broadcastStatus()
        continue
      }

      const tmp = `${target}.tmp`
      let ok = false
      let lastErr = ''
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
          if (existsSync(tmp)) rmSync(tmp, { force: true })
          const out = createWriteStream(tmp)
          const stream = Readable.fromWeb(resp.body as unknown as import('node:stream/web').ReadableStream)
          let curFileBytes = 0
          let lastEmit = 0

          await new Promise<void>((resolve, reject) => {
            stream.on('data', (chunk: Buffer) => {
              curFileBytes += chunk.length
              downloadedBytes = completedFilesBytes + curFileBytes
              downloadProgress = Math.min(99, Math.round((downloadedBytes / Math.max(totalBytes, downloadedBytes)) * 100))
              const now = Date.now()
              if (now - lastEmit >= 120) {
                lastEmit = now
                broadcastStatus()
              }
            })
            stream.on('error', reject)
            out.on('error', reject)
            out.on('finish', resolve)
            stream.pipe(out)
          })

          if (statSync(tmp).size < spec.minSize) {
            rmSync(tmp, { force: true })
            lastErr = `${spec.name} 下載不完整`
            continue
          }
          renameSync(tmp, target)
          completedFilesBytes += statSync(target).size
          ok = true
          break
        } catch (err) {
          if (existsSync(tmp)) {
            try {
              rmSync(tmp, { force: true })
            } catch {
              /* 忽略 */
            }
          }
          if (abortCtrl.signal.aborted) {
            lastErr = '已取消下載'
            break
          }
          lastErr = err instanceof Error ? err.message : String(err)
        }
      }

      if (!ok) {
        downloading = false
        downloadAbort = null
        downloadError = lastErr || `下載 ${spec.name} 失敗`
        return broadcastStatus()
      }
    }

    downloading = false
    downloadAbort = null
    if (abortCtrl.signal.aborted) {
      downloadError = ''
      return broadcastStatus()
    }
    downloadProgress = 100
    downloadError = ''
    workerLoaded = false
    return broadcastStatus()
  } catch (err) {
    downloading = false
    downloadAbort = null
    downloadError = err instanceof Error ? err.message : String(err)
    return broadcastStatus()
  }
}

export function cancelOcrDownload(): OcrModelStatus {
  if (downloadAbort) {
    downloadAbort.abort()
    downloadAbort = null
  }
  downloading = false
  downloadError = ''
  return broadcastStatus()
}

export async function importOcrModels(win: BrowserWindow | null): Promise<OcrModelStatus> {
  const res = await dialog.showOpenDialog(win ?? (undefined as unknown as BrowserWindow), {
    title: '選擇 PaddleOCR 模型與字典檔（可多選 det.onnx / rec.onnx / keys.txt）',
    filters: [{ name: 'OCR 模型與字典', extensions: ['onnx', 'txt'] }],
    properties: ['openFile', 'multiSelections']
  })
  if (res.canceled || res.filePaths.length === 0) return getOcrModelStatus()

  const dir = ocrDir()
  try {
    for (const file of res.filePaths) {
      const lower = basename(file).toLowerCase()
      if (lower.endsWith('.txt')) {
        copyFileSync(file, join(dir, OCR_FILES[2].name))
      } else if (lower.includes('det')) {
        copyFileSync(file, join(dir, OCR_FILES[0].name))
      } else if (lower.includes('rec')) {
        copyFileSync(file, join(dir, OCR_FILES[1].name))
      }
    }
    downloadError = ''
    workerLoaded = false
    return broadcastStatus()
  } catch (err) {
    downloadError = `匯入失敗：${err instanceof Error ? err.message : String(err)}`
    return broadcastStatus()
  }
}

export async function removeOcrModels(): Promise<OcrModelStatus> {
  await shutdownOcrEngine()
  const dir = ocrDir()
  for (const f of OCR_FILES) {
    try {
      rmSync(join(dir, f.name), { force: true })
      rmSync(join(dir, `${f.name}.tmp`), { force: true })
    } catch {
      /* 忽略 */
    }
  }
  downloadProgress = 0
  downloadedBytes = 0
  totalBytes = 0
  downloadError = ''
  return broadcastStatus()
}

function applyZhToLines(lines: OcrLineBox[], zhMode: SubZhMode): OcrLineBox[] {
  if (zhMode === 'raw') return lines
  return lines.map((l) => ({
    ...l,
    text: l.hasCjk ? convertSubtitleText(l.rawText, zhMode) : l.rawText
  }))
}

export async function recognizeOcrFrame(req: OcrRecognizeRequest): Promise<OcrRecognizeResult> {
  touchIdleTimer()
  // 優先使用 PaddleOCR v4 ONNX（若偏好 paddle 且模型已就緒）
  if (req.engine === 'paddle' && areModelsReady()) {
    const loaded = await ensurePaddleLoaded()
    if (loaded) {
      try {
        const res = await sendWorkerCall<OcrRecognizeResult>(
          {
            type: 'infer',
            seq: req.seq,
            width: req.width,
            height: req.height,
            rgba: req.rgba
          },
          3000
        )
        if (res.ok) {
          return {
            ...res,
            lines: applyZhToLines(res.lines, req.zhMode)
          }
        }
        if (res.error === 'dropped') return res
      } catch {
        /* 退回 Windows 原生 OCR */
      }
    }
  }

  // 免下載備援：Windows 原生 OCR
  const winRes = await recognizeWithWinOcr(req.rgba, req.width, req.height)
  if (winRes.ok && activeEngine !== 'winocr') {
    activeEngine = 'winocr'
    broadcastStatus()
  }
  return {
    seq: req.seq,
    ok: winRes.ok,
    engine: winRes.ok ? 'winocr' : 'none',
    lines: applyZhToLines(winRes.lines, req.zhMode),
    ms: winRes.ms,
    error: winRes.error
  }
}

/** 選取本機外掛字幕檔並自動偵測編碼（UTF-8 / UTF-16 / GB18030 / Big5） */
export async function pickLocalSubtitleFile(win: BrowserWindow | null): Promise<LocalSubtitleFile | null> {
  const res = await dialog.showOpenDialog(win ?? (undefined as unknown as BrowserWindow), {
    title: '選擇外掛字幕檔',
    filters: [{ name: '字幕檔案', extensions: ['srt', 'ass', 'ssa', 'vtt'] }],
    properties: ['openFile']
  })
  if (res.canceled || !res.filePaths[0]) return null
  const filePath = res.filePaths[0]
  const buf = readFileSync(filePath)
  const content = decodeSubtitleBuffer(buf)
  return { name: basename(filePath), content }
}

function decodeSubtitleBuffer(buf: Buffer): string {
  // UTF-8 BOM
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8')
  }
  // UTF-16 LE / BE BOM
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return iconv.decode(buf.subarray(2), 'utf16-le')
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return iconv.decode(buf.subarray(2), 'utf16-be')
  }
  const utf8 = buf.toString('utf8')
  // 若無替換字元（\uFFFD），即為合法 UTF-8
  if (!utf8.includes('\uFFFD')) return utf8
  // 常見中文字幕編碼退回：GB18030（相容 GBK）
  return iconv.decode(buf, 'gb18030')
}

export async function shutdownOcrEngine(): Promise<void> {
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
  shutdownWinOcr()
  if (worker) {
    const child = worker
    worker = null
    workerLoaded = false
    activeEngine = 'none'
    rejectAllPending('OCR 服務已關閉')
    try {
      child.kill()
    } catch {
      /* 忽略 */
    }
  }
}
