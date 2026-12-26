/**
 * 播放器雙軌字幕引擎（即時 OCR 硬字幕轉繁重繪 ＋ 外掛 .srt/.ass/.vtt 字幕）。
 *
 * 功能：
 *   1. 即時 OCR 模式：以畫面變動偵測觸發主程序 PaddleOCR v4（或 Windows 原生 OCR），
 *      依每行座標與黑邊偵測套用「智慧遮罩」（黑邊純黑無痕／畫面內柔邊毛玻璃）並以台灣繁體重繪。
 *   2. 雙語模式：預設「僅重繪中文」保留原畫面下方英文；可一鍵切換為「中英雙行重繪」。
 *   3. 外掛字幕：支援選檔與直接拖曳 .srt / .ass / .vtt 進播放器，自動簡轉繁、±0.5s 時間軸偏移與底部遮罩。
 */

import type { OcrLineBox, SubBilingualMode, SubOcrEnginePref, SubZhMode } from '@shared/types'

export interface SubtitleState {
  ocrEnabled: boolean
  engine: SubOcrEnginePref
  zhMode: SubZhMode
  bilingualMode: SubBilingualMode
  /** 掃描區上緣（影片高度百分比 50..92，預設 78 = 底部 22%） */
  roiTopPct: number
  /** 掃描區下緣（影片高度百分比 80..100，預設 99） */
  roiBottomPct: number
  /** 重繪字體大小（px，14..42） */
  fontSize: number
  /** 畫面內智慧遮罩透明度（35..100%） */
  maskOpacity: number
  /** 外掛字幕底部遮罩高度（0..30%，用來蓋住原本硬字幕） */
  extMaskHeightPct: number
  /** 外掛字幕時間軸偏移（秒） */
  extOffsetSec: number
  /** 常駐遮蔽整個掃描區（防止換句瞬間閃現原簡體／英文字幕） */
  persistentMask: boolean
  /** 調整掃描區時顯示虛線參考框 */
  showRoiGuide: boolean
  /** 目前載入的外掛字幕檔名（空字串表示無外掛字幕） */
  extFileName: string
  /** 實際運作中的 OCR 引擎 */
  activeEngine: 'paddle_dml' | 'paddle_cpu' | 'winocr' | 'none'
}

export const DEFAULT_SUBTITLE_STATE: SubtitleState = {
  ocrEnabled: false,
  engine: 'paddle',
  zhMode: 'twp',
  bilingualMode: 'zh_only',
  roiTopPct: 78,
  roiBottomPct: 99,
  fontSize: 36,
  maskOpacity: 85,
  extMaskHeightPct: 16,
  extOffsetSec: 0,
  persistentMask: true,
  showRoiGuide: false,
  extFileName: '',
  activeEngine: 'none'
}

const STORAGE_KEY = 'tvbox:subtitle-state-v1'

export function loadSubtitleState(): SubtitleState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { ...DEFAULT_SUBTITLE_STATE }
    const p = JSON.parse(raw) as Partial<SubtitleState>
    const clamp = (v: unknown, lo: number, hi: number, def: number): number =>
      typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : def
    return {
      // 自動記憶使用者最後的即時 OCR 字幕開關狀態（全新安裝預設為關閉）
      ocrEnabled: Boolean(p.ocrEnabled),
      engine: p.engine === 'winocr' ? 'winocr' : 'paddle',
      zhMode: p.zhMode === 'tw' || p.zhMode === 'raw' ? p.zhMode : 'twp',
      bilingualMode:
        p.bilingualMode === 'bilingual' || p.bilingualMode === 'zh_hide_en'
          ? p.bilingualMode
          : 'zh_only',
      roiTopPct: clamp(p.roiTopPct, 50, 92, 78),
      roiBottomPct: clamp(p.roiBottomPct, 80, 100, 99),
      fontSize: clamp(p.fontSize, 14, 80, 36),
      maskOpacity: clamp(p.maskOpacity, 35, 100, 85),
      extMaskHeightPct: clamp(p.extMaskHeightPct, 0, 30, 16),
      extOffsetSec: 0,
      persistentMask: p.persistentMask !== false,
      showRoiGuide: false,
      extFileName: '',
      activeEngine: 'none'
    }
  } catch {
    return { ...DEFAULT_SUBTITLE_STATE }
  }
}

function saveSubtitlePrefs(st: SubtitleState): void {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        ocrEnabled: st.ocrEnabled,
        engine: st.engine,
        zhMode: st.zhMode,
        bilingualMode: st.bilingualMode,
        roiTopPct: st.roiTopPct,
        roiBottomPct: st.roiBottomPct,
        fontSize: st.fontSize,
        maskOpacity: st.maskOpacity,
        extMaskHeightPct: st.extMaskHeightPct,
        persistentMask: st.persistentMask
      })
    )
  } catch {
    /* 忽略 */
  }
}

/* ---------- 外掛字幕解析器（SRT / VTT / ASS） ---------- */

interface SubCue {
  start: number
  end: number
  rawText: string
  text: string
}

function parseTimeSec(raw: string): number {
  const s = raw.trim().replace(',', '.')
  const parts = s.split(':')
  if (parts.length === 3) {
    return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2])
  }
  if (parts.length === 2) {
    return Number(parts[0]) * 60 + Number(parts[1])
  }
  return Number(s) || 0
}

function cleanSubText(raw: string): string {
  return raw
    .replace(/\{[^}]*\}/g, '') // 移除 ASS 樣式標籤
    .replace(/\\N|\\n/g, '\n')
    .replace(/<[^>]+>/g, '') // 移除簡易 HTML 標籤
    .trim()
}

function parseSubtitleContent(content: string): SubCue[] {
  const cues: SubCue[] = []
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')

  // ASS / SSA 格式偵測
  if (/^Dialogue:/m.test(normalized)) {
    for (const line of normalized.split('\n')) {
      if (!line.startsWith('Dialogue:')) continue
      const body = line.slice('Dialogue:'.length)
      const cols = body.split(',')
      if (cols.length < 10) continue
      const start = parseTimeSec(cols[1])
      const end = parseTimeSec(cols[2])
      const text = cleanSubText(cols.slice(9).join(','))
      if (text && end > start) cues.push({ start, end, rawText: text, text })
    }
    cues.sort((a, b) => a.start - b.start)
    return cues
  }

  // SRT / WebVTT 格式
  const blocks = normalized.split(/\n{2,}/)
  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
    const timeIdx = lines.findIndex((l) => l.includes('-->'))
    if (timeIdx < 0) continue
    const m = lines[timeIdx].match(/([\d:.,]+)\s*-->\s*([\d:.,]+)/)
    if (!m) continue
    const start = parseTimeSec(m[1])
    const end = parseTimeSec(m[2])
    const text = cleanSubText(lines.slice(timeIdx + 1).join('\n'))
    if (text && end > start) cues.push({ start, end, rawText: text, text })
  }
  cues.sort((a, b) => a.start - b.start)
  return cues
}

/* ---------- 字幕控制器 ---------- */

export interface SubtitleController {
  getState(): SubtitleState
  update(patch: Partial<SubtitleState>): void
  loadExternalFile(name: string, content: string): Promise<void>
  pickExternalFile(): Promise<void>
  clearExternalFile(): void
  reset(): void
  destroy(): void
}

interface AttachSubtitleOptions {
  video: HTMLVideoElement
  playerEl: HTMLElement
  onStateChange?: (state: SubtitleState) => void
  onNotice?: (msg: string) => void
}

export function attachSubtitleEngine(opts: AttachSubtitleOptions): SubtitleController {
  const { video, playerEl } = opts
  const parent = video.parentElement
  let state = loadSubtitleState()
  let destroyed = false

  // 建立對齊影片實際顯示區域的字幕覆蓋層（z-index: 22，高於 WebGL 畫布 12，低於面板 60）
  const overlay = document.createElement('div')
  overlay.style.position = 'absolute'
  overlay.style.pointerEvents = 'none'
  overlay.style.zIndex = '22'
  overlay.style.overflow = 'hidden'
  overlay.style.left = '0'
  overlay.style.top = '0'
  overlay.style.width = '100%'
  overlay.style.height = '100%'
  if (parent) parent.appendChild(overlay)

  // 掃描區虛線導引框（僅在調整範圍時短暫顯示）
  const roiGuide = document.createElement('div')
  roiGuide.style.position = 'absolute'
  roiGuide.style.left = '4%'
  roiGuide.style.width = '92%'
  roiGuide.style.border = '1.5px dashed rgba(96, 165, 250, 0.85)'
  roiGuide.style.background = 'rgba(59, 130, 246, 0.08)'
  roiGuide.style.borderRadius = '6px'
  roiGuide.style.display = 'none'
  overlay.appendChild(roiGuide)

  // OCR 重繪行容器
  const ocrLayer = document.createElement('div')
  ocrLayer.style.position = 'absolute'
  ocrLayer.style.inset = '0'
  overlay.appendChild(ocrLayer)

  // 外掛字幕底部遮罩 ＋ 文字容器
  const extMask = document.createElement('div')
  extMask.style.position = 'absolute'
  extMask.style.left = '0'
  extMask.style.right = '0'
  extMask.style.bottom = '0'
  extMask.style.display = 'none'
  extMask.style.pointerEvents = 'none'
  overlay.appendChild(extMask)

  const extTextBox = document.createElement('div')
  extTextBox.style.position = 'absolute'
  extTextBox.style.left = '4%'
  extTextBox.style.right = '4%'
  extTextBox.style.bottom = '4%'
  extTextBox.style.textAlign = 'center'
  extTextBox.style.fontFamily = '"Microsoft JhengHei", "Noto Sans TC", sans-serif'
  extTextBox.style.fontWeight = '700'
  extTextBox.style.color = '#ffffff'
  extTextBox.style.textShadow =
    '0 1px 4px rgba(0,0,0,0.95), 0 0 2px rgba(0,0,0,0.95), 1px 1px 0 rgba(0,0,0,0.85)'
  extTextBox.style.lineHeight = '1.35'
  extTextBox.style.whiteSpace = 'pre-wrap'
  extTextBox.style.display = 'none'
  overlay.appendChild(extTextBox)

  // 離屏取樣畫布
  const sampleCanvas = document.createElement('canvas')
  const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true })
  let prevSampleLuma: Uint8Array | null = null
  let ocrTimer: number | null = null
  let ocrSeq = 0
  let ocrInFlight = false
  let lastLines: OcrLineBox[] = []
  let extCues: SubCue[] = []
  let corsFailed = false

  function syncOverlayBox(): void {
    if (!parent) return
    const pRect = parent.getBoundingClientRect()
    const vRect = video.getBoundingClientRect()
    const w = Math.max(1, Math.round(vRect.width))
    const h = Math.max(1, Math.round(vRect.height))
    const vw = video.videoWidth
    const vh = video.videoHeight
    if (!vw || !vh) {
      Object.assign(overlay.style, {
        left: `${Math.round(vRect.left - pRect.left)}px`,
        top: `${Math.round(vRect.top - pRect.top)}px`,
        width: `${w}px`,
        height: `${h}px`
      })
      return
    }
    const videoRatio = vw / vh
    const boxRatio = w / h
    let renderW = w
    let renderH = h
    if (videoRatio > boxRatio) renderH = w / videoRatio
    else renderW = h * videoRatio
    const offsetX = Math.round((w - renderW) / 2)
    const offsetY = Math.round((h - renderH) / 2)
    Object.assign(overlay.style, {
      left: `${Math.round(vRect.left - pRect.left) + offsetX}px`,
      top: `${Math.round(vRect.top - pRect.top) + offsetY}px`,
      width: `${Math.max(1, Math.round(renderW))}px`,
      height: `${Math.max(1, Math.round(renderH))}px`
    })
  }

  function renderRoiGuide(): void {
    if (!state.showRoiGuide || !state.ocrEnabled || extCues.length > 0) {
      roiGuide.style.display = 'none'
      return
    }
    roiGuide.style.display = 'block'
    roiGuide.style.top = `${state.roiTopPct}%`
    roiGuide.style.height = `${Math.max(5, state.roiBottomPct - state.roiTopPct)}%`
  }

  function renderOcrLines(lines: OcrLineBox[]): void {
    ocrLayer.innerHTML = ''
    if (!state.ocrEnabled || extCues.length > 0) return

    const roiTop = state.roiTopPct
    const roiH = Math.max(5, state.roiBottomPct - state.roiTopPct)

    // 「純中文（遮英文）」或開啟「常駐遮蔽掃描區」：
    // 即使目前無台詞或正處於換句 OCR 推論的 ~80ms 空窗期，仍維持底部純黑／遮罩覆蓋，徹底杜絕原簡體／英文閃現！
    if (state.bilingualMode === 'zh_hide_en' && state.persistentMask) {
      const zhLines = lines.filter((l) => l.hasCjk)
      const bar = document.createElement('div')
      bar.style.position = 'absolute'
      bar.style.left = '0'
      bar.style.right = '0'
      bar.style.top = `${roiTop}%`
      bar.style.bottom = '0'
      if (state.maskOpacity >= 95) {
        bar.style.background = '#000000'
      } else {
        const alpha = (state.maskOpacity / 100).toFixed(2)
        bar.style.background = `rgba(0, 0, 0, ${alpha})`
        bar.style.backdropFilter = 'blur(8px)'
      }
      bar.style.display = 'flex'
      bar.style.flexDirection = 'column'
      bar.style.alignItems = 'center'
      bar.style.justifyContent = 'center'
      bar.style.padding = '4px 4%'
      bar.style.textAlign = 'center'
      bar.style.fontFamily = '"Microsoft JhengHei", "Noto Sans TC", sans-serif'
      bar.style.fontWeight = '700'
      bar.style.fontSize = `${state.fontSize}px`
      bar.style.lineHeight = '1.22'
      bar.style.color = '#ffffff'
      bar.style.textShadow = '0 1px 4px rgba(0,0,0,0.95)'
      bar.style.whiteSpace = 'pre-wrap'
      bar.textContent = zhLines.map((l) => l.text).join('\n')
      ocrLayer.appendChild(bar)
      return
    }

    if (lines.length === 0) return

    // 「純中文（遮英文）」但關閉常駐遮罩時：僅在有偵測到字幕時覆蓋黑邊
    if (state.bilingualMode === 'zh_hide_en') {
      const zhLines = lines.filter((l) => l.hasCjk)
      const anyBlackBar = lines.some((l) => l.onBlackBar) || state.maskOpacity >= 95

      if (anyBlackBar) {
        const minTop = Math.min(...lines.map((l) => roiTop + l.y * roiH))
        const barTop = Math.max(0, minTop - 1.8)
        const bar = document.createElement('div')
        bar.style.position = 'absolute'
        bar.style.left = '0'
        bar.style.right = '0'
        bar.style.top = `${barTop}%`
        bar.style.bottom = '0'
        bar.style.background = '#000000'
        bar.style.display = 'flex'
        bar.style.flexDirection = 'column'
        bar.style.alignItems = 'center'
        bar.style.justifyContent = 'center'
        bar.style.padding = '4px 4%'
        bar.style.textAlign = 'center'
        bar.style.fontFamily = '"Microsoft JhengHei", "Noto Sans TC", sans-serif'
        bar.style.fontWeight = '700'
        bar.style.fontSize = `${state.fontSize}px`
        bar.style.lineHeight = '1.22'
        bar.style.color = '#ffffff'
        bar.style.textShadow = '0 1px 4px rgba(0,0,0,0.95)'
        bar.style.whiteSpace = 'pre-wrap'
        bar.textContent = zhLines.map((l) => l.text).join('\n')
        ocrLayer.appendChild(bar)
        return
      }
    }

    for (const line of lines) {
      // 「僅重繪中文（留原英文）」：跳過英文行，保留原畫面下方英文
      if (state.bilingualMode === 'zh_only' && !line.hasCjk) continue

      const hideTextOnly = state.bilingualMode === 'zh_hide_en' && !line.hasCjk
      const box = document.createElement('div')
      const topPct = roiTop + line.y * roiH
      const heightPct = Math.max(3.2, line.h * roiH)
      const isEnLine = !line.hasCjk

      box.style.position = 'absolute'
      box.style.left = '50%'
      box.style.transform = 'translateX(-50%)'
      // 加大上下與左右遮罩餘裕，確保完全蓋住原硬字幕的上下筆畫與外框陰影
      box.style.top = `${Math.max(0, topPct - 1.6)}%`
      box.style.minHeight = `${heightPct + 3.4}%`
      box.style.minWidth = `${Math.min(98, Math.max(32, line.w * 100 + 14))}%`
      box.style.maxWidth = '98%'
      box.style.padding = '5px 20px'
      box.style.display = 'flex'
      box.style.alignItems = 'center'
      box.style.justifyContent = 'center'
      box.style.textAlign = 'center'
      box.style.fontFamily = '"Microsoft JhengHei", "Noto Sans TC", sans-serif'
      box.style.fontWeight = isEnLine ? '600' : '700'
      box.style.fontSize = `${Math.round(isEnLine ? state.fontSize * 0.72 : state.fontSize)}px`
      box.style.lineHeight = '1.2'
      box.style.color = isEnLine ? 'rgba(241, 245, 249, 0.94)' : '#ffffff'
      box.style.textShadow = '0 1px 4px rgba(0,0,0,0.95), 0 0 2px rgba(0,0,0,0.95)'

      // 智慧遮罩：黑邊上或遮罩深度 ≥ 95% 時純黑無痕覆蓋；影片畫面內使用柔邊半透明毛玻璃
      if (line.onBlackBar || state.maskOpacity >= 95) {
        box.style.background = '#000000'
        box.style.borderRadius = '4px'
      } else {
        const alpha = (state.maskOpacity / 100).toFixed(2)
        box.style.background = `rgba(0, 0, 0, ${alpha})`
        box.style.backdropFilter = 'blur(8px)'
        box.style.borderRadius = '8px'
        box.style.boxShadow = '0 2px 12px rgba(0, 0, 0, 0.45)'
      }

      box.textContent = hideTextOnly ? '' : line.text
      ocrLayer.appendChild(box)
    }
  }

  function renderExternalSub(): void {
    if (extCues.length === 0) {
      extMask.style.display = 'none'
      extTextBox.style.display = 'none'
      return
    }
    const t = video.currentTime + state.extOffsetSec
    let hit: SubCue | null = null
    for (let i = 0; i < extCues.length; i++) {
      const c = extCues[i]
      if (t >= c.start && t <= c.end) {
        hit = c
        break
      }
      if (c.start > t) break
    }

    if (state.extMaskHeightPct > 0) {
      extMask.style.display = 'block'
      extMask.style.height = `${state.extMaskHeightPct}%`
      const alpha = (state.maskOpacity / 100).toFixed(2)
      extMask.style.background = `linear-gradient(to top, rgba(0,0,0,${Math.min(1, Number(alpha) + 0.16).toFixed(2)}) 70%, rgba(0,0,0,0) 100%)`
      extMask.style.backdropFilter = 'blur(4px)'
    } else {
      extMask.style.display = 'none'
    }

    if (hit) {
      extTextBox.style.display = 'block'
      extTextBox.style.fontSize = `${state.fontSize}px`
      extTextBox.textContent = hit.text
    } else {
      extTextBox.style.display = 'none'
    }
  }

  /** 高靈敏度偵測掃描區是否有像素變動（連 1–2 字短台詞也能可靠觸發，靜止時零耗能） */
  function hasRoiChanged(rgba: Uint8Array, w: number, h: number): boolean {
    const total = w * h
    const step = Math.max(1, Math.floor(total / 900))
    const count = Math.ceil(total / step)
    const cur = new Uint8Array(count)
    let idx = 0
    for (let p = 0; p < total && idx < count; p += step, idx++) {
      const o = p * 4
      cur[idx] = (rgba[o] * 54 + rgba[o + 1] * 183 + rgba[o + 2] * 19) >> 8
    }
    if (!prevSampleLuma || prevSampleLuma.length !== cur.length) {
      prevSampleLuma = cur
      return true
    }
    let diff = 0
    let hotPixels = 0
    for (let i = 0; i < idx; i++) {
      const d = Math.abs(cur[i] - prevSampleLuma[i])
      diff += d
      if (d >= 22) hotPixels++
    }
    const mad = diff / Math.max(1, idx)
    const hotRatio = hotPixels / Math.max(1, idx)
    if (mad >= 0.9 || hotRatio >= 0.003) {
      prevSampleLuma = cur
      return true
    }
    return false
  }

  function tickOcr(force = false): void {
    if (destroyed || !state.ocrEnabled || extCues.length > 0 || corsFailed) return
    if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return
    if (!force && (video.paused || video.ended || ocrInFlight)) return
    if (!sampleCtx || !window.api?.subtitle) return

    const vw = video.videoWidth
    const vh = video.videoHeight
    const sy = Math.floor((state.roiTopPct / 100) * vh)
    const sh = Math.max(24, Math.floor(((state.roiBottomPct - state.roiTopPct) / 100) * vh))
    const dstW = Math.min(768, vw)
    const dstH = Math.max(24, Math.round((sh * dstW) / vw))

    if (sampleCanvas.width !== dstW || sampleCanvas.height !== dstH) {
      sampleCanvas.width = dstW
      sampleCanvas.height = dstH
      prevSampleLuma = null
    }

    let imgData: ImageData
    try {
      sampleCtx.drawImage(video, 0, sy, vw, sh, 0, 0, dstW, dstH)
      imgData = sampleCtx.getImageData(0, 0, dstW, dstH)
    } catch {
      corsFailed = true
      opts.onNotice?.('此線路受跨網域限制，無法執行即時 OCR 字幕辨識')
      return
    }

    const rgba = new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength)
    if (!force && !hasRoiChanged(rgba, dstW, dstH)) return

    const seq = ++ocrSeq
    ocrInFlight = true
    void window.api.subtitle
      .recognize({
        seq,
        width: dstW,
        height: dstH,
        rgba,
        zhMode: state.zhMode,
        engine: state.engine
      })
      .then((res) => {
        ocrInFlight = false
        if (destroyed || seq !== ocrSeq) return
        if (!res.ok) return
        if (res.engine !== state.activeEngine) {
          state = { ...state, activeEngine: res.engine }
          opts.onStateChange?.({ ...state })
        }
        lastLines = res.lines
        renderOcrLines(lastLines)
      })
      .catch(() => {
        ocrInFlight = false
      })
  }

  function syncLoop(): void {
    if (ocrTimer !== null) {
      window.clearInterval(ocrTimer)
      ocrTimer = null
    }
    if (state.ocrEnabled && extCues.length === 0 && !destroyed) {
      // 先立即畫出常駐遮罩（若啟用），避免開啟瞬間或等待首幀時閃出原字幕
      renderOcrLines(lastLines)
      ocrTimer = window.setInterval(() => tickOcr(false), 80)
      tickOcr(true)
    } else {
      lastLines = []
      prevSampleLuma = null
      ocrLayer.innerHTML = ''
    }
  }

  async function convertAllExternalCues(): Promise<void> {
    if (extCues.length === 0) return
    if (state.zhMode === 'raw' || !window.api?.subtitle) {
      extCues = extCues.map((c) => ({ ...c, text: c.rawText }))
      renderExternalSub()
      return
    }
    // 批次合併轉換，一次 IPC 完成整部片簡轉繁
    const sep = '\u0001'
    const joined = extCues.map((c) => c.rawText).join(sep)
    const converted = await window.api.subtitle.convertText(joined, state.zhMode)
    const parts = converted.split(sep)
    if (parts.length === extCues.length) {
      extCues = extCues.map((c, i) => ({ ...c, text: parts[i] }))
    }
    renderExternalSub()
  }

  async function loadExternalFile(name: string, content: string): Promise<void> {
    const parsed = parseSubtitleContent(content)
    if (parsed.length === 0) {
      opts.onNotice?.(`無法解析字幕檔「${name}」，請確認為標準 .srt / .ass / .vtt 格式`)
      return
    }
    extCues = parsed
    state = { ...state, extFileName: name }
    await convertAllExternalCues()
    syncLoop()
    renderRoiGuide()
    opts.onStateChange?.({ ...state })
    opts.onNotice?.(`已載入外掛字幕：${name}（共 ${parsed.length} 句）`)
  }

  async function pickExternalFile(): Promise<void> {
    const picked = await window.api?.subtitle.pickFile()
    if (!picked) return
    await loadExternalFile(picked.name, picked.content)
  }

  function clearExternalFile(): void {
    extCues = []
    state = { ...state, extFileName: '', extOffsetSec: 0 }
    renderExternalSub()
    syncLoop()
    renderRoiGuide()
    opts.onStateChange?.({ ...state })
  }

  function update(patch: Partial<SubtitleState>): void {
    if (destroyed) return
    const prevZh = state.zhMode
    const prevRoi = `${state.roiTopPct}-${state.roiBottomPct}`
    state = { ...state, ...patch }
    if (state.roiBottomPct <= state.roiTopPct + 4) {
      state.roiBottomPct = Math.min(100, state.roiTopPct + 5)
    }
    saveSubtitlePrefs(state)
    renderRoiGuide()

    if (extCues.length > 0) {
      if (patch.zhMode !== undefined && patch.zhMode !== prevZh) {
        void convertAllExternalCues()
      } else {
        renderExternalSub()
      }
    } else {
      if (
        patch.ocrEnabled !== undefined ||
        patch.engine !== undefined ||
        patch.zhMode !== undefined ||
        `${state.roiTopPct}-${state.roiBottomPct}` !== prevRoi
      ) {
        prevSampleLuma = null
        syncLoop()
      } else {
        renderOcrLines(lastLines)
      }
    }
    opts.onStateChange?.({ ...state })
  }

  function reset(): void {
    extCues = []
    lastLines = []
    prevSampleLuma = null
    state = { ...DEFAULT_SUBTITLE_STATE }
    saveSubtitlePrefs(state)
    renderExternalSub()
    renderRoiGuide()
    syncLoop()
    opts.onStateChange?.({ ...state })
  }

  // 支援直接拖曳 .srt / .ass / .vtt 進播放器
  const onDragOver = (e: DragEvent): void => {
    if (e.dataTransfer?.types.includes('Files')) {
      e.preventDefault()
    }
  }
  const onDrop = (e: DragEvent): void => {
    const file = e.dataTransfer?.files?.[0]
    if (!file) return
    if (!/\.(srt|ass|ssa|vtt)$/i.test(file.name)) return
    e.preventDefault()
    e.stopPropagation()
    void file.text().then((text) => loadExternalFile(file.name, text))
  }

  const onTimeUpdate = (): void => {
    if (extCues.length > 0) renderExternalSub()
  }
  const onSeeked = (): void => {
    prevSampleLuma = null
    if (extCues.length > 0) renderExternalSub()
    else if (state.ocrEnabled) tickOcr(true)
  }
  const onResize = (): void => syncOverlayBox()

  const ro = new ResizeObserver(onResize)
  if (parent) ro.observe(parent)
  ro.observe(video)
  video.addEventListener('timeupdate', onTimeUpdate)
  video.addEventListener('seeked', onSeeked)
  video.addEventListener('loadeddata', onSeeked)
  playerEl.addEventListener('dragover', onDragOver)
  playerEl.addEventListener('drop', onDrop)

  syncOverlayBox()
  renderRoiGuide()
  if (state.ocrEnabled) {
    if (video.readyState >= 2) syncLoop()
    else {
      video.addEventListener(
        'canplay',
        () => {
          if (state.ocrEnabled && !destroyed) syncLoop()
        },
        { once: true }
      )
    }
  }

  return {
    getState: () => ({ ...state }),
    update,
    loadExternalFile,
    pickExternalFile,
    clearExternalFile,
    reset,
    destroy: () => {
      destroyed = true
      if (ocrTimer !== null) window.clearInterval(ocrTimer)
      ro.disconnect()
      video.removeEventListener('timeupdate', onTimeUpdate)
      video.removeEventListener('seeked', onSeeked)
      video.removeEventListener('loadeddata', onSeeked)
      playerEl.removeEventListener('dragover', onDragOver)
      playerEl.removeEventListener('drop', onDrop)
      overlay.remove()
    }
  }
}
