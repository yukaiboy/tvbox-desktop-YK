import * as cheerio from 'cheerio'
import type { Site, TestResult } from '@shared/types'
import { buildCmsUrl, isCmsOk } from './cms'
import { fetchText, matchHeaderRules } from './http'
import { getSettings } from './settings'
import { getParsed, listSources } from './sources'
import { readStore, writeStore } from './store'

const NAME = 'sites'

export interface SiteOverride {
  enabled?: boolean
  order?: number
  health?: number
  header?: Record<string, string>
  timeout?: number
  name?: string
}

type OverrideMap = Record<string, SiteOverride>

async function readOverrides(): Promise<OverrideMap> {
  const data = await readStore<OverrideMap>(NAME, {})
  return data && typeof data === 'object' ? data : {}
}

async function writeOverrides(map: OverrideMap): Promise<void> {
  writeStore(NAME, map)
}

/**
 * 彙總所有啟用配置源的站點。
 * 去重規則：同名 key 以「配置源列表順序在前」的為準（後面的源不覆蓋前面的）。
 */
export async function getSites(): Promise<Site[]> {
  const sources = await listSources()
  const overrides = await readOverrides()
  const seen = new Set<string>()
  const out: Site[] = []

  for (const source of sources) {
    if (!source.enabled) continue
    const parsed = getParsed(source.id)
    if (!parsed) continue
    for (const site of parsed.sites) {
      if (seen.has(site.key)) continue
      seen.add(site.key)
      const ov = overrides[site.key]
      const merged: Site = { ...site }
      if (ov) {
        if (ov.enabled !== undefined) merged.enabled = ov.enabled
        if (ov.name) merged.name = ov.name
        if (ov.timeout) merged.timeout = ov.timeout
        if (ov.header) merged.header = { ...merged.header, ...ov.header }
        if (ov.health !== undefined) merged.health = ov.health
      }
      out.push(merged)
    }
  }

  out.sort((a, b) => {
    const oa = overrides[a.key]?.order ?? Number.MAX_SAFE_INTEGER
    const ob = overrides[b.key]?.order ?? Number.MAX_SAFE_INTEGER
    if (oa !== ob) return oa - ob
    return a.name.localeCompare(b.name, 'zh-Hans-CN')
  })
  return out
}

export async function getSite(key: string): Promise<Site | undefined> {
  return (await getSites()).find((s) => s.key === key)
}

export async function setSiteEnabled(key: string, enabled: boolean): Promise<void> {
  const map = await readOverrides()
  map[key] = { ...(map[key] ?? {}), enabled }
  await writeOverrides(map)
}

export async function setSitesEnabled(keys: string[], enabled: boolean): Promise<void> {
  const map = await readOverrides()
  for (const key of keys) map[key] = { ...(map[key] ?? {}), enabled }
  await writeOverrides(map)
}

export async function setSiteOrder(key: string, order: number): Promise<void> {
  const map = await readOverrides()
  map[key] = { ...(map[key] ?? {}), order }
  await writeOverrides(map)
}

/** 批次寫入站點優先順序（索引 0 為最高優先） */
export async function setSitesOrder(orderedKeys: string[]): Promise<void> {
  const map = await readOverrides()
  orderedKeys.forEach((key, idx) => {
    map[key] = { ...(map[key] ?? {}), order: idx }
  })
  await writeOverrides(map)
}

/** 合併全域性 headers 規則與站點自身請求頭 */
export async function resolveHeader(site: Site, url: string): Promise<Record<string, string>> {
  const sources = await listSources()
  const rules = sources
    .filter((s) => s.enabled)
    .flatMap((s) => getParsed(s.id)?.headers ?? [])
  const settings = await getSettings()
  return {
    'User-Agent': settings.userAgent,
    ...matchHeaderRules(url, rules),
    ...(site.header ?? {})
  }
}

/** 連通性測試：發一次最小請求，能解析出結果就算通 */
export async function testSite(key: string): Promise<TestResult> {
  const site = await getSite(key)
  if (!site) return { ok: false, ms: 0, message: '站點不存在' }
  if (site.unsupported) return { ok: false, ms: 0, message: site.unsupported }
  if (!site.api) return { ok: false, ms: 0, message: '站點未配置介面地址' }

  const settings = await getSettings()
  const timeout = site.timeout ?? settings.timeout
  const start = Date.now()

  try {
    if (site.type === 3 || site.type === 4) {
      const url = buildCmsUrl(site, { ac: 'detail', pg: 1 })
      const header = await resolveHeader(site, url)
      const text = await fetchText(url, { header, timeout })
      const payload = JSON.parse(text.replace(/^\uFEFF/, '').trim())
      if (!isCmsOk(payload)) {
        return { ok: false, ms: Date.now() - start, message: `介面返回異常：${(payload as any).msg ?? 'code 非成功'}` }
      }
      const list = (payload as any).list
      const count = Array.isArray(list) ? list.length : 0
      if (!count) return { ok: false, ms: Date.now() - start, message: '介面連通但未返回資料' }
      const sample = String((list[0] as any)?.vod_name ?? '')
      await saveHealth(key, Date.now() - start)
      return { ok: true, ms: Date.now() - start, message: `正常，返回 ${count} 條`, sample }
    }

    if (site.type === 1) {
      // 網頁規則站：請求搜尋地址，再用 rules.list 選擇器驗證頁面結構是否還認得出來。
      // 注意 rules.list 是 CSS 選擇器而不是 URL，不能拿它去發請求。
      const selector = site.rules?.list?.trim()
      const template = (site.rules?.search || site.api).trim()
      const target = template.replace(/\{(wd|kw|key|keyword)\}/gi, encodeURIComponent('測試'))
      if (!/^https?:\/\//i.test(target)) {
        return { ok: false, ms: 0, message: '網頁規則站需要一個 http(s) 地址，當前地址不可請求' }
      }
      const header = await resolveHeader(site, target)
      const text = await fetchText(target, { header, timeout })
      const len = text.length
      if (len < 50) return { ok: false, ms: Date.now() - start, message: '頁面內容過短，可能被攔截' }
      if (selector) {
        const count = cheerio.load(text)(selector).length
        if (!count) {
          return {
            ok: false,
            ms: Date.now() - start,
            message: `頁面可訪問，但列表選擇器「${selector}」沒有匹配到節點，規則可能已失效`
          }
        }
        await saveHealth(key, Date.now() - start)
        return { ok: true, ms: Date.now() - start, message: `正常，匹配到 ${count} 個列表節點` }
      }
      await saveHealth(key, Date.now() - start)
      return { ok: true, ms: Date.now() - start, message: `正常，頁面 ${len} 位元組` }
    }

    return { ok: false, ms: 0, message: site.unsupported ?? '該型別暫不支援測試' }
  } catch (err) {
    await saveHealth(key, -1)
    return { ok: false, ms: Date.now() - start, message: (err as Error).message }
  }
}

async function saveHealth(key: string, ms: number): Promise<void> {
  const map = await readOverrides()
  map[key] = { ...(map[key] ?? {}), health: ms }
  await writeOverrides(map)
}
