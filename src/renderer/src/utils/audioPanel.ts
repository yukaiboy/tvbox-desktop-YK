/**
 * 播放器內嵌音效增強浮動控制面板（原生 DOM，支援 ArtPlayer 全螢幕直接顯示）。
 *
 * 風格與畫質／補幀／字幕面板一致：
 *   - 5 檔情境一鍵預設（含 Sony SRS-NS7 劇院環繞特調）
 *   - 6 組即時微調滑桿（低頻厚度、人聲清晰、高頻解析、空間寬度、動態平衡 DRC、音量增益）
 *   - 一鍵重設回原音直通
 */

import {
  AUDIO_PRESETS,
  isAudioStateActive,
  type AudioEnhancerController,
  type AudioEnhancerState,
  type AudioParams,
  type AudioPresetId
} from '@/utils/audioEnhancer'

export interface AudioPanelHandle {
  toggle(): void
  open(): void
  close(): void
  isOpen(): boolean
  sync(state: AudioEnhancerState): void
  destroy(): void
}

const STYLE_ID = 'tvbox-audio-panel-style'

function ensureStyles(): void {
  if (document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = `
.tvbox-audio-panel {
  position: absolute;
  right: 12px;
  bottom: 52px;
  width: 296px;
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
.tvbox-audio-panel.open {
  display: flex;
}
.tvbox-audio-panel::-webkit-scrollbar {
  width: 5px;
}
.tvbox-audio-panel::-webkit-scrollbar-thumb {
  background: rgba(255, 255, 255, 0.22);
  border-radius: 999px;
}
.tvbox-audio-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.tvbox-audio-title {
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 0.02em;
}
.tvbox-audio-reset {
  padding: 3px 8px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(255, 255, 255, 0.06);
  color: #e2e8f0;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s;
}
.tvbox-audio-reset:hover {
  background: rgba(255, 255, 255, 0.14);
}
.tvbox-audio-presets {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}
.tvbox-audio-preset-btn {
  padding: 6px 8px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: rgba(255, 255, 255, 0.04);
  color: #cbd5e1;
  font-size: 11.5px;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s, color 0.15s;
}
.tvbox-audio-preset-btn:hover {
  background: rgba(255, 255, 255, 0.1);
  color: #f8fafc;
}
.tvbox-audio-preset-btn.active {
  background: rgba(245, 158, 11, 0.22);
  border-color: rgba(251, 191, 36, 0.72);
  color: #fef3c7;
}
.tvbox-audio-preset-btn.wide {
  grid-column: span 2;
}
.tvbox-audio-desc {
  font-size: 11px;
  color: rgba(203, 213, 225, 0.78);
  padding: 6px 8px;
  border-radius: 7px;
  background: rgba(255, 255, 255, 0.04);
}
.tvbox-audio-sliders {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 2px;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
}
.tvbox-audio-row {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.tvbox-audio-row-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 11.5px;
  color: #e2e8f0;
}
.tvbox-audio-val {
  font-variant-numeric: tabular-nums;
  font-size: 11px;
  color: #fbbf24;
  font-weight: 600;
}
.tvbox-audio-range {
  width: 100%;
  height: 4px;
  accent-color: #f59e0b;
  cursor: pointer;
}
`
  document.head.appendChild(style)
}

interface SliderDef {
  key: keyof AudioParams
  label: string
  min: number
  max: number
  step: number
  format: (v: number) => string
}

const SLIDERS: SliderDef[] = [
  {
    key: 'bass',
    label: '低頻厚度（85Hz）',
    min: -6,
    max: 12,
    step: 0.5,
    format: (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)} dB`
  },
  {
    key: 'vocal',
    label: '人聲對白（2.8kHz）',
    min: -6,
    max: 10,
    step: 0.5,
    format: (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)} dB`
  },
  {
    key: 'treble',
    label: '高頻解析（9.5kHz）',
    min: -6,
    max: 8,
    step: 0.5,
    format: (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)} dB`
  },
  {
    key: 'width',
    label: '立體聲場寬度',
    min: 0,
    max: 100,
    step: 5,
    format: (v) => `${Math.round(v)}%`
  },
  {
    key: 'drc',
    label: '夜間動態平衡（DRC）',
    min: 0,
    max: 100,
    step: 5,
    format: (v) => `${Math.round(v)}%`
  },
  {
    key: 'volumeBoost',
    label: '音量增益放大',
    min: 1,
    max: 3,
    step: 0.1,
    format: (v) => `${Math.round(v * 100)}%`
  }
]

export function createAudioPanel(
  playerEl: HTMLElement,
  getEngine: () => AudioEnhancerController | null,
  initialState: AudioEnhancerState,
  onBeforeOpen?: () => void,
  onAfterClose?: () => void
): AudioPanelHandle {
  ensureStyles()

  const panel = document.createElement('div')
  panel.className = 'tvbox-audio-panel'
  panel.addEventListener('click', (e) => e.stopPropagation())
  panel.addEventListener('dblclick', (e) => e.stopPropagation())

  // Header
  const head = document.createElement('div')
  head.className = 'tvbox-audio-head'
  const title = document.createElement('div')
  title.className = 'tvbox-audio-title'
  title.textContent = '劇院音效增強'
  const resetBtn = document.createElement('button')
  resetBtn.type = 'button'
  resetBtn.className = 'tvbox-audio-reset'
  resetBtn.textContent = '恢復原音'
  resetBtn.addEventListener('click', () => {
    getEngine()?.reset()
  })
  head.append(title, resetBtn)
  panel.appendChild(head)

  // Presets
  const presetsWrap = document.createElement('div')
  presetsWrap.className = 'tvbox-audio-presets'
  const presetBtns = new Map<AudioPresetId, HTMLButtonElement>()
  for (const def of AUDIO_PRESETS) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `tvbox-audio-preset-btn${def.id === 'ns7_cinema' ? ' wide' : ''}`
    btn.textContent = def.label
    btn.addEventListener('click', () => {
      getEngine()?.setPreset(def.id)
    })
    presetBtns.set(def.id, btn)
    presetsWrap.appendChild(btn)
  }
  panel.appendChild(presetsWrap)

  // Description
  const descEl = document.createElement('div')
  descEl.className = 'tvbox-audio-desc'
  panel.appendChild(descEl)

  // Sliders
  const slidersWrap = document.createElement('div')
  slidersWrap.className = 'tvbox-audio-sliders'
  const sliderRefs = new Map<
    keyof AudioParams,
    { input: HTMLInputElement; valEl: HTMLSpanElement; format: (v: number) => string }
  >()

  for (const s of SLIDERS) {
    const row = document.createElement('div')
    row.className = 'tvbox-audio-row'

    const rowHead = document.createElement('div')
    rowHead.className = 'tvbox-audio-row-head'
    const labelEl = document.createElement('span')
    labelEl.textContent = s.label
    const valEl = document.createElement('span')
    valEl.className = 'tvbox-audio-val'
    rowHead.append(labelEl, valEl)

    const input = document.createElement('input')
    input.type = 'range'
    input.className = 'tvbox-audio-range'
    input.min = String(s.min)
    input.max = String(s.max)
    input.step = String(s.step)
    input.addEventListener('input', () => {
      const v = Number(input.value)
      valEl.textContent = s.format(v)
      if (s.key === 'volumeBoost') {
        getEngine()?.setVolumeBoost(v)
      } else {
        getEngine()?.updateParams({ [s.key]: v } as Partial<AudioParams>)
      }
    })

    row.append(rowHead, input)
    slidersWrap.appendChild(row)
    sliderRefs.set(s.key, { input, valEl, format: s.format })
  }
  panel.appendChild(slidersWrap)

  playerEl.appendChild(panel)

  const sync = (st: AudioEnhancerState): void => {
    for (const [id, btn] of presetBtns) {
      btn.classList.toggle('active', st.preset === id)
    }
    if (st.preset === 'custom') {
      descEl.textContent = '自訂音效參數（已自動記憶，末段具防爆音限幅保護）'
    } else {
      const def = AUDIO_PRESETS.find((x) => x.id === st.preset)
      descEl.textContent = def?.desc ?? ''
    }
    resetBtn.style.opacity = isAudioStateActive(st) ? '1' : '0.45'

    for (const [key, ref] of sliderRefs) {
      const v = st.params[key]
      ref.input.value = String(v)
      ref.valEl.textContent = ref.format(v)
    }
  }

  sync(initialState)

  let opened = false
  const open = (): void => {
    onBeforeOpen?.()
    opened = true
    panel.classList.add('open')
    const cur = getEngine()?.getState()
    if (cur) sync(cur)
  }
  const close = (): void => {
    if (!opened) return
    opened = false
    panel.classList.remove('open')
    onAfterClose?.()
  }
  const toggle = (): void => {
    if (opened) close()
    else open()
  }

  const onDocClick = (e: MouseEvent): void => {
    if (!opened) return
    const target = e.target as HTMLElement | null
    if (!target) return
    if (panel.contains(target) || target.closest('[data-tvbox-audio-btn]')) return
    close()
  }
  const onKeyDown = (e: KeyboardEvent): void => {
    if (opened && e.key === 'Escape') {
      e.stopPropagation()
      close()
    }
  }
  document.addEventListener('click', onDocClick)
  document.addEventListener('keydown', onKeyDown)

  return {
    toggle,
    open,
    close,
    isOpen: () => opened,
    sync,
    destroy() {
      document.removeEventListener('click', onDocClick)
      document.removeEventListener('keydown', onKeyDown)
      panel.remove()
    }
  }
}
