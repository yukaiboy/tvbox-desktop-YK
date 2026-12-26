import { app, BrowserWindow, dialog, ipcMain, powerSaveBlocker, session, shell } from 'electron'
import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { IPC } from '@shared/ipc'
import type {
  AiFrame,
  AiSummaryInput,
  AppInfo,
  FavoriteItem,
  FpsInferRequest,
  FpsModelVariant,
  HistoryItem,
  OcrRecognizeRequest,
  SearchOptions,
  SearchResponse,
  SubZhMode
} from '@shared/types'
import { getVodDetail } from './services/detail'
import { summarizeEpisode, summarizeEpisodeVisual } from './services/ai'
import {
  cancelFpsModelDownload,
  downloadFpsModel,
  getFpsModelStatus,
  importFpsModel,
  inferFpsFrame,
  removeFpsModel,
  selectFpsModel,
  shutdownFpsWorker
} from './services/fpsEngine'
import {
  cancelOcrDownload,
  convertSubtitleText,
  downloadOcrModels,
  getOcrModelStatus,
  importOcrModels,
  pickLocalSubtitleFile,
  recognizeOcrFrame,
  removeOcrModels,
  shutdownOcrEngine
} from './services/ocrEngine'
import { browseCategory, clearCategoryCache, listCategories } from './services/category'
import { clearHomeCache, listHomeSections } from './services/home'
import { clearLiveCache, loadLive } from './services/live'
import { clearHealth, getHealth, probeLines } from './services/liveHealth'
import { headersFor, resolveRoomUrl } from './services/streamResolve'
import {
  checkFavoritesUpdates,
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
import { getSites, setSiteEnabled, setSitesEnabled, setSitesOrder, testSite } from './services/sites'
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
import { cancelActiveSniff } from './services/sniffer'
import { exportBackup, importBackup } from './services/backup'
import { flushStore } from './services/store'
import {
  cancelYtDlpDownload,
  downloadYtDlp,
  fetchYouTubeSubtitleVtt,
  getYtDlpStatus,
  resolveYouTubeUrl
} from './services/youtube'
import { shutdownStreamProxy, toProxiedStreamUrl, warmStreamUrl } from './services/streamProxy'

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

// 單一實例鎖：防止重複雙擊捷徑開啟多個視窗互搶 data/ 設定檔
const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  })
}

// 強制使用獨立高階 GPU（NVIDIA RTX）與 D3D11 ANGLE，確保 Chromium DirectComposition 硬體覆蓋層與 RTX VSR 路徑可用
app.commandLine.appendSwitch('force_high_performance_gpu')
app.commandLine.appendSwitch('use-angle', 'd3d11')

let mainWindow: BrowserWindow | null = null
let sleepBlockerId: number | null = null

function setPreventDisplaySleep(enabled: boolean): void {
  if (enabled) {
    if (sleepBlockerId === null || !powerSaveBlocker.isStarted(sleepBlockerId)) {
      sleepBlockerId = powerSaveBlocker.start('prevent-display-sleep')
    }
  } else if (sleepBlockerId !== null) {
    if (powerSaveBlocker.isStarted(sleepBlockerId)) {
      powerSaveBlocker.stop(sleepBlockerId)
    }
    sleepBlockerId = null
  }
}

async function createWindow(): Promise<void> {
  const settings = await getSettings()
  const saved = settings.window
  mainWindow = new BrowserWindow({
    width: saved.width || DEFAULT_SETTINGS.window.width,
    height: saved.height || DEFAULT_SETTINGS.window.height,
    minWidth: 1100,
    minHeight: 700,
    show: false,
    // 依使用者主題偏好預設視窗底色，避免啟動瞬間反色閃爍
    backgroundColor: settings.theme === 'dark' ? '#0f1117' : '#ffffff',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      // 必須關掉：渲染程序的頁面源是 file://，而海報圖與 m3u8 分片大多來自
      // 第三方 http(s) 站點，hls.js 用 XHR 拉分片時會被同源策略攔下。
      webSecurity: false,
      // 供 YouTube 內建瀏覽頁使用獨立持久化 <webview partition="persist:youtube">
      webviewTag: true
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow?.maximize()
    mainWindow?.show()
  })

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

  ipcMain.handle(
    IPC.saveScreenshot,
    async (_e, dataUrl: string, prefix = 'TVBox'): Promise<{ path: string; name: string }> => {
      const m = /^data:image\/png;base64,(.+)$/i.exec(dataUrl || '')
      if (!m) throw new Error('無效的 PNG 截圖資料')
      const dir = join(app.getPath('userData'), 'screenshots')
      mkdirSync(dir, { recursive: true })
      const d = new Date()
      const pad = (n: number): string => String(n).padStart(2, '0')
      const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
      const safePrefix = prefix.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 32) || 'TVBox'
      const name = `${safePrefix}-${stamp}.png`
      const fullPath = join(dir, name)
      writeFileSync(fullPath, Buffer.from(m[1], 'base64'))
      return { path: fullPath, name }
    }
  )

  ipcMain.handle(IPC.openScreenshotsDir, async () => {
    const dir = join(app.getPath('userData'), 'screenshots')
    mkdirSync(dir, { recursive: true })
    await shell.openPath(dir)
  })

  ipcMain.handle(IPC.windowGetAlwaysOnTop, () => Boolean(mainWindow?.isAlwaysOnTop()))
  ipcMain.handle(IPC.windowSetAlwaysOnTop, (_e, enabled: boolean) => {
    if (!mainWindow) return false
    mainWindow.setAlwaysOnTop(Boolean(enabled))
    return mainWindow.isAlwaysOnTop()
  })
  ipcMain.handle(IPC.windowMinimize, () => {
    mainWindow?.minimize()
  })
  ipcMain.handle(IPC.windowSetPreventSleep, (_e, enabled: boolean) => {
    setPreventDisplaySleep(Boolean(enabled))
  })

  const LOCAL_VIDEO_RE = /\.(mp4|mkv|webm|mov|m4v|flv|ts|m3u8)$/i
  ipcMain.handle(
    IPC.listLocalSiblings,
    (_e, filePath: string): Array<{ name: string; path: string; url: string }> => {
      try {
        if (!filePath) return []
        const dir = dirname(filePath)
        const entries = readdirSync(dir, { withFileTypes: true })
          .filter((d) => d.isFile() && LOCAL_VIDEO_RE.test(d.name))
          .map((d) => d.name)
          .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
        return entries.map((name) => {
          const full = join(dir, name)
          return { name, path: full, url: pathToFileURL(full).toString() }
        })
      } catch {
        return []
      }
    }
  )

  ipcMain.handle(
    IPC.pickLocalVideo,
    async (): Promise<{ name: string; path: string; url: string } | null> => {
      if (!mainWindow) return null
      const res = await dialog.showOpenDialog(mainWindow, {
        title: '選擇本機影片檔',
        filters: [
          {
            name: '影片檔案',
            extensions: ['mp4', 'mkv', 'webm', 'mov', 'm4v', 'flv', 'ts', 'm3u8']
          }
        ],
        properties: ['openFile']
      })
      if (res.canceled || !res.filePaths[0]) return null
      const filePath = res.filePaths[0]
      return {
        name: basename(filePath),
        path: filePath,
        url: pathToFileURL(filePath).toString()
      }
    }
  )

  ipcMain.handle(IPC.backupExport, () => exportBackup(mainWindow))
  ipcMain.handle(IPC.backupImport, () => importBackup(mainWindow))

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
  ipcMain.handle(IPC.sitesSetOrder, async (_e, keys: string[]) => {
    await setSitesOrder(Array.isArray(keys) ? keys : [])
    clearHomeCache()
    clearCategoryCache()
  })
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
  ipcMain.handle(IPC.libraryCheckUpdates, (_e, force?: boolean) =>
    checkFavoritesUpdates(getVodDetail, Boolean(force))
  )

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

  ipcMain.handle(IPC.fpsModelStatus, () => getFpsModelStatus())
  ipcMain.handle(IPC.fpsModelDownload, (_e, variant?: FpsModelVariant) => downloadFpsModel(variant))
  ipcMain.handle(IPC.fpsModelSelect, (_e, fileName: string) => selectFpsModel(fileName))
  ipcMain.handle(IPC.fpsModelCancel, () => cancelFpsModelDownload())
  ipcMain.handle(IPC.fpsModelImport, () => importFpsModel(mainWindow))
  ipcMain.handle(IPC.fpsModelRemove, () => removeFpsModel())
  ipcMain.handle(IPC.fpsInfer, (_e, req: FpsInferRequest) => inferFpsFrame(req))
  ipcMain.handle(IPC.fpsShutdown, () => shutdownFpsWorker())

  ipcMain.handle(IPC.ocrModelStatus, () => getOcrModelStatus())
  ipcMain.handle(IPC.ocrModelDownload, () => downloadOcrModels())
  ipcMain.handle(IPC.ocrModelCancel, () => cancelOcrDownload())
  ipcMain.handle(IPC.ocrModelImport, () => importOcrModels(mainWindow))
  ipcMain.handle(IPC.ocrModelRemove, () => removeOcrModels())
  ipcMain.handle(IPC.ocrRecognize, (_e, req: OcrRecognizeRequest) => recognizeOcrFrame(req))
  ipcMain.handle(IPC.ocrShutdown, () => shutdownOcrEngine())
  ipcMain.handle(IPC.subPickFile, () => pickLocalSubtitleFile(mainWindow))
  ipcMain.handle(IPC.subConvertText, (_e, text: string, mode: SubZhMode) =>
    convertSubtitleText(text, mode)
  )

  ipcMain.handle(IPC.ytDlpStatus, () => getYtDlpStatus())
  ipcMain.handle(IPC.ytDlpDownload, () => downloadYtDlp())
  ipcMain.handle(IPC.ytDlpCancel, () => cancelYtDlpDownload())
  ipcMain.handle(IPC.ytResolve, (_e, url: string) => resolveYouTubeUrl(url))
  ipcMain.handle(IPC.ytFetchSubtitle, (_e, url: string, convertToTw: boolean) =>
    fetchYouTubeSubtitleVtt(url, convertToTw)
  )

  ipcMain.handle(
    IPC.streamProxyUrl,
    (_e, url: string, referer?: string, mode?: 'hls' | 'range') =>
      toProxiedStreamUrl(url, referer, mode)
  )
  ipcMain.handle(IPC.streamWarm, (_e, url: string, referer?: string) =>
    warmStreamUrl(url, referer)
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

  // 為第三方媒體／圖片補上 CORS 標頭，讓 WebGL2 畫質增強在沒有 CORS 標頭的串流上也能讀取像素。
  // 僅在伺服器未回傳 Access-Control-Allow-Origin（且未要求憑證）時補上 *，避免破壞既有的 CORS 策略。
  session.defaultSession.webRequest.onHeadersReceived(
    { urls: ['*://*/*'] },
    (details, callback) => {
      const responseHeaders = details.responseHeaders ? { ...details.responseHeaders } : {}
      const hasAcao = Object.keys(responseHeaders).some(
        (k) => k.toLowerCase() === 'access-control-allow-origin'
      )
      const hasAcac = Object.keys(responseHeaders).some(
        (k) => k.toLowerCase() === 'access-control-allow-credentials' &&
          (responseHeaders[k]?.[0] ?? '').toLowerCase() === 'true'
      )
      if (!hasAcao && !hasAcac) {
        responseHeaders['Access-Control-Allow-Origin'] = ['*']
      }
      callback({ responseHeaders })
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
  setPreventDisplaySleep(false)
  cancelActiveSniff()
  shutdownStreamProxy()
  void shutdownFpsWorker()
  void shutdownOcrEngine()
  void flushStore()
})
