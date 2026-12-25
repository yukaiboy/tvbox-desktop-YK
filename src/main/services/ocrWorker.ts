/**
 * PaddleOCR v4 ONNX 推論 Worker（執行於 Electron UtilityProcess）。
 *
 * 管線：
 *   1. ch_PP-OCRv4_det_infer.onnx（DBNet 文字框偵測）
 *   2. 連通域萃取 ＋ 同行水平合併 ＋ 上下排序
 *   3. ch_PP-OCRv4_rec_infer.onnx（CRNN/SVTR 辨識 ＋ CTC Greedy 解碼）
 *   4. 取樣文字框外緣亮度判定是否位於純黑邊（onBlackBar），供前端智慧遮罩使用
 */

import { existsSync, readFileSync } from 'node:fs'
import type { OcrLineBox } from '@shared/types'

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
  detPath: string
  recPath: string
  keysPath: string
}

interface WorkerInferMsg {
  type: 'infer'
  id: number
  seq: number
  width: number
  height: number
  rgba: Uint8Array
}

interface WorkerDisposeMsg {
  type: 'dispose'
  id: number
}

type WorkerInMsg = WorkerLoadMsg | WorkerInferMsg | WorkerDisposeMsg

interface RawBox {
  x1: number
  y1: number
  x2: number
  y2: number
}

let ort: OrtModule | null = null
let detSession: OrtSession | null = null
let recSession: OrtSession | null = null
let dictKeys: string[] = []
let loadedKey = ''
let activeEngine: 'paddle_dml' | 'paddle_cpu' | 'none' = 'none'

let busy = false
let pendingInfer: WorkerInferMsg | null = null

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/

function reply(msg: unknown): void {
  parentPort?.postMessage(msg)
}

async function ensureOrt(): Promise<OrtModule> {
  if (!ort) ort = await import('onnxruntime-node')
  return ort
}

async function disposeSessions(): Promise<void> {
  if (detSession) {
    try {
      await detSession.release()
    } catch {
      /* 忽略 */
    }
    detSession = null
  }
  if (recSession) {
    try {
      await recSession.release()
    } catch {
      /* 忽略 */
    }
    recSession = null
  }
  dictKeys = []
  loadedKey = ''
  activeEngine = 'none'
}

async function loadModels(
  detPath: string,
  recPath: string,
  keysPath: string
): Promise<{ ok: boolean; engine: 'paddle_dml' | 'paddle_cpu' | 'none'; error?: string }> {
  if (!existsSync(detPath) || !existsSync(recPath) || !existsSync(keysPath)) {
    return { ok: false, engine: 'none', error: 'PaddleOCR 模型檔或字典檔不完整' }
  }
  const key = `${detPath}|${recPath}|${keysPath}`
  if (detSession && recSession && loadedKey === key) {
    return { ok: true, engine: activeEngine }
  }

  await disposeSessions()

  try {
    const mod = await ensureOrt()
    const rawKeys = readFileSync(keysPath, 'utf8').split(/\r?\n/)
    // PaddleOCR 字典：index 0 為 CTC blank，1..N 為字元表，最後補一個空格
    dictKeys = ['', ...rawKeys.filter((line) => line.length > 0), ' ']

    const attempts: Array<{
      engine: 'paddle_dml' | 'paddle_cpu'
      opts: import('onnxruntime-node').InferenceSession.SessionOptions
    }> = [
      {
        engine: 'paddle_dml',
        opts: {
          executionProviders: ['dml'],
          graphOptimizationLevel: 'all',
          enableMemPattern: false,
          executionMode: 'sequential'
        }
      },
      {
        engine: 'paddle_cpu',
        opts: {
          executionProviders: ['cpu'],
          graphOptimizationLevel: 'all'
        }
      }
    ]

    let lastErr = ''
    for (const a of attempts) {
      try {
        detSession = await mod.InferenceSession.create(detPath, a.opts)
        recSession = await mod.InferenceSession.create(recPath, a.opts)
        loadedKey = key
        activeEngine = a.engine
        return { ok: true, engine: activeEngine }
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err)
        await disposeSessions()
      }
    }
    return { ok: false, engine: 'none', error: `PaddleOCR 載入失敗：${lastErr}` }
  } catch (err) {
    return {
      ok: false,
      engine: 'none',
      error: `無法初始化 onnxruntime-node：${err instanceof Error ? err.message : String(err)}`
    }
  }
}

function align32(n: number): number {
  return Math.max(32, Math.ceil(n / 32) * 32)
}

/** 偵測文字框（DBNet 二值化連通域 + 擴張 + 同行合併） */
async function detectBoxes(rgba: Uint8Array, w: number, h: number): Promise<RawBox[]> {
  if (!detSession || !ort) return []

  // 限制偵測輸入最長邊 ≤ 768，確保字幕區偵測僅需 ~10-20ms
  const scale = Math.min(1, 768 / Math.max(w, h))
  const rW = Math.max(32, Math.round(w * scale))
  const rH = Math.max(32, Math.round(h * scale))
  const pW = align32(rW)
  const pH = align32(rH)
  const plane = pW * pH
  const input = new Float32Array(3 * plane)

  // ImageNet mean/std (RGB)
  const meanR = 0.485
  const meanG = 0.456
  const meanB = 0.406
  const invStdR = 1 / 0.229
  const invStdG = 1 / 0.224
  const invStdB = 1 / 0.225

  for (let y = 0; y < rH; y++) {
    const sy = Math.min(h - 1, Math.floor((y * h) / rH))
    const srcRow = sy * w
    const dstRow = y * pW
    for (let x = 0; x < rW; x++) {
      const sx = Math.min(w - 1, Math.floor((x * w) / rW))
      const o = (srcRow + sx) * 4
      const d = dstRow + x
      // PaddleOCR det 預設 BGR 通道順序
      input[d] = (rgba[o + 2] / 255 - meanB) * invStdB
      input[plane + d] = (rgba[o + 1] / 255 - meanG) * invStdG
      input[2 * plane + d] = (rgba[o] / 255 - meanR) * invStdR
    }
  }

  const inName = detSession.inputNames[0]
  const outName = detSession.outputNames[0]
  const outputs = await detSession.run({
    [inName]: new ort.Tensor('float32', input, [1, 3, pH, pW])
  })
  const prob = outputs[outName]?.data
  if (!(prob instanceof Float32Array)) return []

  // 在 2x 下採樣格點跑 BFS 找連通域，速度極快且抗雜訊
  const step = 2
  const gW = Math.ceil(rW / step)
  const gH = Math.ceil(rH / step)
  const visited = new Uint8Array(gW * gH)
  const queue = new Int32Array(gW * gH)
  const rawBoxes: RawBox[] = []
  const thresh = 0.3

  for (let gy = 0; gy < gH; gy++) {
    for (let gx = 0; gx < gW; gx++) {
      const gIdx = gy * gW + gx
      if (visited[gIdx]) continue
      const py = Math.min(rH - 1, gy * step)
      const px = Math.min(rW - 1, gx * step)
      if (prob[py * pW + px] < thresh) continue

      let head = 0
      let tail = 0
      queue[tail++] = gIdx
      visited[gIdx] = 1
      let minX = gx
      let maxX = gx
      let minY = gy
      let maxY = gy
      let count = 0

      while (head < tail) {
        const cur = queue[head++]
        const cx = cur % gW
        const cy = (cur - cx) / gW
        count++
        if (cx < minX) minX = cx
        if (cx > maxX) maxX = cx
        if (cy < minY) minY = cy
        if (cy > maxY) maxY = cy

        const neighbors = [
          [cx - 1, cy],
          [cx + 1, cy],
          [cx, cy - 1],
          [cx, cy + 1]
        ]
        for (const [nx, ny] of neighbors) {
          if (nx < 0 || nx >= gW || ny < 0 || ny >= gH) continue
          const nIdx = ny * gW + nx
          if (visited[nIdx]) continue
          const npy = Math.min(rH - 1, ny * step)
          const npx = Math.min(rW - 1, nx * step)
          if (prob[npy * pW + npx] >= thresh) {
            visited[nIdx] = 1
            queue[tail++] = nIdx
          }
        }
      }

      if (count < 4) continue
      const bx1 = (minX * step) / scale
      const by1 = (minY * step) / scale
      const bx2 = ((maxX + 1) * step) / scale
      const by2 = ((maxY + 1) * step) / scale
      const bw = bx2 - bx1
      const bh = by2 - by1
      if (bw < 8 || bh < 8) continue

      // DBNet unclip 擴張，確保字體上下筆畫與左右邊緣完整包覆
      const padY = Math.max(3, bh * 0.28)
      const padX = Math.max(4, bh * 0.32)
      rawBoxes.push({
        x1: Math.max(0, Math.floor(bx1 - padX)),
        y1: Math.max(0, Math.floor(by1 - padY)),
        x2: Math.min(w, Math.ceil(bx2 + padX)),
        y2: Math.min(h, Math.ceil(by2 + padY))
      })
    }
  }

  // 合併同一水平行的相鄰文字框（字幕常因空格或標點被切成多段）
  rawBoxes.sort((a, b) => a.y1 - b.y1 || a.x1 - b.x1)
  const merged: RawBox[] = []
  for (const box of rawBoxes) {
    let didMerge = false
    for (const m of merged) {
      const mH = m.y2 - m.y1
      const bH = box.y2 - box.y1
      const overlapY = Math.min(m.y2, box.y2) - Math.max(m.y1, box.y1)
      const minH = Math.min(mH, bH)
      const gapX = Math.max(0, Math.max(box.x1 - m.x2, m.x1 - box.x2))
      if (overlapY >= minH * 0.45 && gapX <= Math.max(mH, bH) * 2.4) {
        m.x1 = Math.min(m.x1, box.x1)
        m.y1 = Math.min(m.y1, box.y1)
        m.x2 = Math.max(m.x2, box.x2)
        m.y2 = Math.max(m.y2, box.y2)
        didMerge = true
        break
      }
    }
    if (!didMerge) merged.push({ ...box })
  }

  merged.sort((a, b) => a.y1 - b.y1)
  return merged.slice(0, 6)
}

/** 辨識單一文字框內的文字（高度固定縮放至 48） */
async function recognizeBox(
  rgba: Uint8Array,
  imgW: number,
  imgH: number,
  box: RawBox
): Promise<{ text: string; score: number }> {
  if (!recSession || !ort) return { text: '', score: 0 }
  const bw = Math.max(1, box.x2 - box.x1)
  const bh = Math.max(1, box.y2 - box.y1)
  const recH = 48
  const recW = Math.min(640, Math.max(32, Math.round((bw * recH) / bh)))
  const plane = recW * recH
  const input = new Float32Array(3 * plane)

  for (let y = 0; y < recH; y++) {
    const sy = Math.min(imgH - 1, box.y1 + Math.floor((y * bh) / recH))
    const srcRow = sy * imgW
    const dstRow = y * recW
    for (let x = 0; x < recW; x++) {
      const sx = Math.min(imgW - 1, box.x1 + Math.floor((x * bw) / recW))
      const o = (srcRow + sx) * 4
      const d = dstRow + x
      // PaddleOCR rec 預設 BGR，正規化至 [-1, 1]
      input[d] = (rgba[o + 2] / 255 - 0.5) * 2
      input[plane + d] = (rgba[o + 1] / 255 - 0.5) * 2
      input[2 * plane + d] = (rgba[o] / 255 - 0.5) * 2
    }
  }

  const inName = recSession.inputNames[0]
  const outName = recSession.outputNames[0]
  const outputs = await recSession.run({
    [inName]: new ort.Tensor('float32', input, [1, 3, recH, recW])
  })
  const out = outputs[outName]
  if (!out || !(out.data instanceof Float32Array) || out.dims.length < 3) {
    return { text: '', score: 0 }
  }

  const seqLen = out.dims[1]
  const vocabSize = out.dims[2]
  const data = out.data

  let text = ''
  let prevIdx = 0
  let scoreSum = 0
  let charCount = 0

  for (let t = 0; t < seqLen; t++) {
    const base = t * vocabSize
    let maxIdx = 0
    let maxVal = data[base]
    for (let c = 1; c < vocabSize; c++) {
      const v = data[base + c]
      if (v > maxVal) {
        maxVal = v
        maxIdx = c
      }
    }
    if (maxIdx > 0 && maxIdx !== prevIdx && maxIdx < dictKeys.length) {
      text += dictKeys[maxIdx]
      scoreSum += maxVal
      charCount++
    }
    prevIdx = maxIdx
  }

  const avgScore = charCount > 0 ? Math.min(1, Math.max(0, scoreSum / charCount)) : 0
  return { text: text.trim(), score: avgScore }
}

/** 取樣文字框外圍背景亮度，判斷是否位於純黑邊 */
function isBoxOnBlackBar(rgba: Uint8Array, imgW: number, imgH: number, box: RawBox): boolean {
  let sum = 0
  let count = 0
  const sampleYs = [
    Math.max(0, box.y1 - 3),
    Math.min(imgH - 1, box.y2 + 2)
  ]
  const stepX = Math.max(2, Math.floor((box.x2 - box.x1) / 16))
  for (const y of sampleYs) {
    const row = y * imgW
    for (let x = box.x1; x < box.x2; x += stepX) {
      const o = (row + Math.min(imgW - 1, Math.max(0, x))) * 4
      sum += (rgba[o] * 54 + rgba[o + 1] * 183 + rgba[o + 2] * 19) >> 8
      count++
    }
  }
  return count > 0 ? sum / count < 36 : false
}

async function runInfer(msg: WorkerInferMsg): Promise<{
  seq: number
  ok: boolean
  engine: 'paddle_dml' | 'paddle_cpu' | 'none'
  lines: OcrLineBox[]
  ms: number
  error?: string
}> {
  const t0 = performance.now()
  if (!detSession || !recSession) {
    return {
      seq: msg.seq,
      ok: false,
      engine: activeEngine,
      lines: [],
      ms: 0,
      error: 'PaddleOCR 尚未載入'
    }
  }

  try {
    const boxes = await detectBoxes(msg.rgba, msg.width, msg.height)
    const lines: OcrLineBox[] = []
    for (const box of boxes) {
      const { text, score } = await recognizeBox(msg.rgba, msg.width, msg.height, box)
      if (!text || score < 0.45) continue
      lines.push({
        text,
        rawText: text,
        score,
        x: box.x1 / msg.width,
        y: box.y1 / msg.height,
        w: (box.x2 - box.x1) / msg.width,
        h: (box.y2 - box.y1) / msg.height,
        hasCjk: CJK_RE.test(text),
        onBlackBar: isBoxOnBlackBar(msg.rgba, msg.width, msg.height, box)
      })
    }
    return {
      seq: msg.seq,
      ok: true,
      engine: activeEngine,
      lines,
      ms: Math.round((performance.now() - t0) * 10) / 10
    }
  } catch (err) {
    return {
      seq: msg.seq,
      ok: false,
      engine: activeEngine,
      lines: [],
      ms: Math.round((performance.now() - t0) * 10) / 10,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

async function drainQueue(): Promise<void> {
  if (busy) return
  busy = true
  try {
    while (pendingInfer) {
      const cur = pendingInfer
      pendingInfer = null
      const result = await runInfer(cur)
      reply({ type: 'infer-result', id: cur.id, result })
    }
  } finally {
    busy = false
  }
}

parentPort?.on('message', (ev) => {
  const msg = ev.data as WorkerInMsg
  if (!msg || typeof msg !== 'object') return

  if (msg.type === 'load') {
    void loadModels(msg.detPath, msg.recPath, msg.keysPath).then((res) => {
      reply({ type: 'load-result', id: msg.id, ...res })
    })
    return
  }

  if (msg.type === 'dispose') {
    pendingInfer = null
    void disposeSessions().then(() => {
      reply({ type: 'dispose-result', id: msg.id, ok: true })
    })
    return
  }

  if (msg.type === 'infer') {
    if (pendingInfer) {
      const dropped = pendingInfer
      reply({
        type: 'infer-result',
        id: dropped.id,
        result: {
          seq: dropped.seq,
          ok: false,
          engine: activeEngine,
          lines: [],
          ms: 0,
          error: 'dropped'
        }
      })
    }
    pendingInfer = msg
    void drainQueue()
  }
})
