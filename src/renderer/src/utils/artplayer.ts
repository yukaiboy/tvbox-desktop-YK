import Artplayer from 'artplayer'
import Hls from 'hls.js'
import { isHls } from '@/utils/media'
import {
  attachUpscaler,
  getFpsModeShortLabel,
  getPresetDisplayLabel,
  loadUpscaleState,
  type UpscalerController
} from '@/utils/upscaler'
import { createUpscalerPanel, type UpscalerPanelHandle } from '@/utils/upscalerPanel'
import { createFpsPanel, type FpsPanelHandle } from '@/utils/fpsPanel'
import {
  attachSubtitleEngine,
  loadSubtitleState,
  type SubtitleController,
  type SubtitleState
} from '@/utils/subtitleEngine'
import { createSubtitlePanel, type SubtitlePanelHandle } from '@/utils/subtitlePanel'
import {
  attachAudioEnhancer,
  getAudioButtonLabel,
  loadAudioState,
  type AudioEnhancerController,
  type AudioEnhancerState
} from '@/utils/audioEnhancer'
import { createAudioPanel, type AudioPanelHandle } from '@/utils/audioPanel'

/**
 * Artplayer 的構造被播放頁（點播）和直播頁共用，所以抽到這裡。
 * 最容易踩的坑寫在下面 createArt 裡。
 */

/** 給 hls.js 的分片請求帶上 Referer：不少 CDN 會校驗來源 */
function makeM3u8Loader(referer?: string) {
  return function playM3u8(video: HTMLVideoElement, url: string, art: Artplayer): void {
    const host = art as Artplayer & { hls?: Hls }
    if (host.hls) {
      host.hls.destroy()
      host.hls = undefined
    }
    if (Hls.isSupported()) {
      const hls = new Hls({
        // 積極流暢大緩衝：提前緩衝 100 秒（最高 150 秒 / 160MB），往回保留 30 秒方便秒退不重抓
        enableWorker: true,
        maxBufferLength: 100,
        maxMaxBufferLength: 150,
        maxBufferSize: 160 * 1000 * 1000,
        backBufferLength: 30,
        manifestLoadingTimeOut: 15000,
        fragLoadingTimeOut: 20000,
        // 預設 abrEwmaDefaultEstimate 是 500kbps：多檔直播會先從最低檔起播，
        // 糊著放好幾秒才慢慢往上爬。起播直接給足 6Mbps。
        abrEwmaDefaultEstimate: 6_000_000,
        // 弱網斷流／壞片容錯強化
        manifestLoadingMaxRetry: 4,
        levelLoadingMaxRetry: 5,
        fragLoadingMaxRetry: 6,
        fragLoadingRetryDelay: 400,
        nudgeMaxRetry: 8,
        xhrSetup: referer
          ? (xhr): void => {
              try {
                xhr.setRequestHeader('Referer', referer)
              } catch {
                /* 某些環境不允許設定，忽略 */
              }
            }
          : undefined
      })
      hls.loadSource(url)
      hls.attachMedia(video)
      host.hls = hls

      hls.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
        if (data.levels.length < 2) return
        // 挑解析度最高的那一檔（height 優先，其次位元速率），而不是簡單地取最後一檔
        let best = 0
        let bestScore = (data.levels[0].height ?? 0) * 1e6 + (data.levels[0].bitrate ?? 0)
        for (let i = 1; i < data.levels.length; i++) {
          const score = (data.levels[i].height ?? 0) * 1e6 + (data.levels[i].bitrate ?? 0)
          if (score > bestScore) {
            best = i
            bestScore = score
          }
        }
        // 用 nextLevel 而不是 currentLevel：currentLevel 會把 ABR 釘死在這一檔，
        // nextLevel 隻影響下一片，網速跟不上時 ABR 還能自己降回來。
        if (best > 0) hls.nextLevel = best
      })

      let recovered = 0
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return
        // 直播流斷線是常態，先自己救兩次，救不回來才告訴使用者
        if (recovered < 2) {
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            recovered++
            hls.startLoad()
            return
          }
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            recovered++
            hls.recoverMediaError()
            return
          }
        }
        art.notice.show = `播放出錯：${data.details}`
      })
      art.on('destroy', () => hls.destroy())
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = url
    } else {
      art.notice.show = '當前環境不支援 HLS 播放'
    }
  }
}

export interface ArtQualityOption {
  label: string
  active?: boolean
  onSelect: () => void
}

export interface ArtOptions {
  url: string
  /** 影片左上角顯示的片名與集數（例如「光陰之外 · 第05集」） */
  title?: string
  /** 獨立音訊軌（供 YouTube 1080p / 1440p / 4K DASH 雙軌同步播放） */
  audioUrl?: string
  /** 預設載入的外掛／官方字幕（WebVTT / SRT / ASS 內容） */
  initialSubtitle?: { name: string; content: string }
  /** 外部提供的多檔畫質切換清單（如 YouTube 4K / 2K / 1080p / 720p） */
  qualities?: ArtQualityOption[]
  referer?: string
  accent?: string
  poster?: string
  /** 直播源通常沒有時長/倍速的意義 */
  live?: boolean
}

function formatResolutionTag(w: number, h: number): string {
  if (!w || !h) return '--'
  // 取短邊作為標準解析度高度，避免直式影片（如 1080×1920 Shorts）被誤判成 2K
  const ref = Math.min(w, h)
  if (ref >= 2100) return '4K'
  if (ref >= 1400) return '2K'
  if (ref >= 1040) return '1080p'
  if (ref >= 700) return '720p'
  if (ref >= 460) return '480p'
  return `${ref}p`
}

export type TvboxArtplayer = Artplayer & {
  tvboxLoadSubtitle?: (name: string, content: string) => Promise<void>
  tvboxClearSubtitle?: () => void
}

const PLAYER_PREFS_KEY = 'tvbox:player-prefs-v1'

interface PlayerPrefs {
  volume: number
  muted: boolean
  playbackRate: number
  volumeBoost: number
}

function loadPlayerPrefs(): PlayerPrefs {
  try {
    const raw = localStorage.getItem(PLAYER_PREFS_KEY)
    if (!raw) return { volume: 0.8, muted: false, playbackRate: 1, volumeBoost: 1 }
    const p = JSON.parse(raw) as Partial<PlayerPrefs>
    const volume =
      typeof p.volume === 'number' && Number.isFinite(p.volume)
        ? Math.min(1, Math.max(0, p.volume))
        : 0.8
    const playbackRate =
      typeof p.playbackRate === 'number' && p.playbackRate >= 0.5 && p.playbackRate <= 2
        ? p.playbackRate
        : 1
    const volumeBoost =
      p.volumeBoost === 1.5 || p.volumeBoost === 2 || p.volumeBoost === 3 ? p.volumeBoost : 1
    return { volume, muted: Boolean(p.muted), playbackRate, volumeBoost }
  } catch {
    return { volume: 0.8, muted: false, playbackRate: 1, volumeBoost: 1 }
  }
}

function savePlayerPrefs(patch: Partial<PlayerPrefs>): void {
  try {
    const next = { ...loadPlayerPrefs(), ...patch }
    localStorage.setItem(PLAYER_PREFS_KEY, JSON.stringify(next))
  } catch {
    /* 忽略 */
  }
}

export function createArt(el: HTMLDivElement, opts: ArtOptions): TvboxArtplayer {
  const hls = isHls(opts.url)
  const playerPrefs = loadPlayerPrefs()
  const savedState = loadUpscaleState()
  // 直播頁預設關閉動態補幀（仍可於面板內手動開啟）
  const initialState = opts.live
    ? { ...savedState, interp: { ...savedState.interp, mode: 'off' as const } }
    : savedState
  const formatUpscaleBtn = (st: typeof initialState): { text: string; active: boolean } => {
    const active = st.presetId !== 'off'
    return { text: getPresetDisplayLabel(st.presetId).shortLabel, active }
  }
  const initUpBtn = formatUpscaleBtn(initialState)
  const formatFpsBtn = (st: typeof initialState): { text: string; active: boolean } => {
    const active = st.interp.mode !== 'off'
    return {
      text: active ? getFpsModeShortLabel(st.interp.mode) : '補幀',
      active
    }
  }
  const initFpsBtn = formatFpsBtn(initialState)
  const initialSubState = loadSubtitleState()
  const formatSubBtn = (st: SubtitleState): { text: string; active: boolean } => {
    if (st.extFileName) return { text: '外掛字幕', active: true }
    if (st.ocrEnabled) return { text: '繁體字幕', active: true }
    return { text: '字幕', active: false }
  }
  const initSubBtn = formatSubBtn(initialSubState)
  const initialAudioState = loadAudioState(playerPrefs.volumeBoost)
  const initAudioBtn = getAudioButtonLabel(initialAudioState)
  let upscaler: UpscalerController | null = null
  let upscalePanel: UpscalerPanelHandle | null = null
  let fpsPanel: FpsPanelHandle | null = null
  let subtitleEngine: SubtitleController | null = null
  let subtitlePanel: SubtitlePanelHandle | null = null
  let audioEngine: AudioEnhancerController | null = null
  let audioPanel: AudioPanelHandle | null = null
  let resPanelOpen = false
  let closeResPanel: () => void = () => undefined
  let toggleResPanel: () => void = () => undefined
  let corsNotified = false
  let suppressAutoShowUntil = 0
  let hidingManually = false
  let holdingFast = false

  // 獨立音訊軌（YouTube 1080p / 1440p / 4K DASH 音視訊分離同步用）
  let syncAudio: HTMLAudioElement | null = null
  if (opts.audioUrl) {
    syncAudio = document.createElement('audio')
    syncAudio.crossOrigin = 'anonymous'
    syncAudio.preload = 'auto'
    syncAudio.src = opts.audioUrl
    syncAudio.volume = playerPrefs.volume
    syncAudio.muted = playerPrefs.muted
    syncAudio.playbackRate = opts.live ? 1 : playerPrefs.playbackRate
  }

  // 音量增益（整合至 Web Audio API 音效增強 DSP 引擎，內建防爆音 Limiter）
  const applyVolumeBoost = (boost: number): void => {
    savePlayerPrefs({ volumeBoost: boost })
    audioEngine?.setVolumeBoost(boost)
  }

  // 畫面縮放／去黑邊（同步套用於 <video> 與 WebGL2 畫布，不影響字幕與控制列）
  const applyZoom = (scale: number): void => {
    const videoEl = art.video
    const host = videoEl.parentElement
    if (host) host.style.overflow = 'hidden'
    const tf = scale > 1 ? `scale(${scale})` : ''
    videoEl.style.transform = tf
    videoEl.style.transformOrigin = 'center center'
    const glCanvas = host?.querySelector('canvas')
    if (glCanvas) {
      glCanvas.style.transform = tf
      glCanvas.style.transformOrigin = 'center center'
    }
  }

  // 睡眠定時器（播完本集暫停 或 N 分鐘後平滑淡出音量暫停）
  let sleepTimeout: number | null = null
  let sleepFadeInterval: number | null = null
  const clearSleepTimer = (): void => {
    if (sleepTimeout !== null) {
      window.clearTimeout(sleepTimeout)
      sleepTimeout = null
    }
    if (sleepFadeInterval !== null) {
      window.clearInterval(sleepFadeInterval)
      sleepFadeInterval = null
    }
    if (art?.template?.$player) {
      art.template.$player.dataset.sleepAfterEp = ''
    }
  }
  const setSleepMode = (mins: number): void => {
    clearSleepTimer()
    if (mins === 0) {
      art.notice.show = '已關閉睡眠定時器'
      return
    }
    if (mins < 0) {
      art.template.$player.dataset.sleepAfterEp = '1'
      art.notice.show = '睡眠定時：播完本集後自動暫停'
      return
    }
    art.notice.show = `睡眠定時：${mins} 分鐘後將平滑淡出並暫停播放`
    const totalMs = mins * 60_000
    const fadeMs = Math.min(5000, totalMs)
    sleepTimeout = window.setTimeout(() => {
      sleepTimeout = null
      const origVol = art.volume
      const steps = 20
      let step = 0
      sleepFadeInterval = window.setInterval(() => {
        step++
        art.volume = Math.max(0, origVol * (1 - step / steps))
        if (step >= steps) {
          if (sleepFadeInterval !== null) {
            window.clearInterval(sleepFadeInterval)
            sleepFadeInterval = null
          }
          art.pause()
          art.volume = origVol
          art.notice.show = '睡眠定時時間到，已自動暫停播放'
        }
      }, fadeMs / steps)
    }, Math.max(0, totalMs - fadeMs))
  }

  const takeScreenshotNow = async (): Promise<void> => {
    try {
      let dataUrl = upscaler?.capturePngDataUrl() ?? null
      if (!dataUrl) {
        const v = art.video
        if (!v || !v.videoWidth || !v.videoHeight) {
          art.notice.show = '影片尚未載入完成，無法截圖'
          return
        }
        const c = document.createElement('canvas')
        c.width = v.videoWidth
        c.height = v.videoHeight
        const ctx = c.getContext('2d')
        if (!ctx) return
        ctx.drawImage(v, 0, 0, c.width, c.height)
        dataUrl = c.toDataURL('image/png')
      }
      const res = await window.api.saveScreenshot(dataUrl)
      art.notice.show = `已儲存高清截圖：${res.name}（Alt+S 開啟資料夾）`
    } catch (err) {
      art.notice.show = `截圖失敗：${err instanceof Error ? err.message : String(err)}`
    }
  }
  const hideControlsNow = (): void => {
    hidingManually = true
    upscalePanel?.close()
    fpsPanel?.close()
    subtitlePanel?.close()
    closeResPanel()
    hidingManually = false
    const internalArt = art as Artplayer & {
      isInput?: boolean
      controls: Artplayer['controls'] & { isHover?: boolean }
    }
    internalArt.isInput = false
    internalArt.controls.isHover = false
    suppressAutoShowUntil = Date.now() + 350
    art.controls.show = false
    art.template.$player.classList.remove('art-hover', 'art-control-show')
    art.template.$player.classList.add('art-hide-cursor')
  }

  const art = new Artplayer({
    container: el,
    url: opts.url,
    // type / customType / poster 都只在有值時才傳。
    // Artplayer 的 option 校驗器（artplayer.mjs 的 scheme 表）要求這幾項必須是字串，
    // 顯式傳 undefined 會直接拋 `'option.type' require 'string' type, but got 'undefined'`
    // 或 `'option.poster' ...`，而 React 沒有錯誤邊界時會把整棵元件樹解除安裝 —— 整頁白屏。
    ...(opts.poster ? { poster: opts.poster } : {}),
    ...(hls ? { type: 'm3u8' as const, customType: { m3u8: makeM3u8Loader(opts.referer) } } : {}),
    autoplay: true,
    volume: playerPrefs.volume,
    muted: playerPrefs.muted,
    pip: true,
    fullscreen: true,
    fullscreenWeb: true,
    setting: true,
    // 關閉 ArtPlayer 內建 hotkey，改由下方自訂全局監聽器統一接管（支援 F 全螢幕、中文輸入法、不掉焦點、短按/長按 → 不衝突）
    hotkey: false,
    playbackRate: !opts.live,
    aspectRatio: true,
    miniProgressBar: true,
    airplay: true,
    theme: opts.accent ?? '#2563EB',
    lang: 'zh-CN',
    // 主程序已於 onHeadersReceived 自動補上 Access-Control-Allow-Origin: *，
    // 這裡固定帶 crossOrigin: 'anonymous'，WebGL2 的 texImage2D 才能讀取像素而不觸發 SecurityError。
    moreVideoAttr: { crossOrigin: 'anonymous' },
    settings: [
      {
        html: '音量增益',
        tooltip: `${Math.round(playerPrefs.volumeBoost * 100)}%`,
        selector: [
          { html: '100% (原聲)', value: 1, default: playerPrefs.volumeBoost === 1 },
          { html: '150%', value: 1.5, default: playerPrefs.volumeBoost === 1.5 },
          { html: '200%', value: 2, default: playerPrefs.volumeBoost === 2 },
          { html: '300% (最大)', value: 3, default: playerPrefs.volumeBoost === 3 }
        ],
        onSelect(item) {
          const v = Number((item as unknown as { value?: number }).value ?? 1)
          applyVolumeBoost(v)
          art.notice.show = `音量增益：${Math.round(v * 100)}%`
          return `${Math.round(v * 100)}%`
        }
      },
      {
        html: '畫面縮放',
        tooltip: '100%',
        selector: [
          { html: '100% (原比例)', value: 1, default: true },
          { html: '115% (微裁黑邊)', value: 1.15 },
          { html: '125% (寬銀幕去黑邊)', value: 1.25 },
          { html: '135% (滿版裁切)', value: 1.35 }
        ],
        onSelect(item) {
          const v = Number((item as unknown as { value?: number }).value ?? 1)
          applyZoom(v)
          art.notice.show = v > 1 ? `畫面縮放：${Math.round(v * 100)}%` : '已恢復原始畫面比例'
          return `${Math.round(v * 100)}%`
        }
      },
      {
        html: '睡眠定時',
        tooltip: '關閉',
        selector: [
          { html: '關閉', value: 0, default: true },
          { html: '播完本集暫停', value: -1 },
          { html: '15 分鐘', value: 15 },
          { html: '30 分鐘', value: 30 },
          { html: '60 分鐘', value: 60 }
        ],
        onSelect(item) {
          const v = Number((item as unknown as { value?: number }).value ?? 0)
          setSleepMode(v)
          return item.html
        }
      }
    ],
    controls: [
      {
        name: 'resolution-info',
        position: 'right',
        index: 12,
        html: `<span data-tvbox-res-btn="1" style="padding:0 6px;font-size:12px;font-weight:700;white-space:nowrap;letter-spacing:0.02em;opacity:0.9;">--</span>`,
        tooltip: '目前影片解析度（點擊檢視／切換畫質）',
        click(_item, event) {
          event?.stopPropagation?.()
          toggleResPanel()
        }
      },
      {
        name: 'hd-screenshot',
        position: 'right',
        index: 13,
        html: `<span data-tvbox-shot-btn="1" style="padding:0 6px;font-size:12.5px;font-weight:600;white-space:nowrap;">截圖</span>`,
        tooltip: '高清截圖（快捷鍵 S，Alt+S 開啟資料夾）',
        click(_item, event) {
          event?.stopPropagation?.()
          void takeScreenshotNow()
        }
      },
      {
        name: 'hide-controls',
        position: 'right',
        index: 14,
        html: `<span data-tvbox-hide-btn="1" style="padding:0 6px;font-size:12.5px;font-weight:600;white-space:nowrap;">隱藏</span>`,
        tooltip: '立即隱藏控制列',
        click(_item, event) {
          event?.stopPropagation?.()
          hideControlsNow()
        }
      },
      {
        name: 'upscale',
        position: 'right',
        index: 15,
        html: `<span data-tvbox-upscale-btn="1" style="padding:0 6px;font-size:12.5px;font-weight:600;white-space:nowrap;${initUpBtn.active ? 'color:#60A5FA;' : ''}">${initUpBtn.text}</span>`,
        tooltip: '畫質增強',
        click() {
          upscalePanel?.toggle()
        }
      },
      {
        name: 'fps-interp',
        position: 'right',
        index: 16,
        html: `<span data-tvbox-fps-btn="1" style="padding:0 6px;font-size:12.5px;font-weight:600;white-space:nowrap;${initFpsBtn.active ? 'color:#34D399;' : ''}">${initFpsBtn.text}</span>`,
        tooltip: '動態補幀',
        click() {
          fpsPanel?.toggle()
        }
      },
      {
        name: 'subtitle-ocr',
        position: 'right',
        index: 17,
        html: `<span data-tvbox-sub-btn="1" style="padding:0 6px;font-size:12.5px;font-weight:600;white-space:nowrap;${initSubBtn.active ? 'color:#A5B4FC;' : ''}">${initSubBtn.text}</span>`,
        tooltip: '字幕轉繁與外掛字幕',
        click() {
          subtitlePanel?.toggle()
        }
      },
      {
        name: 'audio-enhance',
        position: 'right',
        index: 18,
        html: `<span data-tvbox-audio-btn="1" style="padding:0 6px;font-size:12.5px;font-weight:600;white-space:nowrap;${initAudioBtn.active ? 'color:#F59E0B;' : ''}">${initAudioBtn.text}</span>`,
        tooltip: '劇院音效增強（含 Sony SRS-NS7 環繞與夜間平衡）',
        click() {
          audioPanel?.toggle()
        }
      }
    ]
  })

  art.on('ready', () => {
    const syncButtons = (st: typeof initialState): void => {
      const upBtn = art.template.$player.querySelector<HTMLElement>('[data-tvbox-upscale-btn]')
      if (upBtn) {
        const upInfo = formatUpscaleBtn(st)
        upBtn.textContent = upInfo.text
        upBtn.style.color = upInfo.active ? '#60A5FA' : ''
      }
      const fpsBtn = art.template.$player.querySelector<HTMLElement>('[data-tvbox-fps-btn]')
      if (fpsBtn) {
        const info = formatFpsBtn(st)
        fpsBtn.textContent = info.text
        fpsBtn.style.color = info.active ? '#34D399' : ''
      }
    }

    upscaler = attachUpscaler({
      video: art.video,
      initialState,
      live: Boolean(opts.live),
      onStateChange: (next) => {
        syncButtons(next)
        upscalePanel?.sync(next)
        fpsPanel?.sync(next)
      },
      onNotice: (msg) => {
        art.notice.show = msg
      },
      onCorsBlocked: () => {
        if (corsNotified) return
        corsNotified = true
        art.notice.show = '此線路受跨網域限制不支援畫質增強，建議改用外部播放器 PotPlayer'
      },
      onUnsupported: () => {
        art.notice.show = '當前環境不支援 WebGL2 畫質增強'
      }
    })

    const resumeControlAutoHide = (): void => {
      if (hidingManually) return
      // 關閉自訂面板後重設 ArtPlayer 內部狀態，確保底部控制列在 3 秒後能正常自動隱藏
      const internalArt = art as Artplayer & {
        isInput?: boolean
        controls: Artplayer['controls'] & { isHover?: boolean; timer?: number }
      }
      internalArt.isInput = false
      internalArt.controls.isHover = false
      internalArt.controls.show = true
      internalArt.controls.timer = Date.now()
    }

    // 點擊「隱藏」後的 350ms 內抑制微幅滑鼠晃動把控制列重新叫出來
    art.on('control', (show) => {
      if (show && Date.now() < suppressAutoShowUntil) {
        art.controls.show = false
        art.template.$player.classList.remove('art-hover', 'art-control-show')
        art.template.$player.classList.add('art-hide-cursor')
      }
    })

    // 自訂面板開啟期間持續刷新隱藏計時器，避免 ArtPlayer 提前將 controls.show 設為 false 而與 art-hover 脫鉤
    art.on('video:timeupdate', () => {
      if (
        upscalePanel?.isOpen() ||
        fpsPanel?.isOpen() ||
        subtitlePanel?.isOpen() ||
        audioPanel?.isOpen() ||
        resPanelOpen
      ) {
        const ctrl = art.controls as Artplayer['controls'] & { timer?: number }
        ctrl.timer = Date.now()
      }
    })

    art.on('mousemove', () => {
      const internalArt = art as Artplayer & { isInput?: boolean }
      if (
        internalArt.isInput &&
        !upscalePanel?.isOpen() &&
        !fpsPanel?.isOpen() &&
        !subtitlePanel?.isOpen() &&
        !audioPanel?.isOpen() &&
        !resPanelOpen &&
        document.activeElement?.tagName !== 'INPUT'
      ) {
        internalArt.isInput = false
      }
    })

    // 解析度顯示按鈕與浮動切換選單（支援 YouTube 多檔、HLS 多碼率與單檔資訊顯示）
    const resPanel = document.createElement('div')
    resPanel.className = 'tvbox-res-panel'
    Object.assign(resPanel.style, {
      position: 'absolute',
      right: '12px',
      bottom: '52px',
      width: '216px',
      maxHeight: 'calc(100% - 80px)',
      overflowY: 'auto',
      zIndex: '60',
      borderRadius: '12px',
      background: 'rgba(15, 23, 42, 0.92)',
      backdropFilter: 'blur(16px)',
      border: '1px solid rgba(255, 255, 255, 0.14)',
      boxShadow: '0 12px 32px rgba(0, 0, 0, 0.48)',
      color: '#f8fafc',
      fontSize: '12px',
      padding: '10px',
      display: 'none',
      flexDirection: 'column',
      gap: '6px',
      userSelect: 'none'
    })
    resPanel.addEventListener('click', (e) => e.stopPropagation())
    resPanel.addEventListener('dblclick', (e) => e.stopPropagation())
    resPanel.addEventListener('pointerdown', (e) => e.stopPropagation())
    art.template.$player.appendChild(resPanel)

    const updateResolutionUi = (): void => {
      const vw = art.video.videoWidth
      const vh = art.video.videoHeight
      const tag = formatResolutionTag(vw, vh)
      const resBtn = art.template.$player.querySelector<HTMLElement>('[data-tvbox-res-btn]')
      if (resBtn) {
        resBtn.textContent = tag
        resBtn.style.color = tag === '4K' ? '#FBBF24' : tag === '2K' ? '#60A5FA' : ''
        const btnWrap = resBtn.closest<HTMLElement>('.art-control')
        if (btnWrap) {
          btnWrap.setAttribute(
            'aria-label',
            vw && vh ? `目前解析度：${vw}×${vh}（點擊檢視／切換）` : '目前影片解析度'
          )
        }
      }

      if (!resPanelOpen) return
      resPanel.innerHTML = ''

      const head = document.createElement('div')
      head.style.display = 'flex'
      head.style.justifyContent = 'space-between'
      head.style.alignItems = 'center'
      head.style.paddingBottom = '6px'
      head.style.borderBottom = '1px solid rgba(255,255,255,0.1)'
      head.innerHTML = `<span style="font-weight:700;font-size:12.5px;">串流解析度</span><span style="font-size:11px;color:#93c5fd;font-variant-numeric:tabular-nums;">${
        vw && vh ? `${vw}×${vh}` : '偵測中…'
      }</span>`
      resPanel.appendChild(head)

      const makeItem = (label: string, active: boolean, onClick: () => void): HTMLButtonElement => {
        const b = document.createElement('button')
        b.type = 'button'
        b.textContent = label
        Object.assign(b.style, {
          width: '100%',
          textAlign: 'left',
          padding: '6px 9px',
          borderRadius: '7px',
          border: active ? '1px solid #60a5fa' : '1px solid rgba(255,255,255,0.08)',
          background: active ? 'rgba(37, 99, 235, 0.34)' : 'rgba(255,255,255,0.05)',
          color: active ? '#fff' : '#e2e8f0',
          fontSize: '12px',
          fontWeight: active ? '700' : '500',
          cursor: 'pointer'
        })
        b.addEventListener('click', () => {
          onClick()
          closeResPanel()
        })
        return b
      }

      // 1) 外部多檔畫質（例如 YouTube 4K / 2K / 1080p / 720p）
      if (opts.qualities && opts.qualities.length > 0) {
        for (const q of opts.qualities) {
          resPanel.appendChild(makeItem(q.label, Boolean(q.active), q.onSelect))
        }
        return
      }

      // 2) HLS 多碼率 Master Playlist
      const hlsInst = (art as Artplayer & { hls?: Hls }).hls
      if (hlsInst && hlsInst.levels && hlsInst.levels.length >= 2) {
        const isAuto = hlsInst.autoLevelEnabled
        resPanel.appendChild(
          makeItem('自動（最高畫質）', isAuto, () => {
            hlsInst.currentLevel = -1
            art.notice.show = '畫質已切換為：自動'
          })
        )
        const sorted = hlsInst.levels
          .map((lv, idx) => ({ lv, idx }))
          .sort((a, b) => (b.lv.height || 0) - (a.lv.height || 0) || (b.lv.bitrate || 0) - (a.lv.bitrate || 0))
        for (const { lv, idx } of sorted) {
          const mbps = lv.bitrate ? ` · ${(lv.bitrate / 1_000_000).toFixed(1)}M` : ''
          const lbl = lv.height ? `${lv.height}p${mbps}` : `檔位 ${idx + 1}${mbps}`
          const active = !isAuto && hlsInst.currentLevel === idx
          resPanel.appendChild(
            makeItem(lbl, active, () => {
              hlsInst.currentLevel = idx
              art.notice.show = `畫質已切換為：${lbl}`
            })
          )
        }
        return
      }

      // 3) 單檔片源精簡資訊
      const info = document.createElement('div')
      info.style.fontSize = '11.5px'
      info.style.color = '#94a3b8'
      info.style.lineHeight = '1.5'
      info.style.padding = '4px 2px'
      const streamKind = hls ? 'HLS (.m3u8)' : '直連串流'
      info.innerHTML = `格式：${streamKind}<br/>目前片源僅提供單一解析度（${tag === '--' ? '載入中' : tag}），如需其他清晰度可於右側切換其他線路或片源。`
      resPanel.appendChild(info)
    }

    closeResPanel = (): void => {
      if (!resPanelOpen) return
      resPanelOpen = false
      resPanel.style.display = 'none'
      resumeControlAutoHide()
    }
    toggleResPanel = (): void => {
      if (resPanelOpen) {
        closeResPanel()
      } else {
        upscalePanel?.close()
        fpsPanel?.close()
        subtitlePanel?.close()
        audioPanel?.close()
        resPanelOpen = true
        resPanel.style.display = 'flex'
        updateResolutionUi()
      }
    }

    const onResDocClick = (e: MouseEvent): void => {
      if (!resPanelOpen) return
      const t = e.target as HTMLElement | null
      if (t && (resPanel.contains(t) || t.closest('[data-tvbox-res-btn]'))) return
      closeResPanel()
    }
    const onResEsc = (e: KeyboardEvent): void => {
      if (resPanelOpen && e.key === 'Escape') closeResPanel()
    }
    document.addEventListener('click', onResDocClick)
    document.addEventListener('keydown', onResEsc)

    art.on('video:loadedmetadata', updateResolutionUi)
    art.on('video:resize', updateResolutionUi)
    art.on('video:canplay', updateResolutionUi)
    updateResolutionUi()

    const syncAudioButton = (st: AudioEnhancerState): void => {
      const audioBtn = art.template.$player.querySelector<HTMLElement>('[data-tvbox-audio-btn]')
      if (!audioBtn) return
      const info = getAudioButtonLabel(st)
      audioBtn.textContent = info.text
      audioBtn.style.color = info.active ? '#F59E0B' : ''
    }

    audioEngine = attachAudioEnhancer({
      media: syncAudio ?? art.video,
      initialState: initialAudioState,
      onStateChange: (next) => {
        syncAudioButton(next)
        audioPanel?.sync(next)
        savePlayerPrefs({ volumeBoost: next.params.volumeBoost })
      },
      onError: (msg) => {
        art.notice.show = msg
      }
    })
    syncAudioButton(audioEngine.getState())

    const syncSubButton = (st: SubtitleState): void => {
      const subBtn = art.template.$player.querySelector<HTMLElement>('[data-tvbox-sub-btn]')
      if (!subBtn) return
      const info = formatSubBtn(st)
      subBtn.textContent = info.text
      subBtn.style.color = info.active ? '#A5B4FC' : ''
    }

    subtitleEngine = attachSubtitleEngine({
      video: art.video,
      playerEl: art.template.$player,
      onStateChange: (next) => {
        syncSubButton(next)
        subtitlePanel?.sync(next)
      },
      onNotice: (msg) => {
        art.notice.show = msg
      }
    })

    const tvboxArt = art as TvboxArtplayer
    tvboxArt.tvboxLoadSubtitle = async (name: string, content: string): Promise<void> => {
      if (subtitleEngine) await subtitleEngine.loadExternalFile(name, content)
    }
    tvboxArt.tvboxClearSubtitle = (): void => {
      subtitleEngine?.clearExternalFile()
    }
    if (opts.initialSubtitle) {
      void subtitleEngine.loadExternalFile(opts.initialSubtitle.name, opts.initialSubtitle.content)
    }

    // YouTube DASH 雙軌同步：讓獨立音訊軌與主 <video> 對齊播放／暫停／拉進度／倍速／音量
    // 採 0.25s 寬容門檻＋1.5s 防抖冷卻，避免頻繁硬設 currentTime 造成音訊重緩衝微卡
    if (syncAudio) {
      const audioEl = syncAudio
      let lastSyncAt = 0
      const syncAudioTime = (force = false): void => {
        const vt = art.video.currentTime
        if (!Number.isFinite(vt)) return
        const now = performance.now()
        const drift = Math.abs(audioEl.currentTime - vt)
        if (force || (drift > 0.25 && now - lastSyncAt > 1500)) {
          lastSyncAt = now
          try {
            audioEl.currentTime = vt
          } catch {
            /* 尚未 metadata ready 時忽略 */
          }
        }
      }
      const syncAudioPlay = (): void => {
        syncAudioTime(false)
        audioEl.playbackRate = art.playbackRate || 1
        audioEl.volume = art.volume
        audioEl.muted = art.muted
        if (audioEl.paused && !art.video.paused) {
          void audioEl.play().catch(() => undefined)
        }
      }
      art.on('video:play', syncAudioPlay)
      art.on('video:playing', syncAudioPlay)
      art.on('video:pause', () => audioEl.pause())
      art.on('video:waiting', () => audioEl.pause())
      art.on('video:ended', () => audioEl.pause())
      art.on('video:seeking', () => syncAudioTime(true))
      art.on('video:seeked', () => {
        syncAudioTime(true)
        if (!art.video.paused) void audioEl.play().catch(() => undefined)
      })
      art.on('video:timeupdate', () => {
        if (!art.video.paused) {
          syncAudioTime(false)
          if (audioEl.paused && art.video.readyState >= 3) {
            void audioEl.play().catch(() => undefined)
          }
        }
      })
      art.on('video:ratechange', () => {
        audioEl.playbackRate = art.playbackRate || 1
      })
      art.on('video:volumechange', () => {
        audioEl.volume = art.volume
        audioEl.muted = art.muted
      })
      if (!art.video.paused) syncAudioPlay()
    }

    // 影片左上角低調片名與集數標籤（霧灰主次層次，不加 backdrop-filter 免干擾 RTX VSR）
    let titleBadge: HTMLDivElement | null = null
    if (opts.title && opts.title.trim()) {
      const rawTitle = opts.title.trim()
      titleBadge = document.createElement('div')
      Object.assign(titleBadge.style, {
        position: 'absolute',
        top: '10px',
        left: '12px',
        zIndex: '30',
        maxWidth: '48%',
        padding: '3px 9px',
        borderRadius: '999px',
        background: 'rgba(10, 12, 16, 0.36)',
        border: '1px solid rgba(255, 255, 255, 0.07)',
        color: 'rgba(226, 232, 240, 0.56)',
        fontSize: '11px',
        fontWeight: '500',
        letterSpacing: '0.02em',
        lineHeight: '1.35',
        display: 'flex',
        alignItems: 'center',
        whiteSpace: 'nowrap',
        pointerEvents: 'none',
        userSelect: 'none'
      })

      const sepIdx = rawTitle.lastIndexOf(' · ')
      if (sepIdx > 0) {
        const mainText = rawTitle.slice(0, sepIdx)
        const subText = rawTitle.slice(sepIdx + 3)

        const mainSpan = document.createElement('span')
        mainSpan.textContent = mainText
        Object.assign(mainSpan.style, {
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
          color: 'rgba(226, 232, 240, 0.56)'
        })
        titleBadge.appendChild(mainSpan)

        const dotSpan = document.createElement('span')
        dotSpan.textContent = ' · '
        Object.assign(dotSpan.style, {
          flexShrink: '0',
          whiteSpace: 'pre',
          color: 'rgba(203, 213, 225, 0.36)'
        })
        titleBadge.appendChild(dotSpan)

        const slashIdx = subText.indexOf(' / ')
        if (slashIdx > 0) {
          const curSpan = document.createElement('span')
          curSpan.textContent = subText.slice(0, slashIdx)
          Object.assign(curSpan.style, {
            flexShrink: '0',
            color: 'rgba(226, 232, 240, 0.50)'
          })
          titleBadge.appendChild(curSpan)

          const totalSpan = document.createElement('span')
          totalSpan.textContent = subText.slice(slashIdx)
          Object.assign(totalSpan.style, {
            flexShrink: '0',
            whiteSpace: 'pre',
            color: 'rgba(203, 213, 225, 0.38)'
          })
          titleBadge.appendChild(totalSpan)
        } else {
          const subSpan = document.createElement('span')
          subSpan.textContent = subText
          Object.assign(subSpan.style, {
            flexShrink: '0',
            color: 'rgba(203, 213, 225, 0.44)'
          })
          titleBadge.appendChild(subSpan)
        }
      } else {
        const mainSpan = document.createElement('span')
        mainSpan.textContent = rawTitle
        Object.assign(mainSpan.style, {
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap'
        })
        titleBadge.appendChild(mainSpan)
      }

      art.template.$player.appendChild(titleBadge)
    }

    // 快捷鍵增強：H 一鍵隱藏控制列；長按右方向鍵（→）臨時 3× 快進，放開恢復原速
    const speedBadge = document.createElement('div')
    speedBadge.textContent = '3× 快進中'
    Object.assign(speedBadge.style, {
      position: 'absolute',
      top: '16px',
      left: '50%',
      transform: 'translateX(-50%)',
      zIndex: '45',
      padding: '4px 12px',
      borderRadius: '999px',
      background: 'rgba(0, 0, 0, 0.68)',
      color: '#fff',
      fontSize: '12px',
      fontWeight: '600',
      pointerEvents: 'none',
      display: 'none'
    })
    art.template.$player.appendChild(speedBadge)

    // 恢復並持久化音量、靜音、倍速偏好（長按 3× 臨時快進不寫入記憶；音量增益由 audioEngine 接管）
    if (!opts.live && playerPrefs.playbackRate !== 1) {
      art.playbackRate = playerPrefs.playbackRate
    }
    art.on('video:volumechange', () => {
      savePlayerPrefs({ volume: art.volume, muted: art.muted })
    })
    art.on('video:ratechange', () => {
      if (!opts.live && !holdingFast && art.playbackRate >= 0.5 && art.playbackRate <= 2) {
        savePlayerPrefs({ playbackRate: art.playbackRate })
      }
    })

    let holdTimer: number | null = null
    let prevRate = 1
    let rightKeyDown = false

    const isTypingTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false
      const tag = target.tagName
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
    }

    const blurFocusedButton = (): void => {
      const ae = document.activeElement
      if (ae instanceof HTMLButtonElement || ae instanceof HTMLAnchorElement) {
        ae.blur()
      }
    }

    const adjustVolumeBy = (delta: number): void => {
      const nextVol = Math.min(1, Math.max(0, Math.round((art.volume + delta) * 100) / 100))
      if (art.muted && nextVol > 0) art.muted = false
      art.volume = nextVol
      art.notice.show = `音量：${Math.round(nextVol * 100)}%`
    }

    const onKeyDown = (e: KeyboardEvent): void => {
      if (isTypingTarget(e.target) || e.ctrlKey || e.metaKey) return
      const code = e.code
      const key = e.key

      // Alt + S：開啟本機截圖資料夾
      if (e.altKey && (key === 's' || key === 'S' || code === 'KeyS')) {
        e.preventDefault()
        void window.api.openScreenshotsDir()
        return
      }
      if (e.altKey) return

      // F9：老闆鍵（瞬間暫停、靜音並最小化視窗）
      if (key === 'F9' || code === 'F9') {
        e.preventDefault()
        art.pause()
        art.muted = true
        void window.api.window.minimize()
        return
      }

      // Space：播放／暫停（先清除按鈕焦點避免誤觸其他按鈕）
      if (code === 'Space' || key === ' ') {
        e.preventDefault()
        e.stopPropagation()
        blurFocusedButton()
        art.toggle()
        return
      }

      // F：進入／退出全螢幕
      if (key === 'f' || key === 'F' || code === 'KeyF') {
        e.preventDefault()
        art.fullscreen = !art.fullscreen
        return
      }

      // Esc：退出全螢幕（若浮動面板開啟則交由各面板先關閉）
      if (key === 'Escape' || code === 'Escape') {
        if (
          !upscalePanel?.isOpen() &&
          !fpsPanel?.isOpen() &&
          !subtitlePanel?.isOpen() &&
          !audioPanel?.isOpen() &&
          !resPanelOpen &&
          art.fullscreen
        ) {
          e.preventDefault()
          art.fullscreen = false
        }
        return
      }

      // S：一鍵高清截圖
      if (key === 's' || key === 'S' || code === 'KeyS') {
        e.preventDefault()
        void takeScreenshotNow()
        return
      }

      // H：隱藏／顯示播放控制列與游標
      if (key === 'h' || key === 'H' || code === 'KeyH') {
        e.preventDefault()
        if (art.controls.show) {
          hideControlsNow()
        } else {
          suppressAutoShowUntil = 0
          art.controls.show = true
          art.template.$player.classList.remove('art-hide-cursor')
        }
        return
      }

      // ↑ / ↓：微調音量 ±5%
      if (key === 'ArrowUp' || code === 'ArrowUp') {
        e.preventDefault()
        adjustVolumeBy(0.05)
        return
      }
      if (key === 'ArrowDown' || code === 'ArrowDown') {
        e.preventDefault()
        adjustVolumeBy(-0.05)
        return
      }

      // ←：快退 5 秒；Shift + ←：快退 1 分鐘
      if (!opts.live && (key === 'ArrowLeft' || code === 'ArrowLeft')) {
        e.preventDefault()
        const step = e.shiftKey ? 60 : 5
        art.currentTime = Math.max(0, art.currentTime - step)
        art.notice.show = e.shiftKey ? '快退 1 分鐘' : '快退 5 秒'
        return
      }

      // Shift + →：快進 1 分鐘；單按 →：短按快進 5 秒、長按（>= 260ms）臨時 3× 倍速快進
      if (!opts.live && (key === 'ArrowRight' || code === 'ArrowRight')) {
        e.preventDefault()
        if (e.shiftKey) {
          const dur = Number.isFinite(art.duration) && art.duration > 0 ? art.duration : Infinity
          art.currentTime = Math.min(dur, art.currentTime + 60)
          art.notice.show = '快進 1 分鐘'
          return
        }
        if (e.repeat || rightKeyDown) return
        rightKeyDown = true
        holdTimer = window.setTimeout(() => {
          holdTimer = null
          holdingFast = true
          prevRate = art.playbackRate || 1
          art.playbackRate = 3
          speedBadge.style.display = 'block'
        }, 260)
      }
    }

    const releaseFastForward = (fromKeyUp = false): void => {
      const wasShortPress = fromKeyUp && rightKeyDown && !holdingFast && holdTimer !== null
      rightKeyDown = false
      if (holdTimer !== null) {
        window.clearTimeout(holdTimer)
        holdTimer = null
      }
      if (holdingFast) {
        holdingFast = false
        art.playbackRate = prevRate || 1
        speedBadge.style.display = 'none'
      } else if (wasShortPress && !opts.live) {
        const dur = Number.isFinite(art.duration) && art.duration > 0 ? art.duration : Infinity
        art.currentTime = Math.min(dur, art.currentTime + 5)
        art.notice.show = '快進 5 秒'
      }
    }

    const onKeyUp = (e: KeyboardEvent): void => {
      if (e.key === 'ArrowRight' || e.code === 'ArrowRight') releaseFastForward(true)
    }

    const onWindowBlur = (): void => releaseFastForward(false)

    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', onKeyUp, true)
    window.addEventListener('blur', onWindowBlur)

    // 防螢幕休眠鎖：播放中阻止 Windows 自動關螢幕／休眠，暫停或結束立即釋放；同時確保 AudioContext 處於執行狀態
    art.on('video:play', () => {
      audioEngine?.resumeIfNeeded()
      void window.api?.window.setPreventSleep(true)
    })
    art.on('video:playing', () => {
      audioEngine?.resumeIfNeeded()
      void window.api?.window.setPreventSleep(true)
    })
    art.on('video:pause', () => void window.api?.window.setPreventSleep(false))
    art.on('video:ended', () => void window.api?.window.setPreventSleep(false))

    // PotPlayer 手感：在播放器畫面上直接滾動滑鼠滾輪微調音量（±5%），游標在浮動面板內時不干擾面板捲動
    const onPlayerWheel = (e: WheelEvent): void => {
      const target = e.target as HTMLElement | null
      if (
        target?.closest('.tvbox-up-panel, .tvbox-fps-panel, .tvbox-sub-panel, .tvbox-audio-panel, .tvbox-res-panel, .art-settings, .art-contextmenus')
      ) {
        return
      }
      e.preventDefault()
      const delta = e.deltaY < 0 ? 0.05 : -0.05
      const nextVol = Math.min(1, Math.max(0, Math.round((art.volume + delta) * 100) / 100))
      if (art.muted && nextVol > 0) art.muted = false
      art.volume = nextVol
      art.notice.show = `音量：${Math.round(nextVol * 100)}%`
    }
    art.template.$player.addEventListener('wheel', onPlayerWheel, { passive: false })

    art.on('destroy', () => {
      void window.api?.window.setPreventSleep(false)
      art.template.$player.removeEventListener('wheel', onPlayerWheel)
      releaseFastForward(false)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keyup', onKeyUp, true)
      window.removeEventListener('blur', onWindowBlur)
      document.removeEventListener('click', onResDocClick)
      document.removeEventListener('keydown', onResEsc)
      resPanel.remove()
      titleBadge?.remove()
      speedBadge.remove()
    })

    upscalePanel = createUpscalerPanel(
      art.template.$player,
      () => upscaler,
      initialState,
      () => {
        fpsPanel?.close()
        subtitlePanel?.close()
        audioPanel?.close()
        closeResPanel()
      },
      resumeControlAutoHide
    )
    fpsPanel = createFpsPanel(
      art.template.$player,
      () => upscaler,
      initialState,
      () => {
        upscalePanel?.close()
        subtitlePanel?.close()
        audioPanel?.close()
        closeResPanel()
      },
      resumeControlAutoHide
    )
    subtitlePanel = createSubtitlePanel(
      art.template.$player,
      () => subtitleEngine,
      subtitleEngine.getState(),
      () => {
        upscalePanel?.close()
        fpsPanel?.close()
        audioPanel?.close()
        closeResPanel()
      },
      resumeControlAutoHide
    )
    audioPanel = createAudioPanel(
      art.template.$player,
      () => audioEngine,
      audioEngine.getState(),
      () => {
        upscalePanel?.close()
        fpsPanel?.close()
        subtitlePanel?.close()
        closeResPanel()
      },
      resumeControlAutoHide
    )
  })

  art.on('destroy', () => {
    clearSleepTimer()
    if (syncAudio) {
      syncAudio.pause()
      syncAudio.src = ''
      syncAudio = null
    }
    audioPanel?.destroy()
    audioPanel = null
    audioEngine?.destroy()
    audioEngine = null
    upscalePanel?.destroy()
    upscalePanel = null
    fpsPanel?.destroy()
    fpsPanel = null
    subtitlePanel?.destroy()
    subtitlePanel = null
    subtitleEngine?.destroy()
    subtitleEngine = null
    upscaler?.destroy()
    upscaler = null
  })

  return art
}
