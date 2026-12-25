import type { LiveResolved } from '@shared/types'
import { ROOM_URL_RE } from '@shared/liveUrl'
import { DEFAULT_UA } from './http'

/**
 * 房間號頻道（虎牙 / 抖音）的地址解析。
 *
 * 為什麼不能在直播源裡直接寫 m3u8：
 *   · 虎牙 `data.stream.hls.multiLine[].url` 帶 wsSecret / wsTime / fm，幾小時就失效；
 *   · 抖音 `hls_pull_url_map` 每次進房都不一樣。
 * 所以直播源裡只寫 `huya://<房間號>` 或 `douyin://<web_rid>`，使用者點開頻道時才換真地址。
 *
 * 兩個平台都校驗 Referer，而且必須帶瀏覽器 UA，缺任一個都是 403。
 */

/** 解析時不能設太短：抖音要先取一次首頁拿 ttwid，再進房 */
const TIMEOUT = 12_000

async function fetchRaw(
  url: string,
  headers: Record<string, string>,
  timeout = TIMEOUT
): Promise<{ text: string; cookies: string[] }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'user-agent': DEFAULT_UA, 'accept-language': 'zh-CN,zh;q=0.9', ...headers },
      redirect: 'follow'
    })
    const text = await res.text()
    const cookies =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie().map((c) => c.split(';')[0])
        : []
    return { text, cookies }
  } catch (err) {
    const e = err as Error
    if (e.name === 'AbortError') throw new Error(`解析超時（${Math.round(timeout / 1000)}s）`)
    throw new Error(`解析失敗：${e.message}`)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 拉一個地址看它到底是哪種 m3u8。
 *
 * 這裡必須區分「媒體播放列表」和「主播放列表」，否則會踩一個大坑：
 * 虎牙 TX/AL 兩條線給的是**主播放列表**（只有 `#EXT-X-STREAM-INF`），
 * 裡面那一條變體地址被改寫成 `http://<邊緣節點IP>/tx.hls.huya.com/src/...`，
 * 瀏覽器帶著 `Host: <IP>` 去拉一律 403（實測過還原主機名、加 Origin、加 Referer 都還是 403）。
 * 而 HS 那條直接給**媒體播放列表**（有 `#EXTINF`），分片是相對路徑，實測 200 + `video/MP2T`。
 * 所以優先要 media，master 只當兜底。
 */
async function probePlaylist(
  url: string,
  referer: string
): Promise<{ ok: boolean; media: boolean }> {
  try {
    const { text } = await fetchRaw(url, { referer, accept: '*/*' }, 8000)
    if (!text.includes('#EXTM3U')) return { ok: false, media: false }
    return { ok: true, media: text.includes('#EXTINF') }
  } catch {
    return { ok: false, media: false }
  }
}

/* ---------- 會話層補 Referer ---------- */

/**
 * hls.js 用 XHR 拉播放列表和分片，而 `Referer` 是瀏覽器的 forbidden header ——
 * `xhr.setRequestHeader('Referer', …)` 會被**靜默忽略**。實測發出去的是頁面自己的來源
 * （`http://localhost:5173/`），虎牙邊緣節點因此對分片回 403，播放器停在 readyState 0
 * 且不報錯（`video.error` 一直是 null），非常難查。
 *
 * 所以只能在會話層補：用 `webRequest.onBeforeSendHeaders` 給虎牙/抖音的請求寫上正確來源。
 * 只按域名字尾判斷，因為虎牙會把分片地址改寫成 `http://<邊緣節點IP>/tx.hls.huya.com/src/…`，
 * 主機名跑到了 path 裡，按 host 匹配會漏。
 */
const REFERER_RULES: Array<{ re: RegExp; referer: string; origin: string }> = [
  { re: /huya\.com/i, referer: 'https://www.huya.com/', origin: 'https://www.huya.com' },
  {
    re: /(douyin|douyincdn|bytefcdn|volccdn|pstatp|ixigua|bytedance|byteimg|snssdk)\.com/i,
    referer: 'https://live.douyin.com/',
    origin: 'https://live.douyin.com'
  }
]

/** 瀏覽器嗅探動態登記的 CDN 網域防盜鏈標頭（30 分鐘有效） */
const dynamicHeaders = new Map<
  string,
  { referer: string; origin: string; userAgent?: string; expiresAt: number }
>()

export function registerSniffedHeaders(
  streamUrl: string,
  referer?: string,
  userAgent?: string
): void {
  if (!referer) return
  try {
    const streamHost = new URL(streamUrl).host.toLowerCase()
    const refOrigin = new URL(referer).origin
    dynamicHeaders.set(streamHost, {
      referer,
      origin: refOrigin,
      userAgent,
      expiresAt: Date.now() + 30 * 60_000
    })
  } catch {
    /* 無效 URL 忽略 */
  }
}

/** 命中平台規則或動態嗅探規則時返回要補的頭部；https 才補 Origin */
export function headersFor(url: string): Record<string, string> | null {
  const rule = REFERER_RULES.find((r) => r.re.test(url))
  if (rule) {
    const headers: Record<string, string> = { Referer: rule.referer }
    if (url.startsWith('https:')) headers.Origin = rule.origin
    return headers
  }
  try {
    const host = new URL(url).host.toLowerCase()
    const dyn = dynamicHeaders.get(host)
    if (dyn) {
      if (Date.now() > dyn.expiresAt) {
        dynamicHeaders.delete(host)
        return null
      }
      const headers: Record<string, string> = { Referer: dyn.referer }
      if (url.startsWith('https:')) headers.Origin = dyn.origin
      if (dyn.userAgent) headers['User-Agent'] = dyn.userAgent
      return headers
    }
  } catch {
    /* 忽略 */
  }
  return null
}

/* ---------- 虎牙 ---------- */

interface HuyaLine {
  url: string
  cdnType?: string
}

async function resolveHuya(roomId: string): Promise<LiveResolved> {
  const referer = 'https://www.huya.com/'
  const { text } = await fetchRaw(
    `https://mp.huya.com/cache.php?m=Live&do=profileRoom&roomid=${roomId}`,
    { referer, accept: 'application/json, text/plain, */*' }
  )

  let json: {
    status?: number
    message?: string
    data?: { liveStatus?: string; nick?: string; stream?: { hls?: { multiLine?: HuyaLine[] } } }
  }
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error('虎牙返回的不是 JSON，介面可能改了')
  }

  const data = json.data
  if (!data) throw new Error(json.message || '虎牙沒有返回房間資料')

  const status = (data.liveStatus ?? '').toUpperCase()
  if (status === 'OFF' || status === '') throw new Error('主播當前沒有開播')
  if (status === 'REPLAY') throw new Error('主播當前沒有開播（房間在放錄影）')

  const lines = (data.stream?.hls?.multiLine ?? []).filter((l) => /\.m3u8/i.test(l.url ?? ''))
  if (!lines.length) throw new Error('虎牙沒有給出 HLS 線路')

  // AL（阿里雲）實測常年 403，排到最後；HS 優先，因為它直接給媒體播放列表
  const rank = (t?: string): number => (t === 'HS' ? 0 : t === 'AL' ? 2 : 1)
  const ordered = [...lines].sort((a, b) => rank(a.cdnType) - rank(b.cdnType))

  let masterFallback: HuyaLine | null = null
  for (const line of ordered) {
    const probe = await probePlaylist(line.url, referer)
    if (!probe.ok) continue
    if (probe.media) return { url: line.url, referer, line: line.cdnType || undefined }
    if (!masterFallback) masterFallback = line
  }
  // 退而求其次：主播放列表裡的變體地址多數播不了，但萬一某天能播也不至於直接報錯
  if (masterFallback) {
    return { url: masterFallback.url, referer, line: masterFallback.cdnType || undefined }
  }
  throw new Error(`虎牙給了 ${lines.length} 條線路，但沒有一條能拉下來`)
}

/* ---------- 抖音 ---------- */

interface DouyinRoom {
  status?: number
  title?: string
  owner?: { nickname?: string }
  stream_url?: { hls_pull_url_map?: Record<string, string> }
}

async function resolveDouyin(webRid: string): Promise<LiveResolved> {
  const referer = 'https://live.douyin.com/'
  // 先進一次首頁拿 ttwid：沒有它進房介面會返回空資料
  const home = await fetchRaw('https://live.douyin.com/', { accept: 'text/html' })
  const cookie = home.cookies.join('; ')

  const query =
    'aid=6383&app_name=douyin_web&live_id=1&device_platform=web&language=zh-CN' +
    '&enter_from=web_live&cookie_enabled=true&screen_width=1920&screen_height=1080' +
    '&browser_language=zh-CN&browser_platform=Win32&browser_name=Chrome&browser_version=126.0.0.0'
  const { text } = await fetchRaw(
    `https://live.douyin.com/webcast/room/web/enter/?${query}&web_rid=${webRid}`,
    { referer: `${referer}${webRid}`, cookie, accept: 'application/json, text/plain, */*' }
  )

  let json: { status_code?: number; data?: { data?: DouyinRoom[] } }
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error('抖音返回的不是 JSON，可能需要簽名引數了')
  }

  const room = json.data?.data?.[0]
  if (!room) throw new Error('抖音沒有返回房間資料，房間號可能不對')

  const status = Number(room.status ?? 0)
  if (status === 4) throw new Error('主播當前沒有開播（本場已結束）')
  if (status !== 2) throw new Error('主播當前沒有開播')

  const map = room.stream_url?.hls_pull_url_map ?? {}
  // 清晰度從高到低，缺檔就往下退
  const pick = ['FULL_HD1', 'HD1', 'SD1', 'SD2'].map((k) => map[k]).find(Boolean) ?? Object.values(map)[0]
  if (!pick) throw new Error('抖音沒有給出 HLS 線路')

  return { url: pick, referer, line: room.owner?.nickname || undefined }
}

/** 把 `huya://` / `douyin://` 房間地址換成能播的 m3u8 */
export async function resolveRoomUrl(raw: string): Promise<LiveResolved> {
  const url = (raw ?? '').trim()
  const m = url.match(ROOM_URL_RE)
  if (!m) throw new Error(`不認識的房間地址：${url}`)
  const [, platform, roomId] = m
  return platform.toLowerCase() === 'huya' ? resolveHuya(roomId) : resolveDouyin(roomId)
}
