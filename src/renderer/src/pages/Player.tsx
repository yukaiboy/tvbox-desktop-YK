import Artplayer from 'artplayer'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { EmptyState } from '@/components/EmptyState'
import { AiSummary } from '@/components/AiSummary'
import { Poster } from '@/components/Poster'
import { Icon } from '@/components/icons'
import { detailKey, findSourceGroup, libraryKey, toFavoriteInput, useApp } from '@/store/useApp'
import { createArt } from '@/utils/artplayer'
import { isDirectMedia, isHls, pickPlayableLine } from '@/utils/media'
import { normalizeName } from '@/utils/normalize'

interface SkipMarkers {
  introSec?: number
  outroRemainSec?: number
}

const SKIP_STORAGE_KEY = 'tvbox:skip-markers-v1'

function readSkipMap(): Record<string, SkipMarkers> {
  try {
    const raw = localStorage.getItem(SKIP_STORAGE_KEY)
    return raw ? (JSON.parse(raw) as Record<string, SkipMarkers>) : {}
  } catch {
    return {}
  }
}

function saveSkipMarker(showKey: string, patch: SkipMarkers): void {
  if (!showKey) return
  const map = readSkipMap()
  const next = { ...(map[showKey] ?? {}), ...patch }
  if (!next.introSec) delete next.introSec
  if (!next.outroRemainSec) delete next.outroRemainSec
  if (!next.introSec && !next.outroRemainSec) delete map[showKey]
  else map[showKey] = next
  try {
    localStorage.setItem(SKIP_STORAGE_KEY, JSON.stringify(map))
  } catch {
    /* 忽略 */
  }
}

function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
}

export function Player(): JSX.Element {
  const params = useParams()
  const siteKey = params.siteKey ?? ''
  const vodId = params.vodId ?? ''
  const lineIndex = Number(params.lineIndex ?? 0) || 0
  const epIndex = Number(params.epIndex ?? 0) || 0

  const navigate = useNavigate()
  const sites = useApp((s) => s.sites)
  const details = useApp((s) => s.details)
  const loadDetail = useApp((s) => s.loadDetail)
  const settings = useApp((s) => s.settings)
  const notify = useApp((s) => s.notify)
  const searchResults = useApp((s) => s.search.results)
  const runSearch = useApp((s) => s.runSearch)
  const recordHistory = useApp((s) => s.recordHistory)
  const history = useApp((s) => s.history)
  const favorites = useApp((s) => s.favorites)
  const toggleFavorite = useApp((s) => s.toggleFavorite)
  const filterCommentary = settings?.filterCommentary ?? true
  const [favoriteBusy, setFavoriteBusy] = useState(false)
  const favorited = favorites.some(
    (f) => libraryKey(f.siteKey, f.vodId) === libraryKey(siteKey, vodId)
  )

  const containerRef = useRef<HTMLDivElement>(null)
  const artRef = useRef<Artplayer | null>(null)
  const preserveFsRef = useRef(false)

  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [hint, setHint] = useState('')
  const [finding, setFinding] = useState(false)
  /** 正在向解析介面換地址 */
  const [resolving, setResolving] = useState(false)
  /** 這一次是靠哪條路換出的地址，或者為什麼沒換出來 */
  const [resolveNote, setResolveNote] = useState('')
  /** 解析後的真實串流網址（供外部播放器使用） */
  const [resolvedUrl, setResolvedUrl] = useState('')
  /** 手動顯示嗅探視窗觸發器（遞增以重跑嗅探） */
  const [manualSniffTick, setManualSniffTick] = useState(0)
  const lastSniffUrlRef = useRef('')
  /** 續播提示（秒數，>0 時在左上角顯示「已從 XX:XX 續播 · 重頭播放」） */
  const [resumedAt, setResumedAt] = useState(0)
  /** 自動連播倒數（秒，null 表示未觸發） */
  const [autoNextSec, setAutoNextSec] = useState<number | null>(null)
  const autoNextTriggeredRef = useRef(false)
  const [skipVer, setSkipVer] = useState(0)
  /** 選集排序與長篇（>50 集）區間分頁 */
  const [epReversed, setEpReversed] = useState(false)
  const [epRangePage, setEpRangePage] = useState(0)

  const detail = details[detailKey(siteKey, vodId)]
  const site = sites.find((s) => s.key === siteKey)
  const line = detail?.lines[lineIndex]
  const episode = line?.episodes[epIndex]
  const showSkipKey = useMemo(
    () => (detail?.vod_name ? normalizeName(detail.vod_name) : `${siteKey}:${vodId}`),
    [detail?.vod_name, siteKey, vodId]
  )
  const skipMarkers = useMemo<SkipMarkers>(() => {
    void skipVer
    return readSkipMap()[showSkipKey] ?? {}
  }, [showSkipKey, skipVer])
  const skipMarkersRef = useRef<SkipMarkers>(skipMarkers)
  skipMarkersRef.current = skipMarkers

  // 取得本集上次觀看進度（秒）
  const savedPosition = useMemo(() => {
    for (const group of history) {
      for (const item of group.items) {
        if (
          item.siteKey === siteKey &&
          item.vodId === vodId &&
          item.lineIndex === lineIndex &&
          item.epIndex === epIndex
        ) {
          return item.position || 0
        }
      }
    }
    return 0
  }, [history, siteKey, vodId, lineIndex, epIndex])
  const savedPosRef = useRef(savedPosition)
  savedPosRef.current = savedPosition

  const referer = useMemo(() => {
    const api = site?.api ?? ''
    if (!/^https?:\/\//i.test(api)) return undefined
    try {
      return `${new URL(api).origin}/`
    } catch {
      return undefined
    }
  }, [site?.api])

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError('')
    loadDetail(siteKey, vodId)
      .then(() => {
        if (alive) setLoading(false)
      })
      .catch((err: Error) => {
        if (alive) {
          setError(err.message)
          setLoading(false)
        }
      })
    return () => {
      alive = false
    }
  }, [siteKey, vodId, loadDetail])

  // 換集時重建播放器例項：Artplayer 的 url 不支援熱切換 hls 流。
  //
  // 很多採集站的線路給的不是直連網址，而是一個分享頁地址（素博的 subyun 線路就是
  // https://play.xluuss.com/play/nelOoxJd 這種）。這種地址直接丟給 Artplayer 只會報錯，
  // 所以先讓主程序解析一遍：它通常自己讀一遍那個頁面就能拿到 m3u8，讀不出來才問解析介面。
  useEffect(() => {
    const el = containerRef.current
    if (!el || !episode) return
    el.innerHTML = ''
    setHint('')
    setError('')
    setResolving(false)
    setResolveNote('')
    setResolvedUrl('')
    setResumedAt(0)
    setAutoNextSec(null)
    autoNextTriggeredRef.current = false

    let alive = true
    let art: Artplayer | null = null
    let lastSaved = 0
    let resumeApplied = false
    let nextPreResolved = false
    const raw = episode.url

    // 觀看記錄：進播放頁就先記一條（position 0），之後由 timeupdate 定時重新整理進度。
    // 用 5 秒節流，否則 timeupdate 每 250ms 觸發一次會把 store 和磁碟寫爆。
    const save = (force = false): void => {
      if (!art) return
      const now = Date.now()
      if (!force && now - lastSaved < 5000) return
      lastSaved = now
      void recordHistory({
        siteKey,
        siteName: site?.name ?? siteKey,
        vodId,
        name: detail?.vod_name ?? siteKey,
        pic: detail?.vod_pic,
        lineIndex,
        epIndex,
        epName: episode.name,
        position: Math.floor(art.currentTime || 0),
        duration: Number.isFinite(art.duration) ? Math.floor(art.duration) : 0
      })
    }

    const mount = (url: string): void => {
      setResolvedUrl(url)
      const startWithUrl = (playUrl: string): void => {
        if (!alive) return
        const totalEps = line?.episodes.length ?? 0
        let epTag: string
        if (totalEps > 1) {
          const trimmed = episode.name?.trim() ?? ''
          const numMatch =
            trimmed.match(/^0*(\d+)$/) ?? trimmed.match(/^(?:第|EP|E)\s*0*(\d+)\s*[集話话期]?$/i)
          const curNum = numMatch ? Number(numMatch[1]) : epIndex + 1
          epTag = `${curNum}/${totalEps}`
        } else {
          epTag = episode.name?.trim() || `${epIndex + 1}/${Math.max(totalEps, 1)}`
        }
        const overlayTitle = detail ? `${detail.vod_name} · ${epTag}` : epTag
        art = createArt(el, { url: playUrl, title: overlayTitle, referer, accent: settings?.accent })
        artRef.current = art
        art.on('video:error', () => {
          setError('影片載入失敗，可能是地址已失效、需要 Referer，或者需要解析介面。')
        })
        if (preserveFsRef.current) {
          preserveFsRef.current = false
          art.on('ready', () => {
            if (art) art.fullscreen = true
          })
        }

        const tryApplyResumeOrIntro = (): void => {
          if (!art || resumeApplied) return
          const dur = Number.isFinite(art.duration) ? art.duration : 0
          if (dur <= 0) return
          resumeApplied = true
          const prevPos = savedPosRef.current
          const intro = skipMarkersRef.current.introSec ?? 0
          if (prevPos > 5 && dur - prevPos > 15) {
            const target = Math.max(prevPos, intro)
            art.currentTime = target
            setResumedAt(target)
          } else if (intro > 2 && dur - intro > 20) {
            art.currentTime = intro
            art.notice.show = `已自動跳過片頭（${formatClock(intro)}）`
          }
        }

        art.on('video:loadedmetadata', tryApplyResumeOrIntro)
        art.on('video:canplay', tryApplyResumeOrIntro)
        save(true)
        art.on('video:timeupdate', () => {
          save()
          if (!art) return
          const dur = Number.isFinite(art.duration) ? art.duration : 0
          // 下一集背景預熱：剩餘 45 秒內預解析下一集網址並預抓前 2 個分片，按 N 換集／自動連播幾乎秒開
          if (!nextPreResolved && dur > 50 && art.currentTime > 15 && dur - art.currentTime <= 45) {
            const nextEp = line?.episodes[epIndex + 1]
            if (nextEp?.url) {
              nextPreResolved = true
              if (isDirectMedia(nextEp.url)) {
                void window.api.stream?.warm(nextEp.url, referer)
              } else {
                void window.api.parse
                  .resolve(nextEp.url)
                  .then((r) => {
                    if (r.ok && r.url) void window.api.stream?.warm(r.url, referer)
                  })
                  .catch(() => undefined)
              }
            }
          }
          if (autoNextTriggeredRef.current) return
          const outro = skipMarkersRef.current.outroRemainSec ?? 0
          if (outro > 0 && dur > 60 && art.currentTime > 30 && dur - art.currentTime <= outro) {
            const hasNextEp = epIndex < (line?.episodes.length ?? 0) - 1
            if (hasNextEp) {
              autoNextTriggeredRef.current = true
              setAutoNextSec(3)
            }
          }
        })
        art.on('video:pause', () => save(true))
        art.on('video:ended', () => {
          save(true)
          if (art?.template.$player.dataset.sleepAfterEp === '1') {
            art.template.$player.dataset.sleepAfterEp = ''
            art.notice.show = '睡眠定時：本集已播畢，已停止自動連播'
            return
          }
          const hasNextEp = epIndex < (line?.episodes.length ?? 0) - 1
          if (hasNextEp && !autoNextTriggeredRef.current) {
            autoNextTriggeredRef.current = true
            setAutoNextSec(3)
          }
        })
      }

      // 透過本機高速併發預取代理（HLS 4 併發分片預取 / MP4 Range 分塊預取）消除單連線限速轉圈
      if (window.api?.stream?.proxyUrl && /^https?:\/\//i.test(url)) {
        void window.api.stream
          .proxyUrl(url, referer)
          .then((proxied) => startWithUrl(proxied || url))
          .catch(() => startWithUrl(url))
      } else {
        startWithUrl(url)
      }
    }

    const boot = async (): Promise<void> => {
      if (isDirectMedia(raw)) {
        mount(raw)
        return
      }
      setResolving(true)
      const isManual = manualSniffTick > 0 && lastSniffUrlRef.current === raw
      try {
        const r = await window.api.parse.resolve(raw, { sniffVisible: isManual })
        if (!alive) return
        if (r.ok) {
          setResolveNote(
            r.direct
              ? '這個地址本來就是直連網址'
              : `「${r.parseName ?? '解析介面'}」換出了播放地址 · ${r.ms}ms`
          )
          mount(r.url)
        } else {
          setResolveNote(r.error ?? '沒能換出播放地址')
          setError(`這條線路給的不是直連網址，也沒能解析出播放地址：${r.error ?? ''}`)
        }
      } catch (err) {
        if (alive) setError((err as Error).message)
      } finally {
        if (alive) setResolving(false)
      }
    }
    void boot()

    return () => {
      alive = false
      artRef.current = null
      art?.destroy(false)
    }
    // 依賴只留 url / referer / accent：把 detail 的欄位放進依賴會讓詳情載入完成後
    // 重建播放器例項，正在播的流會被打斷。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [episode?.url, referer, settings?.accent, manualSniffTick])

  const openExternal = useCallback(async (): Promise<void> => {
    if (!episode) return
    try {
      const result = await window.api.player.open(
        resolvedUrl || episode.url,
        `${detail?.vod_name ?? ''} ${episode.name}`.trim()
      )
      notify(`已交給外部播放器：${result.player.split(/[\\/]/).pop()}`, 'success')
    } catch (err) {
      notify((err as Error).message, 'danger')
    }
  }, [episode, resolvedUrl, detail?.vod_name, notify])

  /** 把地址丟給系統預設瀏覽器 / 下載器 */
  const openInBrowser = useCallback(async (): Promise<void> => {
    if (!episode) return
    try {
      await window.api.openExternal(episode.url)
      notify('已用系統預設瀏覽器開啟這個地址', 'success')
    } catch (err) {
      notify((err as Error).message, 'danger')
    }
  }, [episode, notify])

  /**
   * 同一部影片的全部片源，用來在播放頁直接換源。
   * 當前這條永遠排第一個（即使它沒出現在搜尋結果裡）。
   */
  const sources = useMemo(() => {
    if (!detail) return []
    const siteNames = new Map(sites.map((s) => [s.key, s.name]))
    return findSourceGroup(
      searchResults,
      { siteKey, vodId, vodName: detail.vod_name },
      siteNames,
      filterCommentary
    )
  }, [searchResults, detail, siteKey, vodId, sites, filterCommentary])

  /** 直接開啟播放頁（沒走過搜尋）時，按片名現搜一次來找其它片源 */
  const findSources = useCallback(async (): Promise<void> => {
    if (!detail?.vod_name) return
    setFinding(true)
    try {
      await runSearch(detail.vod_name)
    } finally {
      setFinding(false)
    }
  }, [detail?.vod_name, runSearch])

  // 從別的片源切過來時連結只帶 /0/0，而第 0 條線路常常是網頁分享頁。
  // 只在「第 0 線路 + 第 0 集 + 當前地址不是直連網址」時自動糾一次，
  // 使用者自己選的線路不會被改掉。
  const autoFixed = useRef('')
  useEffect(() => {
    if (!detail || lineIndex !== 0 || epIndex !== 0) return
    const key = detailKey(siteKey, vodId)
    if (autoFixed.current === key) return
    if (isDirectMedia(detail.lines[0]?.episodes[0]?.url ?? '')) return
    const better = pickPlayableLine(detail.lines)
    if (better === 0) return
    autoFixed.current = key
    navigate(`/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${better}/0`, {
      replace: true
    })
  }, [detail, lineIndex, epIndex, siteKey, vodId, navigate])

  // 當前線路放不了、但另一條線路看起來是直連網址時，給一個一鍵切換的入口。
  // 這個 useMemo 必須在下面任何提前 return 之前，否則會打亂 hooks 順序。
  const direct = isDirectMedia(episode?.url ?? '')
  const betterLine = useMemo(() => {
    if (direct || !detail) return -1
    const i = pickPlayableLine(detail.lines)
    return i !== lineIndex && isDirectMedia(detail.lines[i]?.episodes[0]?.url ?? '') ? i : -1
  }, [direct, detail, lineIndex])

  const totalEps = line?.episodes.length ?? 0
  const EP_PAGE_SIZE = 50
  useEffect(() => {
    setEpRangePage(Math.floor(epIndex / EP_PAGE_SIZE))
  }, [epIndex, siteKey, vodId, lineIndex])
  const goToEpisode = useCallback(
    (index: number, keepFs = false): void => {
      if (keepFs && document.fullscreenElement) {
        preserveFsRef.current = true
      }
      navigate(
        `/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${lineIndex}/${index}`
      )
    },
    [navigate, siteKey, vodId, lineIndex]
  )

  // 續播浮動提示 6 秒後自動淡出
  useEffect(() => {
    if (resumedAt <= 0) return
    const t = window.setTimeout(() => setResumedAt(0), 6000)
    return () => window.clearTimeout(t)
  }, [resumedAt])

  // 播完／片尾自動連播 3 秒倒數（維持全螢幕狀態）
  useEffect(() => {
    if (autoNextSec === null) return
    if (autoNextSec <= 0) {
      setAutoNextSec(null)
      if (epIndex < totalEps - 1) goToEpisode(epIndex + 1, true)
      return
    }
    const t = window.setTimeout(() => setAutoNextSec((s) => (s === null ? null : s - 1)), 1000)
    return () => window.clearTimeout(t)
  }, [autoNextSec, epIndex, totalEps, goToEpisode])

  // Windows 實體媒體鍵整合（Media Session API：劇名、集數、海報與上一集／下一集控制）
  useEffect(() => {
    if (!('mediaSession' in navigator) || !detail || !episode) return
    navigator.mediaSession.metadata = new MediaMetadata({
      title: detail.vod_name,
      artist: `${episode.name}${site?.name ? ` · ${site.name}` : ''}`,
      album: line?.name || 'TVBox Y.K',
      artwork: detail.vod_pic ? [{ src: detail.vod_pic }] : []
    })
    navigator.mediaSession.setActionHandler('play', () => void artRef.current?.play())
    navigator.mediaSession.setActionHandler('pause', () => artRef.current?.pause())
    navigator.mediaSession.setActionHandler(
      'previoustrack',
      epIndex > 0 ? () => goToEpisode(epIndex - 1, true) : null
    )
    navigator.mediaSession.setActionHandler(
      'nexttrack',
      epIndex < totalEps - 1 ? () => goToEpisode(epIndex + 1, true) : null
    )
    return () => {
      navigator.mediaSession.setActionHandler('previoustrack', null)
      navigator.mediaSession.setActionHandler('nexttrack', null)
    }
  }, [detail, episode, site?.name, line?.name, epIndex, totalEps, goToEpisode])

  // 鍵盤快捷鍵：N 下一集 / P 上一集（同時比對 e.code 相容中文輸入法）
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.ctrlKey || e.altKey || e.metaKey) return
      const target = e.target
      if (
        target instanceof HTMLElement &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return
      }
      if ((e.key === 'n' || e.key === 'N' || e.code === 'KeyN') && epIndex < totalEps - 1) {
        e.preventDefault()
        goToEpisode(epIndex + 1, true)
      } else if ((e.key === 'p' || e.key === 'P' || e.code === 'KeyP') && epIndex > 0) {
        e.preventDefault()
        goToEpisode(epIndex - 1, true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [epIndex, totalEps, goToEpisode])

  if (loading && !detail) {
    return (
      <div className="page">
        <div className="detail-loading">
          <span className="spin" />
          正在準備播放…
        </div>
      </div>
    )
  }

  if (error && !detail) {
    return (
      <div className="page">
        <EmptyState
          icon={<Icon name="alert" size={26} />}
          title="無法播放"
          desc={error}
          actions={
            <button type="button" className="btn" onClick={() => navigate(-1)}>
              返回
            </button>
          }
        />
      </div>
    )
  }

  if (!detail || !episode) {
    return (
      <div className="page">
        <EmptyState
          icon={<Icon name="screen-off" size={26} />}
          title="找不到這一集"
          desc="線路或劇集可能已經變更，回到詳情頁重新選擇。"
          actions={
            <Link
              className="btn btn-primary"
              to={`/detail/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}`}
            >
              回到詳情頁
            </Link>
          }
        />
      </div>
    )
  }

  const episodes = line?.episodes ?? []
  const prev = epIndex > 0 ? epIndex - 1 : -1
  const next = epIndex < episodes.length - 1 ? epIndex + 1 : -1
  const goTo = (index: number): void => goToEpisode(index, false)

  const setIntroHere = (): void => {
    const cur = Math.floor(artRef.current?.currentTime || 0)
    if (cur <= 0) {
      notify('請在影片播放到片頭結束處再點擊設定', 'warn')
      return
    }
    saveSkipMarker(showSkipKey, { introSec: cur })
    setSkipVer((v) => v + 1)
    notify(`已為「${detail.vod_name}」設定跳過片頭：${formatClock(cur)}`, 'success')
  }

  const clearIntro = (): void => {
    saveSkipMarker(showSkipKey, { introSec: 0 })
    setSkipVer((v) => v + 1)
    notify('已清除片頭跳過設定', 'info')
  }

  const setOutroHere = (): void => {
    const art = artRef.current
    const dur = art && Number.isFinite(art.duration) ? art.duration : 0
    const cur = art?.currentTime || 0
    const remain = Math.floor(dur - cur)
    if (dur <= 0 || remain <= 5) {
      notify('請在影片播放到片尾開始處再點擊設定', 'warn')
      return
    }
    saveSkipMarker(showSkipKey, { outroRemainSec: remain })
    setSkipVer((v) => v + 1)
    notify(`已為「${detail.vod_name}」設定片尾提前連播：剩餘 ${formatClock(remain)}`, 'success')
  }

  const clearOutro = (): void => {
    saveSkipMarker(showSkipKey, { outroRemainSec: 0 })
    setSkipVer((v) => v + 1)
    notify('已清除片尾跳過設定', 'info')
  }

  return (
    <div className="page page-player">
      <div className="detail-head">
        <button type="button" className="btn btn-sm" onClick={() => navigate(-1)}>
          <Icon name="chevron-left" size={14} /> 返回
        </button>
        <span className="detail-title-inline" title={detail.vod_name}>
          {detail.vod_name}
        </span>
        <span className="text-3 fs-12">
          {line?.name} · {episode.name}
        </span>
      </div>

      <div className="player-layout">
        <div className="player-main">
          <div className="player-stage">
            <div ref={containerRef} className="player-stage-inner" />
            {resumedAt > 0 ? (
              <div
                style={{
                  position: 'absolute',
                  top: 14,
                  left: 14,
                  zIndex: 45,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '6px 12px',
                  borderRadius: 8,
                  background: 'rgba(15, 23, 42, 0.82)',
                  backdropFilter: 'blur(8px)',
                  color: '#f8fafc',
                  fontSize: 12
                }}
              >
                <span>已從 {formatClock(resumedAt)} 續播</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                  onClick={() => {
                    if (artRef.current) artRef.current.currentTime = 0
                    setResumedAt(0)
                  }}
                >
                  重頭播放
                </button>
              </div>
            ) : null}
            {autoNextSec !== null && next >= 0 ? (
              <div
                style={{
                  position: 'absolute',
                  right: 16,
                  bottom: 64,
                  zIndex: 46,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '8px 12px',
                  borderRadius: 10,
                  background: 'rgba(15, 23, 42, 0.88)',
                  backdropFilter: 'blur(10px)',
                  border: '1px solid rgba(255,255,255,0.16)',
                  color: '#f8fafc',
                  fontSize: 12.5
                }}
              >
                <span>
                  {autoNextSec} 秒後播放「{episodes[next]?.name ?? '下一集'}」
                </span>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => {
                    setAutoNextSec(null)
                    goToEpisode(next, true)
                  }}
                >
                  立即播放
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setAutoNextSec(null)}
                >
                  取消
                </button>
              </div>
            ) : null}
            {resolving ? (
              <div className="player-stage-note">
                <span className="spin" />
                這條線路給的不是直連網址，正在換播放地址…
              </div>
            ) : null}
          </div>

          {!resolving && resolveNote ? (
            <div className="player-note">
              <Icon name="info" size={13} />
              {resolveNote}
            </div>
          ) : null}

          <div className="player-bar">
            <button
              type="button"
              className="btn btn-sm"
              disabled={prev < 0}
              onClick={() => goTo(prev)}
            >
              <Icon name="chevron-left" size={13} /> 上一集
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={next < 0}
              title="下一集（快捷鍵 N）"
              onClick={() => goTo(next)}
            >
              下一集 <Icon name="chevron-right" size={13} />
            </button>
            {skipMarkers.introSec ? (
              <button
                type="button"
                className="btn btn-sm"
                title="點擊清除本劇片頭跳過"
                onClick={clearIntro}
              >
                片頭 {formatClock(skipMarkers.introSec)} ×
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-sm"
                title="將目前播放時間設為本劇片頭結束點（換集自動跳過）"
                onClick={setIntroHere}
              >
                設片頭
              </button>
            )}
            {skipMarkers.outroRemainSec ? (
              <button
                type="button"
                className="btn btn-sm"
                title="點擊清除本劇片尾跳過"
                onClick={clearOutro}
              >
                片尾 {formatClock(skipMarkers.outroRemainSec)} ×
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-sm"
                title="將目前剩餘時間設為本劇片尾長度（播放至此自動倒數連播）"
                onClick={setOutroHere}
              >
                設片尾
              </button>
            )}
            <span className="grow" />
            {!direct ? (
              <button
                type="button"
                className="btn btn-sm"
                disabled={resolving}
                title="開啟可視瀏覽器視窗手動點擊播放或處理驗證，抓到串流後將自動切回內建播放器"
                onClick={() => {
                  lastSniffUrlRef.current = episode.url
                  setManualSniffTick((n) => n + 1)
                }}
              >
                <Icon name="monitor" size={13} /> 顯示嗅探視窗
              </button>
            ) : null}
            <button
              type="button"
              className={`btn btn-sm${favorited ? ' btn-primary' : ''}`}
              disabled={favoriteBusy}
              onClick={() => {
                setFavoriteBusy(true)
                void toggleFavorite(toFavoriteInput(detail)).finally(() => setFavoriteBusy(false))
              }}
            >
              <Icon name="star" size={13} /> {favorited ? '已收藏' : '收藏'}
            </button>
            <button type="button" className="btn btn-sm" onClick={() => void openExternal()}>
              <Icon name="external" size={13} /> 外部播放器
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                void navigator.clipboard.writeText(episode.url).then(
                  () => setHint('地址已複製到剪貼簿'),
                  () => setHint('複製失敗，可以手動選中下面的地址')
                )
              }}
            >
              <Icon name="link" size={13} /> 複製地址
            </button>
          </div>

          {error ? <div className="banner banner-danger">{error}</div> : null}

          {!direct && betterLine >= 0 ? (
            <div className="banner banner-info">
              這條線路放不出來時，可以試試
              <Link
                to={`/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${betterLine}/0`}
              >
                「{detail.lines[betterLine].name}」
              </Link>
            </div>
          ) : null}

          {hint ? <div className="banner banner-info">{hint}</div> : null}

          <button
            type="button"
            className="player-url mono"
            title={`點選用系統預設瀏覽器開啟：\n${episode.url}`}
            onClick={() => void openInBrowser()}
          >
            <span className="player-url-text">{episode.url}</span>
            <span className="player-url-go">
              <Icon name="external" size={12} />
              瀏覽器開啟
            </span>
          </button>

          {/* key 帶上集號：換集時直接重建元件，總結結果不會串到下一集 */}
          <AiSummary
            key={`${siteKey}/${vodId}/${lineIndex}/${epIndex}`}
            hasKey={(settings?.ai?.apiKey ?? '').trim().length > 0}
            getVideo={() => artRef.current?.video ?? null}
            input={{
              vodName: detail.vod_name,
              typeName: detail.type_name,
              year: detail.vod_year,
              area: detail.vod_area,
              actor: detail.vod_actor,
              director: detail.vod_director,
              score: detail.vod_score,
              remarks: detail.vod_remarks,
              content: detail.vod_content,
              epName: episode.name,
              epIndex,
              epTotal: episodes.length,
              lineName: line?.name
            }}
          />
        </div>

        <aside className="player-side">
          <div className="player-side-head">
            <Poster src={detail.vod_pic} name={detail.vod_name} className="poster-side" />
            <div>
              <div className="player-side-title">{detail.vod_name}</div>
              <div className="text-3 fs-12">{line?.name}</div>
              <div className="text-3 fs-12">
                第 {epIndex + 1} / {episodes.length} 集
              </div>
            </div>
          </div>

          <div className="player-sources">
            <div className="player-side-label">
              <span>片源</span>
              {sources.length > 1 ? (
                <span className="text-3 fs-12">{sources.length} 個</span>
              ) : null}
            </div>
            {sources.length > 1 ? (
              <div className="source-chips">
                {sources.map((v) => {
                  const active = v.siteKey === siteKey && v.vod_id === vodId
                  const title = v.vod_name && v.vod_name !== detail.vod_name
                    ? `${v.siteName}（該源片名：${v.vod_name}）`
                    : v.siteName
                  return active ? (
                    <span
                      key={`${v.siteKey}/${v.vod_id}`}
                      className="chip chip-source active"
                      title={`${title} · 正在看`}
                    >
                      <Icon name="check" size={12} />
                      {v.siteName}
                    </span>
                  ) : (
                    <Link
                      key={`${v.siteKey}/${v.vod_id}`}
                      className="chip chip-source"
                      title={`${title} · 點一下換到這個源`}
                      to={`/play/${encodeURIComponent(v.siteKey)}/${encodeURIComponent(v.vod_id)}/0/0`}
                    >
                      {v.siteName}
                    </Link>
                  )
                })}
              </div>
            ) : (
              <div className="player-sources-empty">
                <span className="text-3 fs-12">只找到這一個片源</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={finding}
                  onClick={() => void findSources()}
                >
                  {finding ? <span className="spin" /> : <Icon name="search" size={13} />} 找其它片源
                </button>
              </div>
            )}
          </div>

          <div className="player-side-label" style={{ marginTop: 6 }}>
            <span>選集（{episodes.length}）</span>
            {episodes.length > 1 ? (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ height: 22, padding: '0 6px', fontSize: 11 }}
                onClick={() => setEpReversed((v) => !v)}
              >
                {epReversed ? '倒序' : '正序'}
              </button>
            ) : null}
          </div>

          {episodes.length > EP_PAGE_SIZE ? (
            <div className="chips" style={{ marginBottom: 8 }}>
              {Array.from({ length: Math.ceil(episodes.length / EP_PAGE_SIZE) }, (_, pIdx) => {
                const start = pIdx * EP_PAGE_SIZE + 1
                const end = Math.min(episodes.length, (pIdx + 1) * EP_PAGE_SIZE)
                return (
                  <button
                    key={pIdx}
                    type="button"
                    className={`chip${epRangePage === pIdx ? ' active' : ''}`}
                    style={{ height: 22, fontSize: 11, padding: '0 7px' }}
                    onClick={() => setEpRangePage(pIdx)}
                  >
                    {start}-{end}
                  </button>
                )
              })}
            </div>
          ) : null}

          <div className="player-episodes">
            {(() => {
              const sliced =
                episodes.length > EP_PAGE_SIZE
                  ? episodes.slice(epRangePage * EP_PAGE_SIZE, (epRangePage + 1) * EP_PAGE_SIZE)
                  : episodes
              const ordered = epReversed ? [...sliced].reverse() : sliced
              return ordered.map((ep) => (
                <button
                  key={`${ep.index}-${ep.url}`}
                  type="button"
                  className={`episode episode-sm ${ep.index === epIndex ? 'active' : ''}`}
                  onClick={() => goTo(ep.index)}
                  title={ep.name}
                >
                  {ep.name}
                </button>
              ))
            })()}
          </div>
        </aside>
      </div>
    </div>
  )
}
