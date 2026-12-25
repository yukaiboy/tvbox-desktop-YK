import * as cheerio from 'cheerio'
import type { CategoryBucket, CategoryPage, CategorySiteIds, CategorySub, Site, SiteClass, SiteSearchResult, Vod } from '@shared/types'
import { buildCmsBrowseUrl, buildCmsUrl, asArray, isCmsOk } from './cms'
import { absolutize } from './htmlRules'
import { fetchText, parseLooseJson } from './http'
import { cmsItemToVod } from './search'
import { getSettings } from './settings'
import { getSites, resolveHeader } from './sites'
import { toTraditional } from './zhConvert'

/**
 * 分類瀏覽。
 *
 * 每個採集站都有自己的分類樹（`?ac=list` 返回的 `class` 陣列，元素形如
 * `{type_id, type_name, type_pid}`）。同一個大類在各站點的叫法和 id 都不一樣：
 *   非凡/電影天堂：電影片#1 連續劇#2 綜藝片#3 動漫片#4
 *   量子資源：    電影片#1 連續劇#2 綜藝片#3 動漫片#4 電影解說#35 體育#36 …
 *   素博資源：    電影#1 電視劇#2 動漫#3 綜藝#4 紀錄片#5 體育賽事#23 …
 * 所以這裡把各站的分類歸併到一組固定的中文大類（見 BUCKETS），
 * 大類下再按子分類（動作片 / 韓劇 / 大陸綜藝 …）細分（見 SUBS）。
 *
 * 三個實測結論決定了查詢方式：
 *   1. 父分類 id 查不出東西（`t=1` 返回 0 條），必須展開到葉子分類；
 *   2. 重複的 t 引數是按 OR 處理的（`t=6&t=7` 的 total 等於兩者各自之和），
 *      所以一次請求就能覆蓋一個站點在某個分類下的全部葉子；
 *   3. **歸併必須按葉子分類名來判**，不能只看頂層分類：天堂／量子的「記錄片」
 *      掛在「電影片」下面，非凡／天堂的「短劇」掛在「連續劇」下面，量子／天堂的
 *      「動畫片」也掛在「電影片」下面——只看頂層就會把這些全算進電影或電視劇。
 */

/** 「作品類型」之外的分類，連同它整棵子樹一起丟掉（同時相容簡繁來源） */
const SKIP = /(解說|解说|演員|演员|明星|資訊|资讯|新聞|新闻|預告|预告|花絮|倫理|伦理|福利|寫真|写真|片花|榜單|榜单)/

/**
 * 歸併規則：從上往下第一個命中的就是結果，所以順序有講究
 * （「短劇」必須排在「電視劇」前面，否則會被「劇」吃掉）。
 * 「電影」裡也不能寫 `片$`：那會把「綜藝片」「動漫片」「紀錄片」全吃成電影。
 */
const BUCKETS: Array<{ name: string; re: RegExp }> = [
  { name: '電影', re: /電影|电影|影院/ },
  { name: '短劇', re: /短劇|短剧|微劇|微剧|豎屏|竖屏/ },
  { name: '紀錄片', re: /紀錄|纪录|記錄|记录|紀實|纪实/ },
  { name: '動漫', re: /動漫|动漫|動畫|动画|番劇|番剧|漫畫|漫画|漫劇|漫剧/ },
  { name: '綜藝', re: /綜藝|综艺|真人秀|脫口秀|脱口秀/ },
  { name: '體育', re: /體育|体育|賽事|赛事|足球|籃球|篮球|撞球|檯球|台球/ },
  { name: '少兒', re: /少兒|少儿|兒童|儿童|親子|亲子|幼教|益智/ },
  { name: '電視劇', re: /電視劇|电视剧|連續劇|连续剧|電視|电视|劇集|剧集|國產劇|国产剧|美劇|美剧|韓劇|韩剧|日劇|日剧|港劇|港剧|臺劇|台劇|台剧|泰劇|泰剧/ }
]

/** 目錄裡大類的展示順序 */
const ORDER = ['電影', '電視劇', '動漫', '綜藝', '紀錄片', '短劇', '體育', '少兒']

/**
 * 葉子名自己也命中某個大類、但它掛在另一個作品大類底下時的例外。
 *
 * 歸併的主規則是「葉子名優先，認不出才往上找父分類」，這是為了救
 * `記錄片`（掛在電影片下、該進紀錄片）和 `短劇`（掛在連續劇下）。
 * 但同一條規則會把「電影片 → 動畫片」判成動漫，而它放的其實是動畫電影
 * （跟光速 / 素博的「動漫電影」是同一類東西），於是同一類內容裂成
 * 「電影 → 動畫」和「動漫 → 動畫片」兩個區。
 *
 * 所以這裡精確列出要跟著父分類走的葉子：父正規表達式只對著祖先鏈匹配，
 * 別的站點真把「動畫片」掛在「動漫片」下時不受影響。
 */
const LEAF_FOLLOWS_PARENT: Array<{ leaf: RegExp; parent: RegExp; bucket: string }> = [
  { leaf: /^(動畫片|动画片)$/, parent: /電影|电影/, bucket: '電影' }
]

/**
 * 子分類歸一表。各站點對同一個子分類的叫法差別很大
 * （韓劇 / 韓國劇、美劇 / 歐美劇、港澳劇 / 香港劇），
 * 不歸一的話目錄裡會並排出現「韓劇」和「韓國劇」兩個標籤。
 * 沒命中的就用葉子自己的名字，所以沒見過的站點也能正常顯示。
 */
const SUBS: Record<string, Array<{ name: string; re: RegExp }>> = {
  電影: [
    { name: '動作', re: /動作|动作/ },
    { name: '喜劇', re: /喜劇|喜剧/ },
    { name: '愛情', re: /愛情|爱情/ },
    { name: '科幻', re: /科幻/ },
    { name: '恐怖', re: /恐怖|驚悚|惊悚/ },
    { name: '劇情', re: /劇情|剧情/ },
    { name: '戰爭', re: /戰爭|战争/ },
    { name: '動畫', re: /動畫|动画|動漫|动漫/ }
  ],
  電視劇: [
    { name: '國產', re: /國產|国产|大陸|大陆/ },
    { name: '香港', re: /香港|港澳|港劇|港剧/ },
    { name: '台灣', re: /臺灣|台灣|台湾|臺劇|台劇|台剧/ },
    { name: '韓國', re: /韓國|韩国|韓劇|韩剧/ },
    { name: '日本', re: /日本|日劇|日剧/ },
    { name: '歐美', re: /歐美|欧美|美劇|美剧/ },
    { name: '泰國', re: /泰國|泰国|泰劇|泰剧/ },
    { name: '海外', re: /海外|其他|其它/ }
  ],
  動漫: [
    { name: '國產', re: /國產|国产|中國|中国/ },
    { name: '日本', re: /日本|日韓|日韩/ },
    { name: '歐美', re: /歐美|欧美/ },
    { name: '港台', re: /港臺|港台/ },
    { name: '海外', re: /海外/ },
    { name: '動畫電影', re: /電影|电影/ },
    { name: '動畫片', re: /動畫片|动画片/ }
  ],
  綜藝: [
    { name: '大陸', re: /大陸|大陆|國產|国产/ },
    { name: '港台', re: /港臺|港台/ },
    { name: '日韓', re: /日韓|日韩/ },
    { name: '歐美', re: /歐美|欧美/ }
  ],
  體育: [
    { name: '足球', re: /足球/ },
    { name: '籃球', re: /籃球|篮球/ },
    { name: '網球', re: /網球|网球/ },
    { name: '撞球', re: /撞球|檯球|台球|斯諾克|斯诺克/ },
    { name: '其他', re: /其他|其它|綜合|综合/ }
  ],
  短劇: [
    { name: '擦邊短劇', re: /擦邊|擦边/ },
    { name: '古裝仙俠', re: /古裝|古装|仙俠|仙侠/ },
    { name: '現代都市', re: /現代|现代|都市/ },
    { name: '穿越年代', re: /穿越|年代/ },
    { name: '言情總裁', re: /言情|總裁|总裁/ },
    { name: '重生民國', re: /重生|民國|民国/ },
    { name: '反轉爽劇', re: /反轉|反转|爽劇|爽剧/ },
    { name: '腦洞懸疑', re: /腦洞|脑洞|懸疑|悬疑/ },
    { name: '短劇', re: /短劇|短剧|微劇|微剧|豎屏|竖屏/ }
  ],
  紀錄片: [{ name: '紀錄片', re: /紀錄|纪录|記錄|记录|紀實|纪实/ }]
}

interface ClassCacheEntry {
  at: number
  classes: SiteClass[]
}

/** 分類樹半天不會變，快取 10 分鐘，免得每次進目錄頁都打一輪請求 */
const CLASS_TTL = 10 * 60 * 1000
const classCache = new Map<string, ClassCacheEntry>()
const inflight = new Map<string, Promise<SiteClass[]>>()
/** 換一次配置源就 +1，用來認出「還在飛的那次請求」屬於上一套源 */
let categoryGeneration = 0

/**
 * 配置源一變就把分類樹快取清掉。
 * 快取按站點 key 存，換一整套訂閱後 key 不同本來也會自然失效，
 * 但「原地改掉某個源的地址」時 key 可能沒變，而它的分類樹已經換了，
 * 所以由 index.ts 在增刪改/同步配置源時主動作廢。
 */
export function clearCategoryCache(): void {
  classCache.clear()
  inflight.clear()
  // inflight.clear() 只是讓後來者重新發請求，**已經在飛的那次**跑完照樣會
  // 把結果寫進 classCache —— 於是上一套源的分類樹又蓋回來了。用代次號擋住。
  categoryGeneration++
}

function str(value: unknown): string {
  return value === undefined || value === null ? '' : String(value).trim()
}

/** 把 `class` 陣列歸一化成 {id,name,pid}，缺欄位的條目直接丟掉 */
export function normalizeClasses(raw: unknown): SiteClass[] {
  return asArray<Record<string, unknown>>(raw)
    .map((item) => ({
      id: str(item.type_id ?? item.id ?? item.tid),
      name: str(item.type_name ?? item.name ?? item.title),
      pid: str(item.type_pid ?? item.pid ?? '0') || '0'
    }))
    .filter((c) => c.id && c.name)
}

/**
 * 收集某個分類子樹下的**葉子** id。
 * 有子分類就往下一路展開（父分類 id 查不出東西），沒有子分類就用自己。
 */
export function leafIds(classes: SiteClass[], rootId: string): string[] {
  const children = classes.filter((c) => c.pid === rootId)
  if (!children.length) return [rootId]
  return children.flatMap((c) => leafIds(classes, c.id))
}

/** 把站點自己的分類名歸到固定大類 */
export function bucketOf(name: string): string | null {
  if (!name || SKIP.test(name)) return null
  for (const { name: bucket, re } of BUCKETS) if (re.test(name)) return bucket
  return null
}

/** 把葉子分類名歸到某個大類下的子分類；沒命中的就用它自己的名字 */
export function subOf(bucket: string, leafName: string): string {
  for (const { name, re } of SUBS[bucket] ?? []) if (re.test(leafName)) return name
  return leafName
}

/**
 * 從葉子往上找它的祖先鏈（葉子自己排第一）。
 * 走到頂級（pid === '0'）或者父節點不存在就停，順便用 depth 兜住髒資料造成的環。
 */
function ancestry(leaf: SiteClass, byId: Map<string, SiteClass>): SiteClass[] {
  const chain: SiteClass[] = []
  let cur: SiteClass | undefined = leaf
  for (let depth = 0; cur && depth < 8; depth++) {
    chain.push(cur)
    if (cur.pid === '0') break
    cur = byId.get(cur.pid)
  }
  return chain
}

/** 歸一化後的葉子：位於哪個大類、哪個子分類 */
interface Leaf {
  id: string
  bucket: string
  sub: string
  /** 歸一表裡的位置，用來給子分類排穩定順序 */
  order: number
}

function collectLeaves(classes: SiteClass[]): Leaf[] {
  const byId = new Map(classes.map((c) => [c.id, c]))
  // 有子節點的都不是葉子
  const parents = new Set(classes.filter((c) => c.pid !== '0').map((c) => c.pid))
  const leaves: Leaf[] = []

  for (const leaf of classes) {
    if (parents.has(leaf.id)) continue

    const chain = ancestry(leaf, byId)
    // 祖先鏈上只要有「解說 / 倫理 / 預告」這類非作品分類，整棵子樹都丟掉
    if (chain.some((c) => SKIP.test(c.name))) continue

    // 葉子自己的名字優先，認不出來才往上找父分類（「動作片」→「電影片」）
    // bucketOf 對 SKIP 名返回 null，所以這一步天然會跳過被擋的祖先
    let bucket = chain.map((c) => bucketOf(c.name)).find((b): b is string => Boolean(b))

    const follow = LEAF_FOLLOWS_PARENT.find(
      (r) => r.leaf.test(leaf.name) && chain.some((c) => r.parent.test(c.name))
    )
    if (follow) bucket = follow.bucket
    if (!bucket) continue

    const sub = subOf(bucket, leaf.name)
    const rules = SUBS[bucket] ?? []
    const at = rules.findIndex((r) => r.name === sub)
    leaves.push({ id: leaf.id, bucket, sub, order: at < 0 ? rules.length : at })
  }
  return leaves
}

function is4kvmSite(site: Site): boolean {
  return site.type === 1 && /4kvm\.(net|org|tv|me)/i.test(site.api || site.rules?.search || '')
}

async function loadClasses(site: Site): Promise<SiteClass[]> {
  if (is4kvmSite(site)) {
    return [
      { id: 'movie', name: '4K電影', pid: '0' },
      { id: 'tv', name: '4K電視劇', pid: '0' },
      { id: 'anime', name: '4K動漫', pid: '0' }
    ]
  }
  const cached = classCache.get(site.key)
  if (cached && Date.now() - cached.at < CLASS_TTL) return cached.classes

  const pending = inflight.get(site.key)
  if (pending) return pending

  const gen = categoryGeneration

  const task = (async (): Promise<SiteClass[]> => {
    try {
      const url = buildCmsUrl(site, { ac: 'list' })
      const text = await fetchText(url, { header: await resolveHeader(site, url) })
      const payload = parseLooseJson(text)
      if (!isCmsOk(payload)) return []
      const classes = normalizeClasses((payload as Record<string, unknown>).class)
      // 期間換過配置源就別寫回快取了，否則上一套源的分類樹會蓋住新的
      if (gen === categoryGeneration) classCache.set(site.key, { at: Date.now(), classes })
      return classes
    } catch {
      // 分類拉不到不該讓整個目錄頁崩掉，當作這個站點沒有目錄
      return []
    } finally {
      inflight.delete(site.key)
    }
  })()

  inflight.set(site.key, task)
  return task
}

/** 彙總各站點的分類，按「大類 → 子分類」歸併後返回目錄 */
export async function listCategories(): Promise<CategoryBucket[]> {
  const sites = (await getSites()).filter(
    (s) => s.enabled && (s.type === 3 || s.type === 4 || is4kvmSite(s))
  )
  const trees = await Promise.all(
    sites.map(async (site) => ({ site, classes: await loadClasses(site) }))
  )

  // 大類 → 子分類 → 站點 → 葉子 id
  const grouped = new Map<string, Map<string, Map<string, { name: string; ids: Set<string>; order: number }>>>()

  for (const { site, classes } of trees) {
    for (const leaf of collectLeaves(classes)) {
      const subs = grouped.get(leaf.bucket) ?? new Map()
      grouped.set(leaf.bucket, subs)
      const sitesOfSub = subs.get(leaf.sub) ?? new Map()
      subs.set(leaf.sub, sitesOfSub)
      const entry = sitesOfSub.get(site.key) ?? { name: site.name, ids: new Set<string>(), order: leaf.order }
      for (const id of leafIds(classes, leaf.id)) entry.ids.add(id)
      sitesOfSub.set(site.key, entry)
    }
  }

  const buckets: CategoryBucket[] = []
  for (const [bucket, subs] of grouped) {
    const list: Array<CategorySub & { order: number }> = []
    for (const [name, sitesOfSub] of subs) {
      const sitesOf: CategorySiteIds[] = [...sitesOfSub.entries()]
        .filter(([, v]) => v.ids.size)
        .map(([siteKey, v]) => ({ siteKey, siteName: v.name, typeIds: [...v.ids] }))
      if (!sitesOf.length) continue
      list.push({ name, sites: sitesOf, order: Math.min(...[...sitesOfSub.values()].map((v) => v.order)) })
    }
    // 歸一表裡靠前的子分類排前面，表裡沒有的（站點自造的名字）按中文排到最後
    list.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, 'zh-CN'))
    if (list.length) buckets.push({ name: bucket, subs: list.map(({ name, sites: s }) => ({ name, sites: s })) })
  }

  const byName = new Map(buckets.map((b) => [b.name, b]))
  const known = ORDER.filter((n) => byName.has(n)).map((n) => byName.get(n)!)
  const rest = buckets
    .filter((b) => !ORDER.includes(b.name))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  return [...known, ...rest]
}

function fail(site: Site, message: string, ms = 0): SiteSearchResult {
  return { siteKey: site.key, siteName: site.name, ok: false, ms, message, list: [] }
}

interface SitePage {
  result: SiteSearchResult
  /** 站點自己報的總頁數，拿不到時退回「這一頁滿不滿」的猜測 */
  pageCount: number
}

async function browse4kvm(
  site: Site,
  typeIds: string[],
  page: number,
  limit: number
): Promise<SitePage> {
  const started = Date.now()
  const slug = typeIds[0] || 'movie'
  const origin = (() => {
    try {
      return new URL(site.api || 'https://www.4kvm.net').origin
    } catch {
      return 'https://www.4kvm.net'
    }
  })()
  const url = `${origin}/${slug}${page > 1 ? `?page=${page}` : ''}`
  try {
    const html = await fetchText(url, { header: await resolveHeader(site, url) })
    const ms = Date.now() - started
    const $ = cheerio.load(html)
    const list: Vod[] = []
    const seen = new Set<string>()

    $('div.movie-card').each((_i, el) => {
      if (list.length >= limit) return
      const card = $(el)
      const anchor = card.find('a[href*="/play/"]').first()
      const href = absolutize(anchor.attr('href') ?? '', url)
      if (!href || seen.has(href)) return
      seen.add(href)
      const img = card.find('img').first()
      const name = toTraditional(
        card.find('h3').first().text().trim() || img.attr('alt')?.trim() || ''
      )
      if (!name) return
      const pic = absolutize(img.attr('data-src') || img.attr('src') || '', url)
      list.push({
        vod_id: href,
        vod_name: name,
        vod_pic: pic,
        vod_remarks: '4K',
        vod_year: '',
        vod_area: '',
        vod_actor: '',
        vod_director: '',
        type_name: slug === 'movie' ? '電影' : slug === 'tv' ? '電視劇' : '動漫',
        vod_score: '',
        siteKey: site.key,
        siteName: site.name,
        sourceId: site.sourceId
      })
    })

    if (!list.length) return { result: fail(site, '這個分類下沒有返回內容', ms), pageCount: page }
    return {
      result: {
        siteKey: site.key,
        siteName: site.name,
        ok: true,
        ms,
        message: `${list.length} 條`,
        list
      },
      pageCount: page + 1
    }
  } catch (err) {
    return { result: fail(site, (err as Error).message, Date.now() - started), pageCount: 0 }
  }
}

async function browseSite(
  site: Site,
  typeIds: string[],
  page: number,
  limit: number
): Promise<SitePage> {
  if (is4kvmSite(site)) {
    return browse4kvm(site, typeIds, page, limit)
  }
  const started = Date.now()
  try {
    // ac=detail 會把 vod_play_url 一起帶回來，詳情頁就不用再請求一次
    const url = buildCmsBrowseUrl(site, 'detail', typeIds, page)
    const text = await fetchText(url, { header: await resolveHeader(site, url) })
    const ms = Date.now() - started
    const payload = parseLooseJson(text)
    if (!isCmsOk(payload)) {
      const msg = str((payload as Record<string, unknown>)?.msg) || '介面返回異常'
      return { result: fail(site, `介面返回異常：${msg}`, ms), pageCount: 0 }
    }
    const body = payload as Record<string, unknown>
    const raw = asArray<Record<string, unknown>>(body.list)
    const list = raw.slice(0, limit).map((item) => cmsItemToVod(item, site))
    // 多數採集站每頁固定 20 條，和我們要的 limit 不一定一致，
    // 所以頁數優先讀介面自己報的 pagecount，讀不到才按「這一頁滿沒滿」猜
    const reported = Number(body.pagecount)
    const pageCount = Number.isFinite(reported) && reported > 0 ? reported : list.length ? page + 1 : page
    if (!list.length) return { result: fail(site, '這個分類下沒有返回內容', ms), pageCount }
    return {
      result: {
        siteKey: site.key,
        siteName: site.name,
        ok: true,
        ms,
        message: `返回 ${list.length} 條`,
        list
      },
      pageCount
    }
  } catch (err) {
    return { result: fail(site, (err as Error).message, Date.now() - started), pageCount: 0 }
  }
}

/**
 * 把同一個站點上多個子分類的結果交替穿插成一條列表。
 * 直接首尾相接的話，第一屏會全是某個子分類的片子；交替取能讓第一屏就有各種型別。
 * 順帶按 vod_id 去重（同一個片子在站點的多個分類下都可能出現）。
 */
function interleave(lists: Vod[][]): Vod[] {
  const out: Vod[] = []
  const seen = new Set<string>()
  const depth = Math.max(0, ...lists.map((l) => l.length))
  for (let i = 0; i < depth; i++) {
    for (const list of lists) {
      const vod = list[i]
      if (!vod || seen.has(vod.vod_id)) continue
      seen.add(vod.vod_id)
      out.push(vod)
    }
  }
  return out
}

/**
 * 開啟某個大類（可選某個子分類）的一頁。
 * `sub` 傳空串表示「全部」，這時會把該大類下**每個**子分類都查一遍再合併。
 */
export async function browseCategory(bucket: string, sub = '', page = 1): Promise<CategoryPage> {
  const categories = await listCategories()
  const target = categories.find((c) => c.name === bucket)
  if (!target) throw new Error(`沒有找到「${bucket}」這個分類`)

  const picked = sub ? target.subs.filter((s) => s.name === sub) : target.subs
  if (!picked.length) throw new Error(`「${bucket}」下沒有「${sub}」這個子分類`)

  const limit = 30
  const all = await getSites()
  const byKey = new Map(all.map((s) => [s.key, s]))

  // 一個子分類一個請求。**不能把多個葉子 id 塞進同一次請求**：重複的 t 引數
  // 服務端只認最後一個（實測 t=6&t=7 的 total 等於 t=7，返回的也全是喜劇片），
  // 所以「全部」只能分開查、拿回結果以後自己合併。
  interface Job {
    siteKey: string
    siteName: string
    site: Site
    ids: string[]
  }
  const jobs: Job[] = []
  for (const s of picked) {
    for (const entry of s.sites) {
      const site = byKey.get(entry.siteKey)
      if (site) jobs.push({ siteKey: entry.siteKey, siteName: entry.siteName, site, ids: entry.typeIds })
    }
  }

  const settings = await getSettings()
  const concurrency = Math.max(1, Math.min(32, settings.concurrency ?? 8))
  const pages: SitePage[] = new Array(jobs.length)
  let cursor = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor++
      if (index >= jobs.length) return
      const job = jobs[index]
      pages[index] = await browseSite(job.site, job.ids, page, limit)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()))

  // 按站點歸攏，同一站點的多個子分類合併成一條結果（介面上一站一個 chip）
  const perSite = new Map<string, { siteName: string; results: SiteSearchResult[] }>()
  for (let i = 0; i < jobs.length; i++) {
    const slot = perSite.get(jobs[i].siteKey) ?? { siteName: jobs[i].siteName, results: [] }
    slot.results.push(pages[i].result)
    perSite.set(jobs[i].siteKey, slot)
  }

  const results: SiteSearchResult[] = []
  // 一個站點能翻多深，取決於它**最淺**的那個子分類——只有每個子分類都還有第 N 頁，
  // 合併出來的第 N 頁才是完整的
  const siteDepth: number[] = []
  for (const [siteKey, slot] of perSite) {
    const ok = slot.results.filter((r) => r.ok)
    const list = interleave(ok.map((r) => r.list)).slice(0, limit)
    if (!list.length) {
      results.push(
        slot.results.find((r) => !r.ok) ?? {
          siteKey,
          siteName: slot.siteName,
          ok: false,
          ms: 0,
          message: '這個分類下沒有返回內容',
          list: []
        }
      )
      continue
    }
    const depths = jobs
      .map((job, i) => (job.siteKey === siteKey ? pages[i].pageCount : 0))
      .filter((n) => n > 0)
    if (depths.length) siteDepth.push(Math.min(...depths))
    results.push({
      siteKey,
      siteName: slot.siteName,
      ok: true,
      ms: Math.max(...slot.results.map((r) => r.ms)),
      message: `返回 ${list.length} 條`,
      list
    })
  }

  // 各站點能翻到的深度不一樣，取最深的那個，介面上至少能一直翻到某一站到底
  const pageCount = Math.max(page, ...siteDepth)
  return { page, pageCount, bucket, sub, results }
}
