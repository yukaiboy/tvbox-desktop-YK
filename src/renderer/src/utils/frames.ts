import type { AiFrame } from '@shared/types'

/**
 * 從一個正在播的 <video> 上按時間點抽幀，交給 deepseek-flash「看一遍」。
 *
 * 為什麼能這麼幹：ArtPlayer 用 hls.js 播 m3u8，<video>.src 是 MSE 喂的 blob:，
 * 屬於同源，所以 drawImage 到 canvas 之後 toDataURL() 不會拋跨域異常。
 * （普通 <video src="http://別的域/x.m3u8"> 直接播會汙染 canvas，這裡不會。）
 *
 * 代價：為了跳到每個時間點，整個影片會被下載一遍，所以要給使用者看進度。
 */

export interface FrameProgress {
  done: number
  total: number
  /** 當前正在抽的時間點（秒） */
  at: number
}

export interface CaptureOptions {
  /** 隔多少秒抽一幀，預設 20 */
  interval?: number
  /** 最多抽多少幀，預設 120 */
  maxFrames?: number
  /** 縮到多寬，預設 512（deepseek 的 detail:'low' 本來也會縮到 512） */
  width?: number
  /** jpeg 品質，預設 0.7 */
  quality?: number
  /** 單次 seek 的超時，預設 15 秒 */
  seekTimeout?: number
  onProgress?: (p: FrameProgress) => void
  /** 傳一個物件進來，cancel.current = true 就能中斷 */
  cancel?: { current: boolean }
}

/** 估算會抽多少幀，用來在開始前告訴使用者「大概要抽 N 幀」 */
export function planFrames(duration: number, opts: Pick<CaptureOptions, 'interval' | 'maxFrames'> = {}): number[] {
  const interval = opts.interval ?? 20
  const maxFrames = opts.maxFrames ?? 120
  if (!Number.isFinite(duration) || duration <= 1) return []
  // 從 2 秒開始，末尾留 1 秒，避開純黑的開頭與結尾
  const span = duration - 3
  if (span <= 0) return [Math.min(2, duration)]
  let step = interval
  if (span / step > maxFrames) step = span / maxFrames
  const out: number[] = []
  for (let t = 2; t < duration - 1 && out.length < maxFrames; t += step) out.push(t)
  return out
}

function seekTo(video: HTMLVideoElement, t: number, timeout: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    // 已經停在這裡了，seeked 永遠不會再觸發，直接放行
    if (Math.abs(video.currentTime - t) < 0.06 && video.readyState >= 2) {
      resolve()
      return
    }
    const timer = window.setTimeout(() => {
      cleanup()
      reject(new Error(`跳到 ${Math.round(t)} 秒超時`))
    }, timeout)
    const onSeeked = (): void => {
      cleanup()
      resolve()
    }
    const cleanup = (): void => {
      window.clearTimeout(timer)
      video.removeEventListener('seeked', onSeeked)
    }
    video.addEventListener('seeked', onSeeked)
    try {
      video.currentTime = t
    } catch (err) {
      cleanup()
      reject(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

/** 等這一幀真的畫出來再抓，否則 canvas 上還是上一幀 */
function waitFrame(video: HTMLVideoElement): Promise<void> {
  return new Promise<void>((resolve) => {
    const rvfc = (
      video as HTMLVideoElement & {
        requestVideoFrameCallback?: (cb: () => void) => number
      }
    ).requestVideoFrameCallback
    if (typeof rvfc === 'function') {
      const timer = window.setTimeout(resolve, 1000)
      rvfc.call(video, () => {
        window.clearTimeout(timer)
        resolve()
      })
      return
    }
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  })
}

let sharedCanvas: HTMLCanvasElement | null = null

function grabFrame(video: HTMLVideoElement, width: number, quality: number): string {
  if (!video.videoWidth || !video.videoHeight) throw new Error('還沒拿到畫面尺寸')
  if (!sharedCanvas) sharedCanvas = document.createElement('canvas')
  const canvas = sharedCanvas
  const outW = Math.max(64, Math.min(width, video.videoWidth))
  const outH = Math.max(1, Math.round((outW * video.videoHeight) / video.videoWidth))
  canvas.width = outW
  canvas.height = outH
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('拿不到 canvas 上下文')
  ctx.drawImage(video, 0, 0, outW, outH)
  const url = canvas.toDataURL('image/jpeg', quality)
  return url.slice(url.indexOf(',') + 1)
}

/**
 * 抽幀。抽完會把播放位置和播放/暫停狀態還原。
 * 單個時間點失敗就跳過它，不要因為一幀毀掉整次掃描。
 */
export async function captureFrames(
  video: HTMLVideoElement,
  opts: CaptureOptions = {}
): Promise<AiFrame[]> {
  const width = opts.width ?? 512
  const quality = opts.quality ?? 0.7
  const seekTimeout = opts.seekTimeout ?? 15_000
  const targets = planFrames(video.duration, opts)
  if (!targets.length) throw new Error('這個影片拿不到時長，沒法掃。等它載入出來再試。')

  const wasTime = video.currentTime
  const wasPaused = video.paused
  video.pause()

  const frames: AiFrame[] = []
  let skipped = 0
  try {
    for (let i = 0; i < targets.length; i += 1) {
      if (opts.cancel?.current) break
      const t = targets[i]
      opts.onProgress?.({ done: i, total: targets.length, at: t })
      try {
        await seekTo(video, t, seekTimeout)
        await waitFrame(video)
        frames.push({ t, b64: grabFrame(video, width, quality) })
      } catch {
        skipped += 1
      }
    }
  } finally {
    try {
      video.currentTime = wasTime
    } catch {
      // 還原失敗無所謂
    }
    if (!wasPaused) void video.play().catch(() => undefined)
  }

  opts.onProgress?.({ done: targets.length, total: targets.length, at: wasTime })
  if (!frames.length) {
    throw new Error(`一個畫面都沒抓到${skipped ? `（${skipped} 個時間點都失敗了）` : ''}，可能這個源不讓跳轉。`)
  }
  return frames
}
