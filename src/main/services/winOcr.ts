/**
 * Windows 原生 OCR（Windows.Media.Ocr）常駐管線備援。
 *
 * 在使用者尚未下載 PaddleOCR ONNX 模型前，提供零下載開箱即用的即時字幕辨識。
 * 維持單一常駐隱藏 PowerShell 5.1 程序，免去每次啟動 PowerShell 的 500ms 開銷。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OcrLineBox } from '@shared/types'

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/

let psProc: ChildProcessWithoutNullStreams | null = null
let stdoutBuf = ''
let busy = false
let pendingResolve: ((json: string) => void) | null = null
let pendingTimer: NodeJS.Timeout | null = null

const TEMP_BMP = join(tmpdir(), `tvbox-winocr-${process.pid}.bmp`)

const PS_SCRIPT = `
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
[Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime] | Out-Null

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]

function Await-WinRT($op, $resultType) {
  $task = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))
  $task.Wait() | Out-Null
  return $task.Result
}

$langs = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
$engine = $null
foreach ($tag in @('zh-Hans-CN', 'zh-Hant-TW', 'zh-Hant-HK', 'en-US')) {
  $hit = $langs | Where-Object { $_.LanguageTag -eq $tag } | Select-Object -First 1
  if ($hit) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($hit)
    if ($engine) { break }
  }
}
if (-not $engine) {
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line -eq '__EXIT__') { break }
  try {
    if (-not $engine) {
      [Console]::Out.WriteLine('{"ok":false,"error":"系統未安裝可用的 Windows OCR 語言包","lines":[]}')
      [Console]::Out.Flush()
      continue
    }
    $file = Await-WinRT ([Windows.Storage.StorageFile]::GetFileFromPathAsync($line)) ([Windows.Storage.StorageFile])
    $stream = Await-WinRT ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
    $decoder = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bmp = Await-WinRT ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $res = Await-WinRT ($engine.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])
    $stream.Dispose()
    $outLines = @()
    foreach ($ln in $res.Lines) {
      $minX = 99999; $minY = 99999; $maxX = 0; $maxY = 0
      foreach ($w in $ln.Words) {
        $r = $w.BoundingRect
        if ($r.X -lt $minX) { $minX = $r.X }
        if ($r.Y -lt $minY) { $minY = $r.Y }
        if (($r.X + $r.Width) -gt $maxX) { $maxX = $r.X + $r.Width }
        if (($r.Y + $r.Height) -gt $maxY) { $maxY = $r.Y + $r.Height }
      }
      if ($maxX -gt $minX -and $maxY -gt $minY) {
        $outLines += @{
          text = $ln.Text
          x = [Math]::Round($minX, 1)
          y = [Math]::Round($minY, 1)
          w = [Math]::Round($maxX - $minX, 1)
          h = [Math]::Round($maxY - $minY, 1)
        }
      }
    }
    $json = @{ ok = $true; lines = $outLines } | ConvertTo-Json -Compress -Depth 4
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
  } catch {
    $msg = $_.Exception.Message -replace '"',''
    [Console]::Out.WriteLine(('{"ok":false,"error":"' + $msg + '","lines":[]}'))
    [Console]::Out.Flush()
  }
}
`

function ensurePs(): ChildProcessWithoutNullStreams {
  if (psProc && !psProc.killed) return psProc
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_SCRIPT],
    { windowsHide: true }
  )
  stdoutBuf = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    stdoutBuf += chunk
    let idx: number
    while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, idx).trim()
      stdoutBuf = stdoutBuf.slice(idx + 1)
      if (line.startsWith('{') && pendingResolve) {
        const fn = pendingResolve
        pendingResolve = null
        if (pendingTimer) {
          clearTimeout(pendingTimer)
          pendingTimer = null
        }
        fn(line)
      }
    }
  })
  child.on('exit', () => {
    if (psProc === child) psProc = null
    if (pendingResolve) {
      const fn = pendingResolve
      pendingResolve = null
      fn('{"ok":false,"error":"Windows OCR 程序已結束","lines":[]}')
    }
  })
  psProc = child
  return child
}

/** 將 RGBA8（頂部到底部）編碼為 32-bit BGRA BMP 緩衝，零外部依賴 */
function encodeBmp32(rgba: Uint8Array, w: number, h: number): Buffer {
  const pixelBytes = w * h * 4
  const buf = Buffer.allocUnsafe(54 + pixelBytes)
  buf.write('BM', 0, 2, 'ascii')
  buf.writeUInt32LE(54 + pixelBytes, 2)
  buf.writeUInt32LE(0, 6)
  buf.writeUInt32LE(54, 10)
  buf.writeUInt32LE(40, 14)
  buf.writeInt32LE(w, 18)
  // 負高度表示 top-down BMP，與 Canvas 2D getImageData 方向一致
  buf.writeInt32LE(-h, 22)
  buf.writeUInt16LE(1, 26)
  buf.writeUInt16LE(32, 28)
  buf.writeUInt32LE(0, 30)
  buf.writeUInt32LE(pixelBytes, 34)
  buf.writeInt32LE(2835, 38)
  buf.writeInt32LE(2835, 42)
  buf.writeUInt32LE(0, 46)
  buf.writeUInt32LE(0, 50)

  let dst = 54
  for (let i = 0; i < pixelBytes; i += 4) {
    buf[dst++] = rgba[i + 2] // B
    buf[dst++] = rgba[i + 1] // G
    buf[dst++] = rgba[i] // R
    buf[dst++] = 255 // A
  }
  return buf
}

function isBoxOnBlackBar(rgba: Uint8Array, imgW: number, imgH: number, x: number, y: number, w: number, h: number): boolean {
  const x1 = Math.max(0, Math.floor(x))
  const x2 = Math.min(imgW - 1, Math.ceil(x + w))
  const ys = [Math.max(0, Math.floor(y) - 3), Math.min(imgH - 1, Math.ceil(y + h) + 2)]
  const stepX = Math.max(2, Math.floor((x2 - x1) / 14))
  let sum = 0
  let cnt = 0
  for (const sy of ys) {
    const row = sy * imgW
    for (let sx = x1; sx < x2; sx += stepX) {
      const o = (row + sx) * 4
      sum += (rgba[o] * 54 + rgba[o + 1] * 183 + rgba[o + 2] * 19) >> 8
      cnt++
    }
  }
  return cnt > 0 ? sum / cnt < 24 : false
}

export async function recognizeWithWinOcr(
  rgba: Uint8Array,
  width: number,
  height: number
): Promise<{ ok: boolean; lines: OcrLineBox[]; ms: number; error?: string }> {
  const t0 = performance.now()
  if (busy) {
    return { ok: false, lines: [], ms: 0, error: 'dropped' }
  }
  busy = true
  try {
    writeFileSync(TEMP_BMP, encodeBmp32(rgba, width, height))
    const child = ensurePs()
    const rawJson = await new Promise<string>((resolve) => {
      pendingResolve = resolve
      pendingTimer = setTimeout(() => {
        pendingResolve = null
        resolve('{"ok":false,"error":"Windows OCR 逾時","lines":[]}')
      }, 2500)
      child.stdin.write(`${TEMP_BMP}\n`)
    })

    const parsed = JSON.parse(rawJson) as {
      ok?: boolean
      error?: string
      lines?: Array<{ text: string; x: number; y: number; w: number; h: number }>
    }
    if (!parsed.ok) {
      return {
        ok: false,
        lines: [],
        ms: Math.round((performance.now() - t0) * 10) / 10,
        error: parsed.error ?? 'Windows OCR 失敗'
      }
    }

    const lines: OcrLineBox[] = (parsed.lines ?? [])
      .filter((l) => l.text && l.text.trim().length > 0)
      .map((l) => {
        const text = l.text.trim()
        return {
          text,
          rawText: text,
          score: 0.9,
          x: Math.max(0, l.x / width),
          y: Math.max(0, l.y / height),
          w: Math.min(1, l.w / width),
          h: Math.min(1, l.h / height),
          hasCjk: CJK_RE.test(text),
          onBlackBar: isBoxOnBlackBar(rgba, width, height, l.x, l.y, l.w, l.h)
        }
      })

    return {
      ok: true,
      lines,
      ms: Math.round((performance.now() - t0) * 10) / 10
    }
  } catch (err) {
    return {
      ok: false,
      lines: [],
      ms: Math.round((performance.now() - t0) * 10) / 10,
      error: err instanceof Error ? err.message : String(err)
    }
  } finally {
    busy = false
  }
}

export function shutdownWinOcr(): void {
  if (psProc) {
    try {
      psProc.stdin.write('__EXIT__\n')
      psProc.kill()
    } catch {
      /* 忽略 */
    }
    psProc = null
  }
  try {
    rmSync(TEMP_BMP, { force: true })
  } catch {
    /* 忽略 */
  }
}
