import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { EmptyState } from '@/components/EmptyState'
import { VodCard } from '@/components/VodCard'
import { Icon } from '@/components/icons'
import { mergeResults, useApp } from '@/store/useApp'
import { normalizeName } from '@/utils/normalize'
import type { CategoryBucket } from '@shared/types'

export function Search(): JSX.Element {
  const [params, setParams] = useSearchParams()
  const sites = useApp((s) => s.sites)
  const search = useApp((s) => s.search)
  const runSearch = useApp((s) => s.runSearch)
  const clearSearch = useApp((s) => s.clearSearch)
  const categories = useApp((s) => s.categories)
  const categoriesLoading = useApp((s) => s.categoriesLoading)
  const loadCategories = useApp((s) => s.loadCategories)
  const browse = useApp((s) => s.browse)
  const browseCategory = useApp((s) => s.browseCategory)
  const browseMore = useApp((s) => s.browseMore)
  const clearBrowse = useApp((s) => s.clearBrowse)
  const filterCommentary = useApp((s) => s.settings?.filterCommentary ?? true)
  const updateSettings = useApp((s) => s.updateSettings)

  const wdParam = params.get('wd') ?? ''
  const [siteFilter, setSiteFilter] = useState<string | null>(null)
  /** 已經發起過的關鍵詞，避免 URL 變化重複觸發 */
  const lastRun = useRef('')

  const usable = useMemo(
    () => sites.filter((s) => s.enabled && s.searchable && !s.unsupported),
    [sites]
  )

  // 頂部搜尋框進來時自動開搜；沒有關鍵詞時進分類目錄
  useEffect(() => {
    if (!wdParam || !usable.length) return
    if (lastRun.current === wdParam) return
    lastRun.current = wdParam
    setSiteFilter(null)
    void runSearch(wdParam)
  }, [wdParam, usable.length, runSearch])

  // 目錄是懶載入的：第一次進沒有關鍵詞的頁面時拉一次，之後複用
  useEffect(() => {
    if (wdParam) return
    if (categories.length || categoriesLoading) return
    void loadCategories()
  }, [wdParam, categories.length, categoriesLoading, loadCategories])

  // 從「搜尋結果」切回「分類目錄」時把上一次的搜尋結果收掉
  const hadWd = useRef('')
  useEffect(() => {
    const previous = hadWd.current
    hadWd.current = wdParam
    if (wdParam || !previous) return
    lastRun.current = ''
    clearSearch()
    setSiteFilter(null)
  }, [wdParam, clearSearch])

  const isBrowsing = !wdParam
  const source = isBrowsing ? browse.results : search.results

  // 分類瀏覽翻頁時把「已經上屏的順序」交給合併函式，否則新一頁裡和前面同名的條目
  // 會讓那一組多出一個源、按源數排序時整塊跳到最前面，看起來就是「一翻頁全部重新整理」。
  //
  // 名次表由下面的 effect 維護；鍵對不上（剛換完分類）就不給提示。
  const orderRef = useRef<{ key: string; map: Map<string, number>; seq: number }>({
    key: '',
    map: new Map(),
    seq: 0
  })
  const orderKey = `${browse.bucket}::${browse.sub}`
  const previousOrder =
    isBrowsing && browse.page > 1 && orderRef.current.key === orderKey
      ? orderRef.current.map
      : undefined

  const { merged, hidden } = useMemo(
    () =>
      mergeResults(source, {
        keyword: isBrowsing ? '' : search.wd,
        filterCommentary,
        previousOrder
      }),
    [source, isBrowsing, search.wd, filterCommentary, previousOrder]
  )

  // 維護名次表。第一頁（或換分類）時整個重建 —— 那一輪的排序就是標準排序，拿它當基準；
  // 之後只往裡追加新名字，所以名次只增不改。
  //
  // 這裡必須「重建」而不是「只追加」：同一個分類再點一次時 orderKey 根本沒變，
  // 只看 key 會沿用上一輪留下的名次，翻頁時照樣按舊名次重排。
  useEffect(() => {
    const order = orderRef.current
    if (order.key !== orderKey || browse.page <= 1) {
      order.key = orderKey
      order.map = new Map()
      order.seq = 0
    }
    for (const v of merged) {
      const k = normalizeName(v.vod_name)
      if (!order.map.has(k)) order.map.set(k, order.seq++)
    }
  }, [merged, orderKey, browse.page])

  const visible = siteFilter ? merged.filter((v) => v.allSiteKeys.includes(siteFilter)) : merged

  const okSites = source.filter((r) => r.ok)
  const failedSites = source.filter((r) => !r.ok)
  const hitCount = okSites.reduce((sum, r) => sum + r.list.length, 0)

  function clearResults(): void {
    lastRun.current = ''
    clearSearch()
    clearBrowse()
    setParams({}, { replace: true })
  }

  const busy = isBrowsing ? browse.running : search.running
  const progressTotal = search.total || usable.length

  // ---------- 向下滾動自動載入 ----------
  // 分類瀏覽一頁只有 30 條，翻頁全靠滾到底。用 IntersectionObserver 把「哨兵是否
  // 進入視口下方 500px」記成一個布林值，再在 effect 裡判斷要不要真的發請求——
  // 不直接在回撥裡發請求，是因為「載入完新一頁後哨兵可能還在視口裡」這種情況
  // 不會產生新的交叉事件，光靠回撥會卡住不再繼續載入。
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  const [atBottom, setAtBottom] = useState(false)
  // 必須和下面哨兵 div 的渲染條件完全一致：哨兵只在「已經選了大類且這一大類
  // 首頁載入完了」時才進 DOM。要是這裡漏掉 !browse.running，effect 會在首屏還在
  // 請求、div 尚未掛載時就跑一次，拿到空 ref 直接返回；等 running 變 false、div
  // 真的出現時依賴沒變、effect 不再重跑，觀察器就永遠沒被掛上——表現為滾動到底
  // 什麼都不發生。
  const sentinelVisible = isBrowsing && Boolean(browse.bucket) && !browse.running
  const canLoadMore =
    sentinelVisible && !browse.error && browse.page < browse.pageCount && !busy

  useEffect(() => {
    const el = sentinelRef.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => setAtBottom(entries.some((e) => e.isIntersecting)),
      { rootMargin: '500px 0px' }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [sentinelVisible, browse.bucket, browse.sub])

  useEffect(() => {
    if (!atBottom || !canLoadMore || browse.loadingMore) return
    void browseMore()
  }, [atBottom, canLoadMore, browse.loadingMore, browse.page, browseMore])

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="page-title">{isBrowsing ? '分類瀏覽' : '聚合搜尋'}</div>
          <div className="page-sub">
            {isBrowsing ? <BrowseSub /> : (
              `「${search.wd}」· ${okSites.length}/${progressTotal} 個站點有響應 · 命中 ${hitCount} 條 · 合併後 ${merged.length} 部${
                hidden ? ` · 已擋掉 ${hidden} 條解說` : ''
              }`
            )}
          </div>
        </div>
        <div className="page-actions">
          {search.running ? (
            <span className="text-3 fs-13 hstack" style={{ gap: 8 }}>
              <span className="spin" />
              正在搜尋 {search.done}/{progressTotal}
            </span>
          ) : null}
          {!isBrowsing || browse.bucket ? (
            <button type="button" className="btn btn-sm" onClick={clearResults}>
              清空結果
            </button>
          ) : null}
          <button
            type="button"
            className={`chip ${filterCommentary ? 'active' : ''}`}
            title="隱藏「XX解說 / 一口氣看完」這類和正片同名的二創短片"
            onClick={() => void updateSettings({ filterCommentary: !filterCommentary })}
          >
            <Icon name="filter" size={13} /> 過濾解說
            {hidden ? <span className="chip-count">{hidden}</span> : null}
          </button>
        </div>
      </div>

      {!usable.length ? (
        <EmptyState
          icon={<Icon name="screen-off" size={26} />}
          title="沒有可用的影視源"
          desc="先到「影視源」頁啟用幾個蘋果CMS或網頁規則型別的站點。需要 Spider 的站點在桌面端無法執行，會自動跳過。"
          actions={
            <Link className="btn btn-primary" to="/sites">
              前往影視源
            </Link>
          }
        />
      ) : null}

      {usable.length && isBrowsing ? (
        <CategoryBar
          categories={categories}
          loading={categoriesLoading}
          active={browse.bucket}
          onPick={(name) => {
            // 「全部」要把每個子分類都查一遍（電影就有 8 個），慢得多。
            // 所以點到多子分類的大類時先預設落在第一個子分類上，想全看再點「全部」。
            const bucket = categories.find((c) => c.name === name)
            void browseCategory(name, bucket && bucket.subs.length > 1 ? bucket.subs[0].name : '')
          }}
        />
      ) : null}

      {usable.length && isBrowsing && browse.bucket ? <SubBar /> : null}

      {usable.length && !isBrowsing ? (
        <div className="chips" style={{ marginBottom: 14 }}>
          <button
            type="button"
            className={`chip ${siteFilter === null ? 'active' : ''}`}
            onClick={() => setSiteFilter(null)}
          >
            全部站點
            <span className="chip-count">{merged.length}</span>
          </button>
          {source.map((r) => (
            <button
              key={r.siteKey}
              type="button"
              className={`chip ${siteFilter === r.siteKey ? 'active' : ''}`}
              onClick={() => setSiteFilter(siteFilter === r.siteKey ? null : r.siteKey)}
              title={r.ok ? `用時 ${r.ms}ms` : r.message}
            >
              <span className={`dot ${r.ok && r.list.length ? 'ok' : r.ok ? '' : 'bad'}`} />
              {r.siteName}
              <span className="chip-count">{r.list.length}</span>
            </button>
          ))}
        </div>
      ) : null}

      {usable.length && (busy || source.length) ? (
        visible.length ? (
          <div className="poster-grid">
            {visible.map((vod) => (
              <VodCard key={`${vod.siteKey}-${vod.vod_id}`} vod={vod} />
            ))}
          </div>
        ) : (
          <EmptyState
            title={busy ? '正在載入…' : '這裡還沒有內容'}
            desc={
              busy
                ? '還有站點在返回資料，結果會陸續出現。'
                : isBrowsing
                  ? '換個分類試試，或者到「影視源」頁測試站點是否可用。'
                  : '換個關鍵詞試試，或者檢查站點是否可用。'
            }
          />
        )
      ) : null}

      {isBrowsing && browse.bucket && !browse.running ? (
        <div className="load-more" ref={sentinelRef}>
          {browse.error ? (
            <>
              <span className="text-3 fs-13">下一頁載入失敗：{browse.error}</span>
              <button type="button" className="btn" onClick={() => void browseMore()}>
                <Icon name="refresh" size={13} />
                重試
              </button>
            </>
          ) : browse.loadingMore ? (
            <span className="text-3 fs-13 hstack" style={{ gap: 8 }}>
              <span className="spin" />
              正在載入第 {browse.page + 1} / {browse.pageCount} 頁…
            </span>
          ) : browse.page < browse.pageCount ? (
            <span className="text-3 fs-13">向下滾動自動載入 · 第 {browse.page} / {browse.pageCount} 頁</span>
          ) : (
            <span className="text-3 fs-13">已經到底了 · 共 {browse.page} 頁</span>
          )}
        </div>
      ) : null}

      {!busy && source.length && failedSites.length ? (
        <details className="failed-sites">
          <summary>
            {failedSites.length} 個站點沒有返回結果
            <span className="text-3 fs-12">（點開看原因）</span>
          </summary>
          <div className="list">
            {failedSites.map((r) => (
              <div className="list-row" key={r.siteKey}>
                <div className="list-row-main">
                  <div className="list-row-title">{r.siteName}</div>
                  <div className="list-row-sub">{r.message}</div>
                </div>
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </div>
  )
}

/** 大類下有多少個站點能查（一個站點可能在多個子分類裡出現，要去重） */
function bucketSites(bucket: CategoryBucket | undefined): number {
  if (!bucket) return 0
  return new Set(bucket.subs.flatMap((s) => s.sites.map((x) => x.siteKey))).size
}

/** 目錄頁的副標題：說明有多少個站點能讀出來分類 */
function BrowseSub(): JSX.Element {
  const categories = useApp((s) => s.categories)
  const browse = useApp((s) => s.browse)
  if (browse.bucket) {
    const bucket = categories.find((c) => c.name === browse.bucket)
    const picked = browse.sub
      ? (bucket?.subs.filter((s) => s.name === browse.sub) ?? [])
      : (bucket?.subs ?? [])
    const siteCount = new Set(picked.flatMap((s) => s.sites.map((x) => x.siteKey))).size
    return (
      <>
        「{browse.bucket}
        {browse.sub ? ` · ${browse.sub}` : ''}」· 來自 {siteCount} 個站點 · 累計{' '}
        {browse.results.reduce((n, r) => n + r.list.length, 0)} 條
      </>
    )
  }
  return <>按型別瀏覽各個影視源的內容，選一個分類開始</>
}

/** 選中大類之後，在它下面再列一排子分類 */
function SubBar(): JSX.Element | null {
  const categories = useApp((s) => s.categories)
  const browse = useApp((s) => s.browse)
  const browseCategory = useApp((s) => s.browseCategory)

  const bucket = categories.find((c) => c.name === browse.bucket)
  if (!bucket || bucket.subs.length < 2) return null

  return (
    <div className="chips sub-bar">
      <button
        type="button"
        className={`chip ${browse.sub ? '' : 'active'}`}
        onClick={() => void browseCategory(bucket.name, '')}
      >
        全部
      </button>
      {bucket.subs.map((s) => (
        <button
          key={s.name}
          type="button"
          className={`chip ${browse.sub === s.name ? 'active' : ''}`}
          title={`${s.sites.length} 個站點裡有這個子分類`}
          onClick={() => void browseCategory(bucket.name, browse.sub === s.name ? '' : s.name)}
        >
          {s.name}
          <span className="chip-count">{s.sites.length}</span>
        </button>
      ))}
    </div>
  )
}

function CategoryBar({
  categories,
  loading,
  active,
  onPick
}: {
  categories: CategoryBucket[]
  loading: boolean
  active: string
  onPick: (name: string) => void
}): JSX.Element {
  if (loading && !categories.length) {
    return (
      <div className="cat-bar">
        <span className="text-3 fs-13 hstack" style={{ gap: 8 }}>
          <span className="spin" /> 正在讀取各站點的分類…
        </span>
      </div>
    )
  }
  if (!categories.length) {
    return (
      <div className="cat-bar">
        <span className="text-3 fs-13">
          沒有讀到分類目錄。只有蘋果CMS型別的站點支援分類瀏覽，可以先到「影視源」頁測試一下站點。
        </span>
      </div>
    )
  }
  return (
    <div className="cat-grid">
      {categories.map((c) => (
        <button
          key={c.name}
          type="button"
          className={`cat-card ${active === c.name ? 'active' : ''}`}
          onClick={() => onPick(c.name)}
        >
          <span className="cat-name">{c.name}</span>
          <span className="cat-meta">
            {bucketSites(c)} 個源 · {c.subs.length} 個子分類
          </span>
        </button>
      ))}
    </div>
  )
}
