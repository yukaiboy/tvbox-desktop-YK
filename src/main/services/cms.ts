import type { Site } from '@shared/types'

/**
 * 蘋果CMS(MacCMS V10) 介面地址構造。
 * 同時支援「基地址 + 引數」和「模板地址（含 {ac} {wd} {pg} {t} {ids} 佔位符）」兩種寫法。
 */

export interface CmsQuery {
  ac?: 'list' | 'detail' | 'videolist'
  wd?: string
  pg?: number | string
  t?: number | string
  ids?: number | string
  h?: string
}

const PLACEHOLDERS: Array<[keyof CmsQuery, RegExp]> = [
  ['ac', /\{ac\}/g],
  ['wd', /\{(wd|kw|key|keyword)\}/g],
  ['pg', /\{(pg|page)\}/g],
  ['t', /\{(t|type|typeid|class)\}/g],
  ['ids', /\{(ids|id)\}/g]
]

export function buildCmsUrl(site: Site, query: CmsQuery): string {
  const api = site.api ?? ''
  let templated = false
  let url = api

  for (const [key, re] of PLACEHOLDERS) {
    if (re.test(url)) {
      templated = true
      const value = query[key]
      url = url.replace(re, value === undefined ? '' : encodeURIComponent(String(value)))
    }
  }

  if (templated) {
    let out = url.replace(/\{h\}/g, String(query.h ?? ''))
    // 模板裡沒有 {ids} 槽位時，詳情請求還是要能帶上 ids：
    // 只替換不追加的話，`?ac={ac}&t={t}&pg={pg}&wd={wd}` 這種模板
    // 永遠取不到詳情頁（實測樁上就是這個現象——點進去一直解析不出劇集）。
    if (query.ids !== undefined && !/[?&]ids=/.test(out)) {
      const sep = out.includes('?') ? (out.endsWith('?') || out.endsWith('&') ? '' : '&') : '?'
      out = `${out}${sep}ids=${encodeURIComponent(String(query.ids))}`
    }
    return out
  }

  // 基地址模式：安全拼接查詢串
  const params = new URLSearchParams()
  if (query.ac) params.set('ac', query.ac)
  if (query.wd !== undefined) params.set('wd', query.wd)
  if (query.pg !== undefined) params.set('pg', String(query.pg))
  if (query.t !== undefined && query.t !== '') params.set('t', String(query.t))
  if (query.ids !== undefined) params.set('ids', String(query.ids))

  const qs = params.toString()
  if (!qs) return url
  const sep = url.includes('?') ? (url.endsWith('?') || url.endsWith('&') ? '' : '&') : '?'
  return `${url}${sep}${qs}`
}

/**
 * 分類瀏覽用的地址，和 buildCmsUrl 的區別是 t 可以傳多個。
 *
 * 蘋果CMS 把同一個大類拆成一堆葉子分類（電影 → 動作片/喜劇片/愛情片…），
 * 而**父分類 id 查不出任何東西**（實測 t=1 返回 0 條），只能落到葉子上。
 *
 * 注意：**不要指望把多個葉子 id 並列進同一次請求**。實測重複的 t 引數是
 * 「最後一個生效」而不是 OR——`t=6&t=7` 的 total 等於 t=7 的 total、返回的也全是
 * 喜劇片，`t=6,7` 則只認第一個。所以呼叫方（category.ts）對每個子分類單獨發一次請求，
 * 拿回來自己合併；這裡傳多個 id 只是給模板式站點留個兜底。
 * 模板式站點只有一個 {t} 槽位，塞不下多個值，只取第一個葉子。
 */
export function buildCmsBrowseUrl(site: Site, ac: string, types: string[], pg: number): string {
  const api = site.api ?? ''
  // 只要地址裡有任何佔位符就算模板式。不能只認 {t}：像
  // `...?ac={ac}&pg={pg}&wd={wd}` 這種沒有 {t} 的模板，如果走下面的「追加引數」
  // 分支，模板裡的字面量 {ac}/{pg}/{wd} 會和新引數同時留在 URL 上，
  // 服務端讀到哪一個完全看它先取哪個，等於隨機。
  const templated = /\{(ac|wd|kw|key|keyword|pg|page|t|type|typeid|class|ids|id|h)\}/.test(api)
  if (templated) {
    return buildCmsUrl(site, { ac: ac as CmsQuery['ac'], t: types[0] ?? '', pg })
  }
  const params = new URLSearchParams()
  params.set('ac', ac)
  for (const t of types) if (t) params.append('t', t)
  params.set('pg', String(pg))
  const sep = api.includes('?') ? (api.endsWith('?') || api.endsWith('&') ? '' : '&') : '?'
  return `${api}${sep}${params.toString()}`
}

/** 歸一化蘋果CMS 返回，容忍 code 為 1 / "1" / "ok" 等寫法 */
export function isCmsOk(payload: unknown): boolean {  if (!payload || typeof payload !== 'object') return false
  const code = (payload as Record<string, unknown>).code
  if (code === undefined || code === null || code === '') return true
  const s = String(code).toLowerCase()
  return s === '1' || s === 'true' || s === 'ok' || s === 'success' || s === '200'
}

export function asArray<T = unknown>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[]
  if (value && typeof value === 'object') return [value as T]
  return []
}
