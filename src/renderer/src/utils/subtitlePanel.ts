/**
 * 播放器內嵌「字幕（即時 OCR 轉繁 ＋ 外掛字幕）」獨立浮動控制面板。
 */

import type { OcrModelStatus, SubBilingualMode, SubZhMode } from '@shared/types'
import type { SubtitleController, SubtitleState } from '@/utils/subtitleEngine'

export interface SubtitlePanelHandle {
  toggle(): void
  open(): void
  close(): void
  isOpen(): boolean
  sync(state: SubtitleState): void
  destroy(): void
}

const STYLE_ID = 'tvbox-sub-panel-style'

function ensureSubStyles(): void {
  if (document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = `
.tvbox-sub-panel {
  position: absolute;
  right: 12px;
  bottom: 52px;
  width: 306px;
  max-height: calc(100% - 76px);
  overflow-y: auto;
  z-index: 60;
  border-radius: 12px;
  background: rgba(15, 23, 42, 0.92);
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
.tvbox-sub-panel.open {
  display: flex;
}
.tvbox-sub-panel::-webkit-scrollbar {
  width: 5px;
}
.tvbox-sub-panel::-webkit-scrollbar-thumb {
  background: rgba(255, 255, 255, 0.22);
  border-radius: 999px;
}
.tvbox-sub-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.tvbox-sub-title {
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 0.02em;
}
.tvbox-sub-chip {
  padding: 3px 8px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  background: rgba(255, 255, 255, 0.06);
  color: #e2e8f0;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s;
}
.tvbox-sub-chip:hover {
  background: rgba(255, 255, 255, 0.14);
}
.tvbox-sub-chip.primary {
  background: rgba(129, 140, 248, 0.28);
  border-color: #818cf8;
  color: #fff;
}
.tvbox-sub-master {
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
.tvbox-sub-master:hover {
  background: rgba(255, 255, 255, 0.09);
}
.tvbox-sub-master.active {
  border-color: rgba(129, 140, 248, 0.6);
  background: rgba(99, 102, 241, 0.18);
}
.tvbox-sub-meta {
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.tvbox-sub-mtitle {
  font-size: 12.5px;
  font-weight: 700;
  color: #f8fafc;
}
.tvbox-sub-msub {
  font-size: 11px;
  color: #94a3b8;
}
.tvbox-sub-switch {
  position: relative;
  width: 34px;
  height: 19px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.2);
  flex-shrink: 0;
  transition: background 0.18s;
}
.tvbox-sub-switch::after {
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
.tvbox-sub-master.active .tvbox-sub-switch {
  background: linear-gradient(90deg, #6366f1, #818cf8);
}
.tvbox-sub-master.active .tvbox-sub-switch::after {
  transform: translateX(15px);
}
.tvbox-sub-sec-label {
  font-size: 11px;
  font-weight: 600;
  color: #94a3b8;
  margin-bottom: 4px;
}
.tvbox-sub-grid2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 5px;
}
.tvbox-sub-grid3 {
  display: grid;
  grid-template-columns: 1fr 1fr 1fr;
  gap: 5px;
}
.tvbox-sub-btn {
  padding: 5px 6px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.05);
  color: #cbd5e1;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}
.tvbox-sub-btn.active {
  background: rgba(99, 102, 241, 0.34);
  border-color: #818cf8;
  color: #fff;
}
.tvbox-sub-row {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.tvbox-sub-row-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11.5px;
}
.tvbox-sub-val {
  color: #a5b4fc;
  font-variant-numeric: tabular-nums;
  font-weight: 600;
}
.tvbox-sub-range {
  width: 100%;
  height: 4px;
  accent-color: #818cf8;
  cursor: pointer;
}
.tvbox-sub-box {
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid rgba(255, 255, 255, 0.12);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.tvbox-sub-box-title {
  font-size: 11.5px;
  font-weight: 700;
  color: #f8fafc;
}
.tvbox-sub-box-desc {
  font-size: 10.5px;
  color: #cbd5e1;
  line-height: 1.4;
  word-break: break-all;
}
.tvbox-sub-err {
  font-size: 10.5px;
  color: #fca5a5;
}
.tvbox-sub-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.tvbox-sub-progress {
  width: 100%;
  height: 5px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.14);
  overflow: hidden;
}
.tvbox-sub-progress-bar {
  height: 100%;
  width: 0%;
  background: linear-gradient(90deg, #6366f1, #818cf8);
  transition: width 0.15s ease;
}
.tvbox-sub-check {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: #cbd5e1;
  cursor: pointer;
}
.tvbox-sub-check input {
  accent-color: #818cf8;
  margin: 0;
  cursor: pointer;
}
`
  document.head.appendChild(style)
}

function formatMb(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 MB'
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function createSubtitlePanel(
  container: HTMLElement,
  getController: () => SubtitleController | null,
  initialState: SubtitleState,
  onBeforeOpen?: () => void,
  onAfterClose?: () => void
): SubtitlePanelHandle {
  ensureSubStyles()

  let panelOpen = false
  let currentState: SubtitleState = { ...initialState }
  let modelStatus: OcrModelStatus = {
    ready: false,
    downloading: false,
    progress: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    activeEngine: 'none',
    modelDir: ''
  }

  const panel = document.createElement('div')
  panel.className = 'tvbox-sub-panel'
  panel.addEventListener('click', (e) => e.stopPropagation())
  panel.addEventListener('dblclick', (e) => e.stopPropagation())
  panel.addEventListener('pointerdown', (e) => e.stopPropagation())

  // 標頭
  const head = document.createElement('div')
  head.className = 'tvbox-sub-head'
  const title = document.createElement('div')
  title.className = 'tvbox-sub-title'
  title.textContent = '字幕轉繁與外掛'
  const resetBtn = document.createElement('button')
  resetBtn.type = 'button'
  resetBtn.className = 'tvbox-sub-chip'
  resetBtn.textContent = '重設'
  resetBtn.addEventListener('click', () => getController()?.reset())
  head.appendChild(title)
  head.appendChild(resetBtn)
  panel.appendChild(head)

  // 即時 OCR 總開關
  const masterCard = document.createElement('button')
  masterCard.type = 'button'
  masterCard.className = 'tvbox-sub-master'
  const masterMeta = document.createElement('div')
  masterMeta.className = 'tvbox-sub-meta'
  const masterTitle = document.createElement('div')
  masterTitle.className = 'tvbox-sub-mtitle'
  masterTitle.textContent = '即時 OCR 硬字幕轉繁'
  const masterSub = document.createElement('div')
  masterSub.className = 'tvbox-sub-msub'
  masterMeta.appendChild(masterTitle)
  masterMeta.appendChild(masterSub)
  const masterSw = document.createElement('div')
  masterSw.className = 'tvbox-sub-switch'
  masterCard.appendChild(masterMeta)
  masterCard.appendChild(masterSw)
  masterCard.addEventListener('click', () => {
    getController()?.update({ ocrEnabled: !currentState.ocrEnabled })
  })
  panel.appendChild(masterCard)

  // 雙語重繪模式
  const biSec = document.createElement('div')
  const biLabel = document.createElement('div')
  biLabel.className = 'tvbox-sub-sec-label'
  biLabel.textContent = '雙語硬字幕處理'
  const biGrid = document.createElement('div')
  biGrid.className = 'tvbox-sub-grid3'
  const biBtns = new Map<SubBilingualMode, HTMLButtonElement>()
  for (const item of [
    { id: 'zh_only' as const, label: '留原英文' },
    { id: 'zh_hide_en' as const, label: '純中文(遮英文)' },
    { id: 'bilingual' as const, label: '中英重繪' }
  ]) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'tvbox-sub-btn'
    btn.textContent = item.label
    btn.addEventListener('click', () => getController()?.update({ bilingualMode: item.id }))
    biBtns.set(item.id, btn)
    biGrid.appendChild(btn)
  }
  biSec.appendChild(biLabel)
  biSec.appendChild(biGrid)
  panel.appendChild(biSec)

  // 簡轉繁模式
  const zhSec = document.createElement('div')
  const zhLabel = document.createElement('div')
  zhLabel.className = 'tvbox-sub-sec-label'
  zhLabel.textContent = '簡轉繁詞彙風格'
  const zhGrid = document.createElement('div')
  zhGrid.className = 'tvbox-sub-grid3'
  const zhBtns = new Map<SubZhMode, HTMLButtonElement>()
  for (const item of [
    { id: 'twp' as const, label: '台灣用語' },
    { id: 'tw' as const, label: '僅換繁體字' },
    { id: 'raw' as const, label: '不轉換' }
  ]) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'tvbox-sub-btn'
    btn.textContent = item.label
    btn.addEventListener('click', () => getController()?.update({ zhMode: item.id }))
    zhBtns.set(item.id, btn)
    zhGrid.appendChild(btn)
  }
  zhSec.appendChild(zhLabel)
  zhSec.appendChild(zhGrid)
  panel.appendChild(zhSec)

  // 字體大小、遮罩透明度與掃描區滑桿
  const makeSlider = (
    label: string,
    min: number,
    max: number,
    format: (v: number) => string,
    onChange: (v: number) => void
  ): { row: HTMLDivElement; input: HTMLInputElement; val: HTMLSpanElement } => {
    const row = document.createElement('div')
    row.className = 'tvbox-sub-row'
    const top = document.createElement('div')
    top.className = 'tvbox-sub-row-top'
    const lbl = document.createElement('span')
    lbl.textContent = label
    const val = document.createElement('span')
    val.className = 'tvbox-sub-val'
    top.appendChild(lbl)
    top.appendChild(val)
    const input = document.createElement('input')
    input.type = 'range'
    input.className = 'tvbox-sub-range'
    input.min = String(min)
    input.max = String(max)
    input.addEventListener('input', () => {
      const n = Number(input.value)
      val.textContent = format(n)
      onChange(n)
    })
    row.appendChild(top)
    row.appendChild(input)
    return { row, input, val }
  }

  const fontSlider = makeSlider('重繪字體大小', 14, 80, (v) => `${v}px`, (v) =>
    getController()?.update({ fontSize: v })
  )
  const maskSlider = makeSlider('畫面內遮罩深度', 35, 100, (v) => `${v}%`, (v) =>
    getController()?.update({ maskOpacity: v })
  )
  const roiSlider = makeSlider('OCR 掃描區上緣（底部高度）', 50, 92, (v) => `底 ${100 - v}%`, (v) =>
    getController()?.update({ roiTopPct: v })
  )

  const persistCheckWrap = document.createElement('label')
  persistCheckWrap.className = 'tvbox-sub-check'
  const persistCheck = document.createElement('input')
  persistCheck.type = 'checkbox'
  persistCheck.addEventListener('change', () =>
    getController()?.update({ persistentMask: persistCheck.checked })
  )
  const persistSpan = document.createElement('span')
  persistSpan.textContent = '常駐遮蔽掃描區（防換句閃現原字）'
  persistCheckWrap.appendChild(persistCheck)
  persistCheckWrap.appendChild(persistSpan)

  const guideCheckWrap = document.createElement('label')
  guideCheckWrap.className = 'tvbox-sub-check'
  const guideCheck = document.createElement('input')
  guideCheck.type = 'checkbox'
  guideCheck.addEventListener('change', () =>
    getController()?.update({ showRoiGuide: guideCheck.checked })
  )
  const guideSpan = document.createElement('span')
  guideSpan.textContent = '顯示掃描區域參考虛線框'
  guideCheckWrap.appendChild(guideCheck)
  guideCheckWrap.appendChild(guideSpan)

  panel.appendChild(fontSlider.row)
  panel.appendChild(maskSlider.row)
  panel.appendChild(roiSlider.row)
  panel.appendChild(persistCheckWrap)
  panel.appendChild(guideCheckWrap)

  // 外掛字幕區塊
  const extBox = document.createElement('div')
  extBox.className = 'tvbox-sub-box'
  const extTitle = document.createElement('div')
  extTitle.className = 'tvbox-sub-box-title'
  extTitle.textContent = '外掛字幕（.srt / .ass / .vtt）'
  const extDesc = document.createElement('div')
  extDesc.className = 'tvbox-sub-box-desc'
  const extActions = document.createElement('div')
  extActions.className = 'tvbox-sub-actions'

  const pickBtn = document.createElement('button')
  pickBtn.type = 'button'
  pickBtn.className = 'tvbox-sub-chip primary'
  pickBtn.textContent = '選擇字幕檔'
  pickBtn.addEventListener('click', () => void getController()?.pickExternalFile())

  const clearExtBtn = document.createElement('button')
  clearExtBtn.type = 'button'
  clearExtBtn.className = 'tvbox-sub-chip'
  clearExtBtn.textContent = '移除外掛'
  clearExtBtn.addEventListener('click', () => getController()?.clearExternalFile())

  const offsetMinusBtn = document.createElement('button')
  offsetMinusBtn.type = 'button'
  offsetMinusBtn.className = 'tvbox-sub-chip'
  offsetMinusBtn.textContent = '-0.5s'
  offsetMinusBtn.addEventListener('click', () =>
    getController()?.update({
      extOffsetSec: Math.round((currentState.extOffsetSec - 0.5) * 10) / 10
    })
  )

  const offsetVal = document.createElement('span')
  offsetVal.className = 'tvbox-sub-val'

  const offsetPlusBtn = document.createElement('button')
  offsetPlusBtn.type = 'button'
  offsetPlusBtn.className = 'tvbox-sub-chip'
  offsetPlusBtn.textContent = '+0.5s'
  offsetPlusBtn.addEventListener('click', () =>
    getController()?.update({
      extOffsetSec: Math.round((currentState.extOffsetSec + 0.5) * 10) / 10
    })
  )

  const extMaskSlider = makeSlider('外掛底部遮罩高度', 0, 30, (v) => (v === 0 ? '關閉' : `${v}%`), (v) =>
    getController()?.update({ extMaskHeightPct: v })
  )

  extActions.appendChild(pickBtn)
  extActions.appendChild(clearExtBtn)
  extActions.appendChild(offsetMinusBtn)
  extActions.appendChild(offsetVal)
  extActions.appendChild(offsetPlusBtn)
  extBox.appendChild(extTitle)
  extBox.appendChild(extDesc)
  extBox.appendChild(extActions)
  extBox.appendChild(extMaskSlider.row)
  panel.appendChild(extBox)

  // PaddleOCR v4 模型管理卡片
  const modelBox = document.createElement('div')
  modelBox.className = 'tvbox-sub-box'
  const modelTitle = document.createElement('div')
  modelTitle.className = 'tvbox-sub-box-title'
  const modelDesc = document.createElement('div')
  modelDesc.className = 'tvbox-sub-box-desc'
  const progressWrap = document.createElement('div')
  progressWrap.className = 'tvbox-sub-progress'
  const progressBar = document.createElement('div')
  progressBar.className = 'tvbox-sub-progress-bar'
  progressWrap.appendChild(progressBar)
  const modelErr = document.createElement('div')
  modelErr.className = 'tvbox-sub-err'
  const modelActions = document.createElement('div')
  modelActions.className = 'tvbox-sub-actions'

  const dlBtn = document.createElement('button')
  dlBtn.type = 'button'
  dlBtn.className = 'tvbox-sub-chip primary'
  dlBtn.textContent = '下載 PaddleOCR v4 (~15MB)'
  dlBtn.addEventListener('click', () => {
    void window.api?.subtitle.downloadModel().then((st) => handleModelStatus(st))
  })

  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.className = 'tvbox-sub-chip'
  cancelBtn.textContent = '取消下載'
  cancelBtn.addEventListener('click', () => {
    void window.api?.subtitle.cancelDownload().then((st) => handleModelStatus(st))
  })

  const importBtn = document.createElement('button')
  importBtn.type = 'button'
  importBtn.className = 'tvbox-sub-chip'
  importBtn.textContent = '手動匯入'
  importBtn.addEventListener('click', () => {
    void window.api?.subtitle.importModel().then((st) => handleModelStatus(st))
  })

  const removeBtn = document.createElement('button')
  removeBtn.type = 'button'
  removeBtn.className = 'tvbox-sub-chip'
  removeBtn.textContent = '刪除模型'
  removeBtn.addEventListener('click', () => {
    void window.api?.subtitle.removeModel().then((st) => handleModelStatus(st))
  })

  modelActions.appendChild(dlBtn)
  modelActions.appendChild(cancelBtn)
  modelActions.appendChild(importBtn)
  modelActions.appendChild(removeBtn)
  modelBox.appendChild(modelTitle)
  modelBox.appendChild(modelDesc)
  modelBox.appendChild(progressWrap)
  modelBox.appendChild(modelErr)
  modelBox.appendChild(modelActions)
  panel.appendChild(modelBox)

  container.appendChild(panel)

  function renderModelBox(): void {
    if (modelStatus.downloading) {
      modelTitle.textContent = `正在下載 PaddleOCR v4（${modelStatus.progress}%）`
      modelDesc.textContent = `已下載 ${formatMb(modelStatus.downloadedBytes)} / ${formatMb(modelStatus.totalBytes)}，下載期間仍可使用 Windows 原生 OCR`
      progressWrap.style.display = 'block'
      progressBar.style.width = `${modelStatus.progress}%`
      dlBtn.style.display = 'none'
      cancelBtn.style.display = 'inline-block'
      importBtn.style.display = 'none'
      removeBtn.style.display = 'none'
    } else if (modelStatus.ready) {
      const ep =
        modelStatus.activeEngine === 'paddle_dml'
          ? 'DirectML GPU'
          : modelStatus.activeEngine === 'paddle_cpu'
            ? 'CPU'
            : '已就緒'
      modelTitle.textContent = `PaddleOCR v4 引擎（${ep}）`
      modelDesc.textContent = '簡中＋英文高精度辨識，已自動作為優先引擎。'
      progressWrap.style.display = 'none'
      dlBtn.style.display = 'none'
      cancelBtn.style.display = 'none'
      importBtn.style.display = 'inline-block'
      removeBtn.style.display = 'inline-block'
    } else {
      modelTitle.textContent = 'OCR 引擎：目前使用 Windows 原生備援'
      modelDesc.textContent =
        '建議下載 PaddleOCR v4 ONNX（約 15 MB），可大幅提升簡體硬字幕與英文辨識準確率。'
      progressWrap.style.display = 'none'
      dlBtn.style.display = 'inline-block'
      cancelBtn.style.display = 'none'
      importBtn.style.display = 'inline-block'
      removeBtn.style.display = 'none'
    }
    if (modelStatus.error) {
      modelErr.style.display = 'block'
      modelErr.textContent = modelStatus.error
    } else {
      modelErr.style.display = 'none'
      modelErr.textContent = ''
    }
  }

  function handleModelStatus(next: OcrModelStatus): void {
    const wasReady = modelStatus.ready
    modelStatus = next
    renderModelBox()
    if (!wasReady && next.ready && currentState.ocrEnabled) {
      // 下載完成後自動刷新讓引擎切至 PaddleOCR v4
      getController()?.update({ engine: 'paddle' })
    }
  }

  const unsub = window.api?.subtitle.onModelProgress((st) => handleModelStatus(st))
  void window.api?.subtitle.modelStatus().then((st) => handleModelStatus(st))

  function sync(next: SubtitleState): void {
    currentState = { ...next }
    const hasExt = Boolean(currentState.extFileName)

    masterCard.classList.toggle('active', currentState.ocrEnabled && !hasExt)
    if (hasExt) {
      masterSub.textContent = '目前優先顯示外掛字幕'
    } else if (currentState.ocrEnabled) {
      const engName =
        currentState.activeEngine === 'paddle_dml'
          ? 'PaddleOCR GPU'
          : currentState.activeEngine === 'paddle_cpu'
            ? 'PaddleOCR CPU'
            : 'Windows 原生 OCR'
      masterSub.textContent = `已開啟 · ${engName}`
    } else {
      masterSub.textContent = '已關閉'
    }

    for (const [id, btn] of biBtns.entries()) {
      btn.classList.toggle('active', currentState.bilingualMode === id)
    }
    for (const [id, btn] of zhBtns.entries()) {
      btn.classList.toggle('active', currentState.zhMode === id)
    }

    if (document.activeElement !== fontSlider.input) {
      fontSlider.input.value = String(currentState.fontSize)
    }
    fontSlider.val.textContent = `${currentState.fontSize}px`

    if (document.activeElement !== maskSlider.input) {
      maskSlider.input.value = String(currentState.maskOpacity)
    }
    maskSlider.val.textContent = `${currentState.maskOpacity}%`

    if (document.activeElement !== roiSlider.input) {
      roiSlider.input.value = String(currentState.roiTopPct)
    }
    roiSlider.val.textContent = `底 ${100 - currentState.roiTopPct}%`
    persistCheck.checked = currentState.persistentMask
    guideCheck.checked = currentState.showRoiGuide

    if (hasExt) {
      extDesc.textContent = `已載入：${currentState.extFileName}`
      clearExtBtn.style.display = 'inline-block'
      offsetMinusBtn.style.display = 'inline-block'
      offsetVal.style.display = 'inline'
      offsetVal.textContent = `${currentState.extOffsetSec >= 0 ? '+' : ''}${currentState.extOffsetSec.toFixed(1)}s`
      offsetPlusBtn.style.display = 'inline-block'
      extMaskSlider.row.style.display = 'flex'
      if (document.activeElement !== extMaskSlider.input) {
        extMaskSlider.input.value = String(currentState.extMaskHeightPct)
      }
      extMaskSlider.val.textContent =
        currentState.extMaskHeightPct === 0 ? '關閉' : `${currentState.extMaskHeightPct}%`
    } else {
      extDesc.textContent = '點選檔案或直接將字幕檔拖曳進播放器畫面即可載入。'
      clearExtBtn.style.display = 'none'
      offsetMinusBtn.style.display = 'none'
      offsetVal.style.display = 'none'
      offsetPlusBtn.style.display = 'none'
      extMaskSlider.row.style.display = 'none'
    }
    renderModelBox()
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
    if (target && (panel.contains(target) || target.closest('[data-tvbox-sub-btn]'))) return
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
      unsub?.()
      document.removeEventListener('click', onDocClick)
      document.removeEventListener('keydown', onKeyDown)
      panel.remove()
    }
  }
}
