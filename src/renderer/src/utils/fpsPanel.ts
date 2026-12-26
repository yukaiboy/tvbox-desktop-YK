/**
 * 播放器內嵌「動態補幀（FPS Interpolation）」獨立浮動控制面板。
 *
 * 免分頁精簡版面：
 *   1. 頂部總開關（一鍵開關補幀）＋ 獨立「重設」按鈕（不動畫質設定）
 *   2. 補幀演算法模式（SmoothMotion / WebGL2 光流 / AI 光流中 / AI 光流高）
 *   3. 目標幀率（自動匹配螢幕 / 60 / 120 / 2×）
 *   4. 動態保護開關（效能自動降級 / 鏡頭切換防鬼影 / 倍速自動直通）
 *   5. RIFE .onnx AI 模型管理卡片（首次下載進度條、手動匯入、完成自動啟用 AI 高檔、待啟動時提供一鍵「啟用 AI」）
 */

import {
  getFpsModeLabel,
  isAiInterpMode,
  isRtxPassthrough,
  type UpscaleState,
  type UpscalerController
} from '@/utils/upscaler'
import { FPS_MODE_LIST } from '@/utils/fpsInterpolator'
import type { FpsInterpMode, FpsModelStatus, FpsTargetMode } from '@shared/types'

export interface FpsPanelHandle {
  toggle(): void
  open(): void
  close(): void
  isOpen(): boolean
  sync(state: UpscaleState): void
  destroy(): void
}

const STYLE_ID = 'tvbox-fps-panel-style'

function ensureFpsStyles(): void {
  if (document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = `
.tvbox-fps-panel {
  position: absolute;
  right: 12px;
  bottom: 52px;
  width: 300px;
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
.tvbox-fps-panel.open {
  display: flex;
}
.tvbox-fps-panel::-webkit-scrollbar {
  width: 5px;
}
.tvbox-fps-panel::-webkit-scrollbar-thumb {
  background: rgba(255, 255, 255, 0.22);
  border-radius: 999px;
}
.tvbox-fps-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.tvbox-fps-title {
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 0.02em;
}
.tvbox-fps-chip {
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
.tvbox-fps-chip:hover {
  background: rgba(255, 255, 255, 0.14);
}
.tvbox-fps-chip.primary {
  background: rgba(16, 185, 129, 0.28);
  border-color: #34d399;
  color: #fff;
}
.tvbox-fps-chip.primary:hover {
  background: rgba(16, 185, 129, 0.42);
}
.tvbox-fps-master {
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
.tvbox-fps-master:hover {
  background: rgba(255, 255, 255, 0.09);
}
.tvbox-fps-master.active {
  border-color: rgba(52, 211, 153, 0.55);
  background: rgba(16, 185, 129, 0.16);
}
.tvbox-fps-meta {
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.tvbox-fps-mtitle {
  font-size: 12.5px;
  font-weight: 700;
  color: #f8fafc;
}
.tvbox-fps-msub {
  font-size: 11px;
  color: #94a3b8;
}
.tvbox-fps-switch {
  position: relative;
  width: 34px;
  height: 19px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.2);
  flex-shrink: 0;
  transition: background 0.18s;
}
.tvbox-fps-switch::after {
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
.tvbox-fps-master.active .tvbox-fps-switch {
  background: linear-gradient(90deg, #10b981, #34d399);
}
.tvbox-fps-master.active .tvbox-fps-switch::after {
  transform: translateX(15px);
}
.tvbox-fps-sec-label {
  font-size: 11px;
  font-weight: 600;
  color: #94a3b8;
  margin-bottom: 4px;
}
.tvbox-fps-modes {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.tvbox-fps-mode {
  display: flex;
  flex-direction: column;
  gap: 2px;
  text-align: left;
  width: 100%;
  padding: 7px 9px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.1);
  background: rgba(255, 255, 255, 0.04);
  color: #f8fafc;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s;
}
.tvbox-fps-mode:hover {
  background: rgba(255, 255, 255, 0.1);
}
.tvbox-fps-mode.active {
  background: rgba(16, 185, 129, 0.24);
  border-color: #34d399;
}
.tvbox-fps-mode-name {
  font-size: 12px;
  font-weight: 700;
}
.tvbox-fps-mode-desc {
  font-size: 10.5px;
  color: #cbd5e1;
  line-height: 1.35;
}
.tvbox-fps-targets {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 5px;
}
.tvbox-fps-target-btn {
  padding: 5px 4px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.05);
  color: #cbd5e1;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}
.tvbox-fps-target-btn.active {
  background: rgba(16, 185, 129, 0.28);
  border-color: #34d399;
  color: #fff;
}
.tvbox-fps-toggles {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 5px;
}
.tvbox-fps-toggle {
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
.tvbox-fps-toggle input {
  accent-color: #10b981;
  margin: 0;
  cursor: pointer;
}
.tvbox-fps-model {
  padding: 9px 10px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid rgba(255, 255, 255, 0.12);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.tvbox-fps-model.prompt {
  border-color: rgba(52, 211, 153, 0.55);
  background: rgba(16, 185, 129, 0.14);
}
.tvbox-fps-model-title {
  font-size: 11.5px;
  font-weight: 700;
  color: #f8fafc;
}
.tvbox-fps-model-desc {
  font-size: 10.5px;
  color: #cbd5e1;
  line-height: 1.4;
  word-break: break-all;
}
.tvbox-fps-model-err {
  font-size: 10.5px;
  color: #fca5a5;
  line-height: 1.35;
}
.tvbox-fps-progress {
  width: 100%;
  height: 5px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.14);
  overflow: hidden;
}
.tvbox-fps-progress-bar {
  height: 100%;
  width: 0%;
  background: linear-gradient(90deg, #10b981, #34d399);
  transition: width 0.15s ease;
}
.tvbox-fps-model-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
`
  document.head.appendChild(style)
}

const FPS_TARGETS: Array<{ id: FpsTargetMode; label: string }> = [
  { id: 'auto', label: '自動匹配螢幕' },
  { id: '60', label: '60 FPS' },
  { id: '120', label: '120 FPS' },
  { id: '2x', label: '2× 倍頻' }
]

function formatMb(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 MB'
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function createFpsPanel(
  container: HTMLElement,
  getController: () => UpscalerController | null,
  initialState: UpscaleState,
  onBeforeOpen?: () => void,
  onAfterClose?: () => void
): FpsPanelHandle {
  ensureFpsStyles()

  let panelOpen = false
  let currentState: UpscaleState = {
    ...initialState,
    params: { ...initialState.params },
    interp: { ...initialState.interp }
  }
  let lastInterpMode: Exclude<FpsInterpMode, 'off'> =
    initialState.interp.mode !== 'off' ? initialState.interp.mode : 'webgl_flow'
  let pendingAiMode: 'ai_low' | 'ai_high' | null = null
  let modelStatus: FpsModelStatus = {
    ready: false,
    downloading: false,
    progress: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    modelName: 'rife49_ensemble_True_scale_1_sim.onnx',
    modelPath: '',
    provider: 'none'
  }

  const panel = document.createElement('div')
  panel.className = 'tvbox-fps-panel'
  panel.addEventListener('click', (e) => e.stopPropagation())
  panel.addEventListener('dblclick', (e) => e.stopPropagation())
  panel.addEventListener('pointerdown', (e) => e.stopPropagation())

  // 標頭
  const head = document.createElement('div')
  head.className = 'tvbox-fps-head'
  const title = document.createElement('div')
  title.className = 'tvbox-fps-title'
  title.textContent = '動態補幀'
  const resetBtn = document.createElement('button')
  resetBtn.type = 'button'
  resetBtn.className = 'tvbox-fps-chip'
  resetBtn.textContent = '重設'
  resetBtn.addEventListener('click', () => {
    pendingAiMode = null
    getController()?.resetInterp()
  })
  head.appendChild(title)
  head.appendChild(resetBtn)
  panel.appendChild(head)

  // 頂部總開關
  const masterCard = document.createElement('button')
  masterCard.type = 'button'
  masterCard.className = 'tvbox-fps-master'
  const masterMeta = document.createElement('div')
  masterMeta.className = 'tvbox-fps-meta'
  const masterTitle = document.createElement('div')
  masterTitle.className = 'tvbox-fps-mtitle'
  masterTitle.textContent = '啟用動態補幀'
  const masterSub = document.createElement('div')
  masterSub.className = 'tvbox-fps-msub'
  masterMeta.appendChild(masterTitle)
  masterMeta.appendChild(masterSub)
  const masterSw = document.createElement('div')
  masterSw.className = 'tvbox-fps-switch'
  masterCard.appendChild(masterMeta)
  masterCard.appendChild(masterSw)
  masterCard.addEventListener('click', () => {
    const ctrl = getController()
    if (!ctrl) return
    if (currentState.interp.mode !== 'off') {
      lastInterpMode = currentState.interp.mode
      ctrl.updateInterp({ mode: 'off' })
    } else {
      const candidate =
        isAiInterpMode(lastInterpMode) && !modelStatus.ready
          ? 'webgl_flow'
          : modelStatus.ready && lastInterpMode === 'webgl_flow'
            ? lastInterpMode
            : lastInterpMode
      ctrl.updateInterp({ mode: candidate })
    }
  })
  panel.appendChild(masterCard)

  // 補幀演算法模式（排除「關閉」，關閉由頂部總開關控制，版面更精簡）
  const modeSec = document.createElement('div')
  const modeLabel = document.createElement('div')
  modeLabel.className = 'tvbox-fps-sec-label'
  modeLabel.textContent = '演算法模式'
  const modeList = document.createElement('div')
  modeList.className = 'tvbox-fps-modes'
  const modeBtns = new Map<FpsInterpMode, HTMLButtonElement>()

  for (const m of FPS_MODE_LIST.filter((x) => x.id !== 'off')) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'tvbox-fps-mode'
    const name = document.createElement('div')
    name.className = 'tvbox-fps-mode-name'
    name.textContent = m.label
    const desc = document.createElement('div')
    desc.className = 'tvbox-fps-mode-desc'
    desc.textContent = m.description
    btn.appendChild(name)
    btn.appendChild(desc)
    btn.addEventListener('click', () => {
      const ctrl = getController()
      if (!ctrl) return
      if (m.needsModel && !modelStatus.ready) {
        pendingAiMode = m.id as 'ai_low' | 'ai_high'
        renderModelBox()
        return
      }
      pendingAiMode = null
      ctrl.updateInterp({ mode: m.id })
    })
    modeBtns.set(m.id, btn)
    modeList.appendChild(btn)
  }
  modeSec.appendChild(modeLabel)
  modeSec.appendChild(modeList)
  panel.appendChild(modeSec)

  // 目標幀率
  const targetSec = document.createElement('div')
  const targetLabel = document.createElement('div')
  targetLabel.className = 'tvbox-fps-sec-label'
  targetLabel.textContent = '目標幀率（低於目標才自動補幀）'
  const targetGrid = document.createElement('div')
  targetGrid.className = 'tvbox-fps-targets'
  const targetBtns = new Map<FpsTargetMode, HTMLButtonElement>()
  for (const t of FPS_TARGETS) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'tvbox-fps-target-btn'
    btn.textContent = t.label
    btn.addEventListener('click', () => {
      getController()?.updateInterp({ target: t.id })
    })
    targetBtns.set(t.id, btn)
    targetGrid.appendChild(btn)
  }
  targetSec.appendChild(targetLabel)
  targetSec.appendChild(targetGrid)
  panel.appendChild(targetSec)

  // 動態保護開關
  const toggleGrid = document.createElement('div')
  toggleGrid.className = 'tvbox-fps-toggles'
  const makeToggle = (
    text: string,
    key: 'autoDegrade' | 'sceneCutGuard' | 'rateBypass' | 'subtitleGuard' | 'animeDedup'
  ): { wrap: HTMLLabelElement; input: HTMLInputElement } => {
    const wrap = document.createElement('label')
    wrap.className = 'tvbox-fps-toggle'
    const input = document.createElement('input')
    input.type = 'checkbox'
    input.addEventListener('change', () => {
      getController()?.updateInterp({ [key]: input.checked })
    })
    const span = document.createElement('span')
    span.textContent = text
    wrap.appendChild(input)
    wrap.appendChild(span)
    return { wrap, input }
  }
  const subtitleGuardToggle = makeToggle('字幕防果凍', 'subtitleGuard')
  const animeDedupToggle = makeToggle('動漫去重幀', 'animeDedup')
  const sceneToggle = makeToggle('鏡頭防鬼影', 'sceneCutGuard')
  const degradeToggle = makeToggle('效能自動降級', 'autoDegrade')
  const rateToggle = makeToggle('倍速自動直通', 'rateBypass')
  toggleGrid.appendChild(subtitleGuardToggle.wrap)
  toggleGrid.appendChild(animeDedupToggle.wrap)
  toggleGrid.appendChild(sceneToggle.wrap)
  toggleGrid.appendChild(degradeToggle.wrap)
  toggleGrid.appendChild(rateToggle.wrap)
  panel.appendChild(toggleGrid)

  // RIFE AI 模型卡片
  const modelBox = document.createElement('div')
  modelBox.className = 'tvbox-fps-model'
  const modelTitle = document.createElement('div')
  modelTitle.className = 'tvbox-fps-model-title'
  const modelDesc = document.createElement('div')
  modelDesc.className = 'tvbox-fps-model-desc'
  const progressWrap = document.createElement('div')
  progressWrap.className = 'tvbox-fps-progress'
  const progressBar = document.createElement('div')
  progressBar.className = 'tvbox-fps-progress-bar'
  progressWrap.appendChild(progressBar)
  const modelErr = document.createElement('div')
  modelErr.className = 'tvbox-fps-model-err'
  const modelActions = document.createElement('div')
  modelActions.className = 'tvbox-fps-model-actions'

  const activateAiBtn = document.createElement('button')
  activateAiBtn.type = 'button'
  activateAiBtn.className = 'tvbox-fps-chip primary'
  activateAiBtn.textContent = '啟用 AI 光流（高）'
  activateAiBtn.addEventListener('click', () => {
    getController()?.updateInterp({ mode: 'ai_high' })
  })

  const dlLiteBtn = document.createElement('button')
  dlLiteBtn.type = 'button'
  dlLiteBtn.className = 'tvbox-fps-chip primary'
  dlLiteBtn.textContent = 'v4.25-lite（高速）'
  dlLiteBtn.addEventListener('click', () => {
    const installed = modelStatus.installedModels ?? []
    if (installed.includes('rife_v425_lite.onnx')) {
      void window.api?.fps.selectModel('rife_v425_lite.onnx').then((st) => handleModelStatus(st, false))
      return
    }
    if (!pendingAiMode) pendingAiMode = 'ai_high'
    void window.api?.fps.downloadModel('rife425_lite').then((st) => handleModelStatus(st, true))
  })

  const dl426Btn = document.createElement('button')
  dl426Btn.type = 'button'
  dl426Btn.className = 'tvbox-fps-chip'
  dl426Btn.textContent = 'v4.26（高畫質）'
  dl426Btn.addEventListener('click', () => {
    const installed = modelStatus.installedModels ?? []
    if (installed.includes('rife_v426_x2.onnx')) {
      void window.api?.fps.selectModel('rife_v426_x2.onnx').then((st) => handleModelStatus(st, false))
      return
    }
    if (!pendingAiMode) pendingAiMode = 'ai_high'
    void window.api?.fps.downloadModel('rife426').then((st) => handleModelStatus(st, true))
  })

  const cancelDlBtn = document.createElement('button')
  cancelDlBtn.type = 'button'
  cancelDlBtn.className = 'tvbox-fps-chip'
  cancelDlBtn.textContent = '取消下載'
  cancelDlBtn.addEventListener('click', () => {
    void window.api?.fps.cancelDownload().then((st) => handleModelStatus(st, false))
  })

  const importBtn = document.createElement('button')
  importBtn.type = 'button'
  importBtn.className = 'tvbox-fps-chip'
  importBtn.textContent = '手動匯入 .onnx'
  importBtn.addEventListener('click', () => {
    if (!pendingAiMode) pendingAiMode = 'ai_high'
    void window.api?.fps.importModel().then((st) => handleModelStatus(st, true))
  })

  const removeBtn = document.createElement('button')
  removeBtn.type = 'button'
  removeBtn.className = 'tvbox-fps-chip'
  removeBtn.textContent = '刪除模型'
  removeBtn.addEventListener('click', () => {
    const ctrl = getController()
    if (ctrl && isAiInterpMode(currentState.interp.mode)) {
      ctrl.updateInterp({ mode: 'webgl_flow' })
    }
    void window.api?.fps.removeModel().then((st) => handleModelStatus(st, false))
  })

  modelActions.appendChild(activateAiBtn)
  modelActions.appendChild(dlLiteBtn)
  modelActions.appendChild(dl426Btn)
  modelActions.appendChild(cancelDlBtn)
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
    const isPrompting = Boolean(pendingAiMode) && !modelStatus.ready
    const aiRunning = isAiInterpMode(currentState.interp.mode)
    const installed = modelStatus.installedModels ?? []
    const hasLite = installed.includes('rife_v425_lite.onnx')
    const has426 = installed.includes('rife_v426_x2.onnx')
    const activeName = modelStatus.modelName
    modelBox.classList.toggle('prompt', isPrompting || modelStatus.downloading)

    if (modelStatus.downloading) {
      const vLabel = modelStatus.downloadingVariant === 'rife426' ? 'RIFE v4.26' : 'RIFE v4.25-lite'
      modelTitle.textContent = `正在下載 ${vLabel}（${modelStatus.progress}%）`
      modelDesc.textContent =
        modelStatus.totalBytes > 0
          ? `已下載 ${formatMb(modelStatus.downloadedBytes)} / ${formatMb(modelStatus.totalBytes)}，完成後將自動啟用 AI 光流`
          : `已下載 ${formatMb(modelStatus.downloadedBytes)}，請稍候…`
      progressWrap.style.display = 'block'
      progressBar.style.width = `${modelStatus.progress}%`
      activateAiBtn.style.display = 'none'
      dlLiteBtn.style.display = 'none'
      dl426Btn.style.display = 'none'
      cancelDlBtn.style.display = 'inline-block'
      importBtn.style.display = 'none'
      removeBtn.style.display = 'none'
    } else if (modelStatus.ready) {
      const epTag =
        modelStatus.provider === 'dml'
          ? 'DirectML GPU'
          : modelStatus.provider === 'cpu'
            ? 'CPU 退回'
            : aiRunning
              ? '載入中…'
              : '待啟動'
      modelTitle.textContent = `RIFE AI 模型已就緒（${epTag}）`
      modelDesc.textContent = `目前使用：${activeName}（可一鍵切換或升級最新 v4.25-lite / v4.26）`
      progressWrap.style.display = 'none'
      activateAiBtn.style.display = aiRunning ? 'none' : 'inline-block'
      dlLiteBtn.style.display = 'inline-block'
      dlLiteBtn.textContent =
        activeName === 'rife_v425_lite.onnx'
          ? '✓ v4.25-lite'
          : hasLite
            ? '切換 v4.25-lite'
            : '下載 v4.25-lite'
      dlLiteBtn.className = `tvbox-fps-chip${activeName === 'rife_v425_lite.onnx' ? ' primary' : ''}`
      dl426Btn.style.display = 'inline-block'
      dl426Btn.textContent =
        activeName === 'rife_v426_x2.onnx'
          ? '✓ v4.26 高畫質'
          : has426
            ? '切換 v4.26'
            : '下載 v4.26'
      dl426Btn.className = `tvbox-fps-chip${activeName === 'rife_v426_x2.onnx' ? ' primary' : ''}`
      cancelDlBtn.style.display = 'none'
      importBtn.style.display = 'inline-block'
      importBtn.textContent = '匯入 .onnx'
      removeBtn.style.display = 'inline-block'
    } else {
      modelTitle.textContent = isPrompting
        ? '請先下載新一代 RIFE 模型以啟用 AI 補幀'
        : 'RIFE AI 模型（尚未下載）'
      modelDesc.textContent =
        '推薦下載 RIFE v4.25-lite（120Hz 高速流暢）或 RIFE v4.26（最高畫質、極低閃爍），僅需下載一次。'
      progressWrap.style.display = 'none'
      activateAiBtn.style.display = 'none'
      dlLiteBtn.style.display = 'inline-block'
      dlLiteBtn.textContent = '下載 v4.25-lite（推薦）'
      dlLiteBtn.className = 'tvbox-fps-chip primary'
      dl426Btn.style.display = 'inline-block'
      dl426Btn.textContent = '下載 v4.26（高畫質）'
      dl426Btn.className = 'tvbox-fps-chip'
      cancelDlBtn.style.display = 'none'
      importBtn.style.display = 'inline-block'
      importBtn.textContent = '手動匯入 .onnx'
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

  function handleModelStatus(next: FpsModelStatus, allowAutoEnable = false): void {
    const wasReady = modelStatus.ready
    modelStatus = next
    renderModelBox()
    // 僅在剛完成下載或手動匯入時自動啟用 AI 光流，初次開啟播放頁查詢既有模型時不自動打開
    if (allowAutoEnable && !wasReady && next.ready) {
      const targetMode = pendingAiMode ?? 'ai_high'
      pendingAiMode = null
      getController()?.updateInterp({ mode: targetMode })
    }
  }

  const unsubModelProgress = window.api?.fps.onModelProgress((st) =>
    handleModelStatus(st, Boolean(pendingAiMode))
  )
  void window.api?.fps.modelStatus().then((st) => handleModelStatus(st, false))

  function sync(next: UpscaleState): void {
    currentState = {
      ...next,
      params: { ...next.params },
      interp: { ...next.interp }
    }
    if (currentState.interp.mode !== 'off') {
      lastInterpMode = currentState.interp.mode
    }

    const rtxMode = isRtxPassthrough(currentState.params)
    const interpOn = !rtxMode && currentState.interp.mode !== 'off'
    masterCard.classList.toggle('active', interpOn)
    masterSub.textContent = interpOn
      ? `已開啟 · ${getFpsModeLabel(currentState.interp.mode)}`
      : rtxMode
        ? '與 RTX VSR 硬體直通互斥'
        : '已關閉'

    for (const [id, btn] of modeBtns.entries()) {
      btn.classList.toggle('active', interpOn && currentState.interp.mode === id)
    }
    for (const [id, btn] of targetBtns.entries()) {
      btn.classList.toggle('active', currentState.interp.target === id)
    }
    subtitleGuardToggle.input.checked = currentState.interp.subtitleGuard
    animeDedupToggle.input.checked = currentState.interp.animeDedup
    degradeToggle.input.checked = currentState.interp.autoDegrade
    sceneToggle.input.checked = currentState.interp.sceneCutGuard
    rateToggle.input.checked = currentState.interp.rateBypass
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
    if (target && (panel.contains(target) || target.closest('[data-tvbox-fps-btn]'))) return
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
      unsubModelProgress?.()
      document.removeEventListener('click', onDocClick)
      document.removeEventListener('keydown', onKeyDown)
      panel.remove()
    }
  }
}
