/** IPC 通道名常數，主程序與渲染程序共用，避免字串寫錯 */
export const IPC = {
  appInfo: 'app:info',
  openExternal: 'app:open-external',
  saveScreenshot: 'app:save-screenshot',
  openScreenshotsDir: 'app:open-screenshots-dir',
  windowSetAlwaysOnTop: 'window:set-always-on-top',
  windowGetAlwaysOnTop: 'window:get-always-on-top',
  windowMinimize: 'window:minimize',
  windowSetPreventSleep: 'window:set-prevent-sleep',
  pickLocalVideo: 'local:pick-video',
  listLocalSiblings: 'local:list-siblings',
  backupExport: 'backup:export',
  backupImport: 'backup:import',

  settingsGet: 'settings:get',
  settingsSet: 'settings:set',

  sourcesList: 'sources:list',
  sourcesAdd: 'sources:add',
  sourcesUpdate: 'sources:update',
  sourcesRemove: 'sources:remove',
  sourcesSync: 'sources:sync',
  sourcesSyncAll: 'sources:sync-all',
  sourcesPickFile: 'sources:pick-file',
  sourcesPresets: 'sources:presets',
  sourcesAddPreset: 'sources:add-preset',

  sitesList: 'sites:list',
  sitesSetEnabled: 'sites:set-enabled',
  sitesSetAllEnabled: 'sites:set-all-enabled',
  sitesSetOrder: 'sites:set-order',
  sitesTest: 'sites:test',

  searchRun: 'search:run',
  searchCancel: 'search:cancel',
  /** 主程序 → 渲染程序：每完成一個站點推一次 */
  searchProgress: 'search:progress',

  detailGet: 'detail:get',

  categoryList: 'category:list',
  categoryBrowse: 'category:browse',

  liveLoad: 'live:load',
  liveResolve: 'live:resolve',
  /** 讀線路體檢快取 */
  liveHealth: 'live:health',
  /** 體檢一批線路（點開頻道時懶體檢 / 切分組時預熱） */
  liveProbe: 'live:probe',
  liveClearHealth: 'live:clear-health',

  libraryGet: 'library:get',
  libraryToggleFavorite: 'library:toggle-favorite',
  libraryRemoveFavorite: 'library:remove-favorite',
  libraryClearFavorites: 'library:clear-favorites',
  libraryRecord: 'library:record',
  libraryRemoveHistory: 'library:remove-history-group',
  libraryClearHistory: 'library:clear-history',
  libraryCheckUpdates: 'library:check-updates',

  playerDetect: 'player:detect',
  playerOpen: 'player:open',

  parseList: 'parse:list',
  parseResolve: 'parse:resolve',
  parseTest: 'parse:test',
  parseAdd: 'parse:add',
  parseRemove: 'parse:remove',
  parseResetStats: 'parse:reset-stats',

  /** 首頁內容位。force=true 時忽略快取重新拉一遍 */
  homeSections: 'home:sections',

  aiSummary: 'ai:summary',
  /** 帶上從播放器裡抽出來的畫面，讓模型真的看一遍 */
  aiSummaryVisual: 'ai:summary-visual',

  /** 動態補 FPS：RIFE ONNX 模型管理與原生 DirectML 推論 */
  fpsModelStatus: 'fps:model-status',
  fpsModelDownload: 'fps:model-download',
  fpsModelSelect: 'fps:model-select',
  fpsModelCancel: 'fps:model-cancel',
  fpsModelImport: 'fps:model-import',
  fpsModelRemove: 'fps:model-remove',
  fpsModelProgress: 'fps:model-progress',
  fpsInfer: 'fps:infer',
  fpsShutdown: 'fps:shutdown',

  /** 字幕系統：OCR 模型管理、即時辨識與外掛字幕載入／簡轉繁 */
  ocrModelStatus: 'ocr:model-status',
  ocrModelDownload: 'ocr:model-download',
  ocrModelCancel: 'ocr:model-cancel',
  ocrModelImport: 'ocr:model-import',
  ocrModelRemove: 'ocr:model-remove',
  ocrModelProgress: 'ocr:model-progress',
  ocrRecognize: 'ocr:recognize',
  ocrShutdown: 'ocr:shutdown',
  subPickFile: 'sub:pick-file',
  subConvertText: 'sub:convert-text',

  /** YouTube 旗艦畫質專區：yt-dlp 管理、高畫質串流與官方字幕解析 */
  ytDlpStatus: 'youtube:ytdlp-status',
  ytDlpDownload: 'youtube:ytdlp-download',
  ytDlpCancel: 'youtube:ytdlp-cancel',
  ytDlpProgress: 'youtube:ytdlp-progress',
  ytResolve: 'youtube:resolve',
  ytFetchSubtitle: 'youtube:fetch-subtitle',

  /** 本機高速併發串流預取代理（HLS 4 併發分片＋MP4/YouTube Range 分塊預取） */
  streamProxyUrl: 'stream:proxy-url',
  streamWarm: 'stream:warm'
} as const

export type IpcChannel = (typeof IPC)[keyof typeof IPC]
