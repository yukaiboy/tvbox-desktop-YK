import type { Cheerio, CheerioAPI } from 'cheerio'
import type { AnyNode, Element } from 'domhandler'

/**
 * 網頁規則站的取值語法，刻意與 TVBox 的 html 規則保持一致：
 *
 *   ".title a&&href"       取 .title a 的 href
 *   ".title&&Text"         取文字
 *   ".pic&&data-src"       取 data-src 屬性
 *   ".a&&href||.b&&Text"   前者取不到時用後者
 *
 * `&&` 後面用逗號分隔（如 "Text,href"）表示取不到文字就退到 href，
 * 因為網上流傳的規則兩種寫法都有。
 */

export interface RulePart {
  selector: string
  /** 要嘗試的屬性，按順序取第一個非空值；Text/Html 是偽屬性 */
  args: string[]
}

type Selection = Cheerio<AnyNode>

/** 把一條規則串拆成若干候選分支 */
export function parseRule(rule: string | undefined): RulePart[] {
  if (!rule) return []
  return rule
    .split('||')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((part) => {
      const segs = part
        .split('&&')
        .map((s) => s.trim())
        .filter(Boolean)
      const selector = segs[0] ?? ''
      const args: string[] = []
      for (const seg of segs.slice(1)) {
        for (const a of seg.split(',')) {
          const t = a.trim()
          if (t) args.push(t)
        }
      }
      return { selector, args }
    })
}

/** 只取選擇器部分，用於「先選出元素再逐個取值」的場景（劇集列表） */
export function ruleSelector(rule: string | undefined): string {
  return parseRule(rule)[0]?.selector ?? ''
}

/** 把可能是相對路徑的地址補全成絕對地址 */
export function absolutize(url: string, base: string): string {
  const value = (url ?? '').trim()
  if (!value) return ''
  if (/^https?:\/\//i.test(value)) return value
  if (/^data:/i.test(value)) return value
  if (value.startsWith('//')) return `https:${value}`
  try {
    return new URL(value, base).toString()
  } catch {
    return value
  }
}

function readArg($: CheerioAPI, el: Selection, arg: string, base: string): string {
  const key = arg.trim()
  const lower = key.toLowerCase()
  if (lower === 'text' || lower === 'textnodes') {
    return el.text().replace(/\s+/g, ' ').trim()
  }
  if (lower === 'html' || lower === 'innerhtml') {
    return el.html()?.trim() ?? ''
  }
  if (lower === 'outerhtml') {
    return $.html(el)?.trim() ?? ''
  }
  // 屬性名大小寫敏感的場景極少，兩種都試一遍
  const raw = el.attr(key) ?? el.attr(lower) ?? ''
  const value = (raw ?? '').trim()
  if (!value) return ''
  if (lower === 'href' || lower === 'src' || lower.endsWith('src') || lower.endsWith('-url')) {
    return absolutize(value, base)
  }
  return value
}

/**
 * 從一個元素上按規則取值。
 * @param fallback 規則裡沒寫屬性時的預設候選（例如連結預設取 href）
 */
export function extract(
  $: CheerioAPI,
  el: Selection,
  rule: string | undefined,
  base: string,
  fallback: string[] = ['Text']
): string {
  const parts = parseRule(rule)
  const branches: RulePart[] = parts.length ? parts : [{ selector: '', args: fallback }]
  for (const part of branches) {
    const target: Selection = part.selector
      ? ($(el).find(part.selector).first() as Selection)
      : $(el)
    if (!target.length) continue
    const args = part.args.length ? part.args : fallback
    for (const arg of args) {
      const value = readArg($, target, arg, base)
      if (value) return value
    }
  }
  return ''
}

/** 按規則選出所有元素（劇集、線路容器等）；規則為空時返回空集合 */
export function selectAll($: CheerioAPI, scope: Selection, rule: string | undefined): Selection {
  const selector = ruleSelector(rule)
  if (!selector) return $('.__tvbox_none__') as Selection
  return scope.find(selector) as Selection
}
