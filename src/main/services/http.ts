import iconv from 'iconv-lite'

/**
 * 統一網路層：所有對外請求都從這裡走。
 * 放在主程序的好處：不受 CORS 限制、可自訂 UA/Referer、可處理 GBK 等非 UTF-8 編碼。
 */

export const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

export interface RequestOptions {
  /** 站點級 / 全域性規則合併後的請求頭 */
  header?: Record<string, string>
  timeout?: number
  method?: string
  body?: string | URLSearchParams
  /** 強制指定編碼，不傳則自動嗅探 */
  encoding?: string
  /** 允許非 2xx 也當成功（部分站點返回 500 但帶資料） */
  allowHttpError?: boolean
}

export interface RawResponse {
  ok: boolean
  status: number
  finalUrl: string
  headers: Record<string, string>
  buffer: Buffer
}

function detectEncoding(buffer: Buffer, contentType: string, forced?: string): string {
  if (forced) return forced
  const fromHeader = /charset=["']?([\w-]+)/i.exec(contentType)?.[1]
  if (fromHeader) return fromHeader.toLowerCase()
  // 嗅探前 4KB 裡的 <meta charset>
  const head = buffer.subarray(0, 4096).toString('latin1')
  const meta =
    /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1] ??
    /<\?xml[^>]+encoding=["']([\w-]+)["']/i.exec(head)?.[1]
  return meta ? meta.toLowerCase() : 'utf-8'
}

export async function request(url: string, options: RequestOptions = {}): Promise<RawResponse> {
  const timeoutMs = (options.timeout ?? 20) * 1000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const headers: Record<string, string> = {
      'User-Agent': DEFAULT_UA,
      Accept: '*/*',
      ...(options.header ?? {})
    }
    const res = await fetch(url, {
      method: options.method ?? 'GET',
      headers,
      body: options.body,
      redirect: 'follow',
      signal: controller.signal
    })
    const buffer = Buffer.from(await res.arrayBuffer())
    const flatHeaders: Record<string, string> = {}
    res.headers.forEach((v, k) => {
      flatHeaders[k] = v
    })
    if (!res.ok && !options.allowHttpError) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`)
    }
    return { ok: res.ok, status: res.status, finalUrl: res.url || url, headers: flatHeaders, buffer }
  } catch (err) {
    const e = err as Error
    if (e.name === 'AbortError') throw new Error(`請求超時（${timeoutMs / 1000}s）`)
    throw new Error(e.message || '網路請求失敗')
  } finally {
    clearTimeout(timer)
  }
}

export async function fetchText(url: string, options: RequestOptions = {}): Promise<string> {
  const res = await request(url, options)
  return decodeResponse(res, options.encoding)
}

/** 已經拿到 RawResponse 時的解碼版本：按響應頭 / 內容嗅探編碼再轉成文字 */
export function decodeResponse(res: RawResponse, forced?: string): string {
  const contentType = res.headers['content-type'] ?? ''
  const encoding = detectEncoding(res.buffer, contentType, forced)
  if (encoding === 'utf-8' || encoding === 'utf8') return res.buffer.toString('utf-8')
  if (!iconv.encodingExists(encoding)) return res.buffer.toString('utf-8')
  return iconv.decode(res.buffer, encoding)
}

/** 帶 JSON.parse 容錯的文字介面：部分站點返回 BOM 或非標準 JSON */
export async function fetchJson<T = unknown>(url: string, options: RequestOptions = {}): Promise<T> {
  const text = await fetchText(url, options)
  return parseLooseJson<T>(text)
}

export function parseLooseJson<T = unknown>(text: string): T {
  const cleaned = text.replace(/^\uFEFF/, '').trim()
  try {
    return JSON.parse(cleaned) as T
  } catch {
    // 兜底：擷取第一個 { 到最後一個 }
    const start = cleaned.indexOf('{')
    const end = cleaned.lastIndexOf('}')
    if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1)) as T
    throw new Error('返回內容不是合法 JSON')
  }
}

/** 按 host 通配規則匹配請求頭，支援 *.example.com */
export function matchHeaderRules(
  url: string,
  rules: Array<{ host: string; header: Record<string, string> }>
): Record<string, string> {
  let host = ''
  try {
    host = new URL(url).host
  } catch {
    return {}
  }
  const merged: Record<string, string> = {}
  for (const rule of rules) {
    const pattern = rule.host?.trim()
    if (!pattern) continue
    const re = new RegExp(
      '^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$',
      'i'
    )
    if (re.test(host)) Object.assign(merged, rule.header ?? {})
  }
  return merged
}
