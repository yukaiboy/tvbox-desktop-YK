/**
 * 播放器內嵌畫質增強浮動控制面板（原生 DOM，支援 ArtPlayer 全螢幕直接顯示）。
 *
 * 功能：
 *   - 頂部 Veyra 風格三大獨立開關：影片降噪 / 抗鋸齒 (SMAA) / 超解析度 (CNN / RTX VSR)
 *   - 兩個分頁：「預設」（場景預設檔）與「自訂」（各 Pass 參數微調）
 *   - A/B 分屏對比開關（左原圖｜右增強）與一鍵重設
 */

import {
  UPSCALE_PRESETS,
  isRtxPassthrough,
  type ScalerAlgorithm,
  type UpscaleParams,
  type UpscaleState,
  type UpscalerController
} from '@/utils/upscaler'

export interface UpscalerPanelHandle {
  toggle(): void
  open(): void
  close(): void
  isOpen(): boolean
  sync(state: UpscaleState): void
  destroy(): void
}

const STYLE_ID = 'tvbox-upscale-panel-style'

function ensureStyles(): void {
  if (document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = `
.tvbox-up-panel {
  position: absolute;
  right: 12px;
  bottom: 52px;
  width: 300px;
  max-height: calc(100% - 76px);
  overflow-y: auto;
  z-index: 60;
  border-radius: 12px;
  background: rgba(15, 23, 42, 0.9);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  border: 1px solid rgba(255, 255, 255, 0.14);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.48);
  color: #f8fafc;
  font-size: 12px;
  line-height: 1.4;
  padding: 12px;
  display: none;
  flex-direction: column;
  gap: 10px;
  user-select: none;
}
.tvbox-up-panel.open {
  display: flex;
}
.tvbox-up-panel::-webkit-scrollbar {
  width: 5px;
}
.tvbox-up-panel::-webkit-scrollbar-thumb {
  background: rgba(255, 255, 255, 0.22);
  border-radius: 999px;
}
.tvbox-up-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.tvbox-up-title {
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 0.02em;
}
.tvbox-up-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
.tvbox-up-chip-btn {
  padding: 3px 8px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  background: rgba(255, 255, 255, 0.06);
  color: #e2e8f0;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s, color 0.15s;
}
.tvbox-up-chip-btn:hover {
  background: rgba(255, 255, 255, 0.14);
}
.tvbox-up-chip-btn.active {
  background: rgba(59, 130, 246, 0.35);
  border-color: #60a5fa;
  color: #fff;
}
.tvbox-up-chip-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.tvbox-up-quick {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.tvbox-up-qcard {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  padding: 8px 10px;
  border-radius: 10px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: rgba(255, 255, 255, 0.05);
  text-align: left;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s;
}
.tvbox-up-qcard:hover {
  background: rgba(255, 255, 255, 0.09);
}
.tvbox-up-qcard.active {
  border-color: rgba(96, 165, 250, 0.55);
  background: rgba(37, 99, 235, 0.18);
}
.tvbox-up-qmeta {
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.tvbox-up-qtitle {
  font-size: 12.5px;
  font-weight: 700;
  color: #f8fafc;
}
.tvbox-up-qsub {
  font-size: 11px;
  color: #94a3b8;
}
.tvbox-up-switch {
  position: relative;
  width: 34px;
  height: 19px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.2);
  flex-shrink: 0;
  transition: background 0.18s;
}
.tvbox-up-switch::after {
  content: '';
  position: absolute;
  top: 2px;
  left: 2px;
  width: 15px;
  height: 15px;
  border-radius: 999px;
  background: #fff;
  transition: transform 0.18s;
}
.tvbox-up-qcard.active .tvbox-up-switch {
  background: linear-gradient(90deg, #f59e0b, #ec4899);
}
.tvbox-up-qcard.active .tvbox-up-switch::after {
  transform: translateX(15px);
}
.tvbox-up-rtx-note {
  padding: 7px 9px;
  border-radius: 8px;
  background: rgba(34, 197, 94, 0.14);
  border: 1px solid rgba(34, 197, 94, 0.35);
  color: #bbf7d0;
  font-size: 11px;
  line-height: 1.45;
  display: none;
}
.tvbox-up-tabs {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
  padding: 3px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.06);
}
.tvbox-up-tab {
  border: none;
  background: transparent;
  color: #cbd5e1;
  font-size: 12px;
  font-weight: 600;
  padding: 5px 0;
  border-radius: 6px;
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}
.tvbox-up-tab.active {
  background: rgba(255, 255, 255, 0.16);
  color: #fff;
}
.tvbox-up-presets {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.tvbox-up-preset {
  display: flex;
  flex-direction: column;
  gap: 2px;
  text-align: left;
  width: 100%;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.1);
  background: rgba(255, 255, 255, 0.04);
  color: #f8fafc;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s;
}
.tvbox-up-preset:hover {
  background: rgba(255, 255, 255, 0.1);
}
.tvbox-up-preset.active {
  background: rgba(37, 99, 235, 0.32);
  border-color: #60a5fa;
}
.tvbox-up-preset-name {
  font-size: 12.5px;
  font-weight: 700;
}
.tvbox-up-preset-desc {
  font-size: 11px;
  color: #cbd5e1;
  line-height: 1.35;
}
.tvbox-up-custom {
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.tvbox-up-sec-label {
  font-size: 11px;
  font-weight: 600;
  color: #94a3b8;
  margin-bottom: 3px;
}
.tvbox-up-scalers {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 5px;
}
.tvbox-up-scaler-btn {
  padding: 5px 4px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.05);
  color: #cbd5e1;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}
.tvbox-up-scaler-btn.active {
  background: rgba(37, 99, 235, 0.38);
  border-color: #60a5fa;
  color: #fff;
}
.tvbox-up-row {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.tvbox-up-row-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11.5px;
}
.tvbox-up-val {
  color: #93c5fd;
  font-variant-numeric: tabular-nums;
  font-weight: 600;
}
.tvbox-up-range {
  width: 100%;
  height: 4px;
  accent-color: #3b82f6;
  cursor: pointer;
}
.tvbox-up-toggles {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
  padding-top: 2px;
}
.tvbox-up-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid rgba(255, 255, 255, 0.1);
  font-size: 11px;
  cursor: pointer;
}
.tvbox-up-toggle input {
  accent-color: #3b82f6;
  margin: 0;
  cursor: pointer;
}
.tvbox-up-group {
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.1);
  background: rgba(255, 255, 255, 0.03);
  padding: 6px 8px;
}
.tvbox-up-group > summary {
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11.5px;
  font-weight: 700;
  color: #cbd5e1;
  cursor: pointer;
  padding: 2px 0;
}
.tvbox-up-group > summary::-webkit-details-marker {
  display: none;
}
.tvbox-up-group > summary::after {
  content: '▸';
  font-size: 11px;
  color: #94a3b8;
  transition: transform 0.15s;
}
.tvbox-up-group[open] > summary::after {
  transform: rotate(90deg);
}
.tvbox-up-group-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 8px;
}
`
  document.head.appendChild(style)
}

type SliderGroup = 'sr' | 'restore' | 'detail' | 'color'

interface SliderDef {
  group: SliderGroup
  key: keyof Pick<
    UpscaleParams,
    | 'denoise'
    | 'deband'
    | 'dering'
    | 'sharpness'
    | 'texture'
    | 'clarity'
    | 'dehaze'
    | 'hdrEnhance'
    | 'vibrance'
    | 'contrast'
    | 'exposure'
    | 'gamma'
    | 'temperature'
    | 'tint'
    | 'grain'
  >
  label: string
  min: number
  max: number
  step?: number
  format?: (v: number) => string
}

const fmtSigned = (v: number): string => (v > 0 ? `+${v}` : `${v}`)

const SLIDERS: SliderDef[] = [
  { group: 'sr', key: 'sharpness', label: 'RCAS 自適應銳化', min: 0, max: 100 },
  { group: 'restore', key: 'denoise', label: '雙邊降噪（空間去雜訊）', min: 0, max: 100 },
  { group: 'restore', key: 'deband', label: 'Deband 去色帶斷層（暗部／天空）', min: 0, max: 100 },
  { group: 'restore', key: 'dering', label: '去振鈴／蚊式雜訊（字幕與邊緣）', min: 0, max: 100 },
  { group: 'detail', key: 'texture', label: '紋理 Texture（微細節）', min: 0, max: 100 },
  { group: 'detail', key: 'clarity', label: '清晰度 Clarity（局部對比）', min: 0, max: 100 },
  { group: 'detail', key: 'dehaze', label: '去朦朧 Dehaze（通透度）', min: 0, max: 100 },
  { group: 'detail', key: 'hdrEnhance', label: '類 HDR 光影增強（暗部＋高光）', min: 0, max: 100 },
  { group: 'detail', key: 'grain', label: '電影微顆粒 Film Grain', min: 0, max: 30, format: (v) => `${v}%` },
  { group: 'color', key: 'vibrance', label: '自然飽和度 Vibrance', min: -50, max: 50, format: fmtSigned },
  { group: 'color', key: 'contrast', label: '對比度 Contrast', min: -50, max: 50, format: fmtSigned },
  { group: 'color', key: 'exposure', label: '曝光補償 Exposure', min: -50, max: 50, format: fmtSigned },
  { group: 'color', key: 'gamma', label: '伽瑪曲線 Gamma（中間調）', min: -50, max: 50, format: fmtSigned },
  { group: 'color', key: 'temperature', label: '色溫白平衡（冷藍 ↔ 暖黃）', min: -50, max: 50, format: fmtSigned },
  { group: 'color', key: 'tint', label: '色調校正 Tint（綠 ↔ 洋紅）', min: -50, max: 50, format: fmtSigned }
]

const SCALERS: Array<{ id: ScalerAlgorithm; label: string }> = [
  { id: 'none', label: '關閉' },
  { id: 'artcnn_c4f16', label: 'ArtCNN C4F16 (標準)' },
  { id: 'artcnn_c4f32', label: 'ArtCNN C4F32 (極致)' },
  { id: 'anime4k_artcnn', label: 'A4K+ArtCNN (雙階段)' },
  { id: 'fsrcnnx', label: 'FSRCNNX (真人 CNN)' },
  { id: 'anime4k_cnn', label: 'Anime4K (單階段)' },
  { id: 'rtx_vsr', label: 'RTX VSR (硬體直通)' }
]

export function createUpscalerPanel(
  container: HTMLElement,
  getController: () => UpscalerController | null,
  initialState: UpscaleState,
  onBeforeOpen?: () => void,
  onAfterClose?: () => void
): UpscalerPanelHandle {
  ensureStyles()

  let panelOpen = false
  let activeTab: 'presets' | 'custom' = initialState.presetId === 'custom' ? 'custom' : 'presets'
  let currentState: UpscaleState = {
    ...initialState,
    params: { ...initialState.params },
    interp: { ...initialState.interp }
  }
  let lastScaler: Exclude<ScalerAlgorithm, 'none'> =
    initialState.params.scaler !== 'none' ? initialState.params.scaler : 'artcnn_c4f16'
  let lastDenoise = initialState.params.denoise > 0 ? initialState.params.denoise : 24

  const panel = document.createElement('div')
  panel.className = 'tvbox-up-panel'
  panel.addEventListener('click', (e) => e.stopPropagation())
  panel.addEventListener('dblclick', (e) => e.stopPropagation())
  panel.addEventListener('pointerdown', (e) => e.stopPropagation())

  // 標頭
  const head = document.createElement('div')
  head.className = 'tvbox-up-head'
  const title = document.createElement('div')
  title.className = 'tvbox-up-title'
  title.textContent = '畫質增強'
  const actions = document.createElement('div')
  actions.className = 'tvbox-up-actions'

  const abBtn = document.createElement('button')
  abBtn.type = 'button'
  abBtn.className = 'tvbox-up-chip-btn'
  abBtn.textContent = 'A/B 對比'
  abBtn.addEventListener('click', () => {
    const ctrl = getController()
    if (!ctrl) return
    ctrl.setAbCompare(!currentState.abCompare)
  })

  const resetBtn = document.createElement('button')
  resetBtn.type = 'button'
  resetBtn.className = 'tvbox-up-chip-btn'
  resetBtn.textContent = '重設'
  resetBtn.addEventListener('click', () => {
    getController()?.resetUpscale()
  })

  actions.appendChild(abBtn)
  actions.appendChild(resetBtn)
  head.appendChild(title)
  head.appendChild(actions)
  panel.appendChild(head)

  // 三大獨立快速開關（影片降噪 / 抗鋸齒 SMAA / 超解析度 CNN）
  const quickWrap = document.createElement('div')
  quickWrap.className = 'tvbox-up-quick'

  const makeQuickCard = (
    name: string,
    onToggle: () => void
  ): { card: HTMLButtonElement; sub: HTMLDivElement } => {
    const card = document.createElement('button')
    card.type = 'button'
    card.className = 'tvbox-up-qcard'
    const meta = document.createElement('div')
    meta.className = 'tvbox-up-qmeta'
    const titleEl = document.createElement('div')
    titleEl.className = 'tvbox-up-qtitle'
    titleEl.textContent = name
    const sub = document.createElement('div')
    sub.className = 'tvbox-up-qsub'
    meta.appendChild(titleEl)
    meta.appendChild(sub)
    const sw = document.createElement('div')
    sw.className = 'tvbox-up-switch'
    card.appendChild(meta)
    card.appendChild(sw)
    card.addEventListener('click', onToggle)
    return { card, sub }
  }

  const qDenoise = makeQuickCard('影片降噪', () => {
    const ctrl = getController()
    if (!ctrl) return
    const isOn = currentState.params.denoise > 0 || currentState.params.temporalDenoise
    if (isOn) {
      if (currentState.params.denoise > 0) lastDenoise = currentState.params.denoise
      ctrl.updateParams({ denoise: 0, temporalDenoise: false })
    } else {
      const nextPatch: Partial<UpscaleParams> = {
        denoise: lastDenoise || 24,
        temporalDenoise: true
      }
      if (isRtxPassthrough(currentState.params)) nextPatch.scaler = 'none'
      ctrl.updateParams(nextPatch)
    }
  })

  const qAa = makeQuickCard('抗鋸齒', () => {
    const ctrl = getController()
    if (!ctrl) return
    const nextPatch: Partial<UpscaleParams> = { smaa: !currentState.params.smaa }
    if (!currentState.params.smaa && isRtxPassthrough(currentState.params)) {
      nextPatch.scaler = 'none'
    }
    ctrl.updateParams(nextPatch)
  })

  const qSr = makeQuickCard('超解析度', () => {
    const ctrl = getController()
    if (!ctrl) return
    if (currentState.params.scaler !== 'none') {
      lastScaler = currentState.params.scaler
      ctrl.updateParams({ scaler: 'none' })
    } else {
      const nextScaler = lastScaler === 'rtx_vsr' ? 'artcnn_c4f16' : lastScaler
      ctrl.updateParams({
        scaler: nextScaler,
        antiRinging: true,
        chromaUpscale: true,
        sharpness: currentState.params.sharpness > 0 ? currentState.params.sharpness : 32
      })
    }
  })

  quickWrap.appendChild(qDenoise.card)
  quickWrap.appendChild(qAa.card)
  quickWrap.appendChild(qSr.card)
  panel.appendChild(quickWrap)

  // RTX VSR 硬體直通提示框
  const rtxNote = document.createElement('div')
  rtxNote.className = 'tvbox-up-rtx-note'
  rtxNote.textContent =
    '此模式與「關閉」底層相同（關閉 WebGL 畫布），故與上方內建降噪／抗鋸齒／動態補幀互斥。需在 NVIDIA App 開啟 RTX 視訊增強，並全螢幕或放大超過原解析度播放才會進入「使用中」。'
  panel.appendChild(rtxNote)

  // 分頁切換（預設 / 自訂）
  const tabs = document.createElement('div')
  tabs.className = 'tvbox-up-tabs'
  const tabPresets = document.createElement('button')
  tabPresets.type = 'button'
  tabPresets.className = 'tvbox-up-tab'
  tabPresets.textContent = '預設'
  const tabCustom = document.createElement('button')
  tabCustom.type = 'button'
  tabCustom.className = 'tvbox-up-tab'
  tabCustom.textContent = '自訂'
  tabs.appendChild(tabPresets)
  tabs.appendChild(tabCustom)
  panel.appendChild(tabs)

  // 預設分頁內容
  const presetsWrap = document.createElement('div')
  presetsWrap.className = 'tvbox-up-presets'
  const presetBtns = new Map<string, HTMLButtonElement>()
  for (const preset of UPSCALE_PRESETS) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'tvbox-up-preset'
    const name = document.createElement('div')
    name.className = 'tvbox-up-preset-name'
    name.textContent = preset.label
    const desc = document.createElement('div')
    desc.className = 'tvbox-up-preset-desc'
    desc.textContent = preset.description
    btn.appendChild(name)
    btn.appendChild(desc)
    btn.addEventListener('click', () => {
      getController()?.setPreset(preset.id)
    })
    presetBtns.set(preset.id, btn)
    presetsWrap.appendChild(btn)
  }
  panel.appendChild(presetsWrap)

  // 自訂分頁內容（分組折疊設計：超解析度與銳化 / 片源修復 / 細節與光影 / 色彩校準與輸出）
  const customWrap = document.createElement('div')
  customWrap.className = 'tvbox-up-custom'

  const makeGroup = (titleText: string, defaultOpen: boolean): HTMLDivElement => {
    const details = document.createElement('details')
    details.className = 'tvbox-up-group'
    details.open = defaultOpen
    const summary = document.createElement('summary')
    summary.textContent = titleText
    const body = document.createElement('div')
    body.className = 'tvbox-up-group-body'
    details.appendChild(summary)
    details.appendChild(body)
    customWrap.appendChild(details)
    return body
  }

  const grpSr = makeGroup('超解析度與銳化', true)
  const grpRestore = makeGroup('片源修復（降噪／去色帶／去振鈴）', false)
  const grpDetail = makeGroup('細節與光影（HDR／顆粒）', false)
  const grpColor = makeGroup('色彩校準與輸出（黑位／色溫／SMAA）', false)

  const groupBodies: Record<SliderGroup, HTMLDivElement> = {
    sr: grpSr,
    restore: grpRestore,
    detail: grpDetail,
    color: grpColor
  }

  const scalerSec = document.createElement('div')
  const scalerLabel = document.createElement('div')
  scalerLabel.className = 'tvbox-up-sec-label'
  scalerLabel.textContent = '超解析度引擎'
  const scalerRow = document.createElement('div')
  scalerRow.className = 'tvbox-up-scalers'
  const scalerBtns = new Map<ScalerAlgorithm, HTMLButtonElement>()
  for (const sc of SCALERS) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'tvbox-up-scaler-btn'
    btn.textContent = sc.label
    btn.addEventListener('click', () => {
      getController()?.updateParams({ scaler: sc.id })
    })
    scalerBtns.set(sc.id, btn)
    scalerRow.appendChild(btn)
  }
  scalerSec.appendChild(scalerLabel)
  scalerSec.appendChild(scalerRow)
  grpSr.appendChild(scalerSec)

  const sliderInputs = new Map<SliderDef['key'], HTMLInputElement>()
  const sliderValEls = new Map<SliderDef['key'], HTMLSpanElement>()
  for (const def of SLIDERS) {
    const row = document.createElement('div')
    row.className = 'tvbox-up-row'
    const top = document.createElement('div')
    top.className = 'tvbox-up-row-top'
    const lbl = document.createElement('span')
    lbl.textContent = def.label
    const val = document.createElement('span')
    val.className = 'tvbox-up-val'
    top.appendChild(lbl)
    top.appendChild(val)

    const input = document.createElement('input')
    input.type = 'range'
    input.className = 'tvbox-up-range'
    input.min = String(def.min)
    input.max = String(def.max)
    input.step = String(def.step ?? 1)
    input.addEventListener('input', () => {
      const num = Number(input.value)
      val.textContent = def.format ? def.format(num) : String(num)
      const patch: Partial<UpscaleParams> = { [def.key]: num }
      if (isRtxPassthrough(currentState.params)) patch.scaler = 'none'
      getController()?.updateParams(patch)
    })

    row.appendChild(top)
    row.appendChild(input)
    groupBodies[def.group].appendChild(row)
    sliderInputs.set(def.key, input)
    sliderValEls.set(def.key, val)
  }

  const makeToggle = (
    text: string,
    key:
      | 'temporalDenoise'
      | 'antiRinging'
      | 'chromaUpscale'
      | 'expandRange'
      | 'smaa'
      | 'oklabProtect'
      | 'dither'
  ): { wrap: HTMLLabelElement; input: HTMLInputElement } => {
    const wrap = document.createElement('label')
    wrap.className = 'tvbox-up-toggle'
    const input = document.createElement('input')
    input.type = 'checkbox'
    input.addEventListener('change', () => {
      const patch: Partial<UpscaleParams> = { [key]: input.checked }
      if (input.checked && isRtxPassthrough(currentState.params)) patch.scaler = 'none'
      getController()?.updateParams(patch)
    })
    const span = document.createElement('span')
    span.textContent = text
    wrap.appendChild(input)
    wrap.appendChild(span)
    return { wrap, input }
  }

  const srToggles = document.createElement('div')
  srToggles.className = 'tvbox-up-toggles'
  const antiRingingToggle = makeToggle('抗振鈴縮放', 'antiRinging')
  const chromaToggle = makeToggle('色度邊緣重建', 'chromaUpscale')
  srToggles.appendChild(antiRingingToggle.wrap)
  srToggles.appendChild(chromaToggle.wrap)
  grpSr.appendChild(srToggles)

  const restoreToggles = document.createElement('div')
  restoreToggles.className = 'tvbox-up-toggles'
  const temporalToggle = makeToggle('時域防閃爍', 'temporalDenoise')
  restoreToggles.appendChild(temporalToggle.wrap)
  grpRestore.appendChild(restoreToggles)

  const colorToggles = document.createElement('div')
  colorToggles.className = 'tvbox-up-toggles'
  const expandRangeToggle = makeToggle('黑位擴展 (16-235)', 'expandRange')
  const oklabToggle = makeToggle('Oklab 保護', 'oklabProtect')
  const smaaToggle = makeToggle('3-Pass SMAA', 'smaa')
  const ditherToggle = makeToggle('TPDF 抑色帶', 'dither')
  colorToggles.appendChild(expandRangeToggle.wrap)
  colorToggles.appendChild(oklabToggle.wrap)
  colorToggles.appendChild(smaaToggle.wrap)
  colorToggles.appendChild(ditherToggle.wrap)
  grpColor.appendChild(colorToggles)

  panel.appendChild(customWrap)
  container.appendChild(panel)

  function renderTabs(): void {
    tabPresets.classList.toggle('active', activeTab === 'presets')
    tabCustom.classList.toggle('active', activeTab === 'custom')
    presetsWrap.style.display = activeTab === 'presets' ? 'flex' : 'none'
    customWrap.style.display = activeTab === 'custom' ? 'flex' : 'none'
  }

  tabPresets.addEventListener('click', () => {
    activeTab = 'presets'
    renderTabs()
  })
  tabCustom.addEventListener('click', () => {
    activeTab = 'custom'
    renderTabs()
  })

  function sync(next: UpscaleState): void {
    currentState = {
      ...next,
      params: { ...next.params },
      interp: { ...next.interp }
    }
    if (currentState.params.denoise > 0) lastDenoise = currentState.params.denoise
    if (currentState.params.scaler !== 'none') lastScaler = currentState.params.scaler

    const rtxMode = isRtxPassthrough(currentState.params)
    rtxNote.style.display = rtxMode ? 'block' : 'none'

    const denoiseOn = !rtxMode && (currentState.params.denoise > 0 || currentState.params.temporalDenoise)
    qDenoise.card.classList.toggle('active', denoiseOn)
    qDenoise.sub.textContent = denoiseOn
      ? `已開啟 · ${currentState.params.temporalDenoise ? '空間＋時域' : '雙邊降噪'} ${currentState.params.denoise}%`
      : '已關閉'

    const aaOn = !rtxMode && currentState.params.smaa
    qAa.card.classList.toggle('active', aaOn)
    qAa.sub.textContent = aaOn ? '已開啟 · 3-Pass SMAA' : '已關閉'

    const srOn = currentState.params.scaler !== 'none'
    const srName =
      currentState.params.scaler === 'artcnn_c4f16'
        ? 'ArtCNN C4F16'
        : currentState.params.scaler === 'artcnn_c4f32'
          ? 'ArtCNN C4F32 極致'
          : currentState.params.scaler === 'anime4k_artcnn'
            ? 'A4K+ArtCNN 雙階段'
            : currentState.params.scaler === 'fsrcnnx'
              ? 'FSRCNNX x2 CNN'
              : currentState.params.scaler === 'anime4k_cnn'
                ? 'Anime4K CNN'
                : 'RTX VSR 硬體直通'
    qSr.card.classList.toggle('active', srOn)
    qSr.sub.textContent = srOn ? `已開啟 · ${srName}` : '已關閉'

    abBtn.disabled = rtxMode
    abBtn.classList.toggle('active', !rtxMode && currentState.abCompare)

    for (const [id, btn] of presetBtns.entries()) {
      btn.classList.toggle('active', currentState.presetId === id)
    }

    for (const [id, btn] of scalerBtns.entries()) {
      btn.classList.toggle('active', currentState.params.scaler === id)
    }
    for (const def of SLIDERS) {
      const v = currentState.params[def.key]
      const input = sliderInputs.get(def.key)
      const valEl = sliderValEls.get(def.key)
      if (input && document.activeElement !== input) input.value = String(v)
      if (valEl) valEl.textContent = def.format ? def.format(v) : String(v)
    }
    temporalToggle.input.checked = currentState.params.temporalDenoise
    antiRingingToggle.input.checked = currentState.params.antiRinging
    chromaToggle.input.checked = currentState.params.chromaUpscale
    expandRangeToggle.input.checked = currentState.params.expandRange
    smaaToggle.input.checked = currentState.params.smaa
    oklabToggle.input.checked = currentState.params.oklabProtect
    ditherToggle.input.checked = currentState.params.dither
    renderTabs()
  }

  function close(): void {
    const wasOpen = panelOpen
    panelOpen = false
    panel.classList.remove('open')
    if (document.activeElement instanceof HTMLElement && panel.contains(document.activeElement)) {
      document.activeElement.blur()
    }
    if (wasOpen) onAfterClose?.()
  }
  function open(): void {
    onBeforeOpen?.()
    panelOpen = true
    panel.classList.add('open')
  }
  function toggle(): void {
    if (panelOpen) close()
    else open()
  }

  const onDocClick = (e: MouseEvent): void => {
    if (!panelOpen) return
    const target = e.target as HTMLElement | null
    if (target && (panel.contains(target) || target.closest('[data-tvbox-upscale-btn]'))) return
    close()
  }
  const onKeyDown = (e: KeyboardEvent): void => {
    if (panelOpen && e.key === 'Escape') close()
  }
  document.addEventListener('click', onDocClick)
  document.addEventListener('keydown', onKeyDown)

  sync(currentState)

  return {
    toggle,
    open,
    close,
    isOpen: () => panelOpen,
    sync,
    destroy: () => {
      document.removeEventListener('click', onDocClick)
      document.removeEventListener('keydown', onKeyDown)
      panel.remove()
    }
  }
}
