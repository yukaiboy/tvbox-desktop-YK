import { useCallback, useEffect, useRef, useState } from 'react'
import { Icon } from '@/components/icons'
import { useApp } from '@/store/useApp'
import { createArt, type TvboxArtplayer } from '@/utils/artplayer'
import type { YouTubeResolveResult, YtDlpStatus } from '@shared/types'

const YT_HOME = 'https://www.youtube.com/'
const AUTO_INTERCEPT_KEY = 'tvbox:yt-auto-intercept-v1'
const YT_BOOKMARKS_KEY = 'tvbox:yt-bookmarks-v1'

interface YtBookmark {
  url: string
  title: string
  isVideo: boolean
  addedAt: number
}

function loadYtBookmarks(): YtBookmark[] {
  try {
    const raw = localStorage.getItem(YT_BOOKMARKS_KEY)
    if (!raw) return []
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return []
    return arr.filter(
      (x): x is YtBookmark =>
        Boolean(x) && typeof x.url === 'string' && typeof x.title === 'string'
    )
  } catch {
    return []
  }
}

function saveYtBookmarks(list: YtBookmark[]): void {
  try {
    localStorage.setItem(YT_BOOKMARKS_KEY, JSON.stringify(list))
  } catch {
    /* ignore */
  }
}

interface ElectronWebviewElement extends HTMLElement {
  src: string
  partition: string
  getURL(): string
  getTitle?(): string
  canGoBack(): boolean
  canGoForward(): boolean
  goBack(): void
  goForward(): void
  reload(): void
  loadURL(url: string): Promise<void>
  executeJavaScript(code: string): Promise<unknown>
}

function isYouTubeVideoUrl(raw: string): boolean {
  try {
    const u = new URL(raw)
    const host = u.hostname.toLowerCase()
    if (host === 'youtu.be') return u.pathname.length > 1
    if (!host.endsWith('youtube.com')) return false
    if (u.pathname === '/watch' && u.searchParams.has('v')) return true
    if (u.pathname.startsWith('/shorts/') && u.pathname.length > 8) return true
    if (u.pathname.startsWith('/live/') && u.pathname.length > 6) return true
    return false
  } catch {
    return false
  }
}

function extractVideoKey(raw: string): string {
  try {
    const u = new URL(raw)
    if (u.hostname.toLowerCase() === 'youtu.be') return u.pathname.slice(1)
    if (u.pathname === '/watch') return u.searchParams.get('v') || ''
    if (u.pathname.startsWith('/shorts/')) return u.pathname.slice(8).split('/')[0] || ''
    if (u.pathname.startsWith('/live/')) return u.pathname.slice(6).split('/')[0] || ''
  } catch {
    /* ignore */
  }
  return ''
}

export function YouTube(): JSX.Element {
  const notify = useApp((s) => s.notify)

  const webviewRef = useRef<ElectronWebviewElement | null>(null)
  const playerHostRef = useRef<HTMLDivElement | null>(null)
  const artRef = useRef<TvboxArtplayer | null>(null)
  const lastInterceptedKeyRef = useRef('')

  const [currentUrl, setCurrentUrl] = useState(YT_HOME)
  const [urlInput, setUrlInput] = useState(YT_HOME)
  const [bookmarks, setBookmarks] = useState<YtBookmark[]>(() => loadYtBookmarks())
  const [autoIntercept, setAutoIntercept] = useState<boolean>(() => {
    try {
      return localStorage.getItem(AUTO_INTERCEPT_KEY) === '1'
    } catch {
      return false
    }
  })

  const [ytDlp, setYtDlp] = useState<YtDlpStatus>({
    ready: false,
    path: '',
    source: 'none',
    downloading: false,
    progress: 0,
    downloadedBytes: 0,
    totalBytes: 0
  })

  const [resolving, setResolving] = useState(false)
  const [resolveError, setResolveError] = useState('')
  const [resolved, setResolved] = useState<YouTubeResolveResult | null>(null)
  const [qualityIdx, setQualityIdx] = useState(0)
  const [subId, setSubId] = useState<string>('')
  const [subCache, setSubCache] = useState<Record<string, string>>({})
  const [seekAfterSwitch, setSeekAfterSwitch] = useState<number | null>(null)

  const pauseWebviewVideo = useCallback(() => {
    const wv = webviewRef.current
    if (!wv) return
    void wv
      .executeJavaScript("document.querySelectorAll('video').forEach(v => { try { v.pause(); } catch {} });")
      .catch(() => undefined)
  }, [])

  // 查詢 yt-dlp 狀態並訂閱下載進度
  useEffect(() => {
    void window.api.youtube.ytDlpStatus().then(setYtDlp)
    const off = window.api.youtube.onYtDlpProgress((st) => setYtDlp(st))
    return () => off()
  }, [])

  const launchEnhancedPlayer = useCallback(
    async (targetUrl: string) => {
      const clean = targetUrl.trim()
      if (!isYouTubeVideoUrl(clean)) {
        notify('請先點開一部 YouTube 影片、Shorts 或直播，或貼上影片網址', 'info')
        return
      }
      if (!ytDlp.ready) {
        notify('尚未安裝 yt-dlp，請先點擊上方「一鍵下載 yt-dlp」', 'danger')
        return
      }
      pauseWebviewVideo()
      setResolving(true)
      setResolveError('')
      try {
        const res = await window.api.youtube.resolve(clean)
        // 優先自動抓取繁體中文（或簡轉繁）官方字幕，無中文時抓取英文
        const defaultSub = res.subtitles[0] ?? null
        let initialSubMap: Record<string, string> = {}
        let defaultSubId = ''
        if (defaultSub) {
          try {
            const vtt = await window.api.youtube.fetchSubtitle(defaultSub.url, defaultSub.convertToTw)
            initialSubMap = { [defaultSub.id]: vtt }
            defaultSubId = defaultSub.id
          } catch {
            /* 字幕下載失敗不阻斷影片播放 */
          }
        }
        setSubCache(initialSubMap)
        setSubId(defaultSubId)
        // 預設優先選 1080p（搭配 ArtCNN 超分流暢不卡頓；2K / 4K 仍保留於畫質選單可隨時切換）
        const idx1080 = res.qualities.findIndex((q) => q.height === 1080)
        const idxBelow1080 = res.qualities.findIndex((q) => q.height > 0 && q.height <= 1080)
        setQualityIdx(idx1080 >= 0 ? idx1080 : idxBelow1080 >= 0 ? idxBelow1080 : 0)
        setSeekAfterSwitch(null)
        setResolved(res)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        setResolveError(msg)
        notify(`解析 YouTube 失敗：${msg}`, 'danger')
      } finally {
        setResolving(false)
      }
    },
    [notify, pauseWebviewVideo, ytDlp.ready]
  )

  // 監聽 <webview> 網址變動（包含 YouTube SPA 站內切換）
  useEffect(() => {
    const wv = webviewRef.current
    if (!wv) return

    const onNav = (e: Event): void => {
      const ev = e as Event & { url?: string }
      const nextUrl = ev.url || wv.getURL?.() || ''
      if (!nextUrl) return
      setCurrentUrl(nextUrl)
      setUrlInput(nextUrl)

      if (autoIntercept && ytDlp.ready && isYouTubeVideoUrl(nextUrl)) {
        const key = extractVideoKey(nextUrl)
        if (key && key !== lastInterceptedKeyRef.current) {
          lastInterceptedKeyRef.current = key
          void launchEnhancedPlayer(nextUrl)
        }
      }
    }

    wv.addEventListener('did-navigate', onNav)
    wv.addEventListener('did-navigate-in-page', onNav)
    return () => {
      wv.removeEventListener('did-navigate', onNav)
      wv.removeEventListener('did-navigate-in-page', onNav)
    }
  }, [autoIntercept, launchEnhancedPlayer, ytDlp.ready])

  // 建立與切換旗艦畫質 ArtPlayer
  useEffect(() => {
    const host = playerHostRef.current
    if (!resolved || !host) return
    const q = resolved.qualities[qualityIdx] ?? resolved.qualities[0]
    if (!q) return

    artRef.current?.destroy()
    artRef.current = null

    const activeSub = subId ? resolved.subtitles.find((s) => s.id === subId) : undefined
    const initialSubContent = activeSub ? subCache[activeSub.id] : undefined

    const art = createArt(host, {
      url: q.videoUrl,
      title: resolved.title,
      audioUrl: q.audioUrl,
      poster: resolved.thumbnail || undefined,
      live: resolved.isLive,
      qualities: resolved.qualities.map((item, idx) => ({
        label: item.label,
        active: idx === qualityIdx,
        onSelect: () => handleQualityChange(idx)
      })),
      initialSubtitle:
        activeSub && initialSubContent
          ? { name: `YouTube · ${activeSub.label}`, content: initialSubContent }
          : undefined
    })
    artRef.current = art

    if (seekAfterSwitch && seekAfterSwitch > 1 && !resolved.isLive) {
      const targetSec = seekAfterSwitch
      art.once('video:canplay', () => {
        try {
          art.currentTime = targetSec
        } catch {
          /* ignore */
        }
      })
    }

    return () => {
      art.destroy()
      if (artRef.current === art) artRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolved, qualityIdx])

  const handleQualityChange = (nextIdx: number): void => {
    if (nextIdx === qualityIdx) return
    const curSec = artRef.current?.currentTime ?? 0
    setSeekAfterSwitch(curSec > 1 ? curSec : null)
    setQualityIdx(nextIdx)
  }

  const handleSubtitleChange = async (nextSubId: string): Promise<void> => {
    setSubId(nextSubId)
    const art = artRef.current
    if (!resolved || !art) return
    if (!nextSubId) {
      art.tvboxClearSubtitle?.()
      return
    }
    const target = resolved.subtitles.find((s) => s.id === nextSubId)
    if (!target) return
    try {
      let content = subCache[target.id]
      if (!content) {
        content = await window.api.youtube.fetchSubtitle(target.url, target.convertToTw)
        setSubCache((prev) => ({ ...prev, [target.id]: content }))
      }
      await art.tvboxLoadSubtitle?.(`YouTube · ${target.label}`, content)
    } catch (err) {
      notify(`載入字幕失敗：${err instanceof Error ? err.message : String(err)}`, 'danger')
    }
  }

  const handleExitPlayer = (): void => {
    artRef.current?.destroy()
    artRef.current = null
    setResolved(null)
    setResolveError('')
  }

  const handleUrlSubmit = (e: React.FormEvent): void => {
    e.preventDefault()
    const raw = urlInput.trim()
    if (!raw) return
    if (isYouTubeVideoUrl(raw)) {
      void launchEnhancedPlayer(raw)
      return
    }
    const target = /^https?:\/\//i.test(raw)
      ? raw
      : `https://www.youtube.com/results?search_query=${encodeURIComponent(raw)}`
    setResolved(null)
    void webviewRef.current?.loadURL(target)
  }

  const toggleAutoIntercept = (checked: boolean): void => {
    setAutoIntercept(checked)
    try {
      localStorage.setItem(AUTO_INTERCEPT_KEY, checked ? '1' : '0')
    } catch {
      /* ignore */
    }
  }

  const handleDownloadYtDlp = async (): Promise<void> => {
    const st = await window.api.youtube.downloadYtDlp()
    setYtDlp(st)
    if (st.ready) {
      notify('yt-dlp 已下載完成，現在可以直接套用旗艦畫質看 YouTube！', 'info')
    } else if (st.error) {
      notify(`下載 yt-dlp 失敗：${st.error}`, 'danger')
    }
  }

  /** 一鍵讀取剪貼簿中的 YouTube 網址並直接進入旗艦畫質播放 */
  const handlePasteAndPlay = async (): Promise<void> => {
    try {
      const clip = (await navigator.clipboard.readText()).trim()
      if (!clip) {
        notify('剪貼簿是空的，請先在瀏覽器複製 YouTube 影片網址', 'info')
        return
      }
      setUrlInput(clip)
      if (isYouTubeVideoUrl(clip)) {
        await launchEnhancedPlayer(clip)
      } else if (/^https?:\/\/(www\.|m\.|music\.)?youtube\.com\//i.test(clip)) {
        setResolved(null)
        void webviewRef.current?.loadURL(clip)
        notify('已開啟剪貼簿中的 YouTube 頁面', 'info')
      } else {
        notify('剪貼簿內容不是有效的 YouTube 網址', 'warn')
      }
    } catch {
      notify('無法讀取剪貼簿，請改用 Ctrl+V 貼到網址列按 Enter', 'warn')
    }
  }

  /** 收藏目前正在看／逛的 YouTube 影片或頻道至本機書籤列 */
  const handleToggleBookmark = (): void => {
    const targetUrl = resolved ? resolved.url : currentUrl
    if (!targetUrl || targetUrl === YT_HOME) {
      notify('請先點進某個頻道或影片再收藏', 'info')
      return
    }
    const exists = bookmarks.some((b) => b.url === targetUrl)
    if (exists) {
      const next = bookmarks.filter((b) => b.url !== targetUrl)
      setBookmarks(next)
      saveYtBookmarks(next)
      notify('已從本機書籤移除', 'info')
      return
    }
    const rawTitle = resolved
      ? resolved.title
      : (webviewRef.current?.getTitle?.() || targetUrl).replace(/\s*-\s*YouTube$/i, '').trim()
    const nextItem: YtBookmark = {
      url: targetUrl,
      title: rawTitle || 'YouTube 書籤',
      isVideo: isYouTubeVideoUrl(targetUrl),
      addedAt: Date.now()
    }
    const next = [nextItem, ...bookmarks].slice(0, 30)
    setBookmarks(next)
    saveYtBookmarks(next)
    notify(`已收藏「${nextItem.title}」到本機書籤`, 'success')
  }

  const handleRemoveBookmark = (urlToRemove: string): void => {
    const next = bookmarks.filter((b) => b.url !== urlToRemove)
    setBookmarks(next)
    saveYtBookmarks(next)
  }

  const activeUrl = resolved ? resolved.url : currentUrl
  const isCurrentBookmarked = bookmarks.some((b) => b.url === activeUrl)
  const canPlayCurrent = isYouTubeVideoUrl(currentUrl) || isYouTubeVideoUrl(urlInput)

  return (
    <div
      className="page"
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        padding: '12px 16px',
        gap: 10,
        overflow: 'hidden'
      }}
    >
      {/* 頂部工具列 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          flexWrap: 'wrap',
          flexShrink: 0
        }}
      >
        {resolved ? (
          <>
            <button type="button" className="btn btn-sm" onClick={handleExitPlayer}>
              <Icon name="chevron-left" size={14} />
              返回 YouTube 瀏覽
            </button>
            <div
              style={{
                flex: 1,
                minWidth: 160,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                fontWeight: 600,
                fontSize: 13
              }}
              title={resolved.title}
            >
              {resolved.title}
              {resolved.channel ? (
                <span style={{ opacity: 0.65, fontWeight: 400, marginLeft: 8 }}>
                  · {resolved.channel}
                </span>
              ) : null}
            </div>

            <select
              className="input"
              style={{ width: 'auto', height: 30, padding: '0 8px', fontSize: 12 }}
              value={qualityIdx}
              onChange={(e) => handleQualityChange(Number(e.target.value))}
              title="切換串流畫質"
            >
              {resolved.qualities.map((q, idx) => (
                <option key={q.id} value={idx}>
                  {q.label}
                </option>
              ))}
            </select>

            <button
              type="button"
              className="btn btn-sm"
              onClick={handleToggleBookmark}
              title={isCurrentBookmarked ? '取消收藏此影片' : '收藏此影片到本機書籤'}
              style={isCurrentBookmarked ? { color: '#f59e0b' } : undefined}
            >
              <Icon name="star" size={14} />
              {isCurrentBookmarked ? '已收藏' : '收藏'}
            </button>

            {resolved.subtitles.length > 0 ? (
              <select
                className="input"
                style={{ width: 'auto', height: 30, padding: '0 8px', fontSize: 12 }}
                value={subId}
                onChange={(e) => void handleSubtitleChange(e.target.value)}
                title="切換官方字幕"
              >
                <option value="">關閉官方字幕</option>
                {resolved.subtitles.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </select>
            ) : null}
          </>
        ) : (
          <>
            <div style={{ display: 'flex', gap: 4 }}>
              <button
                type="button"
                className="btn btn-sm"
                title="上一頁"
                onClick={() => webviewRef.current?.goBack()}
              >
                <Icon name="chevron-left" size={14} />
              </button>
              <button
                type="button"
                className="btn btn-sm"
                title="下一頁"
                onClick={() => webviewRef.current?.goForward()}
              >
                <Icon name="chevron-right" size={14} />
              </button>
              <button
                type="button"
                className="btn btn-sm"
                title="重新整理"
                onClick={() => webviewRef.current?.reload()}
              >
                <Icon name="refresh" size={14} />
              </button>
              <button
                type="button"
                className="btn btn-sm"
                title="YouTube 首頁"
                onClick={() => void webviewRef.current?.loadURL(YT_HOME)}
              >
                <Icon name="home" size={14} />
              </button>
            </div>

            <form onSubmit={handleUrlSubmit} style={{ flex: 1, minWidth: 200, display: 'flex', gap: 6 }}>
              <input
                className="input"
                style={{ flex: 1, height: 32, fontSize: 12.5 }}
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                placeholder="貼上 YouTube 影片／Shorts／直播網址，或輸入關鍵字搜尋…"
              />
            </form>

            <button
              type="button"
              className="btn btn-sm"
              disabled={resolving || !ytDlp.ready}
              onClick={() => void handlePasteAndPlay()}
              title="讀取剪貼簿中的 YouTube 連結並直接以旗艦畫質播放（適合搭配 Chrome/Edge 複製連結）"
            >
              <Icon name="link" size={14} />
              貼上並播放
            </button>

            <button
              type="button"
              className="btn btn-sm"
              onClick={handleToggleBookmark}
              title={isCurrentBookmarked ? '從本機書籤移除目前頁面' : '收藏目前頻道或影片到本機書籤（免登入 Google）'}
              style={isCurrentBookmarked ? { color: '#f59e0b' } : undefined}
            >
              <Icon name="star" size={14} />
            </button>

            <button
              type="button"
              className={`btn btn-sm ${canPlayCurrent ? 'btn-primary' : ''}`}
              disabled={resolving || !ytDlp.ready}
              onClick={() =>
                void launchEnhancedPlayer(isYouTubeVideoUrl(urlInput) ? urlInput : currentUrl)
              }
              title={
                !ytDlp.ready
                  ? '請先下載 yt-dlp'
                  : '切換至旗艦畫質播放器（支援 ArtCNN / 抗振鈴 / HDR / RIFE 補幀 / 繁體字幕）'
              }
            >
              {resolving ? <span className="spin" /> : <Icon name="sparkle" size={14} />}
              {resolving ? '解析最高畫質中…' : '旗艦畫質播放'}
            </button>

            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                fontSize: 12,
                cursor: 'pointer',
                userSelect: 'none',
                opacity: 0.9
              }}
              title="開啟後，在 YouTube 點擊任何影片將自動切換至旗艦畫質播放器"
            >
              <input
                type="checkbox"
                checked={autoIntercept}
                onChange={(e) => toggleAutoIntercept(e.target.checked)}
              />
              自動攔截
            </label>

            {!ytDlp.ready ? (
              ytDlp.downloading ? (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void window.api.youtube.cancelYtDlp()}
                >
                  <span className="spin" />
                  下載 yt-dlp {ytDlp.progress}%（取消）
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => void handleDownloadYtDlp()}
                >
                  <Icon name="download" size={14} />
                  一鍵下載 yt-dlp
                </button>
              )
            ) : (
              <button
                type="button"
                className="btn btn-sm"
                disabled={ytDlp.downloading}
                title={`yt-dlp 已就緒（${ytDlp.source === 'system' ? '系統版本' : '內建版本'}），點擊可更新`}
                onClick={() => void handleDownloadYtDlp()}
              >
                <Icon name="download" size={13} />
                更新引擎
              </button>
            )}
          </>
        )}
      </div>

      {/* 本機 YouTube 書籤列（免登入 Google 也能一鍵直達常看頻道與收藏影片） */}
      {!resolved && bookmarks.length > 0 ? (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            overflowX: 'auto',
            flexShrink: 0,
            paddingBottom: 2
          }}
        >
          <span style={{ fontSize: 11.5, opacity: 0.6, flexShrink: 0 }}>本機書籤：</span>
          {bookmarks.map((bm) => (
            <div
              key={bm.url}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '3px 8px',
                borderRadius: 999,
                border: '1px solid var(--border)',
                background: 'var(--bg-subtle, rgba(128,128,128,0.08))',
                fontSize: 12,
                maxWidth: 220,
                flexShrink: 0
              }}
            >
              <button
                type="button"
                onClick={() => {
                  if (bm.isVideo && ytDlp.ready) {
                    void launchEnhancedPlayer(bm.url)
                  } else {
                    void webviewRef.current?.loadURL(bm.url)
                  }
                }}
                style={{
                  border: 'none',
                  background: 'transparent',
                  color: 'inherit',
                  cursor: 'pointer',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  padding: 0,
                  fontSize: 12
                }}
                title={bm.isVideo ? `點擊以旗艦畫質播放：${bm.title}` : `開啟頻道／頁面：${bm.title}`}
              >
                {bm.isVideo ? '▶ ' : '★ '}
                {bm.title}
              </button>
              <button
                type="button"
                onClick={() => handleRemoveBookmark(bm.url)}
                title="移除書籤"
                style={{
                  border: 'none',
                  background: 'transparent',
                  color: 'inherit',
                  opacity: 0.55,
                  cursor: 'pointer',
                  padding: '0 2px',
                  fontSize: 12,
                  lineHeight: 1
                }}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      ) : null}

      {resolveError ? (
        <div
          style={{
            padding: '8px 12px',
            borderRadius: 8,
            background: 'rgba(239, 68, 68, 0.12)',
            border: '1px solid rgba(239, 68, 68, 0.35)',
            color: '#ef4444',
            fontSize: 12,
            flexShrink: 0
          }}
        >
          解析失敗：{resolveError}
        </div>
      ) : null}

      {/* 旗艦畫質播放器視圖 */}
      {resolved ? (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            borderRadius: 12,
            overflow: 'hidden',
            background: '#000',
            border: '1px solid var(--border)'
          }}
        >
          <div ref={playerHostRef} style={{ width: '100%', height: '100%' }} />
        </div>
      ) : null}

      {/* 內嵌 YouTube 瀏覽頁（切換到播放器時僅隱藏而不卸載，返回時保留原頁面位置與登入狀態） */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: resolved ? 'none' : 'flex',
          borderRadius: 12,
          overflow: 'hidden',
          border: '1px solid var(--border)',
          background: '#0f0f0f'
        }}
      >
        <webview
          ref={(el) => {
            webviewRef.current = el as ElectronWebviewElement | null
          }}
          src={YT_HOME}
          partition="persist:youtube"
          style={{ width: '100%', height: '100%', border: 'none' }}
        />
      </div>
    </div>
  )
}
