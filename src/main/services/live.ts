import { readFile } from 'node:fs/promises'
import type { LiveGroupEntry, LiveResult, LiveSourceStat, ParsedConfig } from '@shared/types'
import { isHttpUrl } from '@shared/liveUrl'
import { getSettings } from './settings'
import { fetchText } from './http'
import { getParsed, listSources } from './sources'
import { toTraditional } from './zhConvert'

/**
 * 電視直播源的解析。
 *
 * 配置裡的 lives 只有元資訊（name / type / url / epg），真正的內容要另外拉一次。
 * 兩種格式都要吃：
 *   · m3u —— 標準的 #EXTM3U / #EXTINF:-1 tvg-name="..." group-title="...",顯示名
 *   · txt —— 國內常見的「分組名,#genre#」開頭，隨後每行「頻道名,地址」
 * type 欄位只能當提示，實際以內容判斷（配置寫錯了也能用）。
 */

interface RawChannel {
  name: string
  url: string
  group: string
  logo?: string
}

/** 能直接當播放地址的寫法（huya:// 與 douyin:// 是房間號，播放前才換成真地址） */
const ADDRESS_RE = /^(https?|rtmp|rtsp|rtp|udp|file|huya|douyin):\/\//i

/**
 * 分組名歸一。
 *
 * 公開源裡的分組名帶裝修符，同一類內容在不同源裡寫法不一樣：
 * 「•遊戲「賽事」」去掉符號後是「遊戲賽事」，跟本地內建的「遊戲賽事」要落到同一組，
 * 否則使用者會看到兩個意思一樣的分組。
 */
function stripDecorator(raw: string): string {
  return raw
    .replace(/^[\s•·・*\-—]+/, '')
    .replace(/[「」【】《》[\]（）()]/g, '')
    .trim()
}

const GROUP_ALIAS: Array<{ re: RegExp; name: string }> = [
  { re: /^(遊戲|游戏)/, name: '遊戲賽事' },
  { re: /^(影視|影视)/, name: '影視輪播' },
  { re: /^咪咕/, name: '咪咕移動' }
]

function normalizeGroup(raw: string): string {
  const name = stripDecorator(raw)
  if (!name) return '其它'
  if (/^(未分組|未分组|其他|其它|預設|默認|默认|default|undefined|null)$/i.test(name)) return '其它'
  for (const alias of GROUP_ALIAS) if (alias.re.test(name)) return alias.name
  return name
}

export function parseM3u(text: string): RawChannel[] {
  const out: RawChannel[] = []
  let pending: { name: string; group: string; logo?: string } | null = null

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue

    if (line.startsWith('#EXTINF')) {
      // 屬性段在冒號之後、第一個逗號之前；逗號之後的才是顯示名
      const body = line.slice(line.indexOf(':') + 1)
      const comma = body.lastIndexOf(',')
      const attrs = comma >= 0 ? body.slice(0, comma) : body
      const label = comma >= 0 ? body.slice(comma + 1).trim() : ''
      const pick = (key: string): string => {
        const m = attrs.match(new RegExp(`${key}="([^"]*)"`, 'i'))
        return m ? m[1].trim() : ''
      }
      const name = pick('tvg-name') || label
      pending = {
        name,
        group: pick('group-title'),
        logo: pick('tvg-logo') || undefined
      }
      continue
    }

    if (line.startsWith('#')) continue

    if (pending) {
      out.push({
        name: pending.name || line,
        url: line,
        group: normalizeGroup(pending.group),
        logo: pending.logo
      })
      pending = null
    }
  }
  return out.filter((c) => c.url && c.name)
}

export function parseTxt(text: string): RawChannel[] {
  const out: RawChannel[] = []
  let group = '其它'

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('//')) continue

    // 「央影片道,#genre#」——#genre# 也可能寫成 #genre 或 #型別#
    if (/#genre#?/i.test(line)) {
      group = normalizeGroup(line.split(',')[0])
      continue
    }
    if (line.startsWith('#')) continue

    const idx = line.indexOf(',')
    if (idx <= 0) continue
    const name = line.slice(0, idx).trim()
    const url = line.slice(idx + 1).trim()
    // 有些 txt 會把一堆地址塞在同一行，用 # 分隔
    if (!url) continue
    if (ADDRESS_RE.test(url)) {
      out.push({ name, url, group })
      continue
    }
    for (const piece of url.split('#')) {
      const one = piece.trim()
      if (one) out.push({ name, url: one, group })
    }
  }
  return out
}

/** 按內容判斷格式：有 #EXTM3U / #EXTINF 就是 m3u，其餘當 txt */
export function parseLiveContent(text: string): RawChannel[] {
  return /#EXTM3U|#EXTINF/i.test(text) ? parseM3u(text) : parseTxt(text)
}

async function readSource(source: { url: string }, timeout: number): Promise<string> {
  if (isHttpUrl(source.url)) return fetchText(source.url, { timeout })
  // 本地檔案：支援 file:/// 與 Windows 磁碟機代號路徑
  const path = source.url.replace(/^file:\/\/\/?/i, '')
  return readFile(decodeURIComponent(path), 'utf8')
}

/** 合併同一頻道的多條線路：同名頻道收成一張卡，卡上列出來自哪些源 */
function mergeChannels(raw: Array<RawChannel & { source: string }>): LiveGroupEntry[] {
  const byName = new Map<string, LiveGroupEntry['channels'][number]>()

  for (const ch of raw) {
    const chName = toTraditional(ch.name)
    const chGroup = toTraditional(ch.group)
    const key = chName
    const hit = byName.get(key)
    if (hit) {
      if (!hit.urls.some((u) => u.url === ch.url)) hit.urls.push({ url: ch.url, source: ch.source })
      if (!hit.logo && ch.logo) hit.logo = ch.logo
      continue
    }
    byName.set(key, {
      name: chName,
      group: chGroup,
      logo: ch.logo,
      urls: [{ url: ch.url, source: ch.source }]
    })
  }

  const groups = new Map<string, LiveGroupEntry>()
  for (const ch of byName.values()) {
    let g = groups.get(ch.group)
    if (!g) {
      g = { name: ch.group, channels: [] }
      groups.set(ch.group, g)
    }
    g.channels.push(ch)
  }
  for (const g of groups.values()) g.channels.sort((a, b) => a.name.localeCompare(b.name, 'zh-TW'))

  // 「其它」永遠排最後，其餘按頻道數從多到少
  return [...groups.values()].sort((a, b) => {
    if (a.name === '其它') return 1
    if (b.name === '其它') return -1
    return b.channels.length - a.channels.length || a.name.localeCompare(b.name, 'zh-TW')
  })
}

/** 從所有啟用配置源裡收集 lives，並去重 */
export function collectLiveSources(parsed: ParsedConfig[]): Array<{ name: string; url: string }> {
  const seen = new Set<string>()
  const out: Array<{ name: string; url: string }> = []
  for (const config of parsed) {
    for (const live of config.lives) {
      const url = (live.url ?? '').trim()
      if (!url || seen.has(url)) continue
      seen.add(url)
      out.push({ name: live.name || url, url })
    }
  }
  return out
}

/**
 * 內建的自訂頻道。
 *
 * 這些不是任何 IPTV 訂閱能提供的東西 —— 它們是某個主播的房間，地址要現解析
 * （見 streamResolve.ts）。寫死在程式碼裡，跟著應用走：換訂閱、跑自檢清空配置源都不會把它們弄丟。
 *
 * 分組名「遊戲賽事」會被 normalizeGroup 的別名規則併到公開源的「•遊戲「賽事」」裡。
 */
export const BUILTIN_LIVE = `遊戲賽事,#genre#
danking直播,huya://10188
`

/** 內建頻道始終算一個直播源 */
const BUILTIN_SOURCE = { name: '內建自訂頻道', url: 'builtin://custom' }

let cache: { at: number; result: LiveResult } | null = null
const TTL = 10 * 60 * 1000
/** 換一次配置源就 +1，用來認出「還在飛的那次載入」屬於上一套源 */
let generation = 0

export function clearLiveCache(): void {
  cache = null
  // 光清 cache 不夠：很可能正好有一次 loadLive 還在飛，它跑完會把**上一個源**
  // 的結果寫回 cache。表現成「同步完新訂閱再進電視直播，看到的還是舊分組」，
  // 而且只在換源和首次載入撞上時才復現（自檢第一次跑必掛就是這麼來的）。
  generation++
}

export async function loadLive(force = false): Promise<LiveResult> {
  if (!force && cache && Date.now() - cache.at < TTL) return cache.result

  const gen = generation

  const list = await listSources()
  const parsed = list
    .filter((s) => s.enabled)
    .map((s) => getParsed(s.id))
    .filter((p): p is ParsedConfig => Boolean(p))
  const sources = collectLiveSources(parsed)

  const settings = await getSettings()
  const stats: LiveSourceStat[] = []
  const all: Array<RawChannel & { source: string }> = []

  // 內建頻道先塞進去，這樣即使一個配置源都沒有，電視直播頁也不是空的
  const builtin = parseLiveContent(BUILTIN_LIVE)
  for (const ch of builtin) all.push({ ...ch, source: BUILTIN_SOURCE.name })
  stats.push({ ...BUILTIN_SOURCE, channels: builtin.length })

  await Promise.all(
    sources.map(async (source) => {
      try {
        const text = await readSource(source, settings.timeout)
        const channels = parseLiveContent(text)
        if (!channels.length) {
          stats.push({ ...source, channels: 0, error: '沒有解析出任何頻道，格式可能不相容' })
          return
        }
        for (const ch of channels) all.push({ ...ch, source: source.name })
        stats.push({ ...source, channels: channels.length })
      } catch (err) {
        stats.push({ ...source, channels: 0, error: (err as Error).message })
      }
    })
  )

  const groups = mergeChannels(all)
  const result: LiveResult = { groups, total: all.length, sources: stats }
  // 期間換過配置源就說明這份結果已經過期了，別寫回快取 —— 照舊把本次結果
  // 返回給呼叫方（它要的就是當下這一次），但不讓它汙染下一次。
  if (gen === generation) cache = { at: Date.now(), result }
  return result
}
