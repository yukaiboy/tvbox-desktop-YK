import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { PlayerInfo } from '@shared/types'
import { getSettings } from './settings'

/**
 * 外部播放器接入。
 * 桌面端不內建解碼器，遇到瀏覽器播不了的格式（mkv/ts/HEVC）時，
 * 把地址交給本機已安裝的播放器是最省事也最穩的做法。
 */

interface Candidate {
  name: string
  paths: string[]
}

function programFiles(): string[] {
  const out: string[] = []
  for (const key of ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'LOCALAPPDATA']) {
    const dir = process.env[key]
    if (dir) out.push(dir)
  }
  const local = process.env['LOCALAPPDATA']
  if (local) out.push(join(local, 'Programs'))
  return out
}

/** PATH 裡能直接找到的（綠色版 mpv / VLC 常常是這麼裝的） */
function pathDirs(): string[] {
  return (process.env['PATH'] ?? '').split(';').filter(Boolean)
}

function candidates(): Candidate[] {
  const roots = programFiles()
  const under = (...parts: string[]): string[] =>
    roots.map((root) => join(root, ...parts))
  const onPath = (exe: string): string[] => pathDirs().map((dir) => join(dir, exe))

  return [
    {
      name: 'PotPlayer',
      paths: [
        ...under('DAUM', 'PotPlayer', 'PotPlayerMini64.exe'),
        ...under('DAUM', 'PotPlayer', 'PotPlayerMini.exe'),
        ...under('PotPlayer', 'PotPlayerMini64.exe'),
        ...under('PotPlayer', 'PotPlayerMini.exe'),
        ...onPath('PotPlayerMini64.exe')
      ]
    },
    {
      name: 'mpv',
      paths: [
        ...under('mpv', 'mpv.exe'),
        ...under('mpv-player', 'mpv.exe'),
        ...under('mpv.net', 'mpvnet.exe'),
        ...onPath('mpv.exe')
      ]
    },
    {
      name: 'VLC',
      paths: [...under('VideoLAN', 'VLC', 'vlc.exe'), ...onPath('vlc.exe')]
    },
    {
      name: 'MPC-HC',
      paths: [
        ...under('MPC-HC', 'mpc-hc64.exe'),
        ...under('MPC-HC64', 'mpc-hc64.exe'),
        ...under('K-Lite Codec Pack', 'MPC-HC64', 'mpc-hc64.exe'),
        ...onPath('mpc-hc64.exe')
      ]
    },
    {
      name: 'MPC-BE',
      paths: [...under('MPC-BE x64', 'mpc-be64.exe'), ...onPath('mpc-be64.exe')]
    },
    {
      name: 'KMPlayer',
      paths: [
        ...under('The KMPlayer', 'KMPlayer64.exe'),
        ...under('KMPlayer', 'KMPlayer.exe'),
        ...onPath('KMPlayer64.exe')
      ]
    },
    {
      name: 'SMPlayer',
      paths: [...under('SMPlayer', 'smplayer.exe'), ...onPath('smplayer.exe')]
    }
  ]
}

/** 預設偏好順序。使用者沒在設定裡寫 prefer 時用它 */
export const DEFAULT_PREFER = [
  'PotPlayer',
  'mpv',
  'VLC',
  'MPC-HC',
  'MPC-BE',
  'KMPlayer',
  'SMPlayer'
]

/* ------------------------------------------------------------------ *
 * 系統檔案關聯：綠色版 / 裝在奇怪目錄裡的播放器掃不到，但使用者多半把它
 * 設成了 .mkv / .mp4 的預設開啟方式，問一下登錄檔就能知道。
 * ------------------------------------------------------------------ */

const ASSOC_EXTS = ['.mkv', '.mp4', '.ts', '.flv']

/** 這些 ProgId 就算被設成預設也不是「播放器」，別往列表裡塞 */
const NOT_A_PLAYER =
  /^(mse?edge|chrome|chromium|firefox|brave|opera|quark|vivaldi|360|sogou|qqbrowser|notepad|code|explorer|photos|mspaint|acdsee|wmp11\.assocfile)/i

function regQuery(args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      'reg',
      args,
      { windowsHide: true, timeout: 4000, maxBuffer: 512 * 1024 },
      (err, stdout) => resolve(err ? '' : String(stdout ?? ''))
    )
  })
}

/** 從 `reg query` 的輸出裡取第一個 REG_SZ / REG_EXPAND_SZ 的值 */
function regValue(out: string): string {
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/REG_(?:EXPAND_)?SZ\s+(.+)$/)
    if (m) return m[1].trim()
  }
  return ''
}

/** 命令列 `"C:\a\b.exe" "%1"` → `C:\a\b.exe`；解析不出來返回空串 */
function exeOf(command: string): string {
  const trimmed = command.trim()
  if (!trimmed) return ''
  const quoted = trimmed.match(/^"([^"]+)"/)
  const raw = quoted ? quoted[1] : trimmed.split(/\s+/)[0]
  return /\.exe$/i.test(raw) ? raw : ''
}

async function fromRegistry(): Promise<PlayerInfo[]> {
  const out: PlayerInfo[] = []
  const seen = new Set<string>()

  for (const ext of ASSOC_EXTS) {
    // 使用者改過預設就用 UserChoice，沒改過就退回 .ext 的預設值
    let progId = regValue(
      await regQuery([
        'query',
        `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\${ext}\\UserChoice`,
        '/v',
        'ProgId'
      ])
    )
    if (!progId) {
      progId =
        regValue(await regQuery(['query', `HKCU\\Software\\Classes\\${ext}`, '/ve'])) ||
        regValue(await regQuery(['query', `HKLM\\Software\\Classes\\${ext}`, '/ve']))
    }
    if (!progId || NOT_A_PLAYER.test(progId)) continue

    let command = await regQuery(['query', `HKCU\\Software\\Classes\\${progId}\\shell\\open\\command`, '/ve'])
    if (!regValue(command)) {
      command = await regQuery(['query', `HKLM\\Software\\Classes\\${progId}\\shell\\open\\command`, '/ve'])
    }
    const exe = exeOf(regValue(command))
    if (!exe || seen.has(exe.toLowerCase()) || !existsSync(exe)) continue
    seen.add(exe.toLowerCase())

    // ProgId 形如 `PotPlayer64.mkv`，去掉副檔名字尾當顯示名
    const name = progId.replace(/\.[a-z0-9]+$/i, '').slice(0, 40) || '系統預設'
    out.push({ name, path: exe, source: 'registry' })
  }
  return out
}

/** 掃描本機常見安裝路徑，按使用者設定的偏好排序 */
export async function detectPlayers(): Promise<PlayerInfo[]> {
  const settings = await getSettings()
  const prefer = settings.externalPlayer.prefer?.length
    ? settings.externalPlayer.prefer
    : DEFAULT_PREFER
  const found: PlayerInfo[] = []
  const seen = new Set<string>()

  for (const candidate of candidates()) {
    for (const path of candidate.paths) {
      if (seen.has(path) || !existsSync(path)) continue
      seen.add(path)
      found.push({ name: candidate.name, path, source: 'scan' })
      break
    }
  }

  const rank = (info: PlayerInfo): number => {
    const i = prefer.indexOf(info.name)
    return i < 0 ? prefer.length : i
  }
  found.sort((a, b) => rank(a) - rank(b))

  // 認識的播放器排前面，系統關聯裡翻出來的排後面
  try {
    const extra = (await fromRegistry()).filter((info) => !seen.has(info.path))
    for (const info of extra) seen.add(info.path)
    found.push(...extra)
  } catch {
    /* 登錄檔查不動就算了，掃描的結果照樣能用 */
  }

  // 設定裡手填的那條：掃不到也照樣列出來，不然介面上會出現
  // 「一個都沒找到」但上面明明配著一個能用的播放器這種彆扭局面
  const manual = settings.externalPlayer.command?.trim()
  if (manual && existsSync(manual) && !seen.has(manual)) {
    found.unshift({ name: '設定裡指定的', path: manual, source: 'manual' })
  }
  return found
}

/** 使用者手動指定的播放器優先，其次按偏好列表在本機找一個 */
export async function resolvePlayer(): Promise<string | null> {
  const settings = await getSettings()
  const manual = settings.externalPlayer.command?.trim()
  if (manual) {
    if (existsSync(manual)) return manual
    throw new Error(`設定裡指定的播放器不存在：${manual}`)
  }
  const found = await detectPlayers()
  return found[0]?.path ?? null
}

export interface OpenPlayerResult {
  player: string
  args: string[]
}

/** 呼叫外部播放器開啟一個地址 */
export async function openInPlayer(rawUrl: string, title = ''): Promise<OpenPlayerResult> {
  const url = (rawUrl ?? '').trim()
  if (!/^(https?|rtmp|rtsp|file):/i.test(url)) {
    throw new Error('播放地址不是受支援的協議')
  }
  const command = await resolvePlayer()
  if (!command) {
    throw new Error('沒有找到可用的外部播放器，請在「設定」裡手動指定播放器路徑')
  }

  const settings = await getSettings()
  const template = settings.externalPlayer.args?.length
    ? settings.externalPlayer.args
    : ['{url}']
  const args = template.map((arg) =>
    arg.replace(/\{url\}/gi, url).replace(/\{title\}/gi, title || '')
  )

  const child = spawn(command, args, { detached: true, stdio: 'ignore' })
  child.unref()
  return { player: command, args }
}
