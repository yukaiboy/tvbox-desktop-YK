import Artplayer from 'artplayer'
import Hls from 'hls.js'
import { isHls } from '@/utils/media'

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
        maxBufferLength: 30,
        manifestLoadingTimeOut: 15000,
        // 預設 abrEwmaDefaultEstimate 是 500kbps：多檔直播會先從最低檔起播，
        // 糊著放好幾秒才慢慢往上爬。實測公開 IPTV 的 master 播放列表裡
        // 多檔的雖然只佔少數，但檔位差距能到 3 倍（691k–2231k），值得起播就給足。
        abrEwmaDefaultEstimate: 4_000_000,
        // 直播斷流大多是短暫丟包，多給幾次重試
        manifestLoadingMaxRetry: 3,
        levelLoadingMaxRetry: 4,
        fragLoadingMaxRetry: 4,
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

export interface ArtOptions {
  url: string
  referer?: string
  accent?: string
  poster?: string
  /** 直播源通常沒有時長/倍速的意義 */
  live?: boolean
}

export function createArt(el: HTMLDivElement, opts: ArtOptions): Artplayer {
  const hls = isHls(opts.url)
  return new Artplayer({
    container: el,
    url: opts.url,
    // type / customType / poster 都只在有值時才傳。
    // Artplayer 的 option 校驗器（artplayer.mjs 的 scheme 表）要求這幾項必須是字串，
    // 顯式傳 undefined 會直接拋 `'option.type' require 'string' type, but got 'undefined'`
    // 或 `'option.poster' ...`，而 React 沒有錯誤邊界時會把整棵元件樹解除安裝 —— 整頁白屏。
    ...(opts.poster ? { poster: opts.poster } : {}),
    ...(hls ? { type: 'm3u8' as const, customType: { m3u8: makeM3u8Loader(opts.referer) } } : {}),
    autoplay: true,
    volume: 0.8,
    pip: true,
    fullscreen: true,
    fullscreenWeb: true,
    setting: true,
    hotkey: true,
    playbackRate: !opts.live,
    aspectRatio: true,
    miniProgressBar: true,
    airplay: true,
    theme: opts.accent ?? '#2563EB',
    lang: 'zh-CN',
    moreVideoAttr: opts.referer ? { crossOrigin: 'anonymous' } : {}
  })
}
