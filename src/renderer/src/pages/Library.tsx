import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import type { FavoriteItem, HistoryGroup, HistoryItem } from '@shared/types'
import { EmptyState } from '@/components/EmptyState'
import { Poster } from '@/components/Poster'
import { Icon } from '@/components/icons'
import { libraryKey, useApp } from '@/store/useApp'
import { formatClock, relativeTime, watchPercent } from '@/utils/format'

type Tab = 'favorites' | 'history'

export function Library(): JSX.Element {
  const favorites = useApp((s) => s.favorites)
  const history = useApp((s) => s.history)
  const loadLibrary = useApp((s) => s.loadLibrary)
  const clearFavorites = useApp((s) => s.clearFavorites)
  const clearHistory = useApp((s) => s.clearHistory)
  const removeFavorite = useApp((s) => s.removeFavorite)
  const removeHistory = useApp((s) => s.removeHistory)
  const [tab, setTab] = useState<Tab>('favorites')
  // 同一部劇在多個源上看過時，記住使用者在每一組裡手動選了哪個源
  const [pick, setPick] = useState<Record<string, string>>({})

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
  }, [loadLibrary])

  // 沒有收藏但有歷史時，預設落到歷史那一欄，否則使用者會看到一個空頁面
  useEffect(() => {
    if (!favorites.length && history.length) setTab('history')
  }, [favorites.length, history.length])

  const body = useMemo(() => {
    if (tab === 'favorites') {
      if (!favorites.length) {
        return (
          <EmptyState
            icon={<Icon name="star" size={26} />}
            title="還沒有收藏"
            desc="在詳情頁點「收藏」，影片就會出現在這裡，方便下次直接找到。"
          />
        )
      }
      return (
        <div className="poster-grid">
          {favorites.map((item: FavoriteItem) => (
            <div className="vod-card" key={libraryKey(item.siteKey, item.vodId)}>
              <Link to={`/detail/${encodeURIComponent(item.siteKey)}/${encodeURIComponent(item.vodId)}`}>
                <Poster src={item.pic} name={item.name} />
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
                  {item.remarks ? <span className="truncate">{item.remarks}</span> : null}
                  {item.score ? <span className="vod-card-score">{item.score}</span> : null}
                </div>
                <div className="vod-card-tags">
                  <span className="tag tag-outline truncate">{item.siteName}</span>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    title="取消收藏"
                    onClick={() => void removeFavorite(libraryKey(item.siteKey, item.vodId))}
                  >
                    <Icon name="trash" size={13} />
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )
    }

    if (!history.length) {
      return (
        <EmptyState
          icon={<Icon name="clock" size={26} />}
          title="還沒有觀看記錄"
          desc="開始播放之後，這裡會記下看到第幾集、看到哪兒了，方便接著看。"
        />
      )
    }
    return (
      <div className="library-history">
        {history.map((group) => {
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
  }, [tab, favorites, history, removeFavorite, removeHistory, pick, shownOf])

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
