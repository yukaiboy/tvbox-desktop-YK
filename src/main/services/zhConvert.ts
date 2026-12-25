import * as OpenCC from 'opencc-js'

/**
 * 簡繁轉換工具（主程序共用）。
 *
 * 採集站、直播源與 AI 回覆常回傳簡體中文，在資料送往介面顯示前統一轉成繁體，
 * 避免改動任何用於查詢或播放的鍵值（vod_id、siteKey、url、pic、line.name）。
 *
 * 使用 `from: 'cn', to: 'tw'`（字元級繁體轉換，避免詞彙替換誤改專有名詞或人名）。
 */

const CJK_RE = /[\u3400-\u9fff]/

const s2tConverter = OpenCC.Converter({ from: 'cn', to: 'tw' })
const t2sConverter = OpenCC.Converter({ from: 'tw', to: 'cn' })

/** 簡體中文轉繁體中文；不含中文字元時直接原樣返回 */
export function toTraditional(text: string | undefined | null): string {
  if (!text) return ''
  if (!CJK_RE.test(text)) return text
  return s2tConverter(text)
}

/** 繁體中文轉簡體中文（用於查詢簡體採集站關鍵字，提升搜尋命中率） */
export function toSimplified(text: string | undefined | null): string {
  if (!text) return ''
  if (!CJK_RE.test(text)) return text
  return t2sConverter(text)
}
