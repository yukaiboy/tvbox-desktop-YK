import { create } from 'zustand'
import type {
  AppInfo,
  AppSettings,
  CategoryBucket,
  CategoryPage,
  ConfigSource,
  FavoriteItem,
  HistoryGroup,
  HistoryItem,
  HomeSection,
  LiveResult,
  Site,
  SiteSearchResult,
  SourcePresetInfo,
  Vod,
  VodDetail
} from '@shared/types'
import { isCommentary, normalizeName, scoreCandidate } from '@/utils/normalize'

export interface Toast {
  id: number
  kind: 'info' | 'success' | 'warn' | 'danger'
  text: string
}

/** 收藏與歷史都以 `${siteKey}::${vodId}` 為主鍵：同一部片換源後劇集地址不同，進度不能通用 */
export const libraryKey = (siteKey: string, vodId: string): string => `${siteKey}::${vodId}`

/** 上一次已經提示過的直播源失敗簽名，用來避免每次進直播頁都重複彈同一條警告 */
let lastLiveWarn = ''

export type FavoriteInput = Omit<FavoriteItem, 'addedAt'>
export type HistoryInput = Omit<HistoryItem, 'updatedAt'>

/** 把一條影片記錄轉成收藏項，省得每個頁面各寫一遍欄位對映 */
export function toFavoriteInput(
  vod: Pick<Vod, 'siteKey' | 'siteName' | 'vod_id' | 'vod_name' | 'vod_pic' | 'vod_remarks' | 'vod_score'>
): FavoriteInput {
  return {
    siteKey: vod.siteKey,
    siteName: vod.siteName,
    vodId: String(vod.vod_id),
    name: vod.vod_name,
    pic: vod.vod_pic,
    remarks: vod.vod_remarks,
    score: vod.vod_score
  }
}

/** 一次聚合搜尋的完整狀態；離開頁面再回來時結果還在 */
export interface SearchSession {
  wd: string
  running: boolean
  total: number
  done: number
  results: SiteSearchResult[]
  /** 參與搜尋的站點 key，用於篩選 chips */
  scope: string[]
  error?: string
}

/** 聚合檢視裡的一條：同名影片可能來自多個站點 */
export interface MergedVod extends Vod {
  /** 擁有這部影片的全部站點 key（第一個是代表） */
  allSiteKeys: string[]
  /** 除了代表之外，其它可切換的站點 */
  alternatives: Vod[]
}

/**
 * 搜尋的批次號。React 的 StrictMode 會把副作用跑兩遍，介面上的「清空再搜」
 * 也可能連發兩次；舊的一批必須徹底閉嘴，否則它晚一步返回的空結果會把新一批
 * 的真實結果蓋掉。
 */
let searchRunId = 0

const emptySearch = (): SearchSession => ({
  wd: '',
  running: false,
  total: 0,
  done: 0,
  results: [],
  scope: []
})

/** 分類瀏覽的一次會話（大類 + 子分類 + 已經翻到第幾頁 + 累積的結果） */
export interface BrowseSession {
  bucket: string
  /** 選中的子分類名，空串表示「全部」 */
  sub: string
  page: number
  pageCount: number
  /** 正在載入第一頁 */
  running: boolean
  /** 正在追加下一頁 */
  loadingMore: boolean
  results: SiteSearchResult[]
  error?: string
}

const emptyBrowse = (): BrowseSession => ({
  bucket: '',
  sub: '',
  page: 0,
  pageCount: 0,
  running: false,
  loadingMore: false,
  results: []
})

/**
 * 站點集合一變（同步訂閱 / 啟停站點），分類目錄和當前瀏覽結果就作廢。
 * 主程序那份 classCache 是按站點 key 存的，換源後 key 不同會自然失效；
 * 但渲染程序這份 categories 是個陣列，不清掉的話 Search.tsx 裡
 * `if (categories.length || categoriesLoading) return` 那道守衛
 * 會讓目錄一直停在上一套分類上 —— 表現就是「子分類只剩幾個」。
 */
const staleCatalog = () => ({
  categories: [],
  categoriesLoading: false,
  browse: emptyBrowse(),
  /** 換了配置源 / 改了啟用開關，首頁內容位也得重拉（主程序那邊快取也清了） */
  home: [] as HomeSection[],
  homeLoaded: false
})

/** 同 searchRunId：連點兩個分類時，先發起的那一批要閉嘴 */
let browseRunId = 0

/**
 * 後臺預取的下一頁。
 *
 * 實測首屏 5 個站點並行拉一頁要 3~4 秒；等使用者滾到底才發請求就是乾等 3 秒。
 * 所以首屏一畫完就把下一頁悄悄拉好，滾到那裡直接用現成的。
 * key 裡帶上 bucket/sub/page，換分類或換子分類就對不上，自然作廢。
 */
let browsePrefetch: { key: string; promise: Promise<CategoryPage> } | null = null

function prefetchKey(bucket: string, sub: string, page: number): string {
  return `${bucket}::${sub}::${page}`
}

/** 悄悄拉下一頁。已經到底、或者同一頁已經在飛，就什麼都不做 */
function startBrowsePrefetch(bucket: string, sub: string, page: number, pageCount: number): void {
  if (!bucket || page < 1 || page > pageCount) return
  const key = prefetchKey(bucket, sub, page)
  if (browsePrefetch?.key === key) return
  const promise = window.api.category.browse(bucket, sub, page)
  // 預取失敗不彈提示：使用者還沒滾到那兒，真翻頁時會再走一次正常流程並如實報錯
  promise.catch(() => undefined)
  browsePrefetch = { key, promise }
}

/** 取走預取好的那一頁；沒有或對不上就返回 null，呼叫方自己發請求 */
function takeBrowsePrefetch(
  bucket: string,
  sub: string,
  page: number
): Promise<CategoryPage> | null {
  if (browsePrefetch?.key !== prefetchKey(bucket, sub, page)) return null
  const promise = browsePrefetch.promise
  browsePrefetch = null
  return promise
}

export function detailKey(siteKey: string, vodId: string): string {
  return `${siteKey}::${vodId}`
}

/**
 * 片名與關鍵詞的貼合度，越小越靠前。
 * 只按「有幾個源」排會把《慶餘年之帝王業》排到《慶餘年第一季》前面，
 * 所以要先用關鍵詞貼合度兜住相關性，再讓源多的勝出。
 */
function matchRank(name: string, keyword: string): number {
  const n = normalizeName(name)
  const k = normalizeName(keyword)
  if (!k) return 3
  if (n === k) return 0
  if (n.startsWith(k)) return 1
  if (n.includes(k)) return 2
  return 3
}

/**
 * 同一個站點可能對同一部影片返回好幾條（國語版 / 粵語版 / 重複收錄），
 * 這裡每個站點只留一條：先看資訊全不全，再優先用最乾淨的那個片名，
 * 免得卡片上頂著「慶餘年第二季粵語」這種帶了字尾的標題。
 */
function collapseBySite(list: Vod[]): Vod[] {
  const sorted = [...list].sort((a, b) => {
    const sa = scoreCandidate(a)
    const sb = scoreCandidate(b)
    if (sa !== sb) return sb - sa
    return (a.vod_name ?? '').length - (b.vod_name ?? '').length
  })
  const seen = new Set<string>()
  const out: Vod[] = []
  for (const vod of sorted) {
    if (seen.has(vod.siteKey)) continue
    seen.add(vod.siteKey)
    out.push(vod)
  }
  return out
}

/**
 * 把各站點的結果按歸一化片名合併成「一部影片一條」。
 *
 * 代表條目取資訊最全的那條（有海報 > 有備註 > 有評分），所以合併後的卡片
 * 不會因為先到的站點沒給海報就變成灰塊。
 */
export function mergeResults(
  results: SiteSearchResult[],
  options: {
    keyword?: string
    filterCommentary?: boolean
    /**
     * 上一輪已經上屏的順序（歸一化片名 → 名次），只有分類瀏覽翻頁時會傳。
     * 傳了就把老卡片原樣排在前面、新一頁的追在後面。
     */
    previousOrder?: Map<string, number>
  } = {}
): { merged: MergedVod[]; hidden: number } {
  const { keyword = '', filterCommentary = true } = options
  const groups = new Map<string, Vod[]>()
  let hidden = 0

  for (const result of results) {
    for (const vod of result.list) {
      const name = (vod.vod_name ?? '').trim()
      if (!name) continue
      if (filterCommentary && isCommentary(name, vod.type_name)) {
        hidden++
        continue
      }
      const key = normalizeName(name)
      if (!key) continue
      const bucket = groups.get(key)
      if (!bucket) groups.set(key, [vod])
      else bucket.push(vod)
    }
  }

  const siteRank = new Map<string, number>()
  useApp.getState().sites.forEach((s, i) => siteRank.set(s.key, i))

  const merged: MergedVod[] = []
  for (const bucket of groups.values()) {
    const bySite = collapseBySite(bucket)
    // 同名影片有多個片源時，依使用者設定的「影視源優先順序」挑選預設代表片源
    bySite.sort((a, b) => {
      const ra = siteRank.get(a.siteKey) ?? Number.MAX_SAFE_INTEGER
      const rb = siteRank.get(b.siteKey) ?? Number.MAX_SAFE_INTEGER
      if (ra !== rb) return ra - rb
      return scoreCandidate(b) - scoreCandidate(a)
    })
    const [best, ...rest] = bySite
    merged.push({ ...best, allSiteKeys: bySite.map((v) => v.siteKey), alternatives: rest })
  }

  merged.sort((a, b) => {
    const ra = matchRank(a.vod_name, keyword)
    const rb = matchRank(b.vod_name, keyword)
    if (ra !== rb) return ra - rb
    if (a.allSiteKeys.length !== b.allSiteKeys.length) {
      return b.allSiteKeys.length - a.allSiteKeys.length
    }
    const sa = scoreCandidate(a)
    const sb = scoreCandidate(b)
    if (sa !== sb) return sb - sa
    return a.vod_name.localeCompare(b.vod_name, 'zh-CN')
  })

  // 翻頁時保住已經上屏的順序。
  //
  // 上面那個排序的第一關鍵字是「有幾個源」，而新一頁裡和第一頁同名的條目會並進
  // 已有的組、把它的源數抬高，於是那一組整塊跳到最前面 —— 實測載入第 2 頁時
  // 開頭從「法醫秦明之龍番往事 / 黑島監獄 / 蘭香如故」變成「懲罰者2026 /
  // 蜂鳥行動 / 熱血部落」，看起來就是「一載入下一頁全部重新整理」。
  //
  // 所以翻頁時分成兩撥：上一輪已經在螢幕上的按原名次排前面，新出來的按自己
  // 的名次追在後面。搜尋不傳 previousOrder（那邊本來就希望好結果往上浮）。
  const previous = options.previousOrder
  if (previous?.size) {
    const known: MergedVod[] = []
    const fresh: MergedVod[] = []
    for (const v of merged) {
      const k = normalizeName(v.vod_name)
      if (previous.has(k)) known.push(v)
      else fresh.push(v)
    }
    known.sort(
      (a, b) =>
        (previous.get(normalizeName(a.vod_name)) ?? 0) -
        (previous.get(normalizeName(b.vod_name)) ?? 0)
    )
    merged.length = 0
    merged.push(...known, ...fresh)
  }

  return { merged, hidden }
}

/**
 * 詳情頁用的「同一部影片的全部片源」。
 *
 * 直接用搜尋結果裡歸一化片名相同的條目，並保證當前正在看的這一條在裡面
 * （即使它的片名和搜尋結果差幾個字，也不會把自己弄丟）。
 */
export function findSourceGroup(
  results: SiteSearchResult[],
  current: { siteKey: string; vodId: string; vodName: string },
  siteNames: Map<string, string>,
  filterCommentary = true
): Vod[] {
  const target = normalizeName(current.vodName)
  const picked = new Map<string, Vod>()

  if (target) {
    for (const result of results) {
      for (const vod of result.list) {
        if (filterCommentary && isCommentary(vod.vod_name, vod.type_name)) continue
        if (normalizeName(vod.vod_name) !== target) continue
        const prev = picked.get(vod.siteKey)
        // 每個站點只留一條：正在看的這條永遠保留，其餘取資訊更全的
        const isCurrent = vod.siteKey === current.siteKey && vod.vod_id === current.vodId
        const prevIsCurrent = prev?.vod_id === current.vodId
        if (!prev || isCurrent || (!prevIsCurrent && scoreCandidate(vod) > scoreCandidate(prev))) {
          picked.set(vod.siteKey, vod)
        }
      }
    }
  }

  const out = [...picked.values()]

  // 當前這條即便沒出現在搜尋結果裡（比如直接從收藏點進來），也要在最前面
  const currentIndex = out.findIndex(
    (v) => v.siteKey === current.siteKey && v.vod_id === current.vodId
  )
  if (currentIndex >= 0) {
    out.unshift(...out.splice(currentIndex, 1))
  } else {
    out.unshift({
      vod_id: current.vodId,
      vod_name: current.vodName,
      vod_pic: '',
      vod_remarks: '',
      vod_year: '',
      vod_area: '',
      vod_actor: '',
      vod_director: '',
      type_name: '',
      vod_score: '',
      siteKey: current.siteKey,
      siteName: siteNames.get(current.siteKey) ?? current.siteKey,
      sourceId: ''
    })
  }

  return out
}

interface AppState {
  ready: boolean
  info: AppInfo | null
  settings: AppSettings | null
  sources: ConfigSource[]
  sites: Site[]
  /** 正在同步中的配置源 id */
  syncing: Record<string, boolean>
  toasts: Toast[]
  /** 內建推薦訂閱（首啟頁與設定頁展示，點一下才新增） */
  presets: SourcePresetInfo[]

  search: SearchSession
  /** 詳情快取，key 由 detailKey() 生成 */
  details: Record<string, VodDetail>

  /** 分類目錄（各站點分類歸併後的大類） */
  categories: CategoryBucket[]
  categoriesLoading: boolean
  browse: BrowseSession

  /** 電視直播：所有配置源裡的頻道合併後的結果 */
  live: LiveResult | null
  liveLoading: boolean

  /** 收藏與觀看歷史（歷史已按片名合併成「一部劇一條」） */
  favorites: FavoriteItem[]
  history: HistoryGroup[]

  /** 首頁內容位（一行一個源 / 一個分類） */
  home: HomeSection[]
  homeLoading: boolean
  /** 這一輪啟動有沒有拉過首頁內容位（Home.tsx 用它決定要不要自動觸發） */
  homeLoaded: boolean

  init: () => Promise<void>
  refreshSources: () => Promise<void>
  refreshSites: () => Promise<void>
  refreshAll: () => Promise<void>
  syncSource: (id: string) => Promise<void>
  syncAll: () => Promise<void>
  addPreset: (id: string) => Promise<void>
  updateSettings: (patch: Partial<AppSettings>) => Promise<void>
  setSiteEnabled: (key: string, enabled: boolean) => Promise<void>
  setSitesEnabled: (keys: string[], enabled: boolean) => Promise<void>
  setSitesOrder: (keys: string[]) => Promise<void>
  runSearch: (wd: string, sites?: string[]) => Promise<void>
  clearSearch: () => void
  loadDetail: (siteKey: string, vodId: string) => Promise<VodDetail>
  loadCategories: () => Promise<void>
  browseCategory: (bucket: string, sub?: string) => Promise<void>
  browseMore: () => Promise<void>
  clearBrowse: () => void
  loadLive: (force?: boolean) => Promise<void>
  loadLibrary: () => Promise<void>
  toggleFavorite: (vod: FavoriteInput) => Promise<void>
  removeFavorite: (key: string) => Promise<void>
  clearFavorites: () => Promise<void>
  recordHistory: (entry: HistoryInput) => Promise<void>
  /** key 是 HistoryGroup.key（歸一化片名），刪掉這部片在所有源上的記錄 */
  removeHistory: (key: string) => Promise<void>
  clearHistory: () => Promise<void>
  /** 拉首頁內容位；force=true 時連主程序的 10 分鐘快取一起繞過 */
  loadHome: (force?: boolean) => Promise<void>
  notify: (text: string, kind?: Toast['kind']) => void
  dismiss: (id: number) => void
}

let toastSeq = 0

export const useApp = create<AppState>((set, get) => ({
  ready: false,
  info: null,
  settings: null,
  sources: [],
  sites: [],
  syncing: {},
  toasts: [],
  presets: [],

  search: emptySearch(),
  details: {},

  categories: [],
  categoriesLoading: false,
  browse: emptyBrowse(),

  live: null,
  liveLoading: false,

  favorites: [],
  history: [],

  home: [],
  homeLoading: false,
  homeLoaded: false,

  async init() {
    const [info, settings, sources, sites, presets, library] = await Promise.all([
      window.api.info(),
      window.api.settings.get(),
      window.api.sources.list(),
      window.api.sites.list(),
      window.api.sources.presets(),
      window.api.library.get()
    ])
    set({
      info,
      settings,
      sources,
      sites,
      presets,
      favorites: library.favorites,
      history: library.history,
      ready: true
    })
    applyTheme(settings)
  },

  async refreshSources() {
    set({ sources: await window.api.sources.list() })
  },

  async refreshSites() {
    set({ sites: await window.api.sites.list(), ...staleCatalog() })
  },

  async refreshAll() {
    await Promise.all([get().refreshSources(), get().refreshSites()])
  },

  async addPreset(id) {
    try {
      const source = await window.api.sources.addPreset(id)
      await get().refreshSources()
      await get().syncSource(source.id)
    } catch (err) {
      get().notify((err as Error).message, 'danger')
    }
  },

  async syncSource(id) {
    set((s) => ({ syncing: { ...s.syncing, [id]: true } }))
    try {
      const updated = await window.api.sources.sync(id)
      set((s) => ({
        sources: s.sources.map((x) => (x.id === id ? updated : x))
      }))
      if (updated.error) get().notify(`「${updated.name}」同步失敗：${updated.error}`, 'danger')
      else get().notify(`「${updated.name}」同步完成，${updated.siteCount} 個站點`, 'success')
      await get().refreshSites()
    } catch (err) {
      get().notify((err as Error).message, 'danger')
    } finally {
      set((s) => {
        const next = { ...s.syncing }
        delete next[id]
        return { syncing: next }
      })
    }
  },

  async syncAll() {
    const ids = get().sources.filter((s) => s.enabled).map((s) => s.id)
    if (!ids.length) {
      get().notify('沒有已啟用的配置源', 'warn')
      return
    }
    set({ syncing: Object.fromEntries(ids.map((id) => [id, true])) })
    try {
      const results = await window.api.sources.syncAll()
      set((s) => ({
        sources: s.sources.map((x) => results.find((r) => r.id === x.id) ?? x)
      }))
      const failed = results.filter((r) => r.error)
      if (failed.length) get().notify(`${results.length - failed.length} 個成功，${failed.length} 個失敗`, 'warn')
      else get().notify(`已同步 ${results.length} 個配置源`, 'success')
      await get().refreshSites()
    } catch (err) {
      get().notify((err as Error).message, 'danger')
    } finally {
      set({ syncing: {} })
    }
  },

  async updateSettings(patch) {
    const settings = await window.api.settings.set(patch)
    set({ settings })
    applyTheme(settings)
  },

  async setSiteEnabled(key, enabled) {
    await window.api.sites.setEnabled(key, enabled)
    set((s) => ({
      sites: s.sites.map((x) => (x.key === key ? { ...x, enabled } : x)),
      ...staleCatalog()
    }))
  },

  async setSitesEnabled(keys, enabled) {
    await window.api.sites.setAllEnabled(keys, enabled)
    const set0 = new Set(keys)
    set((s) => ({
      sites: s.sites.map((x) => (set0.has(x.key) ? { ...x, enabled } : x)),
      ...staleCatalog()
    }))
  },

  async setSitesOrder(keys) {
    const rank = new Map<string, number>()
    keys.forEach((k, i) => rank.set(k, i))
    set((s) => ({
      sites: [...s.sites].sort(
        (a, b) =>
          (rank.get(a.key) ?? Number.MAX_SAFE_INTEGER) -
          (rank.get(b.key) ?? Number.MAX_SAFE_INTEGER)
      ),
      ...staleCatalog()
    }))
    await window.api.sites.setOrder(keys)
  },

  async runSearch(wd, sites) {
    const keyword = (wd ?? '').trim()
    if (!keyword) return
    const runId = ++searchRunId
    // 先把上一次搜尋停掉，否則它還會繼續往結果裡塞資料
    await window.api.search.cancel()
    // cancel() 是非同步的，這期間可能又發起了新的一批，那這一批就該直接放棄
    if (runId !== searchRunId) return
    set({
      search: { wd: keyword, running: true, total: 0, done: 0, results: [], scope: sites ?? [] }
    })

    const off = window.api.search.onProgress((p) => {
      if (runId !== searchRunId) return
      set((s) => {
        if (s.search.wd !== p.wd) return {}
        const results = s.search.results.filter((r) => r.siteKey !== p.result.siteKey)
        results.push(p.result)
        return { search: { ...s.search, done: p.done, total: p.total, results } }
      })
    })

    try {
      const res = await window.api.search.run(keyword, sites?.length ? { sites } : undefined)
      if (runId !== searchRunId) return
      set((s) =>
        s.search.wd === keyword
          ? {
              search: {
                ...s.search,
                running: false,
                total: res.total,
                done: res.results.length,
                results: res.results
              }
            }
          : {}
      )
    } catch (err) {
      if (runId !== searchRunId) return
      set((s) => ({ search: { ...s.search, running: false, error: (err as Error).message } }))
      get().notify(`搜尋失敗：${(err as Error).message}`, 'danger')
    } finally {
      off()
    }
  },

  clearSearch() {
    // 讓還在路上的那一批結果作廢
    searchRunId++
    set({ search: emptySearch() })
  },

  async loadDetail(siteKey, vodId) {
    const key = detailKey(siteKey, vodId)
    const cached = get().details[key]
    if (cached) return cached
    const detail = await window.api.detail.get(siteKey, vodId)
    set((s) => ({ details: { ...s.details, [key]: detail } }))
    return detail
  },

  async loadCategories() {
    set({ categoriesLoading: true })
    try {
      const categories = await window.api.category.list()
      set({ categories, categoriesLoading: false })
    } catch (err) {
      set({ categoriesLoading: false })
      get().notify(`讀取分類目錄失敗：${(err as Error).message}`, 'danger')
    }
  },

  async browseCategory(bucket, sub = '') {
    const runId = ++browseRunId
    // 換分類就把手上那份預取作廢
    browsePrefetch = null
    set({ browse: { ...emptyBrowse(), bucket, sub, running: true } })
    try {
      const page = await window.api.category.browse(bucket, sub, 1)
      if (runId !== browseRunId) return
      set((s) => ({
        browse: {
          ...s.browse,
          running: false,
          sub,
          page: page.page,
          pageCount: page.pageCount,
          results: page.results
        }
      }))
      // 首屏已經上屏了，趁使用者看第一頁的時候把下一頁拉好
      startBrowsePrefetch(bucket, sub, page.page + 1, page.pageCount)
    } catch (err) {
      if (runId !== browseRunId) return
      set((s) => ({ browse: { ...s.browse, running: false, error: (err as Error).message } }))
      get().notify(`載入「${bucket}」失敗：${(err as Error).message}`, 'danger')
    }
  },

  async browseMore() {
    const current = get().browse
    if (!current.bucket || current.running || current.loadingMore) return
    if (current.page >= current.pageCount) return
    const runId = browseRunId
    const next = current.page + 1
    // 進入新一頁前先清掉上一次的失敗標記，否則介面上的「重試」會一直是錯誤態
    set((s) => ({ browse: { ...s.browse, loadingMore: true, error: undefined } }))
    try {
      // 首屏之後我們已經在後臺把這一頁拉好了，直接取現成的；沒取到才自己發請求
      const page =
        takeBrowsePrefetch(current.bucket, current.sub, next) ??
        window.api.category.browse(current.bucket, current.sub, next)
      const resolved = await page
      if (runId !== browseRunId) return
      set((s) => {
        // 同一個站點在新的頁碼上返回整批重複內容時（有些站點翻頁是假的），
        // 用 siteKey + vod_id 去重，免得介面上出現兩遍同樣的卡片。
        // 注意是「把新一頁接到舊列表後面」，不是用新一頁整個替換掉——
        // 替換的話頁面上永遠只有最後一頁那幾條。
        const seen = new Set(
          s.browse.results.flatMap((r) => r.list.map((v) => `${r.siteKey}::${v.vod_id}`))
        )
        const byKey = new Map(s.browse.results.map((r) => [r.siteKey, r]))
        for (const r of resolved.results) {
          const fresh = r.list.filter((v) => !seen.has(`${r.siteKey}::${v.vod_id}`))
          const prev = byKey.get(r.siteKey)
          byKey.set(r.siteKey, { ...r, list: prev ? [...prev.list, ...fresh] : fresh })
        }
        return {
          browse: {
            ...s.browse,
            loadingMore: false,
            page: resolved.page,
            pageCount: Math.max(s.browse.pageCount, resolved.pageCount),
            results: [...byKey.values()]
          }
        }
      })
      // 接著把下下頁也拉好，這樣一路往下滾都是一次到位
      startBrowsePrefetch(
        current.bucket,
        current.sub,
        resolved.page + 1,
        Math.max(current.pageCount, resolved.pageCount)
      )
    } catch (err) {
      if (runId !== browseRunId) return
      const message = (err as Error).message
      // 頁碼不前進，所以自動載入必須靠 error 停下來：否則哨兵一直在視口裡就會
      // 無限重試同一頁，把站點打爆、介面也一直轉圈。
      set((s) => ({ browse: { ...s.browse, loadingMore: false, error: message } }))
      get().notify(`載入下一頁失敗：${message}`, 'danger')
    }
  },

  clearBrowse() {
    browseRunId++
    browsePrefetch = null
    set({ browse: emptyBrowse() })
  },

  async loadLive(force = false) {
    if (get().liveLoading) return
    // 這裡刻意不拿記憶體裡的 live 當快取直接返回：主程序那份快取會在配置源變動時
    // 作廢，渲染程序這份不會。之前寫成 `if (!force && get().live) return`，
    // 結果同步完新訂閱再進電視直播，看到的還是上一個源的分組，只有重新啟動才好。
    // 現在每次進頁面都問一次主程序，它快取還新鮮時就是一個來回的 IPC，很便宜。
    set({ liveLoading: true })
    try {
      const live = await window.api.live.load(force)
      set({ live, liveLoading: false })
      const bad = live.sources.filter((s) => s.error)
      const sig = bad.map((s) => `${s.name}:${s.error}`).join('|')
      if (bad.length) {
        // 同一個錯誤只說一次，否則每次進直播頁都彈一遍
        if (sig !== lastLiveWarn) {
          lastLiveWarn = sig
          get().notify(`${bad.length} 個直播源沒拉到頻道：${bad[0].error}`, 'warn')
        }
      } else {
        lastLiveWarn = ''
      }
    } catch (err) {
      set({ liveLoading: false })
      get().notify(`讀取直播源失敗：${(err as Error).message}`, 'danger')
    }
  },

  async loadLibrary() {
    const { favorites, history } = await window.api.library.get()
    set({ favorites, history })
  },

  async toggleFavorite(vod) {
    const { favorited } = await window.api.library.toggleFavorite(vod)
    await get().loadLibrary()
    get().notify(favorited ? `已收藏「${vod.name}」` : `已取消收藏「${vod.name}」`, 'success')
  },

  async removeFavorite(key) {
    await window.api.library.removeFavorite(key)
    await get().loadLibrary()
  },

  async clearFavorites() {
    await window.api.library.clearFavorites()
    await get().loadLibrary()
    get().notify('收藏已清空', 'success')
  },

  async recordHistory(entry) {
    await window.api.library.record(entry)
    await get().loadLibrary()
  },

  async removeHistory(key) {
    await window.api.library.removeHistory(key)
    await get().loadLibrary()
  },

  async clearHistory() {
    await window.api.library.clearHistory()
    await get().loadLibrary()
    get().notify('觀看歷史已清空', 'success')
  },

  async loadHome(force = false) {
    if (get().homeLoading) return
    set({ homeLoading: true })
    try {
      const home = await window.api.home.sections(force)
      set({ home, homeLoading: false, homeLoaded: true })
      if (force) get().notify(`內容位已重新整理（${home.length} 行）`, 'success')
    } catch (err) {
      set({ homeLoading: false, homeLoaded: true })
      get().notify(`首頁內容位拉取失敗：${(err as Error).message}`, 'danger')
    }
  },

  notify(text, kind = 'info') {
    const id = ++toastSeq
    set((s) => ({ toasts: [...s.toasts, { id, kind, text }] }))
    setTimeout(() => get().dismiss(id), kind === 'danger' ? 6000 : 3000)
  },

  dismiss(id) {
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }))
  }
}))

/** 把設定裡的強調色、明暗主題與密度寫到根節點，CSS 變數驅動全域性 */
function applyTheme(settings: AppSettings): void {
  const root = document.documentElement
  if (settings.accent) {
    root.style.setProperty('--accent', settings.accent)
    root.style.setProperty('--accent-hover', shade(settings.accent, -12))
  }
  root.dataset.density = settings.density
  root.dataset.theme = settings.theme === 'dark' ? 'dark' : 'light'
}

/** 簡單調暗/調亮 hex 顏色 */
function shade(hex: string, percent: number): string {
  const m = /^#?([\da-f]{6})$/i.exec(hex.trim())
  if (!m) return hex
  const num = parseInt(m[1], 16)
  const clamp = (v: number): number => Math.max(0, Math.min(255, v))
  const amt = Math.round(2.55 * percent)
  const r = clamp(((num >> 16) & 0xff) + amt)
  const g = clamp(((num >> 8) & 0xff) + amt)
  const b = clamp((num & 0xff) + amt)
  return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, '0')}`
}
