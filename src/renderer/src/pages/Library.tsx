import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import type { FavoriteItem, HistoryGroup, HistoryItem } from '@shared/types'
import { EmptyState } from '@/components/EmptyState'
import { Poster } from '@/components/Poster'
import { Icon } from '@/components/icons'
import { libraryKey, useApp } from '@/store/useApp'
import { formatClock, relativeTime, watchPercent } from '@/utils/format'
import { normalizeName } from '@/utils/normalize'

type Tab = 'favorites' | 'history'

/** 從「更新至185集」「第54集」等文字中解析出集數數字，供與已看進度比對是否出新集 */
function extractEpNumber(text?: string): number {
  if (!text) return 0
  const m = text.match(/(\d+)\s*[集话話期]?/)
  return m ? Number(m[1]) || 0 : 0
}

export function Library(): JSX.Element {
  const favorites = useApp((s) => s.favorites)
  const history = useApp((s) => s.history)
  const loadLibrary = useApp((s) => s.loadLibrary)
  const clearFavorites = useApp((s) => s.clearFavorites)
  const clearHistory = useApp((s) => s.clearHistory)
  const removeFavorite = useApp((s) => s.removeFavorite)
  const removeHistory = useApp((s) => s.removeHistory)
  const notify = useApp((s) => s.notify)
  const [tab, setTab] = useState<Tab>('favorites')
  const [kw, setKw] = useState('')
  const [checkingUpdates, setCheckingUpdates] = useState(false)
  // 同一部劇在多個源上看過時，記住使用者在每一組裡手動選了哪個源
  const [pick, setPick] = useState<Record<string, string>>({})

  /** 以站點+ID 與歸一化片名建立歷史速查表，讓收藏卡能直接顯示進度並一鍵續播 */
  const historyLookup = useMemo(() => {
    const byKey = new Map<string, HistoryItem>()
    const byName = new Map<string, HistoryItem>()
    for (const g of history) {
      if (g.items[0]) byName.set(g.key, g.items[0])
      for (const item of g.items) {
        byKey.set(libraryKey(item.siteKey, item.vodId), item)
      }
    }
    return { byKey, byName }
  }, [history])

  /** 這一組當前要展示哪一條：預設是最近看過的那條，使用者點過就以點過的為準 */
  const shownOf = (group: HistoryGroup): HistoryItem => {
    const want = pick[group.key]
    if (want) {
      const hit = group.items.find((i) => libraryKey(i.siteKey, i.vodId) === want)
      if (hit) return hit
    }
    return group.items[0]
  }

  useEffect(() => {
    void loadLibrary()
    // 進入收藏頁時自動在背景檢查一次最新集數（主程序內建 10 分鐘冷卻，不拖慢開啟）
    let alive = true
    void window.api?.library
      ?.checkUpdates(false)
      .then(() => {
        if (alive) void loadLibrary()
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [loadLibrary])

  const handleManualCheckUpdates = async (): Promise<void> => {
    if (checkingUpdates) return
    setCheckingUpdates(true)
    try {
      await window.api.library.checkUpdates(true)
      await loadLibrary()
      notify('已更新所有收藏劇集的最新集數', 'success')
    } catch (err) {
      notify(`檢查更新失敗：${err instanceof Error ? err.message : String(err)}`, 'danger')
    } finally {
      setCheckingUpdates(false)
    }
  }

  // 沒有收藏但有歷史時，預設落到歷史那一欄，否則使用者會看到一個空頁面
  useEffect(() => {
    if (!favorites.length && history.length) setTab('history')
  }, [favorites.length, history.length])

  const body = useMemo(() => {
    const q = kw.trim().toLowerCase()
    if (tab === 'favorites') {
      const list = q
        ? favorites.filter(
            (f) => f.name.toLowerCase().includes(q) || f.siteName.toLowerCase().includes(q)
          )
        : favorites
      if (!favorites.length) {
        return (
          <EmptyState
            icon={<Icon name="star" size={26} />}
            title="還沒有收藏"
            desc="在詳情頁或播放頁點「收藏」，影片就會出現在這裡，方便下次直接找到。"
          />
        )
      }
      if (!list.length) {
        return (
          <EmptyState icon={<Icon name="search" size={26} />} title="找不到符合的收藏" desc="換個關鍵字試試。" />
        )
      }
      return (
        <div className="poster-grid">
          {list.map((item: FavoriteItem) => {
            const k = libraryKey(item.siteKey, item.vodId)
            const hist =
              historyLookup.byKey.get(k) ?? historyLookup.byName.get(normalizeName(item.name))
            const resumeTo = hist
              ? `/play/${encodeURIComponent(hist.siteKey)}/${encodeURIComponent(hist.vodId)}/${hist.lineIndex}/${hist.epIndex}`
              : `/detail/${encodeURIComponent(item.siteKey)}/${encodeURIComponent(item.vodId)}`
            const updateLabel =
              item.remarks?.trim() ||
              (item.latestEpCount && item.latestEpCount > 1 ? `更新至第${item.latestEpCount}集` : '')
            const latestCount = item.latestEpCount || extractEpNumber(item.remarks)
            const watchedCount = hist ? Math.max(hist.epIndex + 1, extractEpNumber(hist.epName)) : 0
            const newEpDelta = hist && latestCount > watchedCount ? latestCount - watchedCount : 0
            const is4kSite = item.siteKey === '4kvm' || /4k/i.test(item.siteName)

            return (
              <div className="vod-card" key={k}>
                <Link to={resumeTo} style={{ position: 'relative', display: 'block' }}>
                  <Poster src={item.pic} name={item.name} />
                  {newEpDelta > 0 ? (
                    <span
                      style={{
                        position: 'absolute',
                        top: 6,
                        right: 6,
                        padding: '2px 7px',
                        borderRadius: 999,
                        background: 'linear-gradient(135deg, #f97316, #ef4444)',
                        color: '#fff',
                        fontSize: 11,
                        fontWeight: 700,
                        boxShadow: '0 2px 8px rgba(0,0,0,0.45)',
                        pointerEvents: 'none'
                      }}
                    >
                      有新集 +{newEpDelta}
                    </span>
                  ) : is4kSite ? (
                    <span
                      style={{
                        position: 'absolute',
                        top: 6,
                        right: 6,
                        padding: '1px 6px',
                        borderRadius: 6,
                        background: 'rgba(37, 99, 235, 0.9)',
                        color: '#fff',
                        fontSize: 10.5,
                        fontWeight: 700,
                        letterSpacing: '0.02em',
                        pointerEvents: 'none'
                      }}
                    >
                      4K
                    </span>
                  ) : null}
                  {updateLabel ? (
                    <span
                      style={{
                        position: 'absolute',
                        left: 0,
                        right: 0,
                        bottom: 0,
                        padding: '18px 8px 6px',
                        background:
                          'linear-gradient(to top, rgba(0,0,0,0.82) 0%, rgba(0,0,0,0.38) 55%, rgba(0,0,0,0) 100%)',
                        color: '#f8fafc',
                        fontSize: 11.5,
                        fontWeight: 600,
                        textAlign: 'right',
                        borderRadius: '0 0 var(--radius-m, 8px) var(--radius-m, 8px)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        pointerEvents: 'none'
                      }}
                    >
                      {updateLabel}
                    </span>
                  ) : null}
                </Link>
                <div className="vod-card-body">
                  <Link
                    className="vod-card-title truncate"
                    to={`/detail/${encodeURIComponent(item.siteKey)}/${encodeURIComponent(item.vodId)}`}
                    title={item.name}
                  >
                    {item.name}
                  </Link>
                  <div className="vod-card-meta">
                    {hist ? (
                      <span className="truncate" style={{ color: 'var(--accent)' }}>
                        看到 {hist.epName || `第${hist.epIndex + 1}集`}
                      </span>
                    ) : item.remarks ? (
                      <span className="truncate">{item.remarks}</span>
                    ) : null}
                    {item.score ? <span className="vod-card-score">{item.score}</span> : null}
                  </div>
                  <div className="vod-card-tags">
                    {hist ? (
                      <Link className="btn btn-sm btn-primary" to={resumeTo} style={{ height: 22, padding: '0 7px', fontSize: 11 }}>
                        <Icon name="play" size={11} /> 續播
                      </Link>
                    ) : (
                      <span className="tag tag-outline truncate">{item.siteName}</span>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      title="取消收藏"
                      onClick={() => void removeFavorite(k)}
                    >
                      <Icon name="trash" size={13} />
                    </button>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )
    }

    const histList = q
      ? history.filter((g) => g.name.toLowerCase().includes(q))
      : history
    if (!history.length) {
      return (
        <EmptyState
          icon={<Icon name="clock" size={26} />}
          title="還沒有觀看記錄"
          desc="開始播放之後，這裡會記下看到第幾集、看到哪兒了，方便接著看。"
        />
      )
    }
    if (!histList.length) {
      return (
        <EmptyState icon={<Icon name="search" size={26} />} title="找不到符合的觀看記錄" desc="換個關鍵字試試。" />
      )
    }
    return (
      <div className="library-history">
        {histList.map((group) => {
          const item = shownOf(group)
          const pct = watchPercent(item)
          const altKey = libraryKey(item.siteKey, item.vodId)
          const playTo = `/play/${encodeURIComponent(item.siteKey)}/${encodeURIComponent(item.vodId)}/${item.lineIndex}/${item.epIndex}`
          return (
            <div className="history-row" key={group.key}>
              <Link className="history-poster" to={playTo}>
                <Poster src={item.pic ?? group.pic} name={group.name} />
              </Link>
              <div className="history-main">
                <div className="history-title">
                  <Link to={`/detail/${encodeURIComponent(item.siteKey)}/${encodeURIComponent(item.vodId)}`}>
                    {group.name}
                  </Link>
                </div>
                <div className="history-sub">
                  {item.epName ? <span>看到 {item.epName}</span> : <span>第 {item.epIndex + 1} 集</span>}
                  <span className="text-3">·</span>
                  <span className="text-3">{item.siteName}</span>
                  <span className="text-3">·</span>
                  <span className="text-3">{relativeTime(item.updatedAt)}</span>
                </div>
                {pct !== null ? (
                  <div className="history-progress" title={`已看 ${pct}%`}>
                    <span className="history-progress-track">
                      <span className="history-progress-fill" style={{ width: `${pct}%` }} />
                    </span>
                    <span className="history-progress-text">
                      看到 {formatClock(item.position)} / {formatClock(item.duration)}
                    </span>
                  </div>
                ) : null}
                {group.items.length > 1 ? (
                  <div className="history-sources">
                    <span className="text-3 fs-12">{group.items.length} 個源</span>
                    {group.items.map((alt) => {
                      const key = libraryKey(alt.siteKey, alt.vodId)
                      return (
                        <button
                          type="button"
                          key={key}
                          className={`chip${key === altKey ? ' active' : ''}`}
                          title={`${alt.siteName} · 看到 ${alt.epName || `第 ${alt.epIndex + 1} 集`} · ${relativeTime(alt.updatedAt)}`}
                          onClick={() => setPick((p) => ({ ...p, [group.key]: key }))}
                        >
                          {alt.siteName}
                        </button>
                      )
                    })}
                  </div>
                ) : null}
              </div>
              <div className="history-actions">
                <Link className="btn btn-sm btn-primary" to={playTo}>
                  <Icon name="play" size={13} />
                  繼續觀看
                </Link>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  title={group.items.length > 1 ? '刪除這部片在所有源上的記錄' : '從歷史裡刪除'}
                  onClick={() => {
                    if (
                      group.items.length > 1 &&
                      !window.confirm(`刪除「${group.name}」在 ${group.items.length} 個源上的觀看記錄？`)
                    ) {
                      return
                    }
                    void removeHistory(group.key)
                  }}
                >
                  <Icon name="trash" size={13} />
                </button>
              </div>
            </div>
          )
        })}
      </div>
    )
  }, [tab, kw, favorites, history, historyLookup, removeFavorite, removeHistory, pick, shownOf])

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="page-title">收藏與歷史</div>
          <div className="page-sub">
            收藏 {favorites.length} 部 · 觀看記錄 {history.length} 條
          </div>
        </div>
        <div className="page-actions">
          <div className="search-box" style={{ width: 190 }}>
            <span className="search-icon">
              <Icon name="search" size={14} />
            </span>
            <input
              value={kw}
              placeholder="篩選片名…"
              style={{ height: 28, fontSize: 12 }}
              onChange={(e) => setKw(e.target.value)}
            />
          </div>
          <div className="chips">
            <button
              type="button"
              className={`chip${tab === 'favorites' ? ' active' : ''}`}
              onClick={() => setTab('favorites')}
            >
              收藏
              <span className="chip-count">{favorites.length}</span>
            </button>
            <button
              type="button"
              className={`chip${tab === 'history' ? ' active' : ''}`}
              onClick={() => setTab('history')}
            >
              觀看歷史
              <span className="chip-count">{history.length}</span>
            </button>
          </div>
          {tab === 'favorites' && favorites.length ? (
            <>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={checkingUpdates}
                onClick={() => void handleManualCheckUpdates()}
                title="立刻重新查詢所有收藏劇集的最新集數"
              >
                {checkingUpdates ? <span className="spin" /> : <Icon name="refresh" size={13} />}
                {checkingUpdates ? '檢查中…' : '檢查更新'}
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  if (window.confirm('清空全部收藏？')) void clearFavorites()
                }}
              >
                <Icon name="trash" size={13} />
                清空收藏
              </button>
            </>
          ) : null}
          {tab === 'history' && history.length ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                if (window.confirm('清空全部觀看記錄？')) void clearHistory()
              }}
            >
              <Icon name="trash" size={13} />
              清空記錄
            </button>
          ) : null}
        </div>
      </div>

      {body}
    </div>
  )
}
