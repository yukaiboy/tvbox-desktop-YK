import { useEffect, useMemo } from 'react'
import { Link, NavLink } from 'react-router-dom'
import { SITE_TYPE_LABEL } from '@shared/siteLabels'
import { Poster } from '@/components/Poster'
import { VodCard } from '@/components/VodCard'
import { useApp } from '@/store/useApp'
import { relativeTime, watchPercent } from '@/utils/format'
import { Icon } from '@/components/icons'

export function Home(): JSX.Element {
  const sources = useApp((s) => s.sources)
  const sites = useApp((s) => s.sites)
  const history = useApp((s) => s.history)
  const removeHistory = useApp((s) => s.removeHistory)
  const home = useApp((s) => s.home)
  const homeLoading = useApp((s) => s.homeLoading)
  const homeLoaded = useApp((s) => s.homeLoaded)
  const loadHome = useApp((s) => s.loadHome)
  const syncAll = useApp((s) => s.syncAll)
  const syncing = useApp((s) => s.syncing)

  // 內容位要等站點列表就緒，所以不放進 init() 跟首屏一起等：
  // 先把統計和「繼續觀看」畫出來，內容位在後臺拉，回來了再補上。
  useEffect(() => {
    if (!homeLoaded && !homeLoading) void loadHome()
  }, [homeLoaded, homeLoading, loadHome])

  const stats = useMemo(() => {
    const usable = sites.filter((s) => s.enabled && !s.unsupported)
    const searchable = usable.filter((s) => s.searchable)
    const tested = sites.filter((s) => typeof s.health === 'number' && s.health >= 0)
    const avg = tested.length
      ? Math.round(tested.reduce((sum, s) => sum + (s.health ?? 0), 0) / tested.length)
      : 0
    return { usable: usable.length, searchable: searchable.length, avg, tested: tested.length }
  }, [sites])

  const lastSync = sources.reduce((max, s) => Math.max(max, s.lastSync), 0)
  const busy = Object.keys(syncing).length > 0

  return (
    <div className="page">
      <div className="hero">
        <h1 className="hero-title">
          TVBox Desktop - Y.K優化版 <span className="tag tag-accent" style={{ verticalAlign: 'middle', marginLeft: 8 }}>v1.1.0</span>
        </h1>
        <p className="hero-sub">
          極簡高效的 Windows 影視聚合用戶端 · 繁體中文（台灣用語）· 支援淺色／深色一鍵切換 · 配置訂閱 · 分類瀏覽 · 影視源優先排序 · 電視直播。
          <b> Y.K 優化版特色</b>：內建 <b>WebGL2 AI CNN 超解析度</b>（FSRCNNX / Anime4K / SMAA / RTX VSR 直通）、
          <b>DirectML AI 動態補幀</b>（RIFE 光流 ＋ 四段效能保護）、<b>即時 OCR 繁體字幕重繪與外掛字幕</b>、
          <b>內建瀏覽器串流嗅探</b>（整合 4kvm.net），以及追劇自動續播、片頭片尾跳過與 3 秒倒數自動連播。
        </p>
        <div className="hero-actions">
          <NavLink to="/settings" className="btn btn-primary">
            管理配置源
          </NavLink>
          <NavLink to="/sites" className="btn">
            管理影視源（{stats.usable}）
          </NavLink>
          <button type="button" className="btn" disabled={busy} onClick={() => void syncAll()}>
            {busy ? <span className="spin" /> : <Icon name="refresh" size={15} />} 同步全部配置
          </button>
          <button type="button" className="btn" disabled={homeLoading} onClick={() => void loadHome(true)}>
            {homeLoading ? <span className="spin" /> : <Icon name="refresh" size={15} />} 重新整理內容位
          </button>
        </div>
      </div>

      <div className="stat-grid">
        <div className="stat">
          <div className="stat-label">配置源</div>
          <div className="stat-value">
            {sources.length}
            <small>個 / 啟用 {sources.filter((s) => s.enabled).length}</small>
          </div>
        </div>
        <div className="stat">
          <div className="stat-label">影視源總數</div>
          <div className="stat-value">
            {sites.length}
            <small>個</small>
          </div>
        </div>
        <div className="stat">
          <div className="stat-label">可用影視源</div>
          <div className="stat-value">
            {stats.usable}
            <small>其中可搜尋 {stats.searchable}</small>
          </div>
        </div>
        <div className="stat">
          <div className="stat-label">平均響應</div>
          <div className="stat-value" style={{ color: stats.avg ? 'var(--success)' : undefined }}>
            {stats.avg || '—'}
            <small>{stats.avg ? 'ms' : `已測 ${stats.tested} 個`}</small>
          </div>
        </div>
      </div>

      {history.length ? (
        <div className="section">
          <div className="section-head">
            <div className="section-title">繼續觀看</div>
            <div className="section-more">
              <NavLink to="/library">全部記錄 →</NavLink>
            </div>
          </div>
          <div className="continue-row">
            {history.slice(0, 6).map((group) => {
              const item = group.items[0]
              const pct = watchPercent(item)
              const to = `/play/${encodeURIComponent(item.siteKey)}/${encodeURIComponent(item.vodId)}/${item.lineIndex}/${item.epIndex}`
              return (
                <div className="continue-card" key={group.key} style={{ position: 'relative' }}>
                  <Link
                    to={to}
                    style={{ display: 'flex', flex: 1, minWidth: 0, gap: 'inherit', color: 'inherit', textDecoration: 'none' }}
                  >
                    <div className="continue-poster">
                      <Poster src={item.pic ?? group.pic} name={group.name} />
                      <span className="continue-play">
                        <Icon name="play" size={16} />
                      </span>
                    </div>
                    <div className="continue-body">
                      <div className="continue-title truncate" title={group.name}>
                        {group.name}
                      </div>
                      <div className="continue-sub truncate">
                        {item.epName || `第 ${item.epIndex + 1} 集`} · {relativeTime(item.updatedAt)}
                        {group.items.length > 1 ? ` · ${group.items.length} 個源` : ''}
                      </div>
                      {pct !== null ? (
                        <div className="continue-bar" title={`已看 ${pct}%`}>
                          <span style={{ width: `${pct}%` }} />
                        </div>
                      ) : null}
                    </div>
                  </Link>
                  <button
                    type="button"
                    aria-label={`移除 ${group.name}`}
                    title="從繼續觀看移除"
                    onClick={(e) => {
                      e.stopPropagation()
                      void removeHistory(group.key)
                    }}
                    style={{
                      position: 'absolute',
                      top: 6,
                      right: 6,
                      width: 20,
                      height: 20,
                      borderRadius: 999,
                      border: 'none',
                      background: 'var(--bg-3)',
                      color: 'var(--text-3)',
                      fontSize: 13,
                      lineHeight: 1,
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center'
                    }}
                  >
                    ×
                  </button>
                </div>
              )
            })}
          </div>
        </div>
      ) : null}

      {home.length
        ? home.map((section) => (
            <div className="section" key={section.key}>
              <div className="section-head">
                <div className="section-title">
                  {section.title}
                  {section.origin === 'default' ? (
                    <span className="tag tag-outline" style={{ marginLeft: 8 }}>
                      自動
                    </span>
                  ) : null}
                </div>
                <div className="section-more">
                  {section.error ? (
                    <span className="text-3" title={section.error}>
                      {section.error}
                    </span>
                  ) : (
                    <>
                      <span className="text-3">{section.items.length} 條</span>
                      <NavLink to="/search" style={{ marginLeft: 8 }}>
                        去分類瀏覽 →
                      </NavLink>
                    </>
                  )}
                </div>
              </div>
              {section.items.length ? (
                <div className="home-row">
                  {section.items.map((vod) => (
                    <VodCard key={`${vod.siteKey}-${vod.vod_id}`} vod={vod} />
                  ))}
                </div>
              ) : null}
            </div>
          ))
        : null}

      {homeLoading && !home.length ? (
        <div className="section">
          <div className="section-head">
            <div className="section-title">正在讀取各站點的最近更新…</div>
            <div className="section-more">
              <span className="text-3">第一次會慢一點</span>
            </div>
          </div>
          <div className="home-row">
            {Array.from({ length: 6 }, (_, i) => (
              <div className="vod-card" key={i}>
                <span className="skeleton sk-poster" />
                <div className="vod-card-body">
                  <span className="skeleton sk-line" />
                  <span className="skeleton sk-line-short" />
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      <div className="section">
        <div className="section-head">
          <div className="section-title">配置源狀態</div>
          <div className="section-more">
            最近同步：{relativeTime(lastSync)}
            <NavLink to="/settings" style={{ marginLeft: 8 }}>
              管理 →
            </NavLink>
          </div>
        </div>
        <div className="panel">
          <div className="list">
            {sources.map((source) => (
              <div className="list-row" key={source.id}>
                <span className={`dot ${source.error ? 'bad' : source.lastSync ? 'ok' : ''}`} />
                <div className="list-row-main">
                  <div className="list-row-title">{source.name}</div>
                  <div className="list-row-sub">
                    {source.kind === 'url' ? source.url : `本地檔案 · ${source.url}`}
                  </div>
                </div>
                {source.error ? (
                  <span className="tag tag-danger" title={source.error}>
                    同步失敗
                  </span>
                ) : null}
                <span className="tag tag-outline">{source.siteCount} 站</span>
                <span className="tag tag-outline">{source.liveCount} 直播</span>
                <span className="tag tag-outline">{source.parseCount} 解析</span>
                <span className="fs-12 text-3 nowrap">{relativeTime(source.lastSync)}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="section">
        <div className="section-head">
          <div className="section-title">影視源概覽（按型別）</div>
          <div className="section-more">
            <NavLink to="/sites">全部影視源 →</NavLink>
          </div>
        </div>
        <div className="stat-grid">
          {([3, 1, 4, 0, 2] as const).map((type) => {
            const group = sites.filter((s) => s.type === type)
            if (!group.length) return null
            return (
              <div className="stat" key={type}>
                <div className="stat-label">{SITE_TYPE_LABEL[type]}</div>
                <div className="stat-value">
                  {group.length}
                  <small>啟用 {group.filter((s) => s.enabled).length}</small>
                </div>
              </div>
            )
          })}
        </div>
      </div>

      <div className="section">
        <div className="section-head">
          <div className="section-title">開發里程碑</div>
          <div className="section-more">詳見專案根目錄「功能框架.txt」</div>
        </div>
        <div className="milestones">
          <div className="milestone done">
            <div className="milestone-head">
              <span className="milestone-code">M1</span>
              <span className="tag tag-success">已完成</span>
            </div>
            <div className="milestone-title">專案骨架 + 純白 UI + 配置源管理</div>
            <div className="milestone-desc">
              Electron/React/TS 工程、設計變數體系、配置源增刪同步、影視源列表與連通性測試。
            </div>
          </div>
          <div className="milestone done">
            <div className="milestone-head">
              <span className="milestone-code">M2</span>
              <span className="tag tag-success">已完成</span>
            </div>
            <div className="milestone-title">聚合搜尋 + 詳情選集 + 播放器</div>
            <div className="milestone-desc">
              多站點並行搜尋與同名合併、線路與劇集解析、ArtPlayer + hls.js 播放、
              自動挑可播放線路、一鍵轉外部播放器。
            </div>
          </div>
          <div className="milestone done">
            <div className="milestone-head">
              <span className="milestone-code">M3</span>
              <span className="tag tag-success">已完成</span>
            </div>
            <div className="milestone-title">直播 + 收藏 / 歷史</div>
            <div className="milestone-desc">
              m3u 與 txt 分組直播源解析、頻道分組與多線路、收藏夾、觀看歷史與首頁繼續觀看。
            </div>
          </div>
          <div className="milestone done">
            <div className="milestone-head">
              <span className="milestone-code">M4</span>
              <span className="tag tag-success">已完成</span>
            </div>
            <div className="milestone-title">解析介面 + 首頁內容位 + 外部播放器</div>
            <div className="milestone-desc">
              網頁型地址自動換出真實播放地址（先自己讀播放頁，讀不出來才按排行問解析介面）；
              首頁內容位（讀配置 home.sections，沒配就每個源一條「最近更新」）；
              設定頁一鍵檢測本機播放器（掃常見路徑 + 問系統預設開啟方式）。
            </div>
          </div>
          <div className="milestone doing">
            <div className="milestone-head">
              <span className="milestone-code">M5</span>
              <span className="tag tag-accent">下一步</span>
            </div>
            <div className="milestone-title">打包釋出</div>
            <div className="milestone-desc">
              electron-builder 產出 NSIS 安裝包與免安裝 zip。
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
