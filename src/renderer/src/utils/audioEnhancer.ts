/**
 * 播放器 Web Audio API 即時音效增強 DSP 引擎。
 *
 * 專為觀看影片與開放式頸掛喇叭（如 Sony SRS-NS7）／筆電揚聲器設計：
 *   1. 三段 EQ（85Hz 低頻厚度＋260Hz 自動去渾濁修飾 / 2.8kHz 人聲對白 / 9.5kHz 高頻空氣感）
 *   2. Mid-Side 立體聲場拓寬（人聲保持置中、環境音與配樂往兩側推開）
 *   3. 動態範圍壓縮 DRC（夜間平衡：壓住爆炸巨響、拉亮輕聲對白）
 *   4. 音量增益（100%–300%）＋ 末段安全防爆音 Limiter
 *
 * 採用懶載入策略：完全「原音」且增益 100% 時不掛載 AudioContext，零介入、零風險。
 */

export type AudioPresetId = 'off' | 'ns7_cinema' | 'vocal' | 'bass_cinema' | 'night' | 'custom'

export interface AudioParams {
  /** 低頻厚度（-6 ~ +12 dB） */
  bass: number
  /** 人聲對白清晰度（-6 ~ +10 dB） */
  vocal: number
  /** 高頻解析與空氣感（-6 ~ +8 dB） */
  treble: number
  /** 立體聲場寬度（0 ~ 100%） */
  width: number
  /** 動態範圍壓縮／夜間平衡強度（0 ~ 100%） */
  drc: number
  /** 音量增益倍率（1.0 ~ 3.0） */
  volumeBoost: number
}

export interface AudioEnhancerState {
  preset: AudioPresetId
  params: AudioParams
}

export interface AudioPresetDef {
  id: Exclude<AudioPresetId, 'custom'>
  label: string
  shortLabel: string
  desc: string
  params: Omit<AudioParams, 'volumeBoost'>
}

export const AUDIO_PRESETS: AudioPresetDef[] = [
  {
    id: 'off',
    label: '原音直通',
    shortLabel: '音效',
    desc: '完全關閉音效處理，輸出影片原始音軌',
    params: { bass: 0, vocal: 0, treble: 0, width: 0, drc: 0 }
  },
  {
    id: 'ns7_cinema',
    label: 'NS7 劇院環繞',
    shortLabel: 'NS7 劇院',
    desc: '針對頸掛開放喇叭特調：補低頻厚度、人聲靠前、拓寬劇院空間感',
    params: { bass: 5.5, vocal: 2.5, treble: 2.0, width: 55, drc: 25 }
  },
  {
    id: 'vocal',
    label: '人聲對白清晰',
    shortLabel: '人聲清晰',
    desc: '降低轟鳴底噪並強化對白頻段，追劇與紀錄片聽得更清楚',
    params: { bass: -1.5, vocal: 5.0, treble: 1.5, width: 15, drc: 40 }
  },
  {
    id: 'bass_cinema',
    label: '震撼低音影院',
    shortLabel: '震撼影院',
    desc: '強化低頻下潛與高頻細節，適合動作片、科幻大片與動畫戰鬥場面',
    params: { bass: 8.0, vocal: 1.5, treble: 3.0, width: 45, drc: 20 }
  },
  {
    id: 'night',
    label: '夜間動態平衡',
    shortLabel: '夜間平衡',
    desc: '強效動態壓縮：爆炸大場面不震耳、輕聲細語對白一樣聽得清',
    params: { bass: 1.0, vocal: 3.5, treble: 1.0, width: 20, drc: 85 }
  }
]

const STORAGE_KEY = 'tvbox.audioEnhancer.v1'

export function isAudioStateActive(state: AudioEnhancerState): boolean {
  const p = state.params
  return (
    state.preset !== 'off' ||
    p.bass !== 0 ||
    p.vocal !== 0 ||
    p.treble !== 0 ||
    p.width > 0 ||
    p.drc > 0 ||
    p.volumeBoost > 1.001
  )
}

export function getAudioButtonLabel(state: AudioEnhancerState): { text: string; active: boolean } {
  if (!isAudioStateActive(state)) return { text: '音效', active: false }
  if (state.preset === 'custom') return { text: '自訂音效', active: true }
  const def = AUDIO_PRESETS.find((x) => x.id === state.preset)
  if (def && def.id !== 'off') return { text: def.shortLabel, active: true }
  if (state.params.volumeBoost > 1.001) {
    return { text: `增益 ${Math.round(state.params.volumeBoost * 100)}%`, active: true }
  }
  return { text: '音效', active: false }
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v))
}

export function defaultAudioState(initialBoost = 1): AudioEnhancerState {
  return {
    preset: 'off',
    params: {
      bass: 0,
      vocal: 0,
      treble: 0,
      width: 0,
      drc: 0,
      volumeBoost: clamp(initialBoost, 1, 3)
    }
  }
}

export function loadAudioState(fallbackBoost = 1): AudioEnhancerState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return defaultAudioState(fallbackBoost)
    const parsed = JSON.parse(raw) as Partial<AudioEnhancerState>
    const validPreset =
      parsed.preset === 'custom' || AUDIO_PRESETS.some((p) => p.id === parsed.preset)
        ? (parsed.preset as AudioPresetId)
        : 'off'
    const p = parsed.params ?? ({} as Partial<AudioParams>)
    const base =
      validPreset !== 'custom'
        ? (AUDIO_PRESETS.find((x) => x.id === validPreset)?.params ?? AUDIO_PRESETS[0].params)
        : AUDIO_PRESETS[0].params
    return {
      preset: validPreset,
      params: {
        bass: clamp(typeof p.bass === 'number' ? p.bass : base.bass, -6, 12),
        vocal: clamp(typeof p.vocal === 'number' ? p.vocal : base.vocal, -6, 10),
        treble: clamp(typeof p.treble === 'number' ? p.treble : base.treble, -6, 8),
        width: clamp(typeof p.width === 'number' ? p.width : base.width, 0, 100),
        drc: clamp(typeof p.drc === 'number' ? p.drc : base.drc, 0, 100),
        volumeBoost: clamp(
          typeof p.volumeBoost === 'number' ? p.volumeBoost : fallbackBoost,
          1,
          3
        )
      }
    }
  } catch {
    return defaultAudioState(fallbackBoost)
  }
}

export function saveAudioState(state: AudioEnhancerState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  } catch {
    /* ignore */
  }
}

export interface AudioEnhancerController {
  getState(): AudioEnhancerState
  setPreset(preset: Exclude<AudioPresetId, 'custom'>): void
  updateParams(partial: Partial<AudioParams>): void
  setVolumeBoost(boost: number): void
  reset(): void
  resumeIfNeeded(): void
  destroy(): void
}

export interface AttachAudioEnhancerOptions {
  media: HTMLMediaElement
  initialState: AudioEnhancerState
  onStateChange?: (state: AudioEnhancerState) => void
  onError?: (msg: string) => void
}

export function attachAudioEnhancer(opts: AttachAudioEnhancerOptions): AudioEnhancerController {
  let state: AudioEnhancerState = {
    preset: opts.initialState.preset,
    params: { ...opts.initialState.params }
  }

  let ctx: AudioContext | null = null
  let bassFilter: BiquadFilterNode | null = null
  let mudFilter: BiquadFilterNode | null = null
  let vocalFilter: BiquadFilterNode | null = null
  let trebleFilter: BiquadFilterNode | null = null
  let gainLL: GainNode | null = null
  let gainLR: GainNode | null = null
  let gainRL: GainNode | null = null
  let gainRR: GainNode | null = null
  let drcComp: DynamicsCompressorNode | null = null
  let drcMakeup: GainNode | null = null
  let boostGain: GainNode | null = null
  let failed = false

  const ensureGraph = (): boolean => {
    if (ctx) return true
    if (failed) return false
    try {
      ctx = new AudioContext()
      const src = ctx.createMediaElementSource(opts.media)

      // 1. 低頻厚度（85Hz Low-Shelf）
      bassFilter = ctx.createBiquadFilter()
      bassFilter.type = 'lowshelf'
      bassFilter.frequency.value = 85

      // 2. 中低頻去濁（260Hz Peaking，隨低音增強自動輕微修剪防悶糊）
      mudFilter = ctx.createBiquadFilter()
      mudFilter.type = 'peaking'
      mudFilter.frequency.value = 260
      mudFilter.Q.value = 1.2

      // 3. 人聲對白清晰（2.8kHz Peaking）
      vocalFilter = ctx.createBiquadFilter()
      vocalFilter.type = 'peaking'
      vocalFilter.frequency.value = 2800
      vocalFilter.Q.value = 1.05

      // 4. 高頻解析與空氣感（9.5kHz High-Shelf）
      trebleFilter = ctx.createBiquadFilter()
      trebleFilter.type = 'highshelf'
      trebleFilter.frequency.value = 9500

      // 5. Mid-Side 立體聲場拓寬矩陣
      const splitter = ctx.createChannelSplitter(2)
      const merger = ctx.createChannelMerger(2)
      gainLL = ctx.createGain()
      gainLR = ctx.createGain()
      gainRL = ctx.createGain()
      gainRR = ctx.createGain()

      // 6. 動態範圍壓縮（DRC）＋ 補償增益
      drcComp = ctx.createDynamicsCompressor()
      drcMakeup = ctx.createGain()

      // 7. 音量增益
      boostGain = ctx.createGain()

      // 8. 末段防爆音硬限幅 Limiter
      const limiter = ctx.createDynamicsCompressor()
      limiter.threshold.value = -1.5
      limiter.knee.value = 4
      limiter.ratio.value = 20
      limiter.attack.value = 0.001
      limiter.release.value = 0.08

      // 串接管線
      src.connect(bassFilter)
      bassFilter.connect(mudFilter)
      mudFilter.connect(vocalFilter)
      vocalFilter.connect(trebleFilter)
      trebleFilter.connect(splitter)

      splitter.connect(gainLL, 0)
      splitter.connect(gainLR, 1)
      splitter.connect(gainRL, 0)
      splitter.connect(gainRR, 1)

      gainLL.connect(merger, 0, 0)
      gainLR.connect(merger, 0, 0)
      gainRL.connect(merger, 0, 1)
      gainRR.connect(merger, 0, 1)

      merger.connect(drcComp)
      drcComp.connect(drcMakeup)
      drcMakeup.connect(boostGain)
      boostGain.connect(limiter)
      limiter.connect(ctx.destination)

      return true
    } catch {
      failed = true
      ctx = null
      opts.onError?.('此影片源不支援內建音效增強')
      return false
    }
  }

  const applyToGraph = (): void => {
    const active = isAudioStateActive(state)
    if (!ctx && !active) return
    if (!ensureGraph() || !ctx) return

    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined)
    }

    const now = ctx.currentTime
    const tc = 0.025
    const p = state.params

    // EQ
    bassFilter!.gain.setTargetAtTime(p.bass, now, tc)
    const mudCut = p.bass > 0 ? -Math.min(3.2, p.bass * 0.28) : 0
    mudFilter!.gain.setTargetAtTime(mudCut, now, tc)
    vocalFilter!.gain.setTargetAtTime(p.vocal, now, tc)
    trebleFilter!.gain.setTargetAtTime(p.treble, now, tc)

    // Mid-Side 立體聲拓寬：L_out = (1+s)/2 L + (1-s)/2 R，人聲(L=R)維持 1.0 不飄移
    const s = 1 + 0.85 * (p.width / 100)
    const mainW = (1 + s) * 0.5
    const crossW = (1 - s) * 0.5
    gainLL!.gain.setTargetAtTime(mainW, now, tc)
    gainLR!.gain.setTargetAtTime(crossW, now, tc)
    gainRL!.gain.setTargetAtTime(crossW, now, tc)
    gainRR!.gain.setTargetAtTime(mainW, now, tc)

    // DRC 動態範圍壓縮
    const d = p.drc / 100
    const threshold = -3 - d * 27 // -3 dB ~ -30 dB
    const ratio = 1.2 + d * 7.8 // 1.2 ~ 9.0
    const knee = 10 + d * 10
    const makeup = 1 + d * 0.85
    drcComp!.threshold.setTargetAtTime(threshold, now, tc)
    drcComp!.ratio.setTargetAtTime(ratio, now, tc)
    drcComp!.knee.setTargetAtTime(knee, now, tc)
    drcComp!.attack.setTargetAtTime(d > 0.3 ? 0.004 : 0.01, now, tc)
    drcComp!.release.setTargetAtTime(0.22, now, tc)
    drcMakeup!.gain.setTargetAtTime(makeup, now, tc)

    // 音量增益
    boostGain!.gain.setTargetAtTime(p.volumeBoost, now, tc)
  }

  const commit = (): void => {
    saveAudioState(state)
    applyToGraph()
    opts.onStateChange?.({ preset: state.preset, params: { ...state.params } })
  }

  // 若上次記憶已是啟用狀態，載入即自動套用
  if (isAudioStateActive(state)) {
    applyToGraph()
  }

  return {
    getState: () => ({ preset: state.preset, params: { ...state.params } }),
    setPreset(preset) {
      const def = AUDIO_PRESETS.find((x) => x.id === preset) ?? AUDIO_PRESETS[0]
      state = {
        preset: def.id,
        params: {
          ...def.params,
          volumeBoost: def.id === 'off' ? 1 : state.params.volumeBoost
        }
      }
      commit()
    },
    updateParams(partial) {
      const nextParams: AudioParams = {
        bass: clamp(partial.bass ?? state.params.bass, -6, 12),
        vocal: clamp(partial.vocal ?? state.params.vocal, -6, 10),
        treble: clamp(partial.treble ?? state.params.treble, -6, 8),
        width: clamp(partial.width ?? state.params.width, 0, 100),
        drc: clamp(partial.drc ?? state.params.drc, 0, 100),
        volumeBoost: clamp(partial.volumeBoost ?? state.params.volumeBoost, 1, 3)
      }
      const isAllZero =
        nextParams.bass === 0 &&
        nextParams.vocal === 0 &&
        nextParams.treble === 0 &&
        nextParams.width === 0 &&
        nextParams.drc === 0
      state = {
        preset: isAllZero ? 'off' : 'custom',
        params: nextParams
      }
      commit()
    },
    setVolumeBoost(boost) {
      state = {
        preset: state.preset,
        params: {
          ...state.params,
          volumeBoost: clamp(boost, 1, 3)
        }
      }
      commit()
    },
    reset() {
      state = defaultAudioState(1)
      commit()
    },
    resumeIfNeeded() {
      if (ctx && ctx.state === 'suspended') {
        void ctx.resume().catch(() => undefined)
      }
    },
    destroy() {
      if (ctx) {
        void ctx.close().catch(() => undefined)
        ctx = null
      }
      bassFilter = null
      mudFilter = null
      vocalFilter = null
      trebleFilter = null
      gainLL = null
      gainLR = null
      gainRL = null
      gainRR = null
      drcComp = null
      drcMakeup = null
      boostGain = null
    }
  }
}
