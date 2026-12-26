import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { EmptyState } from '@/components/EmptyState'
import { Poster } from '@/components/Poster'
import { Icon } from '@/components/icons'
import { detailKey, findSourceGroup, libraryKey, toFavoriteInput, useApp } from '@/store/useApp'
import { pickPlayableLine } from '@/utils/media'

/** 從列表頁/收藏/歷史裡先湊出來的一份「已知資訊」，用來把詳情頁的頭幾秒填滿 */
interface PreviewInfo {
  name: string
  pic?: string
  remarks?: string
  score?: string
}

export function Detail(): JSX.Element {
  const { siteKey = '', vodId = '' } = useParams()
  const navigate = useNavigate()
  const sites = useApp((s) => s.sites)
  const details = useApp((s) => s.details)
  const loadDetail = useApp((s) => s.loadDetail)
  const searchResults = useApp((s) => s.search.results)
  const browseResults = useApp((s) => s.browse.results)
  const filterCommentary = useApp((s) => s.settings?.filterCommentary ?? true)
  const favorites = useApp((s) => s.favorites)
  const history = useApp((s) => s.history)
  const toggleFavorite = useApp((s) => s.toggleFavorite)

  /**
   * 從搜尋頁點進來時資料在 search.results，從分類瀏覽點進來時在 browse.results。
   * 兩個都要看，否則分類瀏覽進來的詳情頁既拿不到片源列表、也沒有可用的已知資訊。
   */
  const crossResults = useMemo(() => {
    const hasSite = (rs: typeof searchResults): boolean => rs.some((r) => r.siteKey === siteKey)
    if (hasSite(searchResults)) return searchResults
    if (hasSite(browseResults)) return browseResults
    return searchResults
  }, [searchResults, browseResults, siteKey])

  const [favoriteBusy, setFavoriteBusy] = useState(false)

  const key = detailKey(siteKey, vodId)
  const detail = details[key]
  const site = sites.find((s) => s.key === siteKey)
  const favorited = favorites.some((f) => libraryKey(f.siteKey, f.vodId) === libraryKey(siteKey, vodId))

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [lineIndex, setLineIndex] = useState(0)
  const [descOpen, setDescOpen] = useState(false)
  const [reversed, setReversed] = useState(false)

  /**
   * 點進來的那張卡上其實已經有片名、海報、備註了 —— 先拿它把詳情頁畫出來。
   *
   * 詳情要等一到三秒（一個站點一次請求），以前這段時間只有一個轉圈，
   * 頁面看上去像卡住了。搜尋/分類的結果、收藏、觀看歷史都留著這些欄位，
   * 按優先順序找一遍；都沒有（比如直接重新整理詳情頁）才回退到骨架屏。
   */
  const preview = useMemo<PreviewInfo | null>(() => {
    for (const r of crossResults) {
      if (r.siteKey !== siteKey) continue
      const hit = r.list.find((v) => v.vod_id === vodId)
      if (hit) {
        return {
          name: hit.vod_name,
          pic: hit.vod_pic,
          remarks: hit.vod_remarks,
          score: hit.vod_score
        }
      }
    }
    const fav = favorites.find((f) => f.siteKey === siteKey && f.vodId === vodId)
    if (fav) return { name: fav.name, pic: fav.pic, remarks: fav.remarks, score: fav.score }
    for (const g of history) {
      const h = g.items.find((i) => i.siteKey === siteKey && i.vodId === vodId)
      if (h) return { name: h.name, pic: h.pic }
    }
    return null
  }, [crossResults, favorites, history, siteKey, vodId])

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError('')
    setLineIndex(0)
    setDescOpen(false)
    loadDetail(siteKey, vodId)
      .then((d) => {
        if (!alive) return
        // 預設選中第一條「地址看起來能直接播」的線路，避免落到分享頁上黑屏
        const pickedLineIdx = pickPlayableLine(d.lines)
        setLineIndex(pickedLineIdx)
        setLoading(false)

        // 詳情頁背景預熱：悄悄預解析即將播放的那一集（續播集或第 1 集）並預抓前 2 個分片，按播放幾乎秒開
        const pickedLine = d.lines[pickedLineIdx]
        const firstEp = pickedLine?.episodes[0]
        if (firstEp?.url && window.api?.stream?.warm) {
          const epUrl = firstEp.url
          const isDirect = /\.(m3u8|mp4|flv|mkv|ts|avi|mov|webm|m4v)(\?|#|$)/i.test(epUrl)
          if (isDirect) {
            void window.api.stream.warm(epUrl)
          } else {
            void window.api.parse
              .resolve(epUrl)
              .then((r) => {
                if (r.ok && r.url) void window.api.stream.warm(r.url)
              })
              .catch(() => undefined)
          }
        }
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

  const line = detail?.lines[lineIndex]
  const episodes = useMemo(
    () => (line ? (reversed ? [...line.episodes].reverse() : line.episodes) : []),
    [line, reversed]
  )

  /**
   * 同一部影片的全部片源。搜尋結果裡歸一化片名相同的就是同一部，
   * 當前這條永遠排在第一個（即使它沒出現在搜尋結果裡）。
   */
  const sources = useMemo(() => {
    if (!detail) return []
    const siteNames = new Map(sites.map((s) => [s.key, s.name]))
    return findSourceGroup(
      crossResults,
      { siteKey, vodId, vodName: detail.vod_name },
      siteNames,
      filterCommentary
    )
  }, [crossResults, detail, siteKey, vodId, sites, filterCommentary])

  if (loading && !detail) {
    return (
      <div className="page">
        <div className="detail-head">
          <button type="button" className="btn btn-sm" onClick={() => navigate(-1)}>
            <Icon name="chevron-left" size={14} /> 返回
          </button>
          <span className="text-3 fs-12">
            {site?.name ?? siteKey}
            {site?.sourceName ? ` · ${site.sourceName}` : ''}
          </span>
        </div>

        <div className="detail-hero">
          <Poster src={preview?.pic} name={preview?.name ?? ''} className="poster-detail" />
          <div className="detail-info">
            <h1 className="detail-title">
              {preview?.name ?? <span className="skeleton sk-title" />}
            </h1>
            <div className="detail-meta">
              {preview?.score && Number(preview.score) > 0 ? (
                <span className="detail-score">{Number(preview.score).toFixed(1)}</span>
              ) : null}
              {preview?.remarks ? <span className="tag tag-outline">{preview.remarks}</span> : null}
            </div>
            <div className="detail-pending">
              <span className="spin" /> 正在獲取線路與劇集…
            </div>
          </div>
        </div>

        <div className="section">
          <div className="section-head">
            <div className="section-title">選集</div>
            <span className="text-3 fs-12">正在獲取劇集列表…</span>
          </div>
          <div className="episode-grid">
            {Array.from({ length: 24 }, (_, i) => (
              <span key={i} className="skeleton sk-ep" />
            ))}
          </div>
        </div>
      </div>
    )
  }

  if (error && !detail) {
    return (
      <div className="page">
        <div className="page-head">
          <div>
            <div className="page-title">影片詳情</div>
            <div className="page-sub">{site?.name ?? siteKey}</div>
          </div>
        </div>
        <EmptyState
          icon={<Icon name="alert" size={26} />}
          title="獲取詳情失敗"
          desc={error}
          actions={
            <>
              <button type="button" className="btn" onClick={() => navigate(-1)}>
                返回
              </button>
              <Link className="btn" to="/sites">
                檢查影視源
              </Link>
            </>
          }
        />
      </div>
    )
  }

  if (!detail) return <div className="page" />

  const meta = [
    detail.vod_year,
    detail.vod_area,
    detail.type_name,
    detail.vod_remarks
  ].filter(Boolean)

  return (
    <div className="page">
      <div className="detail-head">
        <button type="button" className="btn btn-sm" onClick={() => navigate(-1)}>
          <Icon name="chevron-left" size={14} /> 返回
        </button>
        <span className="text-3 fs-12">
          {detail.siteName}
          {site?.sourceName ? ` · ${site.sourceName}` : ''}
        </span>
      </div>

      <div className="detail-hero">
        <Poster src={detail.vod_pic} name={detail.vod_name} className="poster-detail" />
        <div className="detail-info">
          <h1 className="detail-title">{detail.vod_name}</h1>
          <div className="detail-meta">
            {detail.vod_score && Number(detail.vod_score) > 0 ? (
              <span className="detail-score">{Number(detail.vod_score).toFixed(1)}</span>
            ) : null}
            {meta.map((m) => (
              <span key={m} className="tag tag-outline">
                {m}
              </span>
            ))}
          </div>

          {detail.vod_director || detail.vod_actor ? (
            <div className="detail-crew">
              {detail.vod_director ? (
                <div>
                  <span className="text-3">導演</span> {detail.vod_director}
                </div>
              ) : null}
              {detail.vod_actor ? (
                <div>
                  <span className="text-3">主演</span> {detail.vod_actor}
                </div>
              ) : null}
            </div>
          ) : null}

          {detail.vod_content ? (
            <div className={`detail-desc ${descOpen ? 'open' : ''}`}>
              {detail.vod_content}
              <button type="button" className="detail-desc-toggle" onClick={() => setDescOpen((v) => !v)}>
                {descOpen ? '收起' : '展開'}
              </button>
            </div>
          ) : null}

          {detail.lines.length ? (
            <div className="detail-actions">
              <Link
                className="btn btn-primary"
                to={`/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${lineIndex}/0`}
              >
                <Icon name="play" size={15} /> 立即播放
              </Link>
              <button
                type="button"
                className={`btn${favorited ? ' btn-ghost' : ''}`}
                disabled={favoriteBusy}
                onClick={() => {
                  setFavoriteBusy(true)
                  void toggleFavorite(toFavoriteInput(detail)).finally(() => setFavoriteBusy(false))
                }}
              >
                <Icon name="star" size={15} />
                {favorited ? '已收藏' : '收藏'}
              </button>
              <span className="text-3 fs-12">
                共 {detail.lines.length} 條線路，{detail.lines.reduce((n, l) => n + l.episodes.length, 0)} 個劇集
              </span>
            </div>
          ) : (
            <div className="banner banner-warn" style={{ marginTop: 8 }}>
              這個站點沒有返回可播放的劇集地址，換一個來源試試。
            </div>
          )}

          {sources.length > 1 ? (
            <div className="detail-alts">
              <span className="text-3 fs-12">還有 {sources.length - 1} 個片源</span>
              <Link className="detail-alts-jump" to="#source-picker" onClick={(e) => {
                e.preventDefault()
                document.getElementById('source-picker')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
              }}>
                在下面選一個片源
              </Link>
            </div>
          ) : null}
        </div>
      </div>

      {sources.length > 1 ? (
        <div className="section" id="source-picker">
          <div className="section-head">
            <div className="section-title">選擇片源</div>
            <span className="text-3 fs-12">
              同一部影片在 {sources.length} 個站點上都有，點一下換源，選集進度會重新載入
            </span>
          </div>
          <div className="source-list">
            {sources.map((v) => {
              const active = v.siteKey === siteKey && v.vod_id === vodId
              const body = (
                <>
                  <span className={`source-icon ${active ? 'on' : ''}`}>
                    <Icon name={active ? 'check' : 'play'} size={14} />
                  </span>
                  <div className="source-main">
                    <div className="source-name">
                      {v.siteName}
                      {active ? <span className="tag tag-accent">正在看</span> : null}
                    </div>
                    <div className="source-sub">
                      {v.vod_remarks || (active ? '當前來源' : '點一下切到這個來源')}
                      {v.vod_name && v.vod_name !== detail.vod_name ? (
                        <span className="source-alias">該源片名：{v.vod_name}</span>
                      ) : null}
                    </div>
                  </div>
                  {active ? null : (
                    <span className="source-go">
                      切換 <Icon name="chevron-right" size={13} />
                    </span>
                  )}
                </>
              )
              return active ? (
                <div key={`${v.siteKey}::${v.vod_id}`} className="source-item active">
                  {body}
                </div>
              ) : (
                <Link
                  key={`${v.siteKey}::${v.vod_id}`}
                  className="source-item"
                  to={`/detail/${encodeURIComponent(v.siteKey)}/${encodeURIComponent(v.vod_id)}`}
                >
                  {body}
                </Link>
              )
            })}
          </div>
        </div>
      ) : null}

      {detail.lines.length ? (
        <div className="section">
          <div className="section-head">
            <div className="section-title">選集</div>
            <button type="button" className="btn btn-sm" onClick={() => setReversed((v) => !v)}>
              <Icon name="filter" size={13} /> {reversed ? '正序' : '倒序'}
            </button>
          </div>

          {detail.lines.length > 1 ? (
            <div className="chips">
              {detail.lines.map((l, i) => (
                <button
                  key={`${l.name}-${i}`}
                  type="button"
                  className={`chip ${i === lineIndex ? 'active' : ''}`}
                  onClick={() => setLineIndex(i)}
                >
                  {l.name}
                  <span className="chip-count">{l.episodes.length}</span>
                </button>
              ))}
            </div>
          ) : null}

          <div className="episode-grid">
            {episodes.map((ep) => (
              <Link
                key={`${ep.index}-${ep.url}`}
                className="episode"
                to={`/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${lineIndex}/${ep.index}`}
                title={ep.name}
              >
                {ep.name}
              </Link>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}
