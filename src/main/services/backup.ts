/**
 * 一鍵備份與合併還原服務。
 *
 * 打包 data/ 內的 settings、sources、sites（含啟停與優先順序）、library（favorites + history）
 * 為單一 JSON 檔；匯入時採「合併還原」策略，保留既有收藏與觀看歷史不丟失。
 */

import { BrowserWindow, dialog } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import type { AppSettings, ConfigSource, FavoriteItem, HistoryItem } from '@shared/types'
import { readStore, writeStore, flushStore } from './store'
import { getSettings, saveSettings } from './settings'
import { hydrate } from './sources'
import { clearHomeCache } from './home'
import { clearCategoryCache } from './category'
import { clearLiveCache } from './live'
import type { SiteOverride } from './sites'

interface LibraryStoreData {
  favorites?: FavoriteItem[]
  history?: HistoryItem[]
}

interface BackupPayload {
  format: 'tvbox-desktop-backup/1'
  exportedAt: number
  settings?: Partial<AppSettings>
  sources?: ConfigSource[]
  sites?: Record<string, SiteOverride>
  library?: LibraryStoreData
}

export async function exportBackup(win: BrowserWindow | null): Promise<{ ok: boolean; path?: string }> {
  const d = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`

  const res = await dialog.showSaveDialog(win ?? (undefined as unknown as BrowserWindow), {
    title: '匯出 TVBox Desktop 備份檔',
    defaultPath: `tvbox-desktop-backup-${stamp}.json`,
    filters: [{ name: 'JSON 備份檔', extensions: ['json'] }]
  })
  if (res.canceled || !res.filePath) return { ok: false }

  const settings = await getSettings()
  const sources = await readStore<ConfigSource[]>('sources', [])
  const sites = await readStore<Record<string, SiteOverride>>('sites', {})
  const library = await readStore<LibraryStoreData>('library', { favorites: [], history: [] })

  const payload: BackupPayload = {
    format: 'tvbox-desktop-backup/1',
    exportedAt: Date.now(),
    settings,
    sources,
    sites,
    library
  }

  writeFileSync(res.filePath, JSON.stringify(payload, null, 2), 'utf8')
  return { ok: true, path: res.filePath }
}

export async function importBackup(
  win: BrowserWindow | null
): Promise<{ ok: boolean; summary?: string; error?: string }> {
  const res = await dialog.showOpenDialog(win ?? (undefined as unknown as BrowserWindow), {
    title: '選擇 TVBox Desktop 備份檔（合併還原）',
    filters: [{ name: 'JSON 備份檔', extensions: ['json'] }],
    properties: ['openFile']
  })
  if (res.canceled || !res.filePaths[0]) return { ok: false }

  try {
    const raw = readFileSync(res.filePaths[0], 'utf8')
    const data = JSON.parse(raw) as Partial<BackupPayload>
    if (!data || typeof data !== 'object' || data.format !== 'tvbox-desktop-backup/1') {
      return { ok: false, error: '不是有效的 TVBox Desktop 備份檔格式' }
    }

    const parts: string[] = []

    // 1. 合併設定（保留現有未涵蓋欄位）
    if (data.settings && typeof data.settings === 'object') {
      await saveSettings(data.settings)
      parts.push('通用設定')
    }

    // 2. 合併配置源（按 URL 去重，不重複新增）
    if (Array.isArray(data.sources) && data.sources.length) {
      const curSources = await readStore<ConfigSource[]>('sources', [])
      const existingUrls = new Set(curSources.map((s) => s.url))
      const mergedSources = [...curSources]
      let added = 0
      for (const s of data.sources) {
        if (s && s.url && !existingUrls.has(s.url)) {
          existingUrls.add(s.url)
          mergedSources.push(s)
          added++
        }
      }
      writeStore('sources', mergedSources)
      if (added > 0) parts.push(`新增 ${added} 個配置源`)
    }

    // 3. 合併影視源啟停與優先順序（備份中的排序與開關套用至現有項目）
    if (data.sites && typeof data.sites === 'object') {
      const curSites = await readStore<Record<string, SiteOverride>>('sites', {})
      const mergedSites: Record<string, SiteOverride> = { ...curSites }
      for (const [k, v] of Object.entries(data.sites)) {
        if (v && typeof v === 'object') {
          mergedSites[k] = { ...(curSites[k] ?? {}), ...v }
        }
      }
      writeStore('sites', mergedSites)
      parts.push('影視源優先順序')
    }

    // 4. 合併收藏與觀看歷史（以 siteKey::vodId 去重，保留較新的進度）
    if (data.library && typeof data.library === 'object') {
      const curLib = await readStore<LibraryStoreData>('library', { favorites: [], history: [] })

      const favMap = new Map<string, FavoriteItem>()
      for (const f of curLib.favorites ?? []) favMap.set(`${f.siteKey}::${f.vodId}`, f)
      for (const f of data.library.favorites ?? []) {
        const k = `${f.siteKey}::${f.vodId}`
        if (!favMap.has(k)) favMap.set(k, f)
      }

      const histMap = new Map<string, HistoryItem>()
      for (const h of curLib.history ?? []) histMap.set(`${h.siteKey}::${h.vodId}`, h)
      for (const h of data.library.history ?? []) {
        const k = `${h.siteKey}::${h.vodId}`
        const prev = histMap.get(k)
        if (!prev || (h.updatedAt ?? 0) > (prev.updatedAt ?? 0)) histMap.set(k, h)
      }

      writeStore('library', {
        favorites: [...favMap.values()].sort((a, b) => (b.addedAt ?? 0) - (a.addedAt ?? 0)),
        history: [...histMap.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      })
      parts.push(`收藏 ${favMap.size} 部 / 歷史 ${histMap.size} 條`)
    }

    await flushStore()
    await hydrate()
    clearHomeCache()
    clearCategoryCache()
    clearLiveCache()

    return { ok: true, summary: parts.join('、') || '還原完成' }
  } catch (err) {
    return { ok: false, error: `讀取備份失敗：${err instanceof Error ? err.message : String(err)}` }
  }
}
