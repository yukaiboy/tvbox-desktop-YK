/** IPC 通道名常數，主程序與渲染程序共用，避免字串寫錯 */
export const IPC = {
  appInfo: 'app:info',
  openExternal: 'app:open-external',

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
  aiSummaryVisual: 'ai:summary-visual'
} as const

export type IpcChannel = (typeof IPC)[keyof typeof IPC]
