/**
 * 本機高速併發串流預取代理（127.0.0.1 僅限本機存取）：
 *
 *   1. HLS (.m3u8) 提前 4 分片併發預取：
 *        - 改寫 m3u8 內的分片網址指向本機代理；
 *        - 播放器請求第 N 片時，背景開 4 併發提前抓取 N+1..N+4 進記憶體 LRU 快取（上限 120MB）；
 *        - 播放器讀下一片時 0ms 命中快取，大幅消除 4kvm 與免費影視源的單連線限速轉圈。
 *   2. YouTube / MP4 併發 Range 分塊預取：
 *        - 以 2MB 對齊分塊快取，收到播放器 Range 請求時背景預拉接下來 2 個分塊（4MB），
 *          解決單連線限速並加速拖曳進度條反應。
 *   3. 詳情頁／換集背景預熱（warmStreamUrl）：
 *        - 提前拉取目標 .m3u8 與前 2 個分片，點擊播放或按 N 換集幾乎秒開。
 */

import http from 'node:http'
import { URL } from 'node:url'
import { headersFor } from './streamResolve'

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'

const MAX_CACHE_BYTES = 120 * 1024 * 1024 // 120 MB LRU 上限
const MAX_ENTRY_BYTES = 12 * 1024 * 1024 // 單一分片上限 12 MB
const HLS_PREFETCH_AHEAD = 4 // HLS 提前預抓分片數
const HLS_PREFETCH_CONCURRENCY = 4 // 最大背景併發數
const RANGE_CHUNK_BYTES = 2 * 1024 * 1024 // YouTube / MP4 預取分塊 2 MB
const RANGE_PREFETCH_AHEAD = 2 // 提前預拉 2 個 2MB 分塊（4 MB）

interface CacheEntry {
  buf: Buffer
  contentType: string
  totalLength?: number
}

const lruCache = new Map<string, CacheEntry>()
let cacheBytes = 0

function lruGet(key: string): CacheEntry | undefined {
  const hit = lruCache.get(key)
  if (!hit) return undefined
  // 更新 LRU 順序至最新
  lruCache.delete(key)
  lruCache.set(key, hit)
  return hit
}

function lruSet(key: string, entry: CacheEntry): void {
  if (entry.buf.length > MAX_ENTRY_BYTES) return
  const prev = lruCache.get(key)
  if (prev) {
    cacheBytes -= prev.buf.length
    lruCache.delete(key)
  }
  while (cacheBytes + entry.buf.length > MAX_CACHE_BYTES && lruCache.size > 0) {
    const oldestKey = lruCache.keys().next().value
    if (!oldestKey) break
    const oldest = lruCache.get(oldestKey)
    if (oldest) cacheBytes -= oldest.buf.length
    lruCache.delete(oldestKey)
  }
  lruCache.set(key, entry)
  cacheBytes += entry.buf.length
}

const inFlightSeg = new Map<string, Promise<CacheEntry>>()
const inFlightRange = new Map<string, Promise<CacheEntry | null>>()
const playlists = new Map<string, { segs: string[]; referer?: string }>()
let playlistSeq = 1
let activePrefetchCount = 0

function buildUpstreamHeaders(targetUrl: string, referer?: string, extra?: Record<string, string>): Record<string, string> {
  const h: Record<string, string> = {
    'User-Agent': DEFAULT_UA,
    Accept: '*/*'
  }
  const resolved = headersFor(targetUrl)
  if (resolved) Object.assign(h, resolved)
  if (referer && !h.Referer) h.Referer = referer
  if (extra) Object.assign(h, extra)
  return h
}

async function fetchSegment(url: string, referer?: string): Promise<CacheEntry> {
  const cached = lruGet(url)
  if (cached) return cached
  const existing = inFlightSeg.get(url)
  if (existing) return existing

  const p = (async (): Promise<CacheEntry> => {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 18_000)
    try {
      const res = await fetch(url, {
        headers: buildUpstreamHeaders(url, referer),
        signal: ac.signal
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const ab = await res.arrayBuffer()
      const entry: CacheEntry = {
        buf: Buffer.from(ab),
        contentType: res.headers.get('content-type') || 'video/mp2t'
      }
      lruSet(url, entry)
      return entry
    } finally {
      clearTimeout(timer)
      inFlightSeg.delete(url)
    }
  })()

  inFlightSeg.set(url, p)
  return p
}

function prefetchNextSegments(playlistId: string, currentIdx: number, count = HLS_PREFETCH_AHEAD): void {
  const pl = playlists.get(playlistId)
  if (!pl) return
  for (let offset = 1; offset <= count; offset++) {
    const targetUrl = pl.segs[currentIdx + offset]
    if (!targetUrl) break
    if (lruCache.has(targetUrl) || inFlightSeg.has(targetUrl)) continue
    if (activePrefetchCount >= HLS_PREFETCH_CONCURRENCY) break
    activePrefetchCount++
    void fetchSegment(targetUrl, pl.referer)
      .catch(() => undefined)
      .finally(() => {
        activePrefetchCount = Math.max(0, activePrefetchCount - 1)
      })
  }
}

async function fetchRangeChunk(
  url: string,
  chunkIdx: number,
  referer?: string
): Promise<CacheEntry | null> {
  const key = `${url}#chunk=${chunkIdx}`
  const cached = lruGet(key)
  if (cached) return cached
  const existing = inFlightRange.get(key)
  if (existing) return existing

  const start = chunkIdx * RANGE_CHUNK_BYTES
  const end = start + RANGE_CHUNK_BYTES - 1

  const p = (async (): Promise<CacheEntry | null> => {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 20_000)
    try {
      const res = await fetch(url, {
        headers: buildUpstreamHeaders(url, referer, { Range: `bytes=${start}-${end}` }),
        signal: ac.signal
      })
      if (res.status !== 206 && res.status !== 200) return null
      const cr = res.headers.get('content-range') || ''
      const m = cr.match(/bytes\s+\d+-\d+\/(\d+)/i)
      const totalLength = m ? Number(m[1]) : Number(res.headers.get('content-length') || 0)
      if (!totalLength || !Number.isFinite(totalLength)) return null

      const ab = await res.arrayBuffer()
      const buf = Buffer.from(ab)
      // 若伺服器忽略 Range 回傳整檔（status 200 且超過 chunk 大小），放棄分塊快取改走直通
      if (res.status === 200 && buf.length > RANGE_CHUNK_BYTES + 65536) return null

      const entry: CacheEntry = {
        buf,
        contentType: res.headers.get('content-type') || 'application/octet-stream',
        totalLength
      }
      lruSet(key, entry)
      return entry
    } catch {
      return null
    } finally {
      clearTimeout(timer)
      inFlightRange.delete(key)
    }
  })()

  inFlightRange.set(key, p)
  return p
}

function prefetchNextRangeChunks(url: string, chunkIdx: number, totalLength: number, referer?: string): void {
  for (let offset = 1; offset <= RANGE_PREFETCH_AHEAD; offset++) {
    const nextIdx = chunkIdx + offset
    if (nextIdx * RANGE_CHUNK_BYTES >= totalLength) break
    const key = `${url}#chunk=${nextIdx}`
    if (lruCache.has(key) || inFlightRange.has(key)) continue
    if (activePrefetchCount >= HLS_PREFETCH_CONCURRENCY) break
    activePrefetchCount++
    void fetchRangeChunk(url, nextIdx, referer)
      .catch(() => undefined)
      .finally(() => {
        activePrefetchCount = Math.max(0, activePrefetchCount - 1)
      })
  }
}

function resolveAbs(raw: string, base: string): string {
  try {
    return new URL(raw, base).toString()
  } catch {
    return raw
  }
}

function makeProxyUrl(port: number, route: 'hls' | 'seg' | 'range', target: string, referer?: string, extra = ''): string {
  const q = `u=${encodeURIComponent(target)}${referer ? `&r=${encodeURIComponent(referer)}` : ''}${extra}`
  return `http://127.0.0.1:${port}/${route}?${q}`
}

async function handleHlsPlaylist(
  port: number,
  targetUrl: string,
  referer: string | undefined,
  res: http.ServerResponse
): Promise<void> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 16_000)
  try {
    const up = await fetch(targetUrl, {
      headers: buildUpstreamHeaders(targetUrl, referer),
      signal: ac.signal
    })
    if (!up.ok) {
      res.writeHead(up.status, { 'Access-Control-Allow-Origin': '*' })
      res.end(`Upstream HTTP ${up.status}`)
      return
    }
    const baseUrl = up.url || targetUrl
    const text = await up.text()
    const lines = text.split(/\r?\n/)

    const playlistId = String(playlistSeq++)
    const segs: string[] = []
    let nextIsVariant = false
    const outLines: string[] = []

    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line) {
        outLines.push(rawLine)
        continue
      }
      if (line.startsWith('#')) {
        if (line.startsWith('#EXT-X-STREAM-INF')) {
          nextIsVariant = true
          outLines.push(rawLine)
          continue
        }
        // 改寫 #EXT-X-KEY / #EXT-X-MAP / #EXT-X-MEDIA 內的 URI="..."
        if (line.includes('URI="')) {
          const rewritten = rawLine.replace(/URI="([^"]+)"/g, (_m, uri: string) => {
            const abs = resolveAbs(uri, baseUrl)
            const isSubM3u8 = /\.m3u8(\?|#|$)/i.test(abs)
            return `URI="${makeProxyUrl(port, isSubM3u8 ? 'hls' : 'seg', abs, referer)}"`
          })
          outLines.push(rewritten)
          continue
        }
        outLines.push(rawLine)
        continue
      }

      const abs = resolveAbs(line, baseUrl)
      if (nextIsVariant || /\.m3u8(\?|#|$)/i.test(abs)) {
        nextIsVariant = false
        outLines.push(makeProxyUrl(port, 'hls', abs, referer))
      } else {
        const idx = segs.length
        segs.push(abs)
        outLines.push(makeProxyUrl(port, 'seg', abs, referer, `&p=${playlistId}&i=${idx}`))
      }
    }

    if (segs.length > 0) {
      playlists.set(playlistId, { segs, referer })
      // 最多保留最近 12 份播放清單
      while (playlists.size > 12) {
        const firstKey = playlists.keys().next().value
        if (!firstKey) break
        playlists.delete(firstKey)
      }
      // 立刻在背景預抓前 2 個分片加速首幀起播
      prefetchNextSegments(playlistId, -1, 2)
    }

    const body = outLines.join('\n')
    res.writeHead(200, {
      'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-cache'
    })
    res.end(body)
  } finally {
    clearTimeout(timer)
  }
}

async function handleRangeProxy(
  targetUrl: string,
  referer: string | undefined,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const rangeHeader = req.headers.range
  if (rangeHeader) {
    const m = rangeHeader.match(/bytes=(\d+)-(\d*)/i)
    if (m) {
      const reqStart = Number(m[1])
      const chunkIdx = Math.floor(reqStart / RANGE_CHUNK_BYTES)
      const chunk = await fetchRangeChunk(targetUrl, chunkIdx, referer)
      if (chunk && chunk.totalLength) {
        const total = chunk.totalLength
        const chunkStart = chunkIdx * RANGE_CHUNK_BYTES
        const chunkEnd = Math.min(total - 1, chunkStart + chunk.buf.length - 1)
        const reqEnd = m[2] ? Math.min(Number(m[2]), chunkEnd) : chunkEnd
        if (reqStart >= chunkStart && reqStart <= chunkEnd && reqEnd >= reqStart) {
          const slice = chunk.buf.subarray(reqStart - chunkStart, reqEnd - chunkStart + 1)
          prefetchNextRangeChunks(targetUrl, chunkIdx, total, referer)
          res.writeHead(206, {
            'Content-Type': chunk.contentType,
            'Content-Range': `bytes ${reqStart}-${reqEnd}/${total}`,
            'Content-Length': String(slice.length),
            'Accept-Ranges': 'bytes',
            'Access-Control-Allow-Origin': '*'
          })
          res.end(slice)
          return
        }
      }
    }
  }

  // Fallback：透傳至上游（確保任何特殊串流 100% 相容可播）
  const extra: Record<string, string> = {}
  if (rangeHeader) extra.Range = rangeHeader
  const up = await fetch(targetUrl, { headers: buildUpstreamHeaders(targetUrl, referer, extra) })
  const outHeaders: Record<string, string> = {
    'Access-Control-Allow-Origin': '*',
    'Accept-Ranges': 'bytes',
    'Content-Type': up.headers.get('content-type') || 'application/octet-stream'
  }
  const cl = up.headers.get('content-length')
  const cr = up.headers.get('content-range')
  if (cl) outHeaders['Content-Length'] = cl
  if (cr) outHeaders['Content-Range'] = cr
  res.writeHead(up.status, outHeaders)
  if (!up.body) {
    res.end()
    return
  }
  const reader = up.body.getReader()
  const pump = async (): Promise<void> => {
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (res.destroyed) {
          void reader.cancel()
          break
        }
        res.write(Buffer.from(value))
      }
      if (!res.destroyed) res.end()
    } catch {
      if (!res.destroyed) res.end()
    }
  }
  void pump()
}

let server: http.Server | null = null
let serverPort = 0
let startPromise: Promise<number> | null = null

export function ensureStreamProxy(): Promise<number> {
  if (server && serverPort > 0) return Promise.resolve(serverPort)
  if (startPromise) return startPromise

  startPromise = new Promise<number>((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Allow-Headers': 'Range, Content-Type'
        })
        res.end()
        return
      }
      const parsed = new URL(req.url || '/', `http://127.0.0.1:${serverPort || 1}`)
      const targetUrl = parsed.searchParams.get('u') || ''
      const referer = parsed.searchParams.get('r') || undefined

      if (!/^https?:\/\//i.test(targetUrl)) {
        res.writeHead(400, { 'Access-Control-Allow-Origin': '*' })
        res.end('Invalid URL')
        return
      }

      const run = async (): Promise<void> => {
        if (parsed.pathname === '/hls') {
          await handleHlsPlaylist(serverPort, targetUrl, referer, res)
        } else if (parsed.pathname === '/seg') {
          const pId = parsed.searchParams.get('p')
          const idxStr = parsed.searchParams.get('i')
          if (pId && idxStr !== null) {
            const idx = Number(idxStr)
            if (Number.isFinite(idx)) prefetchNextSegments(pId, idx, HLS_PREFETCH_AHEAD)
          }
          const entry = await fetchSegment(targetUrl, referer)
          res.writeHead(200, {
            'Content-Type': entry.contentType,
            'Content-Length': String(entry.buf.length),
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'public, max-age=300'
          })
          res.end(entry.buf)
        } else if (parsed.pathname === '/range') {
          await handleRangeProxy(targetUrl, referer, req, res)
        } else {
          res.writeHead(404)
          res.end('Not Found')
        }
      }

      void run().catch((err) => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Access-Control-Allow-Origin': '*' })
        }
        if (!res.destroyed) {
          res.end(err instanceof Error ? err.message : 'Proxy error')
        }
      })
    })

    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (addr && typeof addr === 'object') {
        server = srv
        serverPort = addr.port
        resolve(serverPort)
      } else {
        reject(new Error('無法啟動本機串流預取代理'))
      }
    })
  })

  return startPromise
}

export async function toProxiedStreamUrl(
  rawUrl: string,
  referer?: string,
  mode?: 'hls' | 'range'
): Promise<string> {
  const clean = (rawUrl ?? '').trim()
  if (!/^https?:\/\//i.test(clean) || /^http:\/\/(127\.0\.0\.1|localhost)/i.test(clean)) {
    return clean
  }
  const port = await ensureStreamProxy()
  const isHlsUrl = mode === 'hls' || (/\.m3u8(\?|#|$)/i.test(clean) && mode !== 'range')
  return makeProxyUrl(port, isHlsUrl ? 'hls' : 'range', clean, referer)
}

/** 背景預熱串流：若為 HLS 則預拉播放清單並預抓前 2 個分片；若為 MP4/YouTube 則預抓第一個 2MB 分塊 */
export async function warmStreamUrl(rawUrl: string, referer?: string): Promise<void> {
  const clean = (rawUrl ?? '').trim()
  if (!/^https?:\/\//i.test(clean) || /^http:\/\/(127\.0\.0\.1|localhost)/i.test(clean)) return
  try {
    const port = await ensureStreamProxy()
    if (/\.m3u8(\?|#|$)/i.test(clean)) {
      // 透過本機代理拉一次 m3u8，會自動觸發前 2 個分片預取進 LRU
      const proxyUrl = makeProxyUrl(port, 'hls', clean, referer)
      const res = await fetch(proxyUrl)
      if (!res.ok) return
      const txt = await res.text()
      // 若為 Master Playlist，順便預熱第一個子播放清單
      const subLine = txt
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s.startsWith(`http://127.0.0.1:${port}/hls?`))
      if (subLine) {
        await fetch(subLine).catch(() => undefined)
      }
    } else {
      await fetchRangeChunk(clean, 0, referer)
    }
  } catch {
    /* 預熱失敗靜默忽略，不影響主播放 */
  }
}

export function shutdownStreamProxy(): void {
  lruCache.clear()
  cacheBytes = 0
  playlists.clear()
  if (server) {
    try {
      server.close()
    } catch {
      /* ignore */
    }
    server = null
    serverPort = 0
    startPromise = null
  }
}
