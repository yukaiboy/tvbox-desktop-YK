/**
 * 內建瀏覽器串流嗅探服務（Electron BrowserWindow）。
 *
 * 針對靠前端 JS 動態換出播放地址的影視網頁站（如 4kvm.net），
 * 在背景開啟靜音隱形視窗載入目標播放頁，攔截真實 .m3u8 / .mp4 串流網址與 Referer，
 * 抓到立刻銷毀視窗釋放記憶體；若網站需手動點播，也支援開啟可見視窗讓使用者手動觸發。
 */

import { BrowserWindow, session } from 'electron'
import { registerSniffedHeaders } from './streamResolve'

export interface SniffOptions {
  /** true = 顯示嗅探視窗供使用者手動點播放或處理驗證 */
  visible?: boolean
  /** 嗅探超時毫秒數（背景預設 15 秒，手動視窗預設 60 秒） */
  timeoutMs?: number
}

export interface SniffResult {
  ok: boolean
  url: string
  referer?: string
  ms: number
  error?: string
}

/** 已知一定需要 JS 動態執行才能拿到串流的網域（跳過無效的靜態解析，直接走嗅探） */
const SNIFF_FIRST_HOSTS = /(^|\.)4kvm\.(net|org|tv|me)$/i

export function shouldSniffFirst(pageUrl: string): boolean {
  try {
    return SNIFF_FIRST_HOSTS.test(new URL(pageUrl).hostname)
  } catch {
    return false
  }
}

const MEDIA_URL_RE = /\.(m3u8|mp4|flv|mpd|m4s)(\?|#|$)/i
const AD_OR_STATIC_RE =
  /(preroll|doubleclick|googlesyndication|google-analytics|googletagmanager|hm\.baidu|cnzz|adservice|advert|banner|poster|thumb|danmaku|danmuku|\.(?:jpg|jpeg|png|gif|webp|svg|ico|css|js|woff2?|ttf|map|json|vtt|srt)(?:\?|#|$))/i

const SNIFF_PARTITION = 'persist:tvbox-sniffer'
const CACHE_TTL = 5 * 60_000

const cache = new Map<string, { url: string; referer?: string; at: number }>()
let activeWindow: BrowserWindow | null = null
let activeAbort: (() => void) | null = null

export function cancelActiveSniff(): void {
  if (activeAbort) {
    activeAbort()
    activeAbort = null
  }
  if (activeWindow && !activeWindow.isDestroyed()) {
    try {
      activeWindow.destroy()
    } catch {
      /* 忽略 */
    }
  }
  activeWindow = null
}

function isMediaContentType(ct: string): boolean {
  const low = ct.toLowerCase()
  return (
    low.includes('application/vnd.apple.mpegurl') ||
    low.includes('application/x-mpegurl') ||
    low.includes('video/mp4') ||
    low.includes('video/x-flv') ||
    low.includes('video/webm') ||
    low.includes('application/dash+xml')
  )
}

export async function sniffStreamUrl(pageUrl: string, opts: SniffOptions = {}): Promise<SniffResult> {
  const start = Date.now()
  const visible = Boolean(opts.visible)
  const timeoutMs = opts.timeoutMs ?? (visible ? 60_000 : 15_000)

  if (!/^https?:\/\//i.test(pageUrl)) {
    return { ok: false, url: '', ms: 0, error: '無效的嗅探目標網址' }
  }

  // 非手動除錯模式時先查 5 分鐘快取，避免換集來回重複開窗
  if (!visible) {
    const hit = cache.get(pageUrl)
    if (hit && Date.now() - hit.at < CACHE_TTL) {
      if (hit.referer) registerSniffedHeaders(hit.url, hit.referer)
      return { ok: true, url: hit.url, referer: hit.referer, ms: 1 }
    }
  }

  // 同時只維持 1 個嗅探視窗，避免並發吃光記憶體
  cancelActiveSniff()

  const ses = session.fromPartition(SNIFF_PARTITION)
  const win = new BrowserWindow({
    width: 980,
    height: 620,
    show: visible,
    title: '串流嗅探（請點選播放，偵測到影片串流後將自動關閉）',
    autoHideMenuBar: true,
    webPreferences: {
      session: ses,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      autoplayPolicy: 'no-user-gesture-required'
    }
  })
  activeWindow = win

  if (!visible) {
    win.webContents.setAudioMuted(true)
  }
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  const targetWcId = win.webContents.id
  const defaultRef = (() => {
    try {
      return `${new URL(pageUrl).origin}/`
    } catch {
      return pageUrl
    }
  })()

  return new Promise<SniffResult>((resolve) => {
    let settled = false
    const reqHeaders = new Map<number, { referer?: string; ua?: string }>()

    const finish = (res: SniffResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      // 還原監聽器並銷毀視窗
      ses.webRequest.onBeforeSendHeaders(null)
      ses.webRequest.onHeadersReceived(null)
      ses.removeListener('will-download', onDownload)
      if (activeWindow === win) activeWindow = null
      activeAbort = null
      if (!win.isDestroyed()) {
        try {
          win.destroy()
        } catch {
          /* 忽略 */
        }
      }
      resolve(res)
    }

    const acceptStream = (streamUrl: string, ref?: string, ua?: string): void => {
      const finalRef = ref || defaultRef
      registerSniffedHeaders(streamUrl, finalRef, ua)
      cache.set(pageUrl, { url: streamUrl, referer: finalRef, at: Date.now() })
      finish({
        ok: true,
        url: streamUrl,
        referer: finalRef,
        ms: Date.now() - start
      })
    }

    const onDownload = (event: Electron.Event): void => {
      event.preventDefault()
    }
    ses.on('will-download', onDownload)

    ses.webRequest.onBeforeSendHeaders({ urls: ['*://*/*'] }, (details, callback) => {
      if (details.webContentsId === targetWcId) {
        const u = details.url
        const ref =
          details.requestHeaders['Referer'] ??
          details.requestHeaders['referer'] ??
          defaultRef
        const ua = details.requestHeaders['User-Agent'] ?? details.requestHeaders['user-agent']
        reqHeaders.set(details.id, { referer: ref, ua })

        if (!settled && MEDIA_URL_RE.test(u) && !AD_OR_STATIC_RE.test(u)) {
          acceptStream(u, ref, ua)
        }
      }
      callback({ requestHeaders: details.requestHeaders })
    })

    ses.webRequest.onHeadersReceived({ urls: ['*://*/*'] }, (details, callback) => {
      if (!settled && details.webContentsId === targetWcId) {
        const u = details.url
        if (!AD_OR_STATIC_RE.test(u) && details.responseHeaders) {
          const ctKey = Object.keys(details.responseHeaders).find(
            (k) => k.toLowerCase() === 'content-type'
          )
          const ct = ctKey ? (details.responseHeaders[ctKey]?.[0] ?? '') : ''
          if (ct && isMediaContentType(ct)) {
            const info = reqHeaders.get(details.id)
            acceptStream(u, info?.referer, info?.ua)
          }
        }
      }
      callback({ responseHeaders: details.responseHeaders })
    })

    win.on('closed', () => {
      finish({
        ok: false,
        url: '',
        ms: Date.now() - start,
        error: visible ? '已手動關閉嗅探視窗' : '嗅探視窗已關閉'
      })
    })

    const timer = setTimeout(() => {
      finish({
        ok: false,
        url: '',
        ms: Date.now() - start,
        error: `瀏覽器嗅探逾時（${Math.round(timeoutMs / 1000)}s），未偵測到媒體串流`
      })
    }, timeoutMs)

    activeAbort = () => {
      finish({
        ok: false,
        url: '',
        ms: Date.now() - start,
        error: '已取消嗅探'
      })
    }

    void win.loadURL(pageUrl, { httpReferrer: defaultRef }).catch((err: Error) => {
      // ERR_ABORTED 在我們剛攔截到串流並銷毀視窗時屬於正常現象
      if (!settled) {
        finish({
          ok: false,
          url: '',
          ms: Date.now() - start,
          error: `載入播放頁失敗：${err.message}`
        })
      }
    })
  })
}
