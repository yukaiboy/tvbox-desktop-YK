import { app, BrowserWindow, dialog, ipcMain, session, shell } from 'electron'
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { IPC } from '@shared/ipc'
import type { AiFrame, AiSummaryInput, AppInfo, FavoriteItem, HistoryItem, SearchOptions, SearchResponse } from '@shared/types'
import { getVodDetail } from './services/detail'
import { summarizeEpisode, summarizeEpisodeVisual } from './services/ai'
import { browseCategory, clearCategoryCache, listCategories } from './services/category'
import { clearHomeCache, listHomeSections } from './services/home'
import { clearLiveCache, loadLive } from './services/live'
import { clearHealth, getHealth, probeLines } from './services/liveHealth'
import { headersFor, resolveRoomUrl } from './services/streamResolve'
import {
  clearFavorites,
  clearHistory,
  getLibrary,
  recordHistory,
  removeFavorite,
  removeHistoryGroup,
  toggleFavorite
} from './services/library'
import { ensureReachableProxy } from './services/proxy'
import { detectPlayers, openInPlayer } from './services/player'
import {
  addParse,
  listParses,
  removeParse,
  resetParseStats,
  resolvePlayUrl,
  testParse
} from './services/parse'
import type { ResolveOptions } from './services/parse'
import { cancelSearch, searchAll } from './services/search'
import { DEFAULT_SETTINGS, getSettings, saveSettings } from './services/settings'
import { getSites, setSiteEnabled, setSitesEnabled, testSite } from './services/sites'
import { addPreset, ensureBundledSources, listPresets } from './services/presets'
import {
  addSource,
  hydrate,
  listSources,
  removeSource,
  syncAll,
  syncSource,
  updateSource
} from './services/sources'
import { flushStore } from './services/store'

// ── 資料目錄：跟著程式走，不寫 C 盤使用者目錄 ────────────────────────────────
// 開發時是專案根下的 data/；打包後是 exe 同級的 data/（免安裝便攜形態）。
// 必須在 app ready 之前呼叫，否則 Chromium 已經把快取寫進預設的 userData 了。
const DATA_DIR = join(app.isPackaged ? dirname(app.getPath('exe')) : app.getAppPath(), 'data')

/** 把老版本留在預設 userData 裡的 store 檔案搬過來，避免升級後配置丟失 */
function migrateLegacyData(legacy: string): void {
  if (legacy === DATA_DIR) return
  for (const name of ['settings', 'sources', 'sites']) {
    const from = join(legacy, `${name}.json`)
    const to = join(DATA_DIR, `${name}.json`)
    if (existsSync(to) || !existsSync(from)) continue
    try {
      copyFileSync(from, to)
    } catch {
      // 搬不動就算了，用預設值重建
    }
  }
}

function redirectUserData(): void {
  const legacy = app.getPath('userData')
  try {
    mkdirSync(DATA_DIR, { recursive: true })
    app.setPath('userData', DATA_DIR)
    // 快取單獨放一層，讓 data/ 根目錄只剩我們自己的幾個 json
    app.setPath('sessionData', join(DATA_DIR, 'session'))
  } catch (err) {
    // 建不出來（比如裝到了只讀位置）就退回預設目錄，至少保證程式能啟動
    console.error('[data] 無法切到便攜資料目錄，繼續用預設目錄：', err)
    return
  }
  migrateLegacyData(legacy)
}

redirectUserData()

let mainWindow: BrowserWindow | null = null

async function createWindow(): Promise<void> {
  const saved = (await getSettings()).window
  mainWindow = new BrowserWindow({
    width: saved.width || DEFAULT_SETTINGS.window.width,
    height: saved.height || DEFAULT_SETTINGS.window.height,
    minWidth: 1100,
    minHeight: 700,
    show: false,
    // 純白風格：先把底色刷白，避免啟動瞬間的黑屏閃爍
    backgroundColor: '#ffffff',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      // 必須關掉：渲染程序的頁面源是 file://，而海報圖與 m3u8 分片大多來自
      // 第三方 http(s) 站點，hls.js 用 XHR 拉分片時會被同源策略攔下。
      webSecurity: false
    }
  })

  mainWindow.on('ready-to-show', () => mainWindow?.show())

  // 視窗尺寸記憶：拖曳時防抖 400ms 再落盤，避免頻繁寫檔案
  let resizeTimer: NodeJS.Timeout | null = null
  mainWindow.on('resize', () => {
    if (resizeTimer) clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      if (!mainWindow || mainWindow.isMaximized() || mainWindow.isMinimized()) return
      const [width, height] = mainWindow.getSize()
      void saveSettings({ window: { width, height } })
    }, 400)
  })

  // 外部連結一律交給系統瀏覽器，不在應用內開新視窗
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    void mainWindow.loadURL(devUrl)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function registerIpc(): void {
  ipcMain.handle(IPC.appInfo, (): AppInfo => {
    return {
      version: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      platform: `${process.platform} ${process.arch}`,
      userData: app.getPath('userData')
    }
  })

  ipcMain.handle(IPC.openExternal, async (_e, url: string) => {
    if (!/^https?:\/\//i.test(url)) throw new Error('僅支援開啟 http/https 連結')
    await shell.openExternal(url)
  })

  ipcMain.handle(IPC.settingsGet, () => getSettings())
  ipcMain.handle(IPC.settingsSet, (_e, patch) => saveSettings(patch))

  // 配置源一變，直播頻道快取和分類樹快取就作廢：否則換完訂閱再進「電視直播」
  // 或「分類瀏覽」還會看到上一個源的分組 / 分類。
  // 放在這裡而不是 sources.ts 裡，是因為 live.ts / category.ts 都依賴 sources.ts，反向 import 會成環。
  ipcMain.handle(IPC.sourcesList, () => listSources())
  ipcMain.handle(IPC.sourcesAdd, async (_e, input) => {
    const result = await addSource(input)
    clearLiveCache()
    clearCategoryCache()
    clearHomeCache()
    return result
  })
  ipcMain.handle(IPC.sourcesUpdate, async (_e, id: string, patch) => {
    const result = await updateSource(id, patch)
    clearLiveCache()
    clearCategoryCache()
    clearHomeCache()
    return result
  })
  ipcMain.handle(IPC.sourcesRemove, async (_e, id: string) => {
    await removeSource(id)
    clearLiveCache()
    clearCategoryCache()
    clearHomeCache()
  })
  ipcMain.handle(IPC.sourcesSync, async (_e, id: string) => {
    const result = await syncSource(id)
    clearLiveCache()
    clearCategoryCache()
    clearHomeCache()
    return result
  })
  ipcMain.handle(IPC.sourcesSyncAll, async () => {
    const result = await syncAll()
    clearLiveCache()
    clearCategoryCache()
    clearHomeCache()
    return result
  })
  ipcMain.handle(IPC.sourcesPickFile, async (): Promise<string | null> => {
    if (!mainWindow) return null
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '選擇設定檔',
      filters: [{ name: 'JSON 配置', extensions: ['json'] }],
      properties: ['openFile']
    })
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })
  ipcMain.handle(IPC.sourcesPresets, () => listPresets())
  ipcMain.handle(IPC.sourcesAddPreset, (_e, id: string) => addPreset(id))

  ipcMain.handle(IPC.sitesList, () => getSites())
  ipcMain.handle(IPC.sitesSetEnabled, (_e, key: string, enabled: boolean) =>
    setSiteEnabled(key, enabled)
  )
  ipcMain.handle(IPC.sitesSetAllEnabled, (_e, keys: string[], enabled: boolean) =>
    setSitesEnabled(keys, enabled)
  )
  ipcMain.handle(IPC.sitesTest, (_e, key: string) => testSite(key))

  ipcMain.handle(
    IPC.searchRun,
    async (_e, wd: string, options?: SearchOptions): Promise<SearchResponse> => {
      return searchAll(wd, options ?? {}, (result, done, total) => {
        // 邊搜邊推：介面可以先把已完成的站點鋪出來，不必等最慢的那個
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(IPC.searchProgress, { wd, done, total, result })
        }
      })
    }
  )
  ipcMain.handle(IPC.searchCancel, () => {
    cancelSearch()
  })

  ipcMain.handle(IPC.detailGet, (_e, siteKey: string, vodId: string) =>
    getVodDetail(siteKey, vodId)
  )

  ipcMain.handle(IPC.categoryList, () => listCategories())
  ipcMain.handle(IPC.categoryBrowse, (_e, bucket: string, sub: string, page: number) =>
    browseCategory(bucket, sub, page)
  )

  ipcMain.handle(IPC.liveLoad, (_e, force?: boolean) => loadLive(Boolean(force)))
  ipcMain.handle(IPC.liveResolve, (_e, url: string) => resolveRoomUrl(url))
  ipcMain.handle(IPC.liveHealth, () => getHealth())
  ipcMain.handle(IPC.liveProbe, (_e, urls: string[], options?: { timeout?: number; force?: boolean }) =>
    probeLines(Array.isArray(urls) ? urls : [], options ?? {})
  )
  ipcMain.handle(IPC.liveClearHealth, () => clearHealth())

  ipcMain.handle(IPC.libraryGet, () => getLibrary())
  ipcMain.handle(IPC.libraryToggleFavorite, (_e, input: Omit<FavoriteItem, 'addedAt'>) =>
    toggleFavorite(input)
  )
  ipcMain.handle(IPC.libraryRemoveFavorite, (_e, key: string) => removeFavorite(key))
  ipcMain.handle(IPC.libraryClearFavorites, () => clearFavorites())
  ipcMain.handle(IPC.libraryRecord, (_e, input: Omit<HistoryItem, 'updatedAt'>) =>
    recordHistory(input)
  )
  ipcMain.handle(IPC.libraryRemoveHistory, (_e, key: string) => removeHistoryGroup(key))
  ipcMain.handle(IPC.libraryClearHistory, () => clearHistory())

  ipcMain.handle(IPC.playerDetect, () => detectPlayers())
  ipcMain.handle(IPC.playerOpen, (_e, url: string, title: string) => openInPlayer(url, title))

  ipcMain.handle(IPC.parseList, () => listParses())
  ipcMain.handle(
    IPC.parseResolve,
    (_e, url: string, options: ResolveOptions) => resolvePlayUrl(url, options)
  )
  ipcMain.handle(IPC.parseTest, (_e, url: string, target?: string) => testParse(url, target))
  ipcMain.handle(
    IPC.parseAdd,
    (_e, input: { name?: string; type?: number; url: string; flags?: string[] }) => addParse(input)
  )
  ipcMain.handle(IPC.parseRemove, (_e, url: string) => removeParse(url))
  ipcMain.handle(IPC.parseResetStats, () => resetParseStats())

  ipcMain.handle(IPC.homeSections, (_e, force?: boolean) => listHomeSections(force === true))

  ipcMain.handle(IPC.aiSummary, (_e, input: AiSummaryInput) => summarizeEpisode(input))
  ipcMain.handle(IPC.aiSummaryVisual, (_e, input: AiSummaryInput, frames: AiFrame[]) =>
    summarizeEpisodeVisual(input, frames)
  )
}

void app.whenReady().then(async () => {
  app.setAppUserModelId('com.tvbox.desktop')

  // 必須在建視窗之前跑完：系統代理指向一個沒在監聽的埠時（代理軟體退出了、
  // Windows 的代理開關還留著），Chromium 的每個請求都會 ERR_PROXY_CONNECTION_FAILED，
  // 海報和影片全黑，而主程序的 Node fetch 不讀系統代理所以看起來一切正常。
  await ensureReachableProxy()

  // 房間號頻道（huya:// / douyin://）換出來的 m3u8 帶防盜鏈，
  // 而 hls.js 沒法自己設 Referer（forbidden header，會被靜默忽略），只能在會話層補。
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ['*://*/*'] },
    (details, callback) => {
      const extra = headersFor(details.url)
      if (extra) Object.assign(details.requestHeaders, extra)
      callback({ requestHeaders: details.requestHeaders })
    }
  )

  registerIpc()
  await hydrate()
  // 裝完即用：一個配置源都沒有時（全新安裝）自動裝好內建訂閱並同步一次，
  // 使用者開啟就能搜、能看直播，不必先自己去找訂閱地址。
  await ensureBundledSources()
  await createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  void flushStore()
})
