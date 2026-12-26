/**
 * YouTube 旗艦畫質專區主程序服務：
 *   1. yt-dlp.exe 自動偵測（本機 PATH 或便攜 data/bin/yt-dlp.exe）、一鍵下載與更新
 *   2. 解析 YouTube 一般影片、Shorts、直播的最高畫質（4K / 1440p / 1080p / 720p）直連視訊＋音訊軌
 *   3. 提取官方字幕（優先繁體中文 → 簡中自動經 OpenCC 轉台灣繁體 → 英文）並回傳 WebVTT 內容
 */

import { app, BrowserWindow } from 'electron'
import { execFile } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import { IPC } from '@shared/ipc'
import type {
  YouTubeQualityOption,
  YouTubeResolveResult,
  YouTubeSubtitleOption,
  YtDlpStatus
} from '@shared/types'
import { convertSubtitleText } from './ocrEngine'
import { toProxiedStreamUrl } from './streamProxy'

const execFileAsync = promisify(execFile)

const YT_DLP_URLS = [
  'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe',
  'https://mirror.ghproxy.com/https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe'
]
const MIN_YTDLP_BYTES = 5_000_000

let downloading = false
let downloadProgress = 0
let downloadedBytes = 0
let totalBytes = 0
let downloadError = ''
let downloadAbort: AbortController | null = null
let cachedSystemPath: string | null | undefined = undefined

function bundledYtDlpPath(): string {
  const dir = join(app.getPath('userData'), 'bin')
  mkdirSync(dir, { recursive: true })
  return join(dir, 'yt-dlp.exe')
}

function hasBundledYtDlp(): boolean {
  const p = bundledYtDlpPath()
  return existsSync(p) && statSync(p).size >= MIN_YTDLP_BYTES
}

async function detectSystemYtDlp(): Promise<string | null> {
  if (cachedSystemPath !== undefined) return cachedSystemPath
  try {
    const { stdout } = await execFileAsync('where', ['yt-dlp'], { timeout: 3000 })
    const first = stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean)
    cachedSystemPath = first || null
  } catch {
    cachedSystemPath = null
  }
  return cachedSystemPath
}

async function resolveYtDlpBinary(): Promise<{ path: string; source: 'bundled' | 'system' } | null> {
  if (hasBundledYtDlp()) {
    return { path: bundledYtDlpPath(), source: 'bundled' }
  }
  const sys = await detectSystemYtDlp()
  if (sys) {
    return { path: sys, source: 'system' }
  }
  return null
}

function broadcastStatus(st: YtDlpStatus): YtDlpStatus {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(IPC.ytDlpProgress, st)
  }
  return st
}

export async function getYtDlpStatus(): Promise<YtDlpStatus> {
  const bin = await resolveYtDlpBinary()
  return {
    ready: Boolean(bin) && !downloading,
    path: bin?.path ?? '',
    source: bin?.source ?? 'none',
    downloading,
    progress: downloadProgress,
    downloadedBytes,
    totalBytes,
    error: downloadError || undefined
  }
}

export async function downloadYtDlp(): Promise<YtDlpStatus> {
  if (downloading) return getYtDlpStatus()
  downloading = true
  downloadProgress = 0
  downloadedBytes = 0
  totalBytes = 0
  downloadError = ''
  downloadAbort = new AbortController()
  broadcastStatus(await getYtDlpStatus())

  const target = bundledYtDlpPath()
  const tmp = `${target}.part`

  try {
    let lastErr: unknown = null
    let ok = false
    for (const url of YT_DLP_URLS) {
      try {
        const res = await fetch(url, {
          signal: downloadAbort.signal,
          headers: { 'User-Agent': 'TVBox-Desktop/1.1' }
        })
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
        totalBytes = Number(res.headers.get('content-length') || 0)
        downloadedBytes = 0

        const ws = createWriteStream(tmp)
        const reader = Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream)
        let lastBroadcast = 0
        await new Promise<void>((resolve, reject) => {
          reader.on('data', (chunk: Buffer) => {
            downloadedBytes += chunk.length
            downloadProgress = totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 0
            const now = Date.now()
            if (now - lastBroadcast > 180) {
              lastBroadcast = now
              void getYtDlpStatus().then((st) => broadcastStatus(st))
            }
          })
          reader.on('error', reject)
          ws.on('error', reject)
          ws.on('finish', resolve)
          reader.pipe(ws)
        })

        if (!existsSync(tmp) || statSync(tmp).size < MIN_YTDLP_BYTES) {
          throw new Error('下載檔案大小異常')
        }
        if (existsSync(target)) rmSync(target, { force: true })
        renameSync(tmp, target)
        ok = true
        break
      } catch (err) {
        lastErr = err
        try {
          if (existsSync(tmp)) rmSync(tmp, { force: true })
        } catch {
          /* ignore */
        }
        if (downloadAbort.signal.aborted) break
      }
    }
    if (!ok) {
      throw lastErr instanceof Error ? lastErr : new Error('無法下載 yt-dlp.exe')
    }
    downloadProgress = 100
  } catch (err) {
    if (downloadAbort?.signal.aborted) {
      downloadError = '已取消下載'
    } else {
      downloadError = err instanceof Error ? err.message : String(err)
    }
  } finally {
    downloading = false
    downloadAbort = null
  }
  return broadcastStatus(await getYtDlpStatus())
}

export async function cancelYtDlpDownload(): Promise<YtDlpStatus> {
  downloadAbort?.abort()
  return getYtDlpStatus()
}

interface YtFormatRaw {
  format_id?: string
  url?: string
  ext?: string
  vcodec?: string
  acodec?: string
  width?: number
  height?: number
  fps?: number
  tbr?: number
  abr?: number
  vbr?: number
  protocol?: string
}

interface YtSubEntry {
  ext?: string
  url?: string
  name?: string
}

interface YtInfoRaw {
  id?: string
  title?: string
  uploader?: string
  channel?: string
  thumbnail?: string
  duration?: number
  is_live?: boolean
  manifest_url?: string
  url?: string
  formats?: YtFormatRaw[]
  subtitles?: Record<string, YtSubEntry[]>
  automatic_captions?: Record<string, YtSubEntry[]>
}

function isSupportedVideoCodec(vcodec: string | undefined): number {
  if (!vcodec || vcodec === 'none') return 0
  const v = vcodec.toLowerCase()
  // Chromium 硬解穩定度優先序：H.264 > VP9 > AV1（避免無硬解 AV1 掉幀）
  if (v.startsWith('avc1') || v.startsWith('h264')) return 4
  if (v.startsWith('vp09') || v.startsWith('vp9')) return 3
  if (v.startsWith('av01')) return 1
  return 1
}

function isSupportedAudioCodec(acodec: string | undefined): number {
  if (!acodec || acodec === 'none') return 0
  const a = acodec.toLowerCase()
  if (a.startsWith('mp4a')) return 3
  if (a.startsWith('opus')) return 3
  if (a.startsWith('vorbis')) return 2
  return 1
}

function pickSubtitles(info: YtInfoRaw): YouTubeSubtitleOption[] {
  const result: YouTubeSubtitleOption[] = []
  const seen = new Set<string>()

  const addFromDict = (
    dict: Record<string, YtSubEntry[]> | undefined,
    isAuto: boolean
  ): void => {
    if (!dict) return
    const candidates: Array<{
      keys: string[]
      id: string
      label: string
      convertToTw: boolean
    }> = [
      { keys: ['zh-Hant', 'zh-TW', 'zh-HK', 'zh-Hant-TW'], id: 'zh-tw', label: '繁體中文', convertToTw: false },
      { keys: ['zh-Hans', 'zh-CN', 'zh-SG', 'zh'], id: 'zh-cn-tw', label: '中文（自動轉繁）', convertToTw: true },
      { keys: ['en', 'en-US', 'en-GB'], id: 'en', label: 'English', convertToTw: false },
      { keys: ['ja', 'ja-JP'], id: 'ja', label: '日本語', convertToTw: false }
    ]

    for (const c of candidates) {
      if (seen.has(c.id)) continue
      for (const k of c.keys) {
        const list = dict[k]
        if (!Array.isArray(list)) continue
        const vtt = list.find((item) => item.ext === 'vtt' && item.url)
        if (vtt?.url) {
          seen.add(c.id)
          result.push({
            id: c.id,
            lang: k,
            label: isAuto ? `${c.label}（自動）` : c.label,
            url: vtt.url,
            isAuto,
            convertToTw: c.convertToTw
          })
          break
        }
      }
    }
  }

  // 人工官方字幕優先，自動生成字幕作為備援
  addFromDict(info.subtitles, false)
  addFromDict(info.automatic_captions, true)
  return result
}

export async function resolveYouTubeUrl(url: string): Promise<YouTubeResolveResult> {
  const cleanUrl = url.trim()
  if (!/^https?:\/\/(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i.test(cleanUrl)) {
    throw new Error('請輸入有效的 YouTube 影片、Shorts 或直播網址')
  }

  const bin = await resolveYtDlpBinary()
  if (!bin) {
    throw new Error('尚未安裝 yt-dlp，請先點擊上方「一鍵下載 yt-dlp」')
  }

  const { stdout } = await execFileAsync(
    bin.path,
    [
      '-J',
      '--no-playlist',
      '--no-warnings',
      '--skip-download',
      '--extractor-args',
      'youtube:player_client=android,web',
      cleanUrl
    ],
    {
      maxBuffer: 25 * 1024 * 1024,
      timeout: 35_000,
      windowsHide: true
    }
  )

  const info = JSON.parse(stdout) as YtInfoRaw
  const title = info.title || 'YouTube 影片'
  const channel = info.channel || info.uploader || ''
  const thumbnail = info.thumbnail || ''
  const duration = Number(info.duration || 0)
  const isLive = Boolean(info.is_live)
  const formats = Array.isArray(info.formats) ? info.formats : []
  const subtitles = pickSubtitles(info)

  const qualities: YouTubeQualityOption[] = []

  if (isLive) {
    const hlsFormats = formats
      .filter((f) => f.url && (f.protocol === 'm3u8' || f.protocol === 'm3u8_native' || f.url.includes('.m3u8')))
      .sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.tbr ?? 0) - (a.tbr ?? 0))

    const seenH = new Set<number>()
    for (const f of hlsFormats) {
      const h = f.height ?? 0
      if (!f.url || (h > 0 && seenH.has(h))) continue
      if (h > 0) seenH.add(h)
      qualities.push({
        id: f.format_id || `live-${h}`,
        label: h > 0 ? `${h}p${f.fps && f.fps >= 50 ? Math.round(f.fps) : ''} 直播` : '最高畫質直播',
        height: h,
        fps: Math.round(f.fps ?? 30),
        videoUrl: f.url,
        codec: f.vcodec || 'hls'
      })
    }
    if (qualities.length === 0 && (info.manifest_url || info.url)) {
      qualities.push({
        id: 'live-default',
        label: '直播串流',
        height: 1080,
        fps: 30,
        videoUrl: info.manifest_url || info.url || '',
        codec: 'hls'
      })
    }
  } else {
    // 挑出最高音質且 Chromium 原生支援的純音訊軌（供 1080p / 1440p / 4K DASH 雙軌同步）
    const audioCandidates = formats
      .filter(
        (f) =>
          f.url &&
          (!f.vcodec || f.vcodec === 'none') &&
          isSupportedAudioCodec(f.acodec) > 0 &&
          f.protocol !== 'm3u8' &&
          f.protocol !== 'm3u8_native'
      )
      .sort(
        (a, b) =>
          isSupportedAudioCodec(b.acodec) - isSupportedAudioCodec(a.acodec) ||
          (b.abr ?? b.tbr ?? 0) - (a.abr ?? a.tbr ?? 0)
      )
    const bestAudioUrl = audioCandidates[0]?.url

    // 篩選所有可用視訊軌，按解析度高度分組保留最佳一檔
    const videoCandidates = formats.filter(
      (f) =>
        f.url &&
        (f.height ?? 0) >= 360 &&
        isSupportedVideoCodec(f.vcodec) > 0 &&
        f.protocol !== 'm3u8' &&
        f.protocol !== 'm3u8_native'
    )

    const byHeight = new Map<number, YtFormatRaw>()
    for (const f of videoCandidates) {
      const h = f.height ?? 0
      const hasAudio = Boolean(f.acodec && f.acodec !== 'none')
      // 若無獨立音軌又無內嵌音軌，跳過避免無聲
      if (!hasAudio && !bestAudioUrl) continue

      const prev = byHeight.get(h)
      if (!prev) {
        byHeight.set(h, f)
        continue
      }
      const score = (x: YtFormatRaw): number => {
        const codecScore = isSupportedVideoCodec(x.vcodec) * 1000
        const fpsScore = (x.fps ?? 30) >= 50 ? 200 : 0
        const tbrScore = Math.min(180, (x.vbr ?? x.tbr ?? 0) / 100)
        return codecScore + fpsScore + tbrScore
      }
      if (score(f) > score(prev)) {
        byHeight.set(h, f)
      }
    }

    const sortedHeights = [...byHeight.keys()].sort((a, b) => b - a)
    for (const h of sortedHeights) {
      const f = byHeight.get(h)!
      const hasAudio = Boolean(f.acodec && f.acodec !== 'none')
      const fps = Math.round(f.fps ?? 30)
      const tag = h >= 2160 ? '4K' : h >= 1440 ? '2K' : `${h}p`
      const label = `${tag}${h >= 1440 ? ` (${h}p)` : ''}${fps >= 50 ? ` ${fps}fps` : ''}`
      qualities.push({
        id: f.format_id || `${h}p`,
        label,
        height: h,
        fps,
        videoUrl: f.url!,
        audioUrl: hasAudio ? undefined : bestAudioUrl,
        codec: f.vcodec || ''
      })
    }
  }

  if (qualities.length === 0) {
    throw new Error('找不到可用的高畫質串流（影片可能受年齡限制或為會員專屬）')
  }

  // 將 YouTube 視訊／音訊直連自動切入本機併發預取代理（直播走 HLS 4 併發，點播走 2MB Range 分塊預取）
  const proxiedQualities = await Promise.all(
    qualities.map(async (q) => ({
      ...q,
      videoUrl: await toProxiedStreamUrl(q.videoUrl, undefined, isLive ? 'hls' : 'range'),
      audioUrl: q.audioUrl ? await toProxiedStreamUrl(q.audioUrl, undefined, 'range') : undefined
    }))
  )

  return {
    id: info.id || '',
    url: cleanUrl,
    title,
    channel,
    thumbnail,
    duration,
    isLive,
    qualities: proxiedQualities,
    subtitles
  }
}

export async function fetchYouTubeSubtitleVtt(
  url: string,
  convertToTw: boolean
): Promise<string> {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
  })
  if (!res.ok) throw new Error(`下載字幕失敗（HTTP ${res.status}）`)
  const text = await res.text()
  return convertToTw ? convertSubtitleText(text, 'twp') : text
}
