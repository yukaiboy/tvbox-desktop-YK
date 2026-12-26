/**
 * 主程序與渲染程序共用的型別定義。
 * 這裡的結構同時相容 TVBox 既有生態與桌面端擴充套件欄位。
 */

/** 站點型別：0=需spider 1=網頁/規則 2=自訂 3=蘋果CMS 4=CMS變體 */
export type SiteType = 0 | 1 | 2 | 3 | 4

export interface Site {
  key: string
  name: string
  type: SiteType
  /** 歸一化後的請求模板，含 {ac} {wd} {pg} {t} {ids} 佔位符 */
  api: string
  ext?: string
  jar?: string
  searchable: boolean
  quickSearch: boolean
  filterable: boolean
  playerType: number
  categories?: string[]
  style?: { type?: string; ratio?: number }
  header?: Record<string, string>
  timeout?: number
  /** 來源配置源 id / 名稱 */
  sourceId: string
  sourceName: string
  /** 本地啟用開關（覆蓋配置裡的預設值） */
  enabled: boolean
  /** 最近一次連通性測試延遲(ms)，-1 表示失敗，undefined 表示未測 */
  health?: number
  /** 不支援的原因，有值則桌面端會跳過該站點 */
  unsupported?: string
  /** 手寫配置的網頁解析規則 */
  rules?: HtmlRules
}

export interface HtmlRules {
  list?: string
  name?: string
  link?: string
  pic?: string
  remarks?: string
  search?: string
  detailName?: string
  detailContent?: string
  playList?: string
  playItem?: string
}

export interface ParseItem {
  name: string
  type: number
  url: string
  ext?: unknown
}

/** 一條解析介面的實測戰績，用來做「可用性排行」 */
export interface ParseStat {
  ok: number
  fail: number
  /** 最近一次成功的時間戳，0 表示從未成功 */
  lastOk: number
  /** 最近一次成功的耗時(ms) */
  lastMs: number
  lastError?: string
}

export interface ParseInfo extends ParseItem {
  /** 配置裡帶的，還是使用者在設定頁手動加的 */
  origin: 'config' | 'custom'
  /** ext.flag 裡宣告的線路名，空陣列 = 通配 */
  flags: string[]
  stat: ParseStat
}

export interface ParseAttempt {
  name: string
  ok: boolean
  ms: number
  url?: string
  error?: string
}

export interface ParseResult {
  ok: boolean
  /** 能直接播的地址，失敗時為空字串 */
  url: string
  /** true = 本來就是直連網址，沒走解析 */
  direct: boolean
  /** 命中的解析介面名 */
  parseName?: string
  ms: number
  attempts: ParseAttempt[]
  error?: string
}

export interface ParseTestResult {
  ok: boolean
  ms: number
  /** 測試時實際用的目標地址 */
  target: string
  url?: string
  error?: string
}


export interface LiveSource {
  name: string
  type: number | string
  url: string
  epg?: string
}

export interface HeaderRule {
  host: string
  header: Record<string, string>
}

export interface ParsedConfig {
  name: string
  notice?: string
  sites: Site[]
  parses: ParseItem[]
  lives: LiveSource[]
  flags: string[]
  headers: HeaderRule[]
  theme?: ThemeConfig
  externalPlayer?: ExternalPlayerConfig
  home?: HomeConfig
  raw: unknown
}

export interface ThemeConfig {
  accent?: string
  posterRatio?: number
  density?: 'comfortable' | 'compact'
}

export interface ExternalPlayerConfig {
  command?: string
  args?: string[]
  prefer?: string[]
}

export interface HomeConfig {
  sections?: Array<{ title: string; site: string; typeId?: number | string }>
}

export interface ConfigSource {
  id: string
  name: string
  /** 遠端 URL 或本地絕對路徑 */
  url: string
  kind: 'url' | 'file'
  enabled: boolean
  /** 0 表示從未成功同步 */
  lastSync: number
  /** 最近一次同步失敗原因 */
  error?: string
  siteCount: number
  liveCount: number
  parseCount: number
  notice?: string
  /** 最近一次成功的原始配置，用於離線 */
  raw?: unknown
}

/** 內建推薦訂閱（只把摘要送到介面，配置內容留在主程序） */
export interface SourcePresetInfo {
  id: string
  name: string
  desc: string
  siteCount: number
  liveCount: number
}

export interface Vod {
  vod_id: string
  vod_name: string
  vod_pic: string
  vod_remarks: string
  vod_year: string
  vod_area: string
  vod_actor: string
  vod_director: string
  type_name: string
  vod_score: string
  siteKey: string
  siteName: string
  sourceId: string
}

export interface Episode {
  name: string
  url: string
  index: number
}

export interface Line {
  name: string
  episodes: Episode[]
}

export interface VodDetail extends Vod {
  vod_content: string
  lines: Line[]
}

export interface Category {
  type_id: string | number
  type_name: string
}

export interface VodPage {
  page: number
  pagecount: number
  total: number
  list: Vod[]
}

export interface LiveChannel {
  name: string
  url: string
  group: string
  logo?: string
}

export interface LiveGroup {
  name: string
  channels: LiveChannel[]
}

/** 合併後的頻道：同一個頻道名在多個直播源裡出現時，收成一張卡、卡上列多條線路 */
export interface LiveChannelEntry {
  name: string
  group: string
  logo?: string
  urls: Array<{ url: string; source: string }>
}

export interface LiveGroupEntry {
  name: string
  channels: LiveChannelEntry[]
}

export interface LiveSourceStat {
  name: string
  url: string
  channels: number
  error?: string
}

export interface LiveResult {
  groups: LiveGroupEntry[]
  /** 合併前的原始頻道條數 */
  total: number
  sources: LiveSourceStat[]
}

/**
 * 一條直播線路的體檢結果。
 *
 * 公開 IPTV 源裡失效連結很多，所以介面上要能區分「確定能拉起來」和「沒試過」：
 * 沒試過的線路照常顯示，確定拉不起來的排到最後、預設藏起來。
 */
export interface LiveHealth {
  ok: boolean
  /** 探測耗時（毫秒） */
  ms: number
  /** 探測時間戳 */
  at: number
  /** master 播放列表裡最高一檔的解析度高度，用來挑高畫質的那條 */
  height?: number
  /** master 播放列表裡最高一檔的位元速率 */
  bandwidth?: number
  /** 失敗原因，例如 `HTTP 404` / `超時（6s）` */
  error?: string
}

/**
 * 房間號頻道的播放資訊。
 *
 * 虎牙/抖音的 m3u8 地址帶防盜鏈引數（wsSecret/wsTime、ttwid），幾小時就過期，
 * 所以直播源裡只寫 `huya://10188` 這種房間號，真正地址等點時再換。
 * referer 是必須的：兩個平台都校驗 Referer，缺了直接 403。
 */
export interface LiveResolved {
  /** 換出來的真實地址 */
  url: string
  /** 播放時要帶的 Referer */
  referer: string
  /** 線路名，用於介面上提示換的是哪條線 */
  line?: string
}

/** 收藏的一部影片。鍵是 `${siteKey}::${vodId}` */
export interface FavoriteItem {
  siteKey: string
  siteName: string
  vodId: string
  name: string
  pic?: string
  remarks?: string
  score?: string
  /** 最新總集數（供與觀看進度比對是否「有新集」） */
  latestEpCount?: number
  /** 最新一集名稱（例如「第54集」） */
  latestEpName?: string
  /** 上次檢查更新的時間戳 */
  updatedCheckedAt?: number
  addedAt: number
}

/** 一條觀看歷史，帶上次看到第幾條線路第幾集以及播放進度 */
export interface HistoryItem {
  siteKey: string
  siteName: string
  vodId: string
  name: string
  pic?: string
  lineIndex: number
  epIndex: number
  epName: string
  /** 已播放秒數 */
  position: number
  /** 總時長秒數，直播或未知時為 0 */
  duration: number
  updatedAt: number
}

/**
 * 合併後的一條觀看歷史：同一部劇在多個資源上看過時合成一條。
 *
 * 分組發生在讀取時（`listHistory`），磁碟上仍然是「一個源一條」，
 * 這樣刪掉某個源、或者換了訂閱，都不會把別的源的進度一起弄丟。
 */
export interface HistoryGroup {
  /** 歸一化後的片名，同一部劇在不同站點上算出來的 key 相同 */
  key: string
  /** 展示用的片名，取主記錄那一條 */
  name: string
  pic?: string
  /** 同一部劇在各資源上的記錄，按最近看過排序 —— items[0] 就是主記錄 */
  items: HistoryItem[]
  /** 組裡最新一次的觀看時間 */
  updatedAt: number
}

export interface LibrarySnapshot {
  favorites: FavoriteItem[]
  history: HistoryGroup[]
}

export interface AppSettings {
  /** 聚合搜尋並行數 */
  concurrency: number
  /** 單請求超時秒數 */
  timeout: number
  userAgent: string
  accent: string
  theme: 'light' | 'dark'
  density: 'comfortable' | 'compact'
  sidebarCollapsed: boolean
  /** 搜尋結果裡隱藏「解說 / 速看 / 混剪」這類二創內容 */
  filterCommentary: boolean
  externalPlayer: ExternalPlayerConfig
  window: { width: number; height: number }
  /** AI 劇情總結（DeepSeek） */
  ai: AiSettings
}

export interface AiSettings {
  /** DeepSeek API Key。只存在本機 data/settings.json 裡，不進程式碼、不上傳 */
  apiKey: string
  /** 模型名。截至寫這段時可用的是 deepseek-flash / deepseek-v4-pro */
  model: string
  /** 介面地址，留空就用官方 https://api.deepseek.com */
  baseUrl: string
}

/** 送給模型的一集資料。站點只提供整部劇的資訊，沒有分集字幕 */
export interface AiSummaryInput {
  vodName: string
  typeName?: string
  year?: string
  area?: string
  actor?: string
  director?: string
  score?: string
  remarks?: string
  /** 整部劇的簡介 vod_content */
  content?: string
  epName: string
  /** 從 0 開始的集號 */
  epIndex: number
  epTotal: number
  lineName?: string
}

export interface AiSummaryResult {
  text: string
  model: string
  ms: number
  usage?: { prompt: number; completion: number; total: number }
}

/**
 * 從正在播的 <video> 上抽的一幀。b64 是裸 base64（不帶 data: 字首），
 * 渲染程序抓幀後經 IPC 傳給主程序拼成 image_url。
 */
export interface AiFrame {
  /** 這一幀在片中的時間點（秒） */
  t: number
  b64: string
}

export interface AppInfo {
  version: string
  electron: string
  chrome: string
  node: string
  platform: string
  userData: string
}

export interface TestResult {
  ok: boolean
  ms: number
  message: string
  sample?: string
}

/* ---------- M2：聚合搜尋 / 詳情 / 播放 ---------- */

/** 單個站點的一次搜尋結果 */
export interface SiteSearchResult {
  siteKey: string
  siteName: string
  ok: boolean
  ms: number
  /** 失敗原因，或成功時的補充說明 */
  message: string
  list: Vod[]
}

/** 邊搜邊回報的進度事件 */
export interface SearchProgress {
  wd: string
  done: number
  total: number
  result: SiteSearchResult
}

export interface SearchResponse {
  wd: string
  /** 總耗時(ms) */
  ms: number
  total: number
  results: SiteSearchResult[]
}

export interface PlayerInfo {
  name: string
  path: string
  /** scan = 掃常見安裝路徑找到的；registry = 從系統檔案關聯裡問出來的；manual = 設定裡手填的 */
  source?: 'scan' | 'registry' | 'manual'
}

export interface SearchOptions {
  /** 限定站點 key，不傳則搜尋全部可用站點 */
  sites?: string[]
  /** 單站點最多返回多少條 */
  limitPerSite?: number
  concurrency?: number
}

/* ---------- 分類瀏覽 ---------- */

/** 站點自己分類樹裡的一個節點 */
export interface SiteClass {
  id: string
  name: string
  /** 父分類 id，頂級為 "0" */
  pid: string
}

/** 一個站點在某個子分類下可查詢的葉子分類 id */
export interface CategorySiteIds {
  siteKey: string
  siteName: string
  /** 該站點在這個子分類下的葉子分類 id */
  typeIds: string[]
}

/**
 * 大類下的子分類（動作片 / 韓劇 / 大陸綜藝 …）。
 * 各站點的叫法不一樣（韓劇 / 韓國劇、美劇 / 歐美劇），統一歸一化後再按名字合併。
 */
export interface CategorySub {
  name: string
  sites: CategorySiteIds[]
}

/**
 * 歸併後的大類（電影 / 電視劇 / 動漫 …）。
 * 各站點的分類名和 id 都不一樣，所以每個站點單獨帶一份可查詢的分類 id 列表。
 */
export interface CategoryBucket {
  name: string
  /** 該大類下的子分類，「全部」不在裡面，由介面自己加 */
  subs: CategorySub[]
}

export interface CategoryPage {
  page: number
  /** 已知的最大頁碼（各站點裡最深的那個） */
  pageCount: number
  bucket: string
  /** 選中的子分類名，空串表示「全部」 */
  sub: string
  results: SiteSearchResult[]
}

/** 首頁的一個內容位（一行橫向滑動的內容） */
export interface HomeSection {
  /** 去重用的標識：`站點key::分類id`，沒有分類時是 `站點key::latest` */
  key: string
  title: string
  /** config = 配置源的 home.sections 裡寫的；default = 沒配時按每個可用源自動生成 */
  origin: 'config' | 'default'
  siteKey?: string
  siteName?: string
  items: Vod[]
  /** 有值表示這一條沒拉起來，介面上只讓這一行自己提示，不影響其它行 */
  error?: string
}

/* ---------- 動態補 FPS（AI DirectML / WebGL2 光流補幀） ---------- */

export type FpsInterpMode = 'off' | 'smooth' | 'webgl_flow' | 'ai_low' | 'ai_high'

export type FpsTargetMode = 'auto' | '60' | '120' | '2x'

export type FpsModelVariant = 'rife425_lite' | 'rife426'

export interface FpsModelStatus {
  /** 本機是否已有可用的 .onnx 模型檔 */
  ready: boolean
  /** 是否正在下載模型 */
  downloading: boolean
  /** 目前正在下載的模型代號 */
  downloadingVariant?: FpsModelVariant
  /** 下載進度 0..100 */
  progress: number
  downloadedBytes: number
  totalBytes: number
  modelName: string
  modelPath: string
  /** 本機已安裝的所有 .onnx 檔名（支援雙模型自由切換） */
  installedModels?: string[]
  /** 推論裝置狀態：dml = Windows DirectML GPU、cpu = CPU 退回、none = 未載入 */
  provider: 'dml' | 'cpu' | 'none'
  error?: string
}

export interface FpsInferRequest {
  /** 請求流水號，用來丟棄過期的舊幀結果 */
  seq: number
  width: number
  height: number
  /** 目標插值時間點（預設 0.5） */
  timestep: number
  /** 兩幀縮小後的 RGBA 像素（長度各為 width * height * 4） */
  prevRgba: Uint8Array
  currRgba: Uint8Array
}

export interface FpsInferResult {
  seq: number
  ok: boolean
  /** rgb = 3 通道中間幀 RGBA8 緩衝；flow = 4 通道雙向光流 RGBA8（編碼在 [0..255]） */
  kind: 'rgb' | 'flow'
  width: number
  height: number
  /** 輸出 RGBA8 像素（長度為 width * height * 4），可直接 texSubImage2D 上傳 WebGL2 */
  rgba?: Uint8Array
  /** 本次推論耗時（ms） */
  ms: number
  provider: 'dml' | 'cpu' | 'none'
  error?: string
}

/* ---------- 字幕系統（即時 OCR 硬字幕轉繁 ＋ 外掛字幕） ---------- */

export type SubZhMode = 'twp' | 'tw' | 'raw'
export type SubBilingualMode = 'zh_only' | 'zh_hide_en' | 'bilingual'
export type SubOcrEnginePref = 'paddle' | 'winocr'

export interface OcrModelStatus {
  /** PaddleOCR v4（det + rec + keys）是否都已就緒 */
  ready: boolean
  downloading: boolean
  progress: number
  downloadedBytes: number
  totalBytes: number
  /** 目前活躍引擎：paddle_dml / paddle_cpu / winocr / none */
  activeEngine: 'paddle_dml' | 'paddle_cpu' | 'winocr' | 'none'
  modelDir: string
  error?: string
}

export interface OcrLineBox {
  /** 轉換後的顯示文字 */
  text: string
  /** 原始辨識文字 */
  rawText: string
  /** 信心度 0..1 */
  score: number
  /** 正規化座標（相對於送入的掃描區 0..1） */
  x: number
  y: number
  w: number
  h: number
  /** 是否包含中文字元 */
  hasCjk: boolean
  /** 該行是否位於近似純黑底（黑邊），供智慧遮罩決定純黑或柔邊毛玻璃 */
  onBlackBar: boolean
}

export interface OcrRecognizeRequest {
  seq: number
  width: number
  height: number
  rgba: Uint8Array
  zhMode: SubZhMode
  /** 偏好的引擎：paddle（若未下載自動退回 winocr）或 winocr */
  engine: SubOcrEnginePref
}

export interface OcrRecognizeResult {
  seq: number
  ok: boolean
  engine: 'paddle_dml' | 'paddle_cpu' | 'winocr' | 'none'
  lines: OcrLineBox[]
  ms: number
  error?: string
}

export interface LocalSubtitleFile {
  name: string
  content: string
}

/* ---------- YouTube 旗艦畫質專區 ---------- */

export interface YtDlpStatus {
  ready: boolean
  path: string
  source: 'bundled' | 'system' | 'none'
  downloading: boolean
  progress: number
  downloadedBytes: number
  totalBytes: number
  error?: string
}

export interface YouTubeQualityOption {
  id: string
  label: string
  height: number
  fps: number
  videoUrl: string
  /** 1080p / 1440p / 4K DASH 獨立音訊軌（muxed 串流或直播為 undefined） */
  audioUrl?: string
  codec: string
}

export interface YouTubeSubtitleOption {
  id: string
  lang: string
  label: string
  url: string
  isAuto: boolean
  convertToTw: boolean
}

export interface YouTubeResolveResult {
  id: string
  url: string
  title: string
  channel: string
  thumbnail: string
  duration: number
  isLive: boolean
  qualities: YouTubeQualityOption[]
  subtitles: YouTubeSubtitleOption[]
}
