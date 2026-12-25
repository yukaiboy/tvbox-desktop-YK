import type { LiveHealth } from '@shared/types'
import { isHttpUrl } from '@shared/liveUrl'
import { DEFAULT_UA, matchHeaderRules } from './http'
import { getSettings } from './settings'
import { getParsed, listSources } from './sources'
import { readStore, writeStore } from './store'

/**
 * 直播線路體檢。
 *
 * 公開 IPTV 源的真實可用率很低（實測某條主力源 27% 的線路是失效連結，另一條 88%），
 * 而一個頻道往往掛著好幾條線路 —— 只要知道「哪幾條是活的」，點選體驗就從
 * 「隨緣播放 + 手動換線」變成「直接播通的那條」。
 *
 * 體檢刻意做得很輕：只讀響應體的前幾 KB，夠看到 #EXTM3U 就夠。
 * 絕不能把整條流拉下來 —— 那是幾百 MB 的事，而且直播流根本不會結束。
 */

const STORE = 'live-health'
/** 只讀這麼多位元組就夠判斷了：master/media 播放列表都在最前面 */
const MAX_BYTES = 4096
/** 探測通的線路 30 分鐘內不重複探；不通的 5 分鐘後重試（公開源恢復得很快） */
const OK_TTL = 30 * 60 * 1000
const FAIL_TTL = 5 * 60 * 1000
const DEFAULT_TIMEOUT = 6
const MAX_CONCURRENCY = 8
/** 一次 IPC 最多探這麼多條，防止介面手滑傳進來 800 條把網路打滿 */
const MAX_URLS = 60

export type HealthMap = Record<string, LiveHealth>

export function isFresh(h: LiveHealth | undefined, now = Date.now()): boolean {
  if (!h?.at) return false
  return now - h.at < (h.ok ? OK_TTL : FAIL_TTL)
}

interface ProbeOutcome {
  ok: boolean
  ms: number
  height?: number
  bandwidth?: number
  error?: string
}

async function probeOne(url: string, timeout: number, header: Record<string, string>): Promise<ProbeOutcome> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout * 1000)
  const started = Date.now()
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'User-Agent': DEFAULT_UA, Accept: '*/*', ...header }
    })
    if (!res.ok) {
      // 403/404 是公開源最常見的死法；把狀態碼原樣帶出來，使用者一眼能看懂
      await res.body?.cancel().catch(() => undefined)
      return { ok: false, ms: Date.now() - started, error: `HTTP ${res.status}` }
    }

    // 只讀到夠判斷為止，然後主動斷開 —— 否則會把整條直播流拉完
    let text = ''
    const reader = res.body?.getReader()
    if (reader) {
      const decoder = new TextDecoder('utf-8')
      let got = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
        got += value.length
        if (got >= MAX_BYTES) break
      }
      await reader.cancel().catch(() => undefined)
    }
    const ms = Date.now() - started

    if (!/#EXTM3U/i.test(text)) {
      const type = res.headers.get('content-type') ?? ''
      return { ok: false, ms, error: type ? `不是 m3u8（${type.split(';')[0]}）` : '返回的不是 m3u8' }
    }

    // master 播放列表：順手記下最高一檔，挑線路時能偏向高畫質的那條
    const bands = [...text.matchAll(/BANDWIDTH=(\d+)/gi)].map((m) => Number(m[1]))
    const heights = [...text.matchAll(/RESOLUTION=\d+x(\d+)/gi)].map((m) => Number(m[1]))
    return {
      ok: true,
      ms,
      bandwidth: bands.length ? Math.max(...bands) : undefined,
      height: heights.length ? Math.max(...heights) : undefined
    }
  } catch (err) {
    const e = err as Error
    const why = e.name === 'AbortError' ? `超時（${timeout}s）` : e.message || '網路錯誤'
    return { ok: false, ms: Date.now() - started, error: why }
  } finally {
    clearTimeout(timer)
  }
}

/** 並行池：直播源同一臺 CDN 上可能掛著幾十條線路，一次性並行會被限速 */
async function pool<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let cursor = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        const i = cursor++
        if (i >= items.length) return
        out[i] = await run(items[i])
      }
    })
  )
  return out
}

export async function getHealth(): Promise<HealthMap> {
  return readStore<HealthMap>(STORE, {})
}

export async function clearHealth(): Promise<HealthMap> {
  writeStore<HealthMap>(STORE, {})
  return {}
}

/**
 * 體檢一批地址，結果並進快取後返回**整張表**。
 * 傳進來的地址無論新舊都會被重探（呼叫方只在「需要知道當下結果」時才調）。
 */
export async function probeLines(
  urls: string[],
  options: { timeout?: number; force?: boolean } = {}
): Promise<HealthMap> {
  const settings = await getSettings()
  const store = await getHealth()
  const now = Date.now()

  const unique = [...new Set(urls.map((u) => u.trim()).filter(Boolean))]
  const targets = unique.filter(isHttpUrl)
  const todo = options.force
    ? targets
    : targets.filter((u) => !isFresh(store[u], now)).slice(0, MAX_URLS)

  if (todo.length) {
    const timeout = options.timeout ?? Math.min(settings.timeout, DEFAULT_TIMEOUT * 2)
    // 和站點請求一樣走「全域性 headers 規則」：不少直播閘道器校驗 Referer / UA，
    // 不帶就一律 403，會把好線路誤判成死的
    const rules = (await listSources())
      .filter((s) => s.enabled)
      .flatMap((s) => getParsed(s.id)?.headers ?? [])
    const outcomes = await pool(todo, MAX_CONCURRENCY, (url) =>
      probeOne(url, timeout, { 'User-Agent': settings.userAgent, ...matchHeaderRules(url, rules) })
    )
    for (let i = 0; i < todo.length; i++) {
      const o = outcomes[i]
      store[todo[i]] = {
        ok: o.ok,
        ms: o.ms,
        at: Date.now(),
        ...(o.height ? { height: o.height } : {}),
        ...(o.bandwidth ? { bandwidth: o.bandwidth } : {}),
        ...(o.error ? { error: o.error } : {})
      }
    }
    writeStore(STORE, store)
  }

  return store
}
