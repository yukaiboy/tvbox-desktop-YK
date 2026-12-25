import type { HomeSection, Site } from '@shared/types'
import { asArray, buildCmsBrowseUrl, buildCmsUrl, isCmsOk } from './cms'
import { fetchText, parseLooseJson } from './http'
import { cmsItemToVod } from './search'
import { getSettings } from './settings'
import { getSites, resolveHeader } from './sites'
import { getParsed, listSources } from './sources'

/** 每個內容位最多放多少條。首頁是橫向滑動的，太多沒必要，也省流量 */
const LIMIT = 24
/** 首頁內容位快取多久。首頁是每次啟動都看的第一個頁面，不快取等於每次啟動都打一遍所有源 */
const TTL = 10 * 60 * 1000
/**
 * 失敗的那幾條只快取 1 分鐘。
 *
 * 「fetch failed」很多時候是一次網路的抖動（實測素博第一次拉就失敗、緊接著重試就好了），
 * 按 10 分鐘快取下來會讓使用者盯著一條錯誤的橫條看很久。
 */
const ERROR_TTL = 60 * 1000

interface Plan {
  key: string
  title: string
  origin: 'config' | 'default'
  site: Site
  typeId?: string
}

/**
 * 從配置源的 `home.sections` 裡讀內容位。
 *
 * `site` 這一項各家配置寫得不一樣：有的寫站點 key，有的寫中文名。
 * 所以按「key 精確 → 名字精確 → 名字互相包含」三級去找，都找不到就跳過。
 */
function matchSite(sites: Site[], ref: string): Site | undefined {
  const want = ref.trim()
  if (!want) return undefined
  const lower = want.toLowerCase()
  return (
    sites.find((s) => s.key === want) ??
    sites.find((s) => s.name === want) ??
    sites.find((s) => s.key.toLowerCase() === lower || s.name.toLowerCase() === lower) ??
    sites.find((s) => s.name.includes(want) || want.includes(s.name))
  )
}

/** 只對蘋果CMS 型別的站點拉內容：網頁規則站的「最近更新」得靠 HTML 規則，暫時不做 */
function isCms(site: Site): boolean {
  return (site.type === 3 || site.type === 4) && site.enabled && !site.unsupported && !!site.api
}

async function buildPlan(): Promise<{ plans: Plan[]; missing: HomeSection[] }> {
  const sites = (await getSites()).filter((s) => s.enabled)
  const sources = await listSources()
  const plans: Plan[] = []
  const missing: HomeSection[] = []
  const seen = new Set<string>()

  for (const source of sources) {
    if (!source.enabled) continue
    const sections = getParsed(source.id)?.home?.sections ?? []
    for (const raw of sections) {
      const title = String(raw?.title ?? '').trim()
      const ref = String(raw?.site ?? '').trim()
      if (!title && !ref) continue
      const site = matchSite(sites, ref)
      if (!site) {
        missing.push({
          key: `missing:${source.id}:${ref}`,
          title: title || ref,
          origin: 'config',
          items: [],
          error: `配置裡寫的影視源「${ref}」不在當前已啟用的源裡`
        })
        continue
      }
      if (!isCms(site)) {
        missing.push({
          key: `unsupported:${source.id}:${site.key}`,
          title: title || site.name,
          origin: 'config',
          siteKey: site.key,
          siteName: site.name,
          items: [],
          error: `${site.name} 不是蘋果CMS 型別，首頁內容位暫時只支援這類源`
        })
        continue
      }
      const typeId = raw?.typeId === undefined || raw?.typeId === '' ? undefined : String(raw.typeId)
      const key = `${site.key}::${typeId ?? 'latest'}`
      if (seen.has(key)) continue
      seen.add(key)
      plans.push({
        key,
        title: title || (typeId ? `${site.name} · ${typeId}` : `${site.name} · 最近更新`),
        origin: 'config',
        site,
        typeId
      })
    }
  }

  // 一條內容位都沒配時給預設值：每個可用源一條「最近更新」。
  // 這樣第一次用的使用者開啟首頁就有東西看，而不是一片空白。
  if (!plans.length) {
    for (const site of sites) {
      if (!isCms(site)) continue
      plans.push({
        key: `${site.key}::latest`,
        title: `${site.name} · 最近更新`,
        origin: 'default',
        site
      })
    }
  }

  return { plans, missing }
}

async function loadSection(plan: Plan): Promise<HomeSection> {
  const base = {
    key: plan.key,
    title: plan.title,
    origin: plan.origin,
    siteKey: plan.site.key,
    siteName: plan.site.name
  }
  try {
    // ac=detail 會連 vod_play_url 一起帶回來，點進詳情就不用再請求一次
    const url = plan.typeId
      ? buildCmsBrowseUrl(plan.site, 'detail', [plan.typeId], 1)
      : buildCmsUrl(plan.site, { ac: 'detail', pg: 1 })
    const text = await fetchText(url, { header: await resolveHeader(plan.site, url) })
    const payload = parseLooseJson(text)
    if (!isCmsOk(payload)) {
      const msg = String((payload as Record<string, unknown>)?.msg ?? '') || 'code 非成功'
      return { ...base, items: [], error: `介面返回異常：${msg}` }
    }
    const items = asArray<Record<string, unknown>>((payload as Record<string, unknown>)?.list)
      .slice(0, LIMIT)
      .map((item) => cmsItemToVod(item, plan.site))
    if (!items.length) return { ...base, items: [], error: '這一個內容位沒有返回資料' }
    return { ...base, items }
  } catch (err) {
    return { ...base, items: [], error: (err as Error).message }
  }
}

let cache: { sig: string; at: number; sections: HomeSection[] } | null = null

/**
 * 首頁內容位。配置裡有 `home.sections` 就按配置來，沒有就每個可用源給一條「最近更新」。
 *
 * 拉取是**失敗不拋**的：某個源掛了只讓那一條內容位自己顯示錯誤，
 * 不能讓整個首頁白屏。
 */
export async function listHomeSections(force = false): Promise<HomeSection[]> {
  const { plans, missing } = await buildPlan()
  const sig = plans.map((p) => p.key).join('|')

  if (!force && cache && cache.sig === sig) {
    const age = Date.now() - cache.at
    // 上一次有拉失敗的內容位時只用短 TTL，讓抖動過的源很快有機會翻身
    const limit = cache.sections.some((s) => s.error) ? ERROR_TTL : TTL
    if (age < limit) return [...cache.sections, ...missing]
  }

  const settings = await getSettings()
  const concurrency = Math.max(1, Math.min(32, settings.concurrency ?? 8))
  const sections: HomeSection[] = new Array(plans.length)
  let cursor = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor++
      if (index >= plans.length) return
      sections[index] = await loadSection(plans[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, plans.length) }, () => worker()))

  const filled = sections.filter(Boolean)
  cache = { sig, at: Date.now(), sections: filled }
  return [...filled, ...missing]
}

/** 站點列表變了（換源、啟用開關）就得讓快取失效 */
export function clearHomeCache(): void {
  cache = null
}
