import { contextBridge, ipcRenderer } from 'electron'
import { IPC } from '@shared/ipc'
import type {
  AiFrame,
  AiSummaryInput,
  AiSummaryResult,
  AppInfo,
  AppSettings,
  CategoryBucket,
  CategoryPage,
  ConfigSource,
  SourcePresetInfo,
  FavoriteItem,
  FpsInferRequest,
  FpsInferResult,
  FpsModelStatus,
  FpsModelVariant,
  HistoryItem,
  HomeSection,
  LibrarySnapshot,
  LiveResult,
  LiveResolved,
  LiveHealth,
  LocalSubtitleFile,
  OcrModelStatus,
  OcrRecognizeRequest,
  OcrRecognizeResult,
  PlayerInfo,
  ParseInfo,
  ParseResult,
  ParseTestResult,
  SearchOptions,
  SearchProgress,
  SearchResponse,
  Site,
  SubZhMode,
  TestResult,
  VodDetail,
  YouTubeResolveResult,
  YtDlpStatus
} from '@shared/types'

const api = {
  info: (): Promise<AppInfo> => ipcRenderer.invoke(IPC.appInfo),
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke(IPC.openExternal, url),
  saveScreenshot: (dataUrl: string, prefix?: string): Promise<{ path: string; name: string }> =>
    ipcRenderer.invoke(IPC.saveScreenshot, dataUrl, prefix),
  openScreenshotsDir: (): Promise<void> => ipcRenderer.invoke(IPC.openScreenshotsDir),
  window: {
    getAlwaysOnTop: (): Promise<boolean> => ipcRenderer.invoke(IPC.windowGetAlwaysOnTop),
    setAlwaysOnTop: (enabled: boolean): Promise<boolean> =>
      ipcRenderer.invoke(IPC.windowSetAlwaysOnTop, enabled),
    minimize: (): Promise<void> => ipcRenderer.invoke(IPC.windowMinimize),
    setPreventSleep: (enabled: boolean): Promise<void> =>
      ipcRenderer.invoke(IPC.windowSetPreventSleep, enabled)
  },
  local: {
    pickVideo: (): Promise<{ name: string; path: string; url: string } | null> =>
      ipcRenderer.invoke(IPC.pickLocalVideo),
    listSiblings: (
      filePath: string
    ): Promise<Array<{ name: string; path: string; url: string }>> =>
      ipcRenderer.invoke(IPC.listLocalSiblings, filePath)
  },
  backup: {
    export: (): Promise<{ ok: boolean; path?: string }> => ipcRenderer.invoke(IPC.backupExport),
    import: (): Promise<{ ok: boolean; summary?: string; error?: string }> =>
      ipcRenderer.invoke(IPC.backupImport)
  },

  settings: {
    get: (): Promise<AppSettings> => ipcRenderer.invoke(IPC.settingsGet),
    set: (patch: Partial<AppSettings>): Promise<AppSettings> =>
      ipcRenderer.invoke(IPC.settingsSet, patch)
  },

  sources: {
    list: (): Promise<ConfigSource[]> => ipcRenderer.invoke(IPC.sourcesList),
    add: (input: { name?: string; url: string; kind?: 'url' | 'file' }): Promise<ConfigSource> =>
      ipcRenderer.invoke(IPC.sourcesAdd, input),
    update: (
      id: string,
      patch: Partial<Pick<ConfigSource, 'name' | 'url' | 'enabled'>>
    ): Promise<ConfigSource> => ipcRenderer.invoke(IPC.sourcesUpdate, id, patch),
    remove: (id: string): Promise<void> => ipcRenderer.invoke(IPC.sourcesRemove, id),
    sync: (id: string): Promise<ConfigSource> => ipcRenderer.invoke(IPC.sourcesSync, id),
    syncAll: (): Promise<ConfigSource[]> => ipcRenderer.invoke(IPC.sourcesSyncAll),
    pickFile: (): Promise<string | null> => ipcRenderer.invoke(IPC.sourcesPickFile),
    presets: (): Promise<SourcePresetInfo[]> => ipcRenderer.invoke(IPC.sourcesPresets),
    addPreset: (id: string): Promise<ConfigSource> => ipcRenderer.invoke(IPC.sourcesAddPreset, id)
  },

  sites: {
    list: (): Promise<Site[]> => ipcRenderer.invoke(IPC.sitesList),
    setEnabled: (key: string, enabled: boolean): Promise<void> =>
      ipcRenderer.invoke(IPC.sitesSetEnabled, key, enabled),
    setAllEnabled: (keys: string[], enabled: boolean): Promise<void> =>
      ipcRenderer.invoke(IPC.sitesSetAllEnabled, keys, enabled),
    setOrder: (keys: string[]): Promise<void> => ipcRenderer.invoke(IPC.sitesSetOrder, keys),
    test: (key: string): Promise<TestResult> => ipcRenderer.invoke(IPC.sitesTest, key)
  },

  search: {
    run: (wd: string, options?: SearchOptions): Promise<SearchResponse> =>
      ipcRenderer.invoke(IPC.searchRun, wd, options),
    cancel: (): Promise<void> => ipcRenderer.invoke(IPC.searchCancel),
    /** 訂閱進度事件，返回取消訂閱的函式 */
    onProgress: (cb: (progress: SearchProgress) => void): (() => void) => {
      const listener = (_e: unknown, progress: SearchProgress): void => cb(progress)
      ipcRenderer.on(IPC.searchProgress, listener)
      return () => {
        ipcRenderer.removeListener(IPC.searchProgress, listener)
      }
    }
  },

  detail: {
    get: (siteKey: string, vodId: string): Promise<VodDetail> =>
      ipcRenderer.invoke(IPC.detailGet, siteKey, vodId)
  },

  category: {
    list: (): Promise<CategoryBucket[]> => ipcRenderer.invoke(IPC.categoryList),
    browse: (bucket: string, sub = '', page = 1): Promise<CategoryPage> =>
      ipcRenderer.invoke(IPC.categoryBrowse, bucket, sub, page)
  },

  home: {
    /** 首頁內容位。force=true 時忽略 10 分鐘快取重新拉 */
    sections: (force = false): Promise<HomeSection[]> =>
      ipcRenderer.invoke(IPC.homeSections, force)
  },

  live: {
    load: (force = false): Promise<LiveResult> => ipcRenderer.invoke(IPC.liveLoad, force),
    resolve: (url: string): Promise<LiveResolved> => ipcRenderer.invoke(IPC.liveResolve, url),
    health: (): Promise<Record<string, LiveHealth>> => ipcRenderer.invoke(IPC.liveHealth),
    probe: (
      urls: string[],
      options?: { timeout?: number; force?: boolean }
    ): Promise<Record<string, LiveHealth>> => ipcRenderer.invoke(IPC.liveProbe, urls, options),
    clearHealth: (): Promise<Record<string, LiveHealth>> => ipcRenderer.invoke(IPC.liveClearHealth)
  },

  library: {
    get: (): Promise<LibrarySnapshot> => ipcRenderer.invoke(IPC.libraryGet),
    toggleFavorite: (input: Omit<FavoriteItem, 'addedAt'>): Promise<{ favorited: boolean }> =>
      ipcRenderer.invoke(IPC.libraryToggleFavorite, input),
    removeFavorite: (key: string): Promise<void> =>
      ipcRenderer.invoke(IPC.libraryRemoveFavorite, key),
    clearFavorites: (): Promise<void> => ipcRenderer.invoke(IPC.libraryClearFavorites),
    record: (input: Omit<HistoryItem, 'updatedAt'>): Promise<void> =>
      ipcRenderer.invoke(IPC.libraryRecord, input),
    /** key 是歸一化片名（HistoryGroup.key），會刪掉這部片在所有源上的記錄 */
    removeHistory: (key: string): Promise<void> => ipcRenderer.invoke(IPC.libraryRemoveHistory, key),
    clearHistory: (): Promise<void> => ipcRenderer.invoke(IPC.libraryClearHistory),
    checkUpdates: (force = false): Promise<LibrarySnapshot> =>
      ipcRenderer.invoke(IPC.libraryCheckUpdates, force)
  },

  player: {
    detect: (): Promise<PlayerInfo[]> => ipcRenderer.invoke(IPC.playerDetect),
    open: (url: string, title: string): Promise<{ player: string; args: string[] }> =>
      ipcRenderer.invoke(IPC.playerOpen, url, title)
  },

  parse: {
    list: (): Promise<ParseInfo[]> => ipcRenderer.invoke(IPC.parseList),
    /** 網頁型地址走解析換直連網址；直連網址會原樣返回（direct=true） */
    resolve: (
      url: string,
      options?: { flag?: string; prefer?: string; sniffVisible?: boolean }
    ): Promise<ParseResult> => ipcRenderer.invoke(IPC.parseResolve, url, options ?? {}),
    test: (url: string, target?: string): Promise<ParseTestResult> =>
      ipcRenderer.invoke(IPC.parseTest, url, target),
    add: (input: {
      name?: string
      type?: number
      url: string
      flags?: string[]
    }): Promise<ParseInfo[]> => ipcRenderer.invoke(IPC.parseAdd, input),
    remove: (url: string): Promise<ParseInfo[]> => ipcRenderer.invoke(IPC.parseRemove, url),
    resetStats: (): Promise<ParseInfo[]> => ipcRenderer.invoke(IPC.parseResetStats)
  },

  ai: {
    summarize: (input: AiSummaryInput): Promise<AiSummaryResult> =>
      ipcRenderer.invoke(IPC.aiSummary, input),
    /** frames 是渲染程序從 <video> 抽的幀，走 IPC 傳給主程序拼成多模態請求 */
    summarizeVisual: (input: AiSummaryInput, frames: AiFrame[]): Promise<AiSummaryResult> =>
      ipcRenderer.invoke(IPC.aiSummaryVisual, input, frames)
  },

  fps: {
    modelStatus: (): Promise<FpsModelStatus> => ipcRenderer.invoke(IPC.fpsModelStatus),
    downloadModel: (variant?: FpsModelVariant): Promise<FpsModelStatus> =>
      ipcRenderer.invoke(IPC.fpsModelDownload, variant),
    selectModel: (fileName: string): Promise<FpsModelStatus> =>
      ipcRenderer.invoke(IPC.fpsModelSelect, fileName),
    cancelDownload: (): Promise<FpsModelStatus> => ipcRenderer.invoke(IPC.fpsModelCancel),
    importModel: (): Promise<FpsModelStatus> => ipcRenderer.invoke(IPC.fpsModelImport),
    removeModel: (): Promise<FpsModelStatus> => ipcRenderer.invoke(IPC.fpsModelRemove),
    onModelProgress: (cb: (status: FpsModelStatus) => void): (() => void) => {
      const listener = (_e: unknown, status: FpsModelStatus): void => cb(status)
      ipcRenderer.on(IPC.fpsModelProgress, listener)
      return () => {
        ipcRenderer.removeListener(IPC.fpsModelProgress, listener)
      }
    },
    infer: (req: FpsInferRequest): Promise<FpsInferResult> => ipcRenderer.invoke(IPC.fpsInfer, req),
    shutdown: (): Promise<void> => ipcRenderer.invoke(IPC.fpsShutdown)
  },

  subtitle: {
    modelStatus: (): Promise<OcrModelStatus> => ipcRenderer.invoke(IPC.ocrModelStatus),
    downloadModel: (): Promise<OcrModelStatus> => ipcRenderer.invoke(IPC.ocrModelDownload),
    cancelDownload: (): Promise<OcrModelStatus> => ipcRenderer.invoke(IPC.ocrModelCancel),
    importModel: (): Promise<OcrModelStatus> => ipcRenderer.invoke(IPC.ocrModelImport),
    removeModel: (): Promise<OcrModelStatus> => ipcRenderer.invoke(IPC.ocrModelRemove),
    onModelProgress: (cb: (status: OcrModelStatus) => void): (() => void) => {
      const listener = (_e: unknown, status: OcrModelStatus): void => cb(status)
      ipcRenderer.on(IPC.ocrModelProgress, listener)
      return () => {
        ipcRenderer.removeListener(IPC.ocrModelProgress, listener)
      }
    },
    recognize: (req: OcrRecognizeRequest): Promise<OcrRecognizeResult> =>
      ipcRenderer.invoke(IPC.ocrRecognize, req),
    shutdown: (): Promise<void> => ipcRenderer.invoke(IPC.ocrShutdown),
    pickFile: (): Promise<LocalSubtitleFile | null> => ipcRenderer.invoke(IPC.subPickFile),
    convertText: (text: string, mode: SubZhMode): Promise<string> =>
      ipcRenderer.invoke(IPC.subConvertText, text, mode)
  },

  youtube: {
    ytDlpStatus: (): Promise<YtDlpStatus> => ipcRenderer.invoke(IPC.ytDlpStatus),
    downloadYtDlp: (): Promise<YtDlpStatus> => ipcRenderer.invoke(IPC.ytDlpDownload),
    cancelYtDlp: (): Promise<YtDlpStatus> => ipcRenderer.invoke(IPC.ytDlpCancel),
    onYtDlpProgress: (cb: (status: YtDlpStatus) => void): (() => void) => {
      const listener = (_e: unknown, status: YtDlpStatus): void => cb(status)
      ipcRenderer.on(IPC.ytDlpProgress, listener)
      return () => {
        ipcRenderer.removeListener(IPC.ytDlpProgress, listener)
      }
    },
    resolve: (url: string): Promise<YouTubeResolveResult> => ipcRenderer.invoke(IPC.ytResolve, url),
    fetchSubtitle: (url: string, convertToTw: boolean): Promise<string> =>
      ipcRenderer.invoke(IPC.ytFetchSubtitle, url, convertToTw)
  },

  stream: {
    proxyUrl: (url: string, referer?: string, mode?: 'hls' | 'range'): Promise<string> =>
      ipcRenderer.invoke(IPC.streamProxyUrl, url, referer, mode),
    warm: (url: string, referer?: string): Promise<void> =>
      ipcRenderer.invoke(IPC.streamWarm, url, referer)
  }
}

export type DesktopApi = typeof api

contextBridge.exposeInMainWorld('api', api)
