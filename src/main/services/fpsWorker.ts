/**
 * 原生 RIFE ONNX 光流／補幀推論 Worker（執行於 Electron UtilityProcess）。
 *
 * 職責：
 *   1. 使用 onnxruntime-node + Windows DirectML（dml）在獨立程序跑 GPU 推論，不阻塞主程序與 UI。
 *   2. 自動偵測常見 RIFE .onnx 模型的輸入／輸出張量格式（7 通道含 timestep、6 通道、或多輸入）。
 *   3. 僅保留最新一筆待推論請求（丟棄過期幀），避免累積延遲。
 */

import { existsSync } from 'node:fs'
import type { FpsInferRequest, FpsInferResult } from '@shared/types'

interface ParentPortLike {
  on(event: 'message', listener: (ev: { data: unknown }) => void): void
  postMessage(message: unknown): void
}

const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort

type OrtModule = typeof import('onnxruntime-node')
type OrtSession = import('onnxruntime-node').InferenceSession

interface WorkerLoadMsg {
  type: 'load'
  id: number
  modelPath: string
}

interface WorkerInferMsg {
  type: 'infer'
  id: number
  req: FpsInferRequest
}

interface WorkerDisposeMsg {
  type: 'dispose'
  id: number
}

type WorkerInMsg = WorkerLoadMsg | WorkerInferMsg | WorkerDisposeMsg

interface InputPlan {
  kind: 'concat7' | 'concat6' | 'multi'
  names: string[]
  timestepName?: string
  timestepShapeKind?: 'scalar1' | 'vec11' | 'map4d' | 'scalar4d'
}

let ort: OrtModule | null = null
let session: OrtSession | null = null
let loadedModelPath = ''
let activeProvider: 'dml' | 'cpu' | 'none' = 'none'
let inputPlan: InputPlan | null = null

let busy = false
let pendingInfer: WorkerInferMsg | null = null

function reply(msg: unknown): void {
  parentPort?.postMessage(msg)
}

async function ensureOrt(): Promise<OrtModule> {
  if (!ort) {
    ort = await import('onnxruntime-node')
  }
  return ort
}

function inspectInputPlan(s: OrtSession): InputPlan {
  const names = [...s.inputNames]
  const meta = (s as unknown as {
    inputMetadata?: Array<{ name?: string; shape?: Array<number | string> }>
  }).inputMetadata

  const shapeOf = (idx: number): Array<number | string> | undefined => {
    if (!meta) return undefined
    const entry = Array.isArray(meta) ? meta[idx] : (meta as Record<string, { shape?: Array<number | string> }>)[names[idx]]
    return entry?.shape
  }

  if (names.length === 1) {
    const shp = shapeOf(0)
    const ch = shp && typeof shp[1] === 'number' ? shp[1] : 7
    return {
      kind: ch === 6 ? 'concat6' : 'concat7',
      names
    }
  }

  // 多輸入模型（img0, img1, 可選 timestep）
  let timestepName: string | undefined
  let timestepShapeKind: InputPlan['timestepShapeKind'] = 'scalar1'
  if (names.length >= 3) {
    timestepName = names[2]
    const shp = shapeOf(2)
    if (shp && shp.length >= 4) {
      // 區分 [1,1,1,1] 與 [1,1,H,W]
      timestepShapeKind = shp[2] === 1 && shp[3] === 1 ? 'scalar4d' : 'map4d'
    } else if (shp && shp.length === 2) {
      timestepShapeKind = 'vec11'
    } else {
      timestepShapeKind = 'scalar1'
    }
  }
  return {
    kind: 'multi',
    names,
    timestepName,
    timestepShapeKind
  }
}

async function loadModel(modelPath: string): Promise<{ ok: boolean; provider: 'dml' | 'cpu' | 'none'; error?: string }> {
  if (!modelPath || !existsSync(modelPath)) {
    return { ok: false, provider: 'none', error: '找不到指定的 .onnx 模型檔' }
  }
  if (session && loadedModelPath === modelPath) {
    return { ok: true, provider: activeProvider }
  }

  await disposeSession()

  try {
    const mod = await ensureOrt()
    // 優先使用 Windows DirectML GPU 加速，若驅動不支援則退回 CPU
    const attempts: Array<{ ep: 'dml' | 'cpu'; opts: import('onnxruntime-node').InferenceSession.SessionOptions }> = [
      {
        ep: 'dml',
        opts: {
          executionProviders: ['dml'],
          graphOptimizationLevel: 'all',
          enableMemPattern: false,
          executionMode: 'sequential'
        }
      },
      {
        ep: 'cpu',
        opts: {
          executionProviders: ['cpu'],
          graphOptimizationLevel: 'all'
        }
      }
    ]

    let lastErr = ''
    for (const attempt of attempts) {
      try {
        session = await mod.InferenceSession.create(modelPath, attempt.opts)
        loadedModelPath = modelPath
        activeProvider = attempt.ep
        inputPlan = inspectInputPlan(session)
        return { ok: true, provider: activeProvider }
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err)
      }
    }
    return { ok: false, provider: 'none', error: `模型載入失敗：${lastErr}` }
  } catch (err) {
    return {
      ok: false,
      provider: 'none',
      error: `無法初始化 onnxruntime-node：${err instanceof Error ? err.message : String(err)}`
    }
  }
}

async function disposeSession(): Promise<void> {
  if (session) {
    try {
      await session.release()
    } catch {
      /* 忽略釋放例外 */
    }
    session = null
  }
  loadedModelPath = ''
  activeProvider = 'none'
  inputPlan = null
}

/** 將尺寸無條件進位到 align（RIFE 4 層金字塔需為 32 或 64 倍數） */
function alignUp(n: number, align = 64): number {
  return Math.ceil(n / align) * align
}

/**
 * 將 RGBA8（WebGL2 readPixels，由下往上或由上往下皆可一致處理）轉成 NCHW float32 [0..1]，
 * 並以邊緣複製方式填充至 (pW, pH)。
 */
function fillRgbPlane(
  rgba: Uint8Array,
  w: number,
  h: number,
  pW: number,
  pH: number,
  dst: Float32Array,
  channelOffset: number
): void {
  const planeSize = pW * pH
  const rOff = channelOffset * planeSize
  const gOff = (channelOffset + 1) * planeSize
  const bOff = (channelOffset + 2) * planeSize
  const inv255 = 1 / 255

  for (let y = 0; y < pH; y++) {
    const sy = y < h ? y : h - 1
    const srcRow = sy * w
    const dstRow = y * pW
    for (let x = 0; x < pW; x++) {
      const sx = x < w ? x : w - 1
      const sIdx = (srcRow + sx) * 4
      const dIdx = dstRow + x
      dst[rOff + dIdx] = rgba[sIdx] * inv255
      dst[gOff + dIdx] = rgba[sIdx + 1] * inv255
      dst[bOff + dIdx] = rgba[sIdx + 2] * inv255
    }
  }
}

function clampByte(v: number): number {
  if (v <= 0) return 0
  if (v >= 255) return 255
  return v | 0
}

/** 將 ONNX 輸出張量（[1, 3, pH, pW] RGB 或 [1, 4|5, pH, pW] Flow）裁切並打包為 RGBA8 */
function packOutputTensor(
  data: Float32Array,
  dims: readonly number[],
  w: number,
  h: number
): { kind: 'rgb' | 'flow'; rgba: Uint8Array } {
  const channels = dims.length >= 4 ? dims[1] : 3
  const pH = dims.length >= 4 ? dims[2] : h
  const pW = dims.length >= 4 ? dims[3] : w
  const planeSize = pW * pH
  const rgba = new Uint8Array(w * h * 4)

  if (channels >= 4) {
    // 雙向光流編碼：[-maxFlow, +maxFlow]（以影像尺寸百分比歸一化）→ [0..255]，128 為 0 位移
    const maxFlowX = Math.max(8, pW * 0.125)
    const maxFlowY = Math.max(8, pH * 0.125)
    const c0 = 0
    const c1 = planeSize
    const c2 = 2 * planeSize
    const c3 = 3 * planeSize
    for (let y = 0; y < h; y++) {
      const sRow = y * pW
      const dRow = y * w
      for (let x = 0; x < w; x++) {
        const s = sRow + x
        const d = (dRow + x) * 4
        rgba[d] = clampByte(Math.round((data[c0 + s] / maxFlowX) * 127 + 128))
        rgba[d + 1] = clampByte(Math.round((data[c1 + s] / maxFlowY) * 127 + 128))
        rgba[d + 2] = clampByte(Math.round((data[c2 + s] / maxFlowX) * 127 + 128))
        rgba[d + 3] = clampByte(Math.round((data[c3 + s] / maxFlowY) * 127 + 128))
      }
    }
    return { kind: 'flow', rgba }
  }

  // 標準 RIFE 3 通道 RGB 中間幀輸出（[0..1] → [0..255]）
  const rOff = 0
  const gOff = planeSize
  const bOff = 2 * planeSize
  for (let y = 0; y < h; y++) {
    const sRow = y * pW
    const dRow = y * w
    for (let x = 0; x < w; x++) {
      const s = sRow + x
      const d = (dRow + x) * 4
      rgba[d] = clampByte(Math.round(data[rOff + s] * 255))
      rgba[d + 1] = clampByte(Math.round(data[gOff + s] * 255))
      rgba[d + 2] = clampByte(Math.round(data[bOff + s] * 255))
      rgba[d + 3] = 255
    }
  }
  return { kind: 'rgb', rgba }
}

async function runInfer(req: FpsInferRequest): Promise<FpsInferResult> {
  const t0 = performance.now()
  if (!session || !ort || !inputPlan) {
    return {
      seq: req.seq,
      ok: false,
      kind: 'rgb',
      width: req.width,
      height: req.height,
      ms: 0,
      provider: activeProvider,
      error: '模型尚未載入'
    }
  }

  const w = req.width
  const h = req.height
  const pW = alignUp(w, 64)
  const pH = alignUp(h, 64)
  const planeSize = pW * pH
  const timestep = Number.isFinite(req.timestep) ? Math.min(1, Math.max(0, req.timestep)) : 0.5

  try {
    const feeds: Record<string, import('onnxruntime-node').Tensor> = {}

    if (inputPlan.kind === 'concat7') {
      const buf = new Float32Array(7 * planeSize)
      fillRgbPlane(req.prevRgba, w, h, pW, pH, buf, 0)
      fillRgbPlane(req.currRgba, w, h, pW, pH, buf, 3)
      buf.fill(timestep, 6 * planeSize, 7 * planeSize)
      feeds[inputPlan.names[0]] = new ort.Tensor('float32', buf, [1, 7, pH, pW])
    } else if (inputPlan.kind === 'concat6') {
      const buf = new Float32Array(6 * planeSize)
      fillRgbPlane(req.prevRgba, w, h, pW, pH, buf, 0)
      fillRgbPlane(req.currRgba, w, h, pW, pH, buf, 3)
      feeds[inputPlan.names[0]] = new ort.Tensor('float32', buf, [1, 6, pH, pW])
    } else {
      const buf0 = new Float32Array(3 * planeSize)
      const buf1 = new Float32Array(3 * planeSize)
      fillRgbPlane(req.prevRgba, w, h, pW, pH, buf0, 0)
      fillRgbPlane(req.currRgba, w, h, pW, pH, buf1, 0)
      feeds[inputPlan.names[0]] = new ort.Tensor('float32', buf0, [1, 3, pH, pW])
      feeds[inputPlan.names[1]] = new ort.Tensor('float32', buf1, [1, 3, pH, pW])
      if (inputPlan.timestepName) {
        if (inputPlan.timestepShapeKind === 'map4d') {
          const tBuf = new Float32Array(planeSize)
          tBuf.fill(timestep)
          feeds[inputPlan.timestepName] = new ort.Tensor('float32', tBuf, [1, 1, pH, pW])
        } else if (inputPlan.timestepShapeKind === 'scalar4d') {
          feeds[inputPlan.timestepName] = new ort.Tensor('float32', new Float32Array([timestep]), [1, 1, 1, 1])
        } else if (inputPlan.timestepShapeKind === 'vec11') {
          feeds[inputPlan.timestepName] = new ort.Tensor('float32', new Float32Array([timestep]), [1, 1])
        } else {
          feeds[inputPlan.timestepName] = new ort.Tensor('float32', new Float32Array([timestep]), [1])
        }
      }
    }

    const outputs = await session.run(feeds)
    const outName = session.outputNames[0]
    const outTensor = outputs[outName]
    if (!outTensor || !(outTensor.data instanceof Float32Array)) {
      throw new Error('ONNX 輸出格式非 float32 張量')
    }

    const packed = packOutputTensor(outTensor.data, outTensor.dims, w, h)
    const ms = Math.round((performance.now() - t0) * 10) / 10
    return {
      seq: req.seq,
      ok: true,
      kind: packed.kind,
      width: w,
      height: h,
      rgba: packed.rgba,
      ms,
      provider: activeProvider
    }
  } catch (err) {
    return {
      seq: req.seq,
      ok: false,
      kind: 'rgb',
      width: w,
      height: h,
      ms: Math.round((performance.now() - t0) * 10) / 10,
      provider: activeProvider,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

async function drainInferQueue(): Promise<void> {
  if (busy) return
  busy = true
  try {
    while (pendingInfer) {
      const current = pendingInfer
      pendingInfer = null
      const result = await runInfer(current.req)
      reply({ type: 'infer-result', id: current.id, result })
    }
  } finally {
    busy = false
  }
}

parentPort?.on('message', (ev) => {
  const msg = ev.data as WorkerInMsg
  if (!msg || typeof msg !== 'object') return

  if (msg.type === 'load') {
    void loadModel(msg.modelPath).then((res) => {
      reply({ type: 'load-result', id: msg.id, ...res })
    })
    return
  }

  if (msg.type === 'dispose') {
    pendingInfer = null
    void disposeSession().then(() => {
      reply({ type: 'dispose-result', id: msg.id, ok: true })
    })
    return
  }

  if (msg.type === 'infer') {
    // 若已有等待中的舊幀，直接丟棄舊幀，避免延遲堆積
    if (pendingInfer) {
      const dropped = pendingInfer
      reply({
        type: 'infer-result',
        id: dropped.id,
        result: {
          seq: dropped.req.seq,
          ok: false,
          kind: 'rgb',
          width: dropped.req.width,
          height: dropped.req.height,
          ms: 0,
          provider: activeProvider,
          error: 'dropped'
        } satisfies FpsInferResult
      })
    }
    pendingInfer = msg
    void drainInferQueue()
  }
})
