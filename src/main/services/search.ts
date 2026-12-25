import * as cheerio from 'cheerio'
import type { SearchOptions, SearchResponse, Site, SiteSearchResult, Vod } from '@shared/types'
import { asArray, buildCmsUrl, isCmsOk } from './cms'
import { fetchText, parseLooseJson } from './http'
import { absolutize, extract } from './htmlRules'
import { getSettings } from './settings'
import { getSites, resolveHeader } from './sites'
import { toSimplified, toTraditional } from './zhConvert'

const DEFAULT_LIMIT = 30

/** 搜尋請求的取消令牌：發起新搜尋時舊的那一批會自行停下 */
let currentToken = 0

export function cancelSearch(): void {
  currentToken++
}

function fail(site: Site, message: string, ms = 0): SiteSearchResult {
  return { siteKey: site.key, siteName: site.name, ok: false, ms, message, list: [] }
}

/** 把蘋果CMS 返回的一條記錄歸一化成 Vod */
export function cmsItemToVod(raw: Record<string, unknown>, site: Site): Vod {
  const s = (v: unknown): string => (v === undefined || v === null ? '' : String(v).trim())
  return {
    vod_id: s(raw.vod_id ?? raw.id),
    vod_name: toTraditional(s(raw.vod_name ?? raw.name)),
    vod_pic: absolutize(s(raw.vod_pic ?? raw.pic), site.api),
    vod_remarks: toTraditional(s(raw.vod_remarks ?? raw.remarks)),
    vod_year: s(raw.vod_year ?? raw.year),
    vod_area: toTraditional(s(raw.vod_area ?? raw.area)),
    vod_actor: toTraditional(s(raw.vod_actor ?? raw.actor)),
    vod_director: toTraditional(s(raw.vod_director ?? raw.director)),
    type_name: toTraditional(s(raw.type_name ?? raw.class)),
    vod_score: s(raw.vod_score ?? raw.score),
    siteKey: site.key,
    siteName: site.name,
    sourceId: site.sourceId
  }
}

async function searchCms(site: Site, wd: string, limit: number, timeout: number): Promise<Vod[]> {
  // 搜尋用 ac=detail：MacCMS V10 的 detail 同時支援 wd 關鍵詞，且一次就帶回
  // vod_play_url，省掉一次詳情請求。只有配置作者在模板裡寫了 {ac} 時，才按
  // TVBox 慣例填 videolist（部分老版本 CMS 只認這個寫法）。
  const ac = /\{ac\}/i.test(site.api) ? 'videolist' : 'detail'
  const url = buildCmsUrl(site, { ac, wd, pg: 1 })
  const header = await resolveHeader(site, url)
  const text = await fetchText(url, { header, timeout })
  const payload = parseLooseJson<Record<string, unknown>>(text)
  if (!isCmsOk(payload)) {
    throw new Error(`介面返回異常：${String(payload?.msg ?? 'code 非成功')}`)
  }
  return asArray<Record<string, unknown>>(payload.list)
    .slice(0, limit)
    .map((item) => cmsItemToVod(item, site))
    .filter((v) => v.vod_name && v.vod_id)
}

async function searchHtml(site: Site, wd: string, limit: number, timeout: number): Promise<Vod[]> {
  const template = (site.rules?.search || site.api).trim()
  const target = template.replace(/\{(wd|kw|key|keyword)\}/gi, encodeURIComponent(wd))
  if (!/^https?:\/\//i.test(target)) {
    throw new Error('網頁規則站缺少可請求的搜尋地址')
  }
  const header = await resolveHeader(site, target)
  const text = await fetchText(target, { header, timeout })
  const $ = cheerio.load(text)
  const rules = site.rules ?? {}
  const nodes = $((rules.list || '').trim())
  if (!nodes.length) throw new Error('列表選擇器沒有匹配到節點，規則可能已失效')

  const out: Vod[] = []
  nodes.slice(0, limit).each((_i, el) => {
    const node = $(el)
    const link = extract($, node, rules.link, target, ['href', 'Text'])
    const name = extract($, node, rules.name, target, ['Text'])
    if (!name) return
    out.push({
      // 網頁規則站沒有穩定的數字 id，直接把詳情頁地址當作 id。
      // 這樣詳情頁不需要再猜一次地址，也不會因為站點改版而失效。
      vod_id: link || name,
      vod_name: toTraditional(name),
      vod_pic: extract($, node, rules.pic, target, ['data-src', 'data-original', 'src']),
      vod_remarks: toTraditional(extract($, node, rules.remarks, target, ['Text'])),
      vod_year: '',
      vod_area: '',
      vod_actor: '',
      vod_director: '',
      type_name: '',
      vod_score: '',
      siteKey: site.key,
      siteName: site.name,
      sourceId: site.sourceId
    })
  })
  return out
}

/** 搜尋單個站點；任何異常都收斂成一個 ok:false 的結果，不影響其它站點 */
export async function searchSite(
  site: Site,
  wd: string,
  limit = DEFAULT_LIMIT
): Promise<SiteSearchResult> {
  const start = Date.now()
  if (site.unsupported) return fail(site, site.unsupported)
  if (!site.searchable) return fail(site, '該站點已關閉搜尋')
  if (!site.api) return fail(site, '站點未配置介面地址')

  try {
    const timeout = site.timeout ?? (await getSettings()).timeout
    // 採集站多為簡體，搜尋時轉成簡體關鍵字可大幅提升命中率；回傳結果再統一轉回繁體
    const queryWd = toSimplified(wd)
    let list: Vod[]
    if (site.type === 3 || site.type === 4) {
      list = await searchCms(site, queryWd, limit, timeout)
    } else if (site.type === 1) {
      list = await searchHtml(site, queryWd, limit, timeout)
    } else {
      return fail(site, site.unsupported ?? '該型別暫不支援搜尋')
    }
    const ms = Date.now() - start
    return {
      siteKey: site.key,
      siteName: site.name,
      ok: true,
      ms,
      message: list.length ? `找到 ${list.length} 條` : '沒有匹配結果',
      list
    }
  } catch (err) {
    return fail(site, (err as Error).message, Date.now() - start)
  }
}

/** 列出當前可以參與聚合搜尋的站點 */
export async function searchableSites(): Promise<Site[]> {
  const sites = await getSites()
  return sites.filter((s) => s.enabled && s.searchable && !s.unsupported)
}

/**
 * 聚合搜尋：按並行數把所有啟用站點跑一遍。
 * 每完成一個站點就透過 onResult 回報一次，介面可以邊搜邊出結果。
 */
export async function searchAll(
  wd: string,
  options: SearchOptions = {},
  onResult?: (result: SiteSearchResult, done: number, total: number) => void,
  onStart?: (total: number) => void
): Promise<SearchResponse> {
  const keyword = (wd ?? '').trim()
  const started = Date.now()
  if (!keyword) return { wd: keyword, ms: 0, total: 0, results: [] }

  const token = ++currentToken
  const all = await searchableSites()
  const targets = options.sites?.length
    ? all.filter((s) => options.sites?.includes(s.key))
    : all
  if (!targets.length) return { wd: keyword, ms: 0, total: 0, results: [] }
  onStart?.(targets.length)

  const settings = await getSettings()
  const concurrency = Math.max(
    1,
    Math.min(32, options.concurrency ?? settings.concurrency ?? 8)
  )
  const limit = options.limitPerSite ?? DEFAULT_LIMIT

  const results: SiteSearchResult[] = []
  let cursor = 0
  let done = 0

  const worker = async (): Promise<void> => {
    for (;;) {
      if (token !== currentToken) return
      const index = cursor++
      if (index >= targets.length) return
      const result = await searchSite(targets[index], keyword, limit)
      if (token !== currentToken) return
      results.push(result)
      done++
      onResult?.(result, done, targets.length)
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, targets.length) }, () => worker())
  )

  return { wd: keyword, ms: Date.now() - started, total: targets.length, results }
}
