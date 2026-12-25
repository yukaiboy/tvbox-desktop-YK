import type { ParseAttempt, ParseInfo, ParseItem, ParseResult, ParseStat, ParseTestResult } from '@shared/types'
import { decodeResponse, parseLooseJson, request } from './http'
import { listSources, getParsed } from './sources'
import { readStore, writeStore } from './store'
import { shouldSniffFirst, sniffStreamUrl } from './sniffer'

/**
 * 解析介面（TVBox 裡的 parses）。
 *
 * 為什麼需要它：不少採集站的線路給的不是直連網址，而是一個**分享頁地址**
 * （實測素博的 `subyun` 線路就是 `https://play.xluuss.com/play/nelOoxJd`），
 * 這種地址交給 <video> 是播不出來的，得先拿它去問「解析介面」換一個真地址。
 *
 * 協議（TVBox 的約定）：把分享頁地址做 URL 編碼後接到介面後面，
 *   https://okjx.cc/?url=https%3A%2F%2Fplay.xluuss.com%2Fplay%2FnelOoxJd
 * 響應可能是三種東西，都要認：
 *   · 直接 302 到 m3u8（看最終 URL）；
 *   · JSON，地址在 url / data.url / result.url 之類的鍵裡；
 *   · 一段網頁，地址藏在 `var main = "..."` 或 `player_aaaa={"url":"..."}` 裡。
 *
 * 只做 HTTP 那一類（type=1/2）。type=0 是要真實瀏覽器嗅探的，先不碰。
 */

const STATS = 'parse-stats'
const CUSTOM = 'parses'

/** 單條解析的超時（秒）。解析介面本身要替我們去第三方站點抓地址，給寬一點 */
const PARSE_TIMEOUT = 8
/** 一輪解析最多花多久（毫秒）。輪詢完所有介面不能無限等下去 */
const PARSE_BUDGET = 24_000

/** 設定頁「測一下」預設拿這個網頁地址當素材 —— 一個公開的影片頁 */
export const SAMPLE_TARGET = 'https://v.qq.com/x/cover/mzc00200mp8vo9b.html'

/* ---------- 地址判定 ---------- */

const MEDIA_RE = /\.(m3u8|mp4|flv|mkv|ts|mov|avi|webm|m4v|mpd|mp3|m4a)(\?|#|$)/i
const DIRECT_RE = /^(https?|rtmp|rtsp|file):\/\//i

/**
 * 這個地址能不能直接交給播放器。
 *
 * 判據只有「看起來是不是媒體檔案」這一條 —— 不做域名白名單，因為採集站的 CDN
 * 域名每天都在換，白名單一定會誤判。反過來，把網頁地址當直連網址播放的表現是
 * 播放器一直轉圈、不報錯（實測過），所以寧可多走一次解析也不要把網頁直接丟進去。
 */
export function isDirectMedia(raw: string): boolean {
  const url = (raw ?? '').trim()
  if (!url) return false
  if (/^(rtmp|rtsp|file):/i.test(url)) return true
  return MEDIA_RE.test(url)
}

/**
 * 把分享頁地址接成解析介面的請求地址。
 *
 * 三種寫法都要認：
 *   `...?url=`（TVBox 配置裡最常見，末尾已經帶等號，直接接）
 *   `...?a=1`（已經有別的引數，用 & 接）
 *   `.../jx/`（什麼都沒有，用 ? 接）
 */
export function buildParseUrl(template: string, target: string): string {
  const tpl = (template ?? '').trim()
  if (!tpl) throw new Error('解析介面地址為空')
  if (/\{url\}/i.test(tpl)) return tpl.replace(/\{url\}/gi, encodeURIComponent(target))
  if (/[?&][^=&]*=$/.test(tpl)) return tpl + encodeURIComponent(target)
  const sep = tpl.includes('?') ? '&' : '?'
  return `${tpl}${sep}url=${encodeURIComponent(target)}`
}

/* ---------- 從響應裡挖地址 ---------- */

function unescapeUrl(raw: string): string {
  return raw
    .replace(/\\\//g, '/')
    .replace(/\\u002[fF]/g, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/&amp;/g, '&')
    .trim()
}

const URL_KEYS = ['url', 'playurl', 'play_url', 'm3u8', 'src', 'video', 'link', 'address']

/**
 * 一眼就能看出不是播放地址的字尾。
 *
 * 實測踩過兩次：騰訊的劇集頁裡掃出 `xxx_avatar.png`；某個解析介面的跳板頁裡
 * 掃出 `wasm_exec.js`，還被當成「解析成功了」。這兩種都要擋掉。
 * 反過來，**沒有字尾**的地址要放行 —— 不少介面給的就是 `…/live/abc?token=…`。
 */
const NON_MEDIA_RE =
  /\.(js|mjs|cjs|css|json|xml|html?|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|map|txt|apk|zip)(\?|#|$)/i

function looksLikeStream(url: string): boolean {
  if (isDirectMedia(url)) return true
  return !NON_MEDIA_RE.test(url)
}

function asPlayable(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const url = unescapeUrl(value)
  // 必須是完整地址，而且中間不能有空格 —— 否則多半是從一段 JS 裡截出來的殘片
  if (!DIRECT_RE.test(url) || /\s/.test(url)) return null
  return url
}

/**
 * 直接在整段響應裡掃一個媒體檔案地址。
 *
 * 這條比「猜變數名」有用得多：實測素博的分享頁就是個 DPlayer 殼，地址寫成
 *   const vid = 'https://play.xluuss.com/play/nelOoxJd/index.m3u8';
 * 變數名千奇百怪（vid / main / playerUrl…），但**字尾是騙不了人的**。
 * 優先 m3u8，其次其它容器格式。
 */
function scanMediaUrl(text: string): string | null {
  const flat = unescapeUrl(text)
  const hls = /https?:\/\/[^\s'"<>()]+\.m3u8(?:\?[^\s'"<>()]*)?/i.exec(flat)
  if (hls) return hls[0]
  const other = /https?:\/\/[^\s'"<>()]+\.(?:mp4|flv|mkv|mov|webm|m4v|mpd)(?:\?[^\s'"<>()]*)?/i.exec(flat)
  return other ? other[0] : null
}

function deepFindUrl(node: unknown, depth = 0): string | null {
  if (node == null || depth > 4) return null
  const direct = asPlayable(node)
  if (direct) return direct
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = deepFindUrl(item, depth + 1)
      if (hit) return hit
    }
    return null
  }
  if (typeof node !== 'object') return null

  const obj = node as Record<string, unknown>
  // 先按已知的鍵名找
  for (const key of Object.keys(obj)) {
    if (!URL_KEYS.includes(key.toLowerCase())) continue
    const hit = deepFindUrl(obj[key], depth + 1)
    if (hit) return hit
  }
  // 再進常見的容器鍵
  for (const key of ['data', 'result', 'info', 'content']) {
    if (key in obj) {
      const hit = deepFindUrl(obj[key], depth + 1)
      if (hit) return hit
    }
  }
  return null
}

/**
 * 從解析介面的響應裡挖出真實播放地址。
 *
 * `requireMedia` 是給「自己讀播放頁」那條路用的：讀的是**任意一個網頁**，
 * 裡面的 `src=` / `url=` 可能是頭像、廣告、預告片，所以必須看得見媒體字尾才認
 * （實測踩過：騰訊的劇集頁裡掃出個 xxx_avatar.png）。而解析介面是專門幹這個的，
 * 它返回什麼就信什麼 —— 有些介面給的是不帶字尾的直連網址。
 */
export function extractUrl(body: string, options: { requireMedia?: boolean } = {}): string | null {
  const text = (body ?? '').trim()
  if (!text) return null
  const accept = (value: string | null): string | null => {
    if (!value) return null
    // 自己讀網頁時必須有媒體字尾；解析介面只要求「不像個靜態資源」
    if (options.requireMedia) return isDirectMedia(value) ? value : null
    return looksLikeStream(value) ? value : null
  }

  const bare = accept(asPlayable(text))
  if (bare) return bare

  try {
    const hit = accept(deepFindUrl(parseLooseJson<unknown>(text)))
    if (hit) return hit
  } catch {
    // 不是 JSON，繼續按網頁找
  }

  // 整段掃一遍媒體地址 —— 比下面那串變數名模式管用得多
  const scanned = scanMediaUrl(text)
  if (scanned) return scanned

  const patterns = [
    /\bvar\s+main\s*=\s*['"]([^'"]+)['"]/i,
    /\bvar\s+url\s*=\s*['"]([^'"]+)['"]/i,
    /"url"\s*:\s*"([^"]+)"/i,
    /'url'\s*:\s*'([^']+)'/i,
    /"playUrl"\s*:\s*"([^"]+)"/i,
    /<video[^>]+src=["']([^"']+)["']/i,
    /<source[^>]+src=["']([^"']+)["']/i,
    /(?:src|url)\s*=\s*["'](https?:\\?\/\\?\/[^"']+)["']/i
  ]
  for (const re of patterns) {
    // 要遍歷所有匹配：第一個往往是個圖片或腳本地址，直接取第一個就會誤判
    for (const m of text.matchAll(new RegExp(re.source, `${re.flags.replace('g', '')}g`))) {
      const url = accept(asPlayable(m[1]))
      if (url) return url
    }
  }

  // 愛奇藝那套播放器把結果塞在 player_aaaa 裡
  const pm = /player_aaaa\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/i.exec(text)
  if (pm) {
    try {
      const data = JSON.parse(pm[1]) as unknown
      const hit = accept(deepFindUrl(data))
      if (hit) return hit
    } catch {
      // 忽略
    }
  }
  return null
}

/**
 * 這個響應本身是不是一個「去別處」的跳板。
 *
 * 實測公開解析介面很愛這麼幹：`jx.aidouer.net` 什麼都不解析，只回一個
 *   <meta http-equiv="refresh" content="3;url=https://jx.77flv.cc/?url=…">
 * 真正幹活的在下一跳。不跟過去就永遠只得到「沒有可識別的播放地址」。
 */
export function extractRedirect(body: string, base: string): string | null {
  const text = (body ?? '').trim()
  if (!text) return null
  const patterns = [
    /<meta[^>]+http-equiv=["']?refresh["']?[^>]*content=["'][^"']*?url=([^"';\s>]+)/i,
    /content=["'][^"']*?url=([^"';\s>]+)["'][^>]*http-equiv=["']?refresh/i,
    /(?:window\.)?location\.href\s*=\s*['"]([^'"]+)['"]/i,
    /(?:window\.)?location\.replace\(\s*['"]([^'"]+)['"]/i,
    /(?:window\.)?location\s*=\s*['"]([^'"]+)['"]/i
  ]
  for (const re of patterns) {
    const m = re.exec(text)
    if (!m) continue
    const raw = unescapeUrl(m[1])
    if (!/^https?:\/\//i.test(raw)) continue
    try {
      const resolved = new URL(raw, base).toString()
      if (resolved !== base) return resolved
    } catch {
      // 地址不合法就換下一個模式
    }
  }
  return null
}

/* ---------- 解析列表 ---------- */

function flagsOf(item: ParseItem): string[] {
  const ext = item.ext as { flag?: unknown } | undefined
  const raw = ext?.flag
  if (Array.isArray(raw)) return raw.map((v) => String(v).trim()).filter(Boolean)
  if (typeof raw === 'string') {
    return raw
      .split(/[,|]/)
      .map((v) => v.trim())
      .filter(Boolean)
  }
  return []
}

/** 配置裡帶的所有解析介面（只看已啟用的配置源） */
async function configParses(): Promise<ParseItem[]> {
  const sources = await listSources()
  const out: ParseItem[] = []
  for (const source of sources) {
    if (!source.enabled) continue
    const parsed = getParsed(source.id)
    if (parsed?.parses?.length) out.push(...parsed.parses)
  }
  return out
}

function emptyStat(): ParseStat {
  return { ok: 0, fail: 0, lastOk: 0, lastMs: 0 }
}

/** 配置裡帶的 + 手動加的，去重後帶上戰績 */
export async function listParses(): Promise<ParseInfo[]> {
  const stats = await readStore<Record<string, ParseStat>>(STATS, {})
  const custom = await readStore<ParseItem[]>(CUSTOM, [])
  const out: ParseInfo[] = []
  const seen = new Set<string>()

  const push = (item: ParseItem, origin: 'config' | 'custom'): void => {
    const url = (item.url ?? '').trim()
    if (!url || seen.has(url)) return
    seen.add(url)
    const name = (item.name ?? '').trim()
    out.push({
      name: name || url,
      type: Number(item.type ?? 1),
      url,
      ext: item.ext,
      origin,
      flags: flagsOf(item),
      stat: stats[url] ?? emptyStat()
    })
  }

  for (const item of await configParses()) push(item, 'config')
  for (const item of Array.isArray(custom) ? custom : []) push(item, 'custom')
  return out
}

export async function addParse(input: {
  name?: string
  type?: number
  url: string
  flags?: string[]
}): Promise<ParseInfo[]> {
  const url = (input.url ?? '').trim()
  if (!/^https?:\/\//i.test(url)) throw new Error('解析介面地址要以 http(s):// 開頭')
  const all = await listParses()
  if (all.some((p) => p.url === url)) throw new Error('這條解析介面已經有了')

  const custom = await readStore<ParseItem[]>(CUSTOM, [])
  const flags = (input.flags ?? []).map((f) => f.trim()).filter(Boolean)
  custom.push({
    name: (input.name ?? '').trim() || url,
    type: Number(input.type ?? 1),
    url,
    ext: flags.length ? { flag: flags } : undefined
  })
  writeStore(CUSTOM, custom)
  return listParses()
}

export async function removeParse(url: string): Promise<ParseInfo[]> {
  const custom = await readStore<ParseItem[]>(CUSTOM, [])
  writeStore(
    CUSTOM,
    custom.filter((item) => (item.url ?? '').trim() !== url.trim())
  )
  return listParses()
}

/** 清空可用性排行（換了網路環境、或者想重新比一遍時用） */
export async function resetParseStats(): Promise<ParseInfo[]> {
  writeStore(STATS, {})
  return listParses()
}

/* ---------- 排行 ---------- */

function scoreOf(stat: ParseStat): number {
  // 拉普拉斯平滑：沒測過的排在 1 勝 0 負和 0 勝 1 負之間，不會因為「沒資料」被壓到最後
  const rate = (stat.ok + 1) / (stat.ok + stat.fail + 2)
  const speed = stat.lastMs > 0 ? Math.max(0, 1 - Math.min(stat.lastMs, 8000) / 8000) : 0.5
  return rate * 2 + speed
}

/**
 * 決定先試哪條解析。
 *
 * 分檔比按分數排更重要：宣告了「我專門解析 subyun 這條線路」的介面，
 * 一定要排在通配的那批前面 —— 否則它可能被一堆更快的通配介面擠到後面，
 * 而通配介面對這條線路其實是解析不了的。
 */
function orderParses(list: ParseInfo[], flag?: string, prefer?: string): ParseInfo[] {
  const tier = (p: ParseInfo): number => {
    if (prefer && (p.name === prefer || p.url === prefer)) return 0
    const flags = p.flags
    if (flags.length && flag && flags.some((f) => f.toLowerCase() === flag.toLowerCase())) return 1
    if (!flags.length) return 2
    return 3
  }
  // type=0 是要真實瀏覽器嗅探的，純 HTTP 多半換不出東西，放最後
  const kind = (p: ParseInfo): number => (p.type === 0 ? 1 : 0)

  return [...list].sort((a, b) => {
    const t = tier(a) - tier(b)
    if (t !== 0) return t
    const k = kind(a) - kind(b)
    if (k !== 0) return k
    return scoreOf(b.stat) - scoreOf(a.stat)
  })
}

/* ---------- 單條解析 ---------- */

function headersOf(item: ParseInfo): Record<string, string> {
  const ext = item.ext as { header?: unknown } | undefined
  const out: Record<string, string> = {}
  if (ext?.header && typeof ext.header === 'object') {
    for (const [k, v] of Object.entries(ext.header as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v
    }
  }
  // 解析介面基本都校驗來源，不帶就是 403
  if (!out.Referer) out.Referer = item.url
  return out
}

/** 最多跟幾跳。實測常見的是一跳 meta refresh，給 3 跳足夠，也防止繞圈 */
const MAX_HOPS = 3

/**
 * 從一個地址出發，跟著跳轉、逐跳找播放地址。
 * 「讀播放頁本身」和「問解析介面」走的是同一套邏輯，只是起點和請求頭不同。
 */
async function walk(
  start: string,
  headers: Record<string, string>,
  label: string,
  strict = false
): Promise<ParseAttempt> {
  const started = Date.now()
  let current = start
  try {
    for (let hop = 0; hop < MAX_HOPS; hop++) {
      const api = current
      const res = await request(api, { timeout: PARSE_TIMEOUT, header: headers })
      const ms = Date.now() - started

      // 一：自己 302 到了媒體檔案
      if (res.finalUrl && res.finalUrl !== api && isDirectMedia(res.finalUrl)) {
        return { name: label, ok: true, ms, url: res.finalUrl }
      }
      // 二：從響應體裡挖
      const text = decodeResponse(res)
      const found = extractUrl(text, { requireMedia: strict })
      if (found && found !== api) return { name: label, ok: true, ms, url: found }
      // 三：這是個跳板，跟過去接著找
      const next = extractRedirect(text, res.finalUrl || api)
      if (!next || next === api) break
      current = next
    }
    return {
      name: label,
      ok: false,
      ms: Date.now() - started,
      error: current === start ? '沒有拿到可識別的播放地址' : '跟著跳轉找了幾跳，還是沒拿到播放地址'
    }
  } catch (err) {
    return { name: label, ok: false, ms: Date.now() - started, error: (err as Error).message }
  }
}

/** 這一步不走解析介面，只把「讀出來」記在展示裡，名字要讓人看得懂 */
const DIRECT_LABEL = '直接從播放頁裡取'

/**
 * 先自己讀一遍播放頁。
 *
 * 很多採集站的「分享頁」就是個 DPlayer 殼，地址明文寫在腳本裡
 * （實測素博的 subyun 線路就是），一次 GET 就能拿到，不必麻煩任何第三方解析。
 * 讀不出來才去問解析介面 —— 順序反過來的話，明明能自己解決的地址也要繞一圈外網。
 */
async function tryDirect(target: string): Promise<ParseAttempt> {
  const headers: Record<string, string> = {}
  try {
    headers.Referer = `${new URL(target).origin}/`
  } catch {
    // 相對地址之類，不補來源
  }
  return walk(target, headers, DIRECT_LABEL, true)
}

async function tryParse(item: ParseInfo, target: string): Promise<ParseAttempt> {
  return walk(buildParseUrl(item.url, target), headersOf(item), item.name)
}

async function recordStat(url: string, attempt: ParseAttempt): Promise<void> {
  const stats = await readStore<Record<string, ParseStat>>(STATS, {})
  const cur = stats[url] ?? emptyStat()
  stats[url] = attempt.ok
    ? { ok: cur.ok + 1, fail: cur.fail, lastOk: Date.now(), lastMs: attempt.ms }
    : {
        ok: cur.ok,
        fail: cur.fail + 1,
        lastOk: cur.lastOk,
        lastMs: cur.lastMs,
        lastError: attempt.error
      }
  writeStore(STATS, stats)
}

/* ---------- 對外入口 ---------- */

export interface ResolveOptions {
  /** 線路名（詳情裡的 line.name），用來挑專門解析這條線路的介面 */
  flag?: string
  /** 使用者在介面上手動指定的一條解析（按名字或地址） */
  prefer?: string
  /** 手動開啟可見瀏覽器嗅探視窗（供使用者手動點播放或處理驗證） */
  sniffVisible?: boolean
}

/**
 * 把一個播放地址變成「真的能播的地址」。
 *
 * 直連網址直接放行；網頁地址則按排行依次問每一條解析介面，第一個成功就返回。
 * 失敗**不拋異常**，而是把每條介面的失敗原因一起返回 —— 介面上要能列出來讓使用者
 * 知道是「全都掛了」還是「某一條超時」。
 */
export async function resolvePlayUrl(
  rawUrl: string,
  options: ResolveOptions = {}
): Promise<ParseResult> {
  const url = (rawUrl ?? '').trim()
  if (!url) throw new Error('沒有播放地址')

  if (isDirectMedia(url)) {
    return { ok: true, url, direct: true, ms: 0, attempts: [] }
  }

  const list = await listParses()
  const started = Date.now()
  const attempts: ParseAttempt[] = []

  // 手動可見視窗嗅探，或針對已知 JS 動態站（如 4kvm.net）直接走內建瀏覽器嗅探
  if (options.sniffVisible || shouldSniffFirst(url)) {
    const sniffed = await sniffStreamUrl(url, { visible: Boolean(options.sniffVisible) })
    attempts.push({
      name: options.sniffVisible ? '手動瀏覽器嗅探' : '瀏覽器串流嗅探',
      ok: sniffed.ok,
      ms: sniffed.ms,
      url: sniffed.url || undefined,
      error: sniffed.error
    })
    if (sniffed.ok && sniffed.url) {
      return {
        ok: true,
        url: sniffed.url,
        direct: false,
        parseName: options.sniffVisible ? '手動瀏覽器嗅探' : '瀏覽器串流嗅探',
        ms: Date.now() - started,
        attempts
      }
    }
    if (options.sniffVisible) {
      return {
        ok: false,
        url: '',
        direct: false,
        ms: Date.now() - started,
        attempts,
        error: sniffed.error ?? '未嗅探到影片串流'
      }
    }
  }

  // 第一步：先自己把播放頁讀一遍。很多分享頁地址就明文寫在裡面。
  const direct = await tryDirect(url)
  attempts.push(direct)
  if (direct.ok && direct.url) {
    return {
      ok: true,
      url: direct.url,
      direct: false,
      parseName: direct.name,
      ms: Date.now() - started,
      attempts
    }
  }

  const ordered = orderParses(list, options.flag, options.prefer)

  for (const item of ordered) {
    if (Date.now() - started > PARSE_BUDGET) {
      attempts.push({ name: item.name, ok: false, ms: 0, error: '整體超時，沒輪到這條' })
      continue
    }
    const attempt = await tryParse(item, url)
    attempts.push(attempt)
    await recordStat(item.url, attempt)
    if (attempt.ok && attempt.url) {
      return {
        ok: true,
        url: attempt.url,
        direct: false,
        parseName: attempt.name,
        ms: Date.now() - started,
        attempts
      }
    }
  }

  // 最後備援：靜態解析與外部介面都沒換出地址時，自動退回背景瀏覽器串流嗅探
  if (!shouldSniffFirst(url)) {
    const sniffed = await sniffStreamUrl(url, { visible: false })
    attempts.push({
      name: '瀏覽器串流嗅探',
      ok: sniffed.ok,
      ms: sniffed.ms,
      url: sniffed.url || undefined,
      error: sniffed.error
    })
    if (sniffed.ok && sniffed.url) {
      return {
        ok: true,
        url: sniffed.url,
        direct: false,
        parseName: '瀏覽器串流嗅探',
        ms: Date.now() - started,
        attempts
      }
    }
  }

  const reason = attempts.find((a) => a.error)?.error ?? '未知原因'
  return {
    ok: false,
    url: '',
    direct: false,
    ms: Date.now() - started,
    attempts,
    error: `${attempts.length} 條路子都沒能換出地址（${reason}）`
  }
}

/** 單獨測一條解析介面 */
export async function testParse(parseUrl: string, target?: string): Promise<ParseTestResult> {
  const use = (target ?? '').trim() || SAMPLE_TARGET
  const list = await listParses()
  const item = list.find((p) => p.url === parseUrl)
  if (!item) throw new Error('沒有這條解析介面')
  const attempt = await tryParse(item, use)
  await recordStat(item.url, attempt)
  return {
    ok: attempt.ok,
    ms: attempt.ms,
    target: use,
    url: attempt.url,
    error: attempt.error
  }
}
