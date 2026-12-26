import * as cheerio from 'cheerio'
import type { Cheerio } from 'cheerio'
import type { AnyNode } from 'domhandler'
import type { Episode, Line, Site, Vod, VodDetail } from '@shared/types'
import { asArray, buildCmsUrl, isCmsOk } from './cms'
import { fetchText, parseLooseJson } from './http'
import { cmsItemToVod } from './search'
import { absolutize, extract, selectAll } from './htmlRules'
import { getSettings } from './settings'
import { getSite, resolveHeader } from './sites'
import { syncLibraryMeta } from './library'
import { toTraditional } from './zhConvert'

/**
 * 把蘋果CMS 的 vod_play_from / vod_play_url 拆成線路與劇集。
 * 約定格式：線路之間用 $$$ 分隔，劇集之間用 # 分隔，劇集名與地址用 $ 分隔。
 */
export function parseLines(from: string, url: string, note = ''): Line[] {
  const froms = (from ?? '').split('$$$')
  const groups = (url ?? '').split('$$$')
  const notes = (note ?? '').split('$$$')
  const lines: Line[] = []

  groups.forEach((group, gi) => {
    const name = (froms[gi] || notes[gi] || `線路${gi + 1}`).trim()
    const episodes: Episode[] = []
    for (const segment of group.split('#')) {
      const seg = segment.trim()
      if (!seg) continue
      const split = seg.indexOf('$')
      const epName = split >= 0 ? seg.slice(0, split).trim() : ''
      const epUrl = split >= 0 ? seg.slice(split + 1).trim() : seg
      if (!epUrl) continue
      episodes.push({
        name: toTraditional(epName) || `第${episodes.length + 1}集`,
        url: epUrl,
        index: episodes.length
      })
    }
    if (episodes.length) lines.push({ name, episodes })
  })
  return lines
}

async function detailCms(site: Site, vodId: string): Promise<VodDetail> {
  const timeout = site.timeout ?? (await getSettings()).timeout
  const url = buildCmsUrl(site, { ac: 'detail', ids: vodId })
  const header = await resolveHeader(site, url)
  const text = await fetchText(url, { header, timeout })
  const payload = parseLooseJson<Record<string, unknown>>(text)
  if (!isCmsOk(payload)) {
    throw new Error(`介面返回異常：${String(payload?.msg ?? 'code 非成功')}`)
  }
  const raw = asArray<Record<string, unknown>>(payload.list)[0]
  if (!raw) throw new Error('介面沒有返回該影片的詳情')

  const base = cmsItemToVod(raw, site)
  const s = (v: unknown): string => (v === undefined || v === null ? '' : String(v))
  return {
    ...base,
    vod_content: toTraditional(
      s(raw.vod_content ?? raw.vod_blurb ?? '').replace(/<[^>]+>/g, '').trim()
    ),
    lines: parseLines(s(raw.vod_play_from), s(raw.vod_play_url), s(raw.vod_play_note))
  }
}

async function detailHtml(site: Site, vodId: string): Promise<VodDetail> {
  if (!/^https?:\/\//i.test(vodId)) {
    throw new Error('該網頁規則站沒有解析出可用的詳情頁地址')
  }
  const timeout = site.timeout ?? (await getSettings()).timeout
  const header = await resolveHeader(site, vodId)
  const text = await fetchText(vodId, { header, timeout })
  const $ = cheerio.load(text)
  const rules = site.rules ?? {}
  const scope = ($('body').length ? $('body') : $.root()) as unknown as Cheerio<AnyNode>

  const name =
    extract($, scope, rules.detailName, vodId, ['Text']) ||
    $('h1').first().text().trim() ||
    $('title').first().text().trim()
  const content = extract($, scope, rules.detailContent, vodId, ['Text'])
    .replace(/\s+/g, ' ')
    .trim()
  // 詳情頁優先從 og:image / twitter:image 抓真正封面海報，避免通用 rules.pic（如 img&&src）誤抓到頁首網站 Logo
  const metaPicRaw =
    ($('meta[property="og:image"]').attr('content') ?? '').trim() ||
    ($('meta[name="twitter:image"]').attr('content') ?? '').trim()
  const pic =
    (metaPicRaw ? absolutize(metaPicRaw, vodId) : '') ||
    extract($, scope, rules.pic, vodId, ['data-src', 'data-original', 'src'])

  const lines: Line[] = []
  const containers = selectAll($, scope, rules.playList)
  if (containers.length && rules.playItem) {
    containers.each((i, el) => {
      const node = $(el)
      const episodes: Episode[] = []
      selectAll($, node as unknown as Cheerio<AnyNode>, rules.playItem).each((_j, a) => {
        const anchor = $(a)
        const rawUrl = (anchor.attr('href') ?? '').trim()
        const url = absolutize(rawUrl, vodId)
        const label = anchor.text().replace(/\s+/g, ' ').trim()
        if (!url) return
        episodes.push({
          name: toTraditional(label) || `第${episodes.length + 1}集`,
          url,
          index: episodes.length
        })
      })
      if (episodes.length) {
        const label =
          (node.attr('data-name') ?? '').trim() ||
          node.find('h3,h2,.title,.name').first().text().trim() ||
          `線路${i + 1}`
        lines.push({ name: label, episodes })
      }
    })
  }
  if (!lines.length && rules.playItem) {
    // 支援依 data-line 分組（如 4kvm.net 的 a.episode-link[data-line]），無此屬性則歸為單線路
    const grouped = new Map<string, Episode[]>()
    selectAll($, scope, rules.playItem).each((_j, a) => {
      const anchor = $(a)
      const rawUrl = (anchor.attr('href') ?? '').trim()
      const url = absolutize(rawUrl, vodId)
      if (!url) return
      const lineKey = (anchor.attr('data-line') ?? '').trim() || '預設線路'
      const epAttr = (anchor.attr('data-episode') ?? '').trim()
      const rawLabel = anchor.text().replace(/\s+/g, ' ').trim()
      const label = rawLabel || (epAttr ? `第${epAttr}集` : '')
      const arr = grouped.get(lineKey) ?? []
      if (arr.some((e) => e.url === url)) return
      arr.push({
        name: toTraditional(label) || `第${arr.length + 1}集`,
        url,
        index: arr.length
      })
      grouped.set(lineKey, arr)
    })
    for (const [lineKey, episodes] of grouped) {
      if (episodes.length) {
        const name = /^\d+$/.test(lineKey) ? `線路${lineKey}` : lineKey
        lines.push({ name, episodes })
      }
    }
  }
  // 單集電影播放頁（如 4kvm.net 的 /play/... 沒有分集清單）直接以本頁作為正片播放地址
  if (!lines.length && /\/play\//i.test(vodId)) {
    lines.push({
      name: '預設線路',
      episodes: [{ name: '正片', url: vodId, index: 0 }]
    })
  }

  if (!name && !lines.length) {
    throw new Error('詳情頁沒有解析出內容，規則可能已失效')
  }

  // 網頁源（如 4kvm）自動由最多集數那條線路推算「更新至第N集」備註
  let maxEps = 0
  let lastEpName = ''
  for (const l of lines) {
    if (l.episodes.length > maxEps) {
      maxEps = l.episodes.length
      lastEpName = l.episodes[l.episodes.length - 1]?.name ?? ''
    }
  }
  const autoRemarks =
    maxEps > 1
      ? `更新至${/^\d+$/.test(lastEpName) ? `第${lastEpName}集` : lastEpName || `第${maxEps}集`}`
      : ''

  const placeholder: Vod = {
    vod_id: vodId,
    vod_name: toTraditional(name) || vodId,
    vod_pic: pic,
    vod_remarks: autoRemarks,
    vod_year: '',
    vod_area: '',
    vod_actor: '',
    vod_director: '',
    type_name: '',
    vod_score: '',
    siteKey: site.key,
    siteName: site.name,
    sourceId: site.sourceId
  }
  return { ...placeholder, vod_content: toTraditional(content), lines }
}

export async function getVodDetail(siteKey: string, vodId: string): Promise<VodDetail> {
  const site = await getSite(siteKey)
  if (!site) throw new Error('站點不存在或已被禁用')
  if (site.unsupported) throw new Error(site.unsupported)
  if (!vodId) throw new Error('缺少影片 id')

  let detail: VodDetail
  if (site.type === 3 || site.type === 4) detail = await detailCms(site, vodId)
  else if (site.type === 1) detail = await detailHtml(site, vodId)
  else throw new Error(site.unsupported ?? '該型別暫不支援獲取詳情')

  if (detail) {
    let maxEps = 0
    let lastEpName = ''
    for (const l of detail.lines) {
      if (l.episodes.length > maxEps) {
        maxEps = l.episodes.length
        lastEpName = l.episodes[l.episodes.length - 1]?.name ?? ''
      }
    }
    await syncLibraryMeta(siteKey, vodId, {
      pic: detail.vod_pic || undefined,
      remarks: detail.vod_remarks || (maxEps > 1 ? `更新至第${maxEps}集` : undefined),
      latestEpCount: maxEps > 0 ? maxEps : undefined,
      latestEpName: lastEpName || undefined
    })
  }
  return detail
}
