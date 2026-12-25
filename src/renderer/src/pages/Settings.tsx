import { useCallback, useEffect, useState } from 'react'
import { NavLink } from 'react-router-dom'
import type {
  AppSettings,
  ConfigSource,
  FpsModelStatus,
  OcrModelStatus,
  ParseInfo,
  ParseTestResult,
  PlayerInfo
} from '@shared/types'
import { useApp } from '@/store/useApp'
import { Switch } from '@/components/Switch'
import { Icon } from '@/components/icons'
import { relativeTime } from '@/utils/format'

export function Settings(): JSX.Element {
  const sources = useApp((s) => s.sources)
  const settings = useApp((s) => s.settings)
  const info = useApp((s) => s.info)
  const syncing = useApp((s) => s.syncing)
  const syncSource = useApp((s) => s.syncSource)
  const refreshAll = useApp((s) => s.refreshAll)
  const updateSettings = useApp((s) => s.updateSettings)
  const notify = useApp((s) => s.notify)
  const presets = useApp((s) => s.presets)
  const addPreset = useApp((s) => s.addPreset)

  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [adding, setAdding] = useState(false)
  const [addingPreset, setAddingPreset] = useState('')
  const [editing, setEditing] = useState<{ id: string; name: string; url: string } | null>(null)

  async function add(): Promise<void> {
    const value = url.trim()
    if (!value) {
      notify('請先填寫訂閱地址或選擇本地檔案', 'warn')
      return
    }
    setAdding(true)
    try {
      const created = await window.api.sources.add({
        name: name.trim() || undefined,
        url: value,
        kind: /^https?:\/\//i.test(value) ? 'url' : 'file'
      })
      setName('')
      setUrl('')
      await refreshAll()
      notify(`已新增「${created.name}」，正在拉取配置…`, 'success')
      await syncSource(created.id)
    } catch (err) {
      notify((err as Error).message, 'danger')
    } finally {
      setAdding(false)
    }
  }

  async function pick(): Promise<void> {
    const picked = await window.api.sources.pickFile()
    if (!picked) return
    setUrl(picked)
    if (!name.trim()) setName(guessName(picked))
  }

  async function remove(source: ConfigSource): Promise<void> {
    if (!window.confirm(`確定要刪除配置源「${source.name}」嗎？該操作不影響磁碟上的原始檔案。`)) return
    await window.api.sources.remove(source.id)
    await refreshAll()
    notify(`已刪除「${source.name}」`, 'success')
  }

  async function saveEdit(): Promise<void> {
    if (!editing) return
    try {
      await window.api.sources.update(editing.id, { name: editing.name, url: editing.url })
      setEditing(null)
      await refreshAll()
      notify('已儲存修改', 'success')
    } catch (err) {
      notify((err as Error).message, 'danger')
    }
  }

  async function toggle(source: ConfigSource, enabled: boolean): Promise<void> {
    await window.api.sources.update(source.id, { enabled })
    await refreshAll()
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="page-title">設定</div>
          <div className="page-sub">配置源、播放與介面偏好</div>
        </div>
      </div>

      <div className="settings-grid">
        <section className="section">
          <div className="section-head">
            <div className="section-title">配置源</div>
            <div className="section-more">
              支援 TVBox 標準 JSON 與本專案的 tvbox-desktop/1 簡潔格式
            </div>
          </div>

          <div className="panel">
            <div className="form-row">
              <div className="field" style={{ flex: '0 0 180px' }}>
                <label>名稱（可選）</label>
                <input
                  className="input"
                  value={name}
                  placeholder="留空則用配置裡的 name"
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <div className="field grow">
                <label>訂閱地址 / 本地檔案路徑</label>
                <input
                  className="input"
                  value={url}
                  placeholder="https://example.com/tvbox.json 或 D:\config\api.json"
                  onChange={(e) => setUrl(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void add()
                  }}
                />
              </div>
              <button type="button" className="btn" onClick={() => void pick()}>
                選擇檔案…
              </button>
              <button type="button" className="btn btn-primary" disabled={adding} onClick={() => void add()}>
                {adding ? <span className="spin" /> : '+'} 新增
              </button>
            </div>
          </div>

          {presets.length ? (
            <div className="panel" style={{ marginTop: 12 }}>
              <div className="panel-body-pad">
                <div className="field-hint" style={{ marginBottom: 8 }}>
                  內建推薦訂閱（預設不啟用，點「新增」才會寫進你的配置源）
                </div>
                {presets.map((preset) => (
                  <div className="preset-row" key={preset.id}>
                    <div className="grow">
                      <div className="list-row-title">{preset.name}</div>
                      <div className="list-row-sub">{preset.desc}</div>
                    </div>
                    <span className="tag tag-outline">
                      {preset.siteCount} 個站點
                      {preset.liveCount ? ` · ${preset.liveCount} 個直播源` : ''}
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={addingPreset === preset.id}
                      onClick={async () => {
                        setAddingPreset(preset.id)
                        await addPreset(preset.id)
                        setAddingPreset('')
                      }}
                    >
                      {addingPreset === preset.id ? <span className="spin" /> : <Icon name="plus" size={13} />}
                      新增
                    </button>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          <div className="panel" style={{ marginTop: 12 }}>
            <div className="list">
              {sources.map((source) => (
                <div className="list-row" key={source.id}>
                  <Switch
                    checked={source.enabled}
                    onChange={(v) => void toggle(source, v)}
                    title="啟用 / 停用該配置源"
                  />
                  {editing?.id === source.id ? (
                    <>
                      <div className="field grow">
                        <input
                          className="input"
                          value={editing.name}
                          placeholder="名稱"
                          onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                        />
                      </div>
                      <div className="field grow" style={{ flex: 2 }}>
                        <input
                          className="input"
                          value={editing.url}
                          onChange={(e) => setEditing({ ...editing, url: e.target.value })}
                        />
                      </div>
                      <button type="button" className="btn btn-sm btn-primary" onClick={() => void saveEdit()}>
                        儲存
                      </button>
                      <button type="button" className="btn btn-sm" onClick={() => setEditing(null)}>
                        取消
                      </button>
                    </>
                  ) : (
                    <>
                      <div className="list-row-main">
                        <div className="list-row-title">
                          <span className="truncate">{source.name}</span>
                          <span className="tag tag-outline">{source.kind === 'url' ? '訂閱' : '本地'}</span>
                          {source.error ? <span className="tag tag-danger">異常</span> : null}
                        </div>
                        <div className="list-row-sub truncate" title={source.url}>
                          {source.url}
                        </div>
                      </div>
                      <span className="fs-12 text-3 nowrap">
                        站點 {source.siteCount} · 直播 {source.liveCount} · 解析 {source.parseCount}
                      </span>
                      <span className="fs-12 text-3 nowrap">{relativeTime(source.lastSync)}</span>
                      <div className="list-row-actions">
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={Boolean(syncing[source.id])}
                          onClick={() => void syncSource(source.id)}
                        >
                          {syncing[source.id] ? <span className="spin" /> : <Icon name="refresh" size={13} />} 同步
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => setEditing({ id: source.id, name: source.name, url: source.url })}
                        >
                          編輯
                        </button>
                        <button type="button" className="btn btn-sm btn-danger" onClick={() => void remove(source)}>
                          刪除
                        </button>
                      </div>
                    </>
                  )}
                </div>
              ))}

              {!sources.length ? (
                <div className="empty" style={{ padding: 24 }}>
                  <div className="empty-desc">還沒有配置源，用上面的表單新增一個吧。</div>
                </div>
              ) : null}
            </div>
          </div>

          {sources.some((s) => s.error) ? (
            <div className="banner banner-warn" style={{ marginTop: 12 }}>
              <b>同步失敗詳情：</b>
              {sources
                .filter((s) => s.error)
                .map((s) => `${s.name}：${s.error}`)
                .join('　|　')}
            </div>
          ) : null}
        </section>

        <ParseSettingsSection />
        {settings ? <GeneralSettings settings={settings} onPatch={updateSettings} /> : null}
        {settings ? <AiSettingsSection settings={settings} onPatch={updateSettings} /> : null}
        <AiModelsSection />
        <BackupSection />

        <section className="section">
          <div className="section-head">
            <div className="section-title">配置格式</div>
            <div className="section-more">完整規範見專案根目錄「功能框架.txt」第 5 章</div>
          </div>
          <div className="panel">
            <div className="code-block">{JSON_SAMPLE}</div>
            <div className="fs-12 text-3" style={{ marginTop: 10, lineHeight: 1.8 }}>
              <div>
                · <b>A 方言</b>：與安卓版 TVBox 相同的 <span className="mono">sites / lives / parses</span> 結構，
                可直接匯入現成訂閱。
              </div>
              <div>
                · <b>B 方言</b>：加上 <span className="mono">"format": "tvbox-desktop/1"</span>，
                站點可以只寫 <span className="mono">"type": "cms"</span> 或 <span className="mono">"html"</span>，
                其餘欄位自動歸一化。
              </div>
              <div>
                · 桌面端無法執行 Java jar / dex 形式的 spider，
                <span className="mono">type=0</span> 的站點會被標記「需 Spider」並跳過。
              </div>
            </div>
          </div>
        </section>

        <section className="section">
          <div className="section-head">
            <div className="section-title">關於</div>
            <div className="section-more">
              <NavLink to="/sites">檢視影視源 →</NavLink>
            </div>
          </div>
          <div className="panel">
            <div className="kv">
              <div className="kv-key">版本</div>
              <div className="kv-value mono">v{info?.version ?? '—'}</div>
            </div>
            <div className="kv">
              <div className="kv-key">執行環境</div>
              <div className="kv-value mono">
                Electron {info?.electron ?? '—'} · Chromium {info?.chrome ?? '—'} · Node {info?.node ?? '—'}
              </div>
            </div>
            <div className="kv">
              <div className="kv-key">資料目錄</div>
              <div className="kv-value mono truncate" title={info?.userData}>
                {info?.userData ?? '—'}
              </div>
            </div>
            <div className="kv">
              <div className="kv-key">開源元件</div>
              <div className="kv-value">
                Electron · React · ArtPlayer · hls.js · cheerio
              </div>
            </div>
          </div>
          <div className="banner banner-info" style={{ marginTop: 12 }}>
            本軟體是純粹的空殼播放器，不內建、不提供、不分發任何影視內容。請自行新增合法的配置源。
          </div>
        </section>
      </div>
    </div>
  )
}

const JSON_SAMPLE = `{
  "format": "tvbox-desktop/1",
  "name": "我的配置",
  "sites": [
    { "key": "demo", "name": "範例站", "type": "cms",
      "api": "https://demo.example.com/api.php/provide/vod" },
    { "key": "html", "name": "網頁站", "type": "html",
      "api": "https://demo.example.com/search?wd={wd}",
      "rules": { "list": ".result li", "name": "a", "link": "a" } }
  ],
  "lives": [ { "name": "預設直播", "type": 0, "url": "https://example.com/live.txt" } ],
  "parses": [ { "name": "解析線路", "type": 1, "url": "https://example.com/jx?url=" } ]
}`

interface GeneralProps {
  settings: AppSettings
  onPatch: (patch: Partial<AppSettings>) => Promise<void>
}

/** 一條解析介面的戰績，寫成人話 */
function statText(stat: ParseInfo['stat']): string {
  const total = stat.ok + stat.fail
  if (!total) return '還沒測過'
  const parts = [`成功 ${stat.ok}`, `失敗 ${stat.fail}`]
  if (stat.lastOk) parts.push(`最近 ${stat.lastMs}ms`)
  return parts.join(' · ')
}

/**
 * 解析介面管理。
 *
 * 這一塊在介面上要講清楚一件事：**大部分網頁地址根本不需要解析介面**。
 * 採集站的分享頁十有八九是個 DPlayer 殼，地址明文寫在腳本裡，應用自己讀一遍就有了。
 * 解析介面是「讀不出來時」的兜底，所以文案的順序也是這麼寫的。
 */
function ParseSettingsSection(): JSX.Element {
  const notify = useApp((s) => s.notify)
  const sources = useApp((s) => s.sources)
  const [list, setList] = useState<ParseInfo[]>([])
  const [busy, setBusy] = useState('')
  const [results, setResults] = useState<Record<string, ParseTestResult>>({})
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [flags, setFlags] = useState('')
  const [adding, setAdding] = useState(false)

  const reload = useCallback(async (): Promise<void> => {
    setList(await window.api.parse.list())
  }, [])

  // sources 作為依賴：同步完配置源以後，配置裡帶的解析介面應該立刻出現在這裡
  useEffect(() => {
    void reload()
  }, [reload, sources])

  const test = async (item: ParseInfo): Promise<void> => {
    setBusy(item.url)
    try {
      const r = await window.api.parse.test(item.url)
      setResults((prev) => ({ ...prev, [item.url]: r }))
      await reload()
    } catch (err) {
      notify((err as Error).message, 'danger')
    } finally {
      setBusy('')
    }
  }

  const testAll = async (): Promise<void> => {
    for (const item of list) await test(item)
    notify('全部測完了，排行已經按結果更新', 'success')
  }

  const add = async (): Promise<void> => {
    if (!url.trim()) return
    setAdding(true)
    try {
      setList(await window.api.parse.add({ name, url, flags: flags.split(/[\s,|]+/).filter(Boolean) }))
      setName('')
      setUrl('')
      setFlags('')
      notify('解析介面已新增', 'success')
    } catch (err) {
      notify((err as Error).message, 'danger')
    } finally {
      setAdding(false)
    }
  }

  const remove = async (item: ParseInfo): Promise<void> => {
    if (!window.confirm(`刪除解析介面「${item.name}」？`)) return
    setList(await window.api.parse.remove(item.url))
    notify('已刪除', 'success')
  }

  const custom = list.filter((p) => p.origin === 'custom').length

  return (
    <section className="section">
      <div className="section-head">
        <div className="section-title">解析介面</div>
        <div className="section-more">
          {list.length ? `${list.length} 條（配置裡 ${list.length - custom} · 手動 ${custom}）` : '一條都沒有'}
        </div>
      </div>
      <div className="panel panel-body-pad">
        <div className="fs-12 text-3" style={{ lineHeight: 1.8, marginBottom: 12 }}>
          有些採集站給的線路不是直連網址，而是一個分享頁地址。播放時應用會
          <b>先自己去讀一遍那個頁面</b>（很多分享頁就是個播放器殼，地址明文寫在裡面），
          讀不出來才按下面的排行依次問解析介面。失敗的介面會排到後面，越用越準。
        </div>

        {list.length ? (
          <div className="list">
            {list.map((item) => {
              const r = results[item.url]
              return (
                <div className="list-row" key={item.url}>
                  <div className="list-row-main">
                    <div className="list-row-title">
                      {item.name}
                      <span className={`tag ${item.origin === 'custom' ? 'tag-accent' : 'tag-outline'}`}>
                        {item.origin === 'custom' ? '手動新增' : '配置裡帶的'}
                      </span>
                      {item.type === 0 ? <span className="tag tag-warn">type=0 需瀏覽器嗅探</span> : null}
                    </div>
                    <div className="list-row-sub mono truncate">{item.url}</div>
                    <div className="list-row-sub">
                      {item.flags.length ? `只解析 ${item.flags.join(' / ')}` : '通配所有線路'}
                      {' · '}
                      {statText(item.stat)}
                    </div>
                    {r ? (
                      <div className={`list-row-sub ${r.ok ? '' : 'text-3'}`}>
                        {r.ok ? (
                          <span className="mono truncate">✓ {r.ms}ms 換到 {r.url}</span>
                        ) : (
                          <span>✗ {r.error}</span>
                        )}
                      </div>
                    ) : null}
                  </div>
                  <div className="list-row-actions">
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy === item.url}
                      onClick={() => void test(item)}
                    >
                      {busy === item.url ? <span className="spin" /> : <Icon name="check" size={13} />}
                      測一下
                    </button>
                    {item.origin === 'custom' ? (
                      <button type="button" className="btn btn-sm btn-danger" onClick={() => void remove(item)}>
                        <Icon name="trash" size={13} />
                      </button>
                    ) : null}
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          <div className="fs-13 text-3">
            還沒解析介面。你的 TVBox 訂閱裡如果有 <span className="mono">parses</span> 欄位，
            同步後會自動出現在這裡；也可以手動加一條。
          </div>
        )}

        <div className="divider" />

        <div className="form-row">
          <div className="field" style={{ flex: '0 0 150px' }}>
            <label>名稱</label>
            <input
              className="input"
              placeholder="例如 某解析"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="field" style={{ flex: '1 1 260px' }}>
            <label>介面地址</label>
            <input
              className="input mono"
              placeholder="https://…/?url="
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
          </div>
          <div className="field" style={{ flex: '0 0 150px' }}>
            <label>只解析哪些線路</label>
            <input
              className="input mono"
              placeholder="留空 = 全部"
              value={flags}
              onChange={(e) => setFlags(e.target.value)}
            />
          </div>
          <button type="button" className="btn btn-primary" disabled={adding || !url.trim()} onClick={() => void add()}>
            <Icon name="plus" size={14} />
            新增
          </button>
        </div>

        {list.length ? (
          <div className="hstack" style={{ marginTop: 10 }}>
            <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => void testAll()}>
              <Icon name="check" size={13} />
              逐個測一遍
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={async () => {
                setResults({})
                setList(await window.api.parse.resetStats())
                notify('排行已清空', 'success')
              }}
            >
              清空排行
            </button>
          </div>
        ) : null}
      </div>
    </section>
  )
}

function GeneralSettings({ settings, onPatch }: GeneralProps): JSX.Element {
  const [draft, setDraft] = useState<AppSettings>(settings)
  useEffect(() => setDraft(settings), [settings])

  const dirty = JSON.stringify(draft) !== JSON.stringify(settings)

  // 點「檢測本機播放器」之前不主動掃，因為這個動作要摸一遍磁碟上的常見安裝路徑
  const [players, setPlayers] = useState<PlayerInfo[] | null>(null)
  const [detecting, setDetecting] = useState(false)
  const detect = async (): Promise<void> => {
    setDetecting(true)
    try {
      setPlayers(await window.api.player.detect())
    } finally {
      setDetecting(false)
    }
  }

  return (
    <section className="section">
      <div className="section-head">
        <div className="section-title">通用</div>
        <div className="section-more">{dirty ? '有未儲存的修改' : '已儲存'}</div>
      </div>
      <div className="panel">
        <div className="form-row">
          <div className="field">
            <label>聚合搜尋並行數</label>
            <input
              className="input"
              type="number"
              min={1}
              max={32}
              value={draft.concurrency}
              onChange={(e) => setDraft({ ...draft, concurrency: clampInt(e.target.value, 1, 32, 8) })}
            />
            <div className="field-hint">同時請求的站點數量，過大可能被部分站點限流（1–32）</div>
          </div>
          <div className="field">
            <label>請求超時（秒）</label>
            <input
              className="input"
              type="number"
              min={3}
              max={120}
              value={draft.timeout}
              onChange={(e) => setDraft({ ...draft, timeout: clampInt(e.target.value, 3, 120, 20) })}
            />
            <div className="field-hint">單個站點搜尋與詳情請求的最長等待時間</div>
          </div>
          <div className="field">
            <label>外觀主題</label>
            <select
              className="input"
              value={draft.theme}
              onChange={(e) => setDraft({ ...draft, theme: e.target.value as AppSettings['theme'] })}
            >
              <option value="light">淺色主題（純白極簡）</option>
              <option value="dark">深色主題（暗室護眼）</option>
            </select>
          </div>
          <div className="field">
            <label>介面密度</label>
            <select
              className="input"
              value={draft.density}
              onChange={(e) => setDraft({ ...draft, density: e.target.value as AppSettings['density'] })}
            >
              <option value="compact">緊湊（推薦，資訊更多）</option>
              <option value="comfortable">寬鬆</option>
            </select>
          </div>
          <div className="field" style={{ flex: '0 0 140px' }}>
            <label>強調色</label>
            <div className="hstack">
              <input
                className="input"
                type="color"
                style={{ width: 48, padding: 2 }}
                value={draft.accent}
                onChange={(e) => setDraft({ ...draft, accent: e.target.value })}
              />
              <span className="mono fs-12">{draft.accent}</span>
            </div>
          </div>
          <div className="field" style={{ flex: '1 1 260px' }}>
            <label>搜尋結果過濾解說</label>
            <div className="hstack" style={{ paddingTop: 6, gap: 10 }}>
              <Switch
                checked={draft.filterCommentary}
                onChange={(next) => setDraft({ ...draft, filterCommentary: next })}
              />
              <span className="fs-13 text-2">
                {draft.filterCommentary ? '隱藏解說 / 速看 / 混剪' : '全部顯示'}
              </span>
            </div>
            <div className="field-hint">採集站常把「XX解說」「一口氣看完」和正片放一起，預設擋掉</div>
          </div>
        </div>

        <div className="field" style={{ marginTop: 8 }}>
          <label>User-Agent</label>
          <input
            className="input"
            value={draft.userAgent}
            onChange={(e) => setDraft({ ...draft, userAgent: e.target.value })}
          />
          <div className="field-hint">部分站點會校驗 UA，異常時可以先恢復預設</div>
        </div>

        <div className="divider" />

        <div className="field">
          <label>外部播放器命令</label>
          <input
            className="input"
            placeholder="留空則自動探測 PotPlayer / mpv / VLC"
            value={draft.externalPlayer.command}
            onChange={(e) =>
              setDraft({ ...draft, externalPlayer: { ...draft.externalPlayer, command: e.target.value } })
            }
          />
          <div className="field-hint">
            引數模板用 <span className="mono">{'{url}'}</span> 代表播放地址，多個引數用空格分隔，例如{' '}
            <span className="mono">--fullscreen {'{url}'}</span>
          </div>
        </div>

        <div className="field">
          <label>本機播放器</label>
          <div className="hstack">
            <button type="button" className="btn btn-sm" disabled={detecting} onClick={() => void detect()}>
              {detecting ? <span className="spin" /> : <Icon name="search" size={14} />} 檢測本機播放器
            </button>
            {players ? (
              players.length ? (
                <span className="fs-12 text-3">找到 {players.length} 個</span>
              ) : (
                <span className="fs-12 text-3">
                  一個都沒找到（掃過 PotPlayer / mpv / VLC / MPC-HC / MPC-BE / KMPlayer / SMPlayer
                  的常見安裝路徑，也問過 .mkv / .mp4 的預設開啟方式），裝在別處的話請直接填上面的路徑
                </span>
              )
            ) : (
              <span className="fs-12 text-3">留空時按 PotPlayer → mpv → VLC 的順序自動找</span>
            )}
          </div>
        </div>
        {players?.length ? (
          <div className="list">
            {players.map((p) => (
              <div className="list-row" key={p.path}>
                <div className="list-row-main">
                  <div className="list-row-title">
                    {p.name}
                    {p.source === 'registry' ? (
                      <span className="tag tag-outline">系統預設開啟方式</span>
                    ) : null}
                  </div>
                  <div className="list-row-sub mono truncate" title={p.path}>
                    {p.path}
                  </div>
                </div>
                {draft.externalPlayer.command === p.path ? (
                  <span className="tag tag-success">已選</span>
                ) : (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() =>
                      setDraft({
                        ...draft,
                        externalPlayer: { ...draft.externalPlayer, command: p.path }
                      })
                    }
                  >
                    用這個
                  </button>
                )}
              </div>
            ))}
          </div>
        ) : null}

        <div className="field" style={{ maxWidth: 420 }}>
          <label>引數模板</label>
          <input
            className="input mono"
            value={(draft.externalPlayer.args ?? []).join(' ')}
            onChange={(e) =>
              setDraft({
                ...draft,
                externalPlayer: { ...draft.externalPlayer, args: e.target.value.split(/\s+/).filter(Boolean) }
              })
            }
          />
        </div>

        <div className="hstack" style={{ marginTop: 14 }}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!dirty}
            onClick={() => void onPatch(draft)}
          >
            儲存設定
          </button>
          <button type="button" className="btn" disabled={!dirty} onClick={() => setDraft(settings)}>
            放棄修改
          </button>
        </div>
      </div>
    </section>
  )
}

function AiSettingsSection({ settings, onPatch }: GeneralProps): JSX.Element {
  const [draft, setDraft] = useState<AppSettings>(settings)
  const [showKey, setShowKey] = useState(false)
  useEffect(() => setDraft(settings), [settings])

  const dirty = JSON.stringify(draft.ai) !== JSON.stringify(settings.ai)
  const hasKey = (settings.ai?.apiKey ?? '').trim().length > 0

  const patchAi = (part: Partial<AppSettings['ai']>): void => {
    setDraft({ ...draft, ai: { ...draft.ai, ...part } })
  }

  return (
    <section className="section">
      <div className="section-head">
        <div className="section-title">AI 總結</div>
        <div className="section-more">
          {dirty ? '有未儲存的修改' : hasKey ? '已配置' : '還沒配置 API Key'}
        </div>
      </div>
      <div className="panel panel-body-pad">
        <div className="field">
          <label>DeepSeek API Key</label>
          <div className="hstack">
            <input
              className="input mono grow"
              type={showKey ? 'text' : 'password'}
              placeholder="sk-..."
              autoComplete="off"
              spellCheck={false}
              value={draft.ai.apiKey}
              onChange={(e) => patchAi({ apiKey: e.target.value })}
            />
            <button type="button" className="btn btn-sm" onClick={() => setShowKey((v) => !v)}>
              {showKey ? '隱藏' : '顯示'}
            </button>
          </div>
          <div className="field-hint">
            在 <span className="mono">platform.deepseek.com</span> 的「API keys」裡建立。只儲存在本機{' '}
            <span className="mono">data/settings.json</span>，不會上傳到任何地方。
          </div>
        </div>

        <div className="field" style={{ maxWidth: 260 }}>
          <label>模型</label>
          <input
            className="input mono"
            list="ai-models"
            value={draft.ai.model}
            onChange={(e) => patchAi({ model: e.target.value })}
          />
          <datalist id="ai-models">
            <option value="deepseek-flash" />
            <option value="deepseek-v4-pro" />
          </datalist>
          <div className="field-hint">deepseek-flash 最便宜也夠用；deepseek-v4-pro 更準但貴幾倍</div>
        </div>

        <div className="field">
          <label>介面地址</label>
          <input
            className="input mono"
            placeholder="留空 = https://api.deepseek.com"
            value={draft.ai.baseUrl}
            onChange={(e) => patchAi({ baseUrl: e.target.value })}
          />
          <div className="field-hint">換成任何 OpenAI 相容的服務都可以，會自動拼 /chat/completions</div>
        </div>

        <div className="banner banner-info">
          點播放頁的「AI 總結本集」時，會把片名、集名、型別、年份、演員和站點簡介發給 DeepSeek，
          用來生成這一集的劇情。不會傳送播放地址，也不會在後臺自動呼叫。
        </div>

        <div className="hstack" style={{ marginTop: 14 }}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!dirty}
            onClick={() => void onPatch({ ai: draft.ai })}
          >
            儲存設定
          </button>
          <button type="button" className="btn" disabled={!dirty} onClick={() => setDraft(settings)}>
            放棄修改
          </button>
        </div>
      </div>
    </section>
  )
}

function clampInt(value: string, min: number, max: number, fallback: number): number {
  const n = Number.parseInt(value, 10)
  if (Number.isNaN(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

function AiModelsSection(): JSX.Element {
  const notify = useApp((s) => s.notify)
  const [fpsSt, setFpsSt] = useState<FpsModelStatus | null>(null)
  const [ocrSt, setOcrSt] = useState<OcrModelStatus | null>(null)

  useEffect(() => {
    void window.api.fps.modelStatus().then(setFpsSt)
    void window.api.subtitle.modelStatus().then(setOcrSt)
    const offFps = window.api.fps.onModelProgress(setFpsSt)
    const offOcr = window.api.subtitle.onModelProgress(setOcrSt)
    return () => {
      offFps()
      offOcr()
    }
  }, [])

  return (
    <section className="section">
      <div className="section-head">
        <div className="section-title">本機 AI 模型管理（DirectML / ONNX）</div>
        <div className="section-more">閒置 2 分鐘自動釋放顯存</div>
      </div>
      <div className="panel">
        <div className="list">
          <div className="list-row">
            <div className="list-row-main">
              <div className="list-row-title">
                RIFE 動態補幀模型
                <span className={`tag ${fpsSt?.ready ? 'tag-success' : 'tag-outline'}`}>
                  {fpsSt?.downloading
                    ? `下載中 ${fpsSt.progress}%`
                    : fpsSt?.ready
                      ? '已就緒'
                      : '未下載'}
                </span>
              </div>
              <div className="list-row-sub mono">
                {fpsSt?.modelPath || '尚未下載（約 20 MB，首次啟用 AI 補幀時按需下載）'}
              </div>
            </div>
            <div className="list-row-actions">
              {fpsSt?.ready ? (
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  onClick={async () => {
                    const next = await window.api.fps.removeModel()
                    setFpsSt(next)
                    notify('已刪除 RIFE 補幀模型', 'info')
                  }}
                >
                  刪除
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={Boolean(fpsSt?.downloading)}
                  onClick={() => void window.api.fps.downloadModel().then(setFpsSt)}
                >
                  {fpsSt?.downloading ? `下載中 ${fpsSt.progress}%` : '下載模型'}
                </button>
              )}
            </div>
          </div>

          <div className="list-row">
            <div className="list-row-main">
              <div className="list-row-title">
                PaddleOCR v4 繁體字幕辨識模型
                <span className={`tag ${ocrSt?.ready ? 'tag-success' : 'tag-outline'}`}>
                  {ocrSt?.downloading
                    ? `下載中 ${ocrSt.progress}%`
                    : ocrSt?.ready
                      ? '已就緒'
                      : '未下載'}
                </span>
              </div>
              <div className="list-row-sub mono">
                {ocrSt?.modelDir || '尚未下載（約 15 MB，未下載前自動以 Windows 原生 OCR 備援）'}
              </div>
            </div>
            <div className="list-row-actions">
              {ocrSt?.ready ? (
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  onClick={async () => {
                    const next = await window.api.subtitle.removeModel()
                    setOcrSt(next)
                    notify('已刪除 PaddleOCR 模型', 'info')
                  }}
                >
                  刪除
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={Boolean(ocrSt?.downloading)}
                  onClick={() => void window.api.subtitle.downloadModel().then(setOcrSt)}
                >
                  {ocrSt?.downloading ? `下載中 ${ocrSt.progress}%` : '下載模型'}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}

function BackupSection(): JSX.Element {
  const notify = useApp((s) => s.notify)
  const refreshAll = useApp((s) => s.refreshAll)
  const loadLibrary = useApp((s) => s.loadLibrary)
  const [busy, setBusy] = useState<'export' | 'import' | ''>('')

  async function doExport(): Promise<void> {
    setBusy('export')
    try {
      const res = await window.api.backup.export()
      if (res.ok) notify(`備份已匯出：${res.path}`, 'success')
    } catch (err) {
      notify(`匯出失敗：${(err as Error).message}`, 'danger')
    } finally {
      setBusy('')
    }
  }

  async function doImport(): Promise<void> {
    setBusy('import')
    try {
      const res = await window.api.backup.import()
      if (!res.ok) {
        if (res.error) notify(res.error, 'danger')
        return
      }
      await refreshAll()
      await loadLibrary()
      notify(`合併還原成功（${res.summary ?? '已完成'}）`, 'success')
    } catch (err) {
      notify(`還原失敗：${(err as Error).message}`, 'danger')
    } finally {
      setBusy('')
    }
  }

  return (
    <section className="section">
      <div className="section-head">
        <div className="section-title">資料備份與還原</div>
        <div className="section-more">匯入採合併還原，不覆蓋遺失既有收藏與歷史</div>
      </div>
      <div className="panel">
        <div className="panel-body">
          <div className="fs-12 text-3" style={{ marginBottom: 12, lineHeight: 1.7 }}>
            將通用設定、配置源清單、影視源啟停與優先順序、收藏與觀看歷史打包成單一 JSON 檔，方便換機或重灌時一鍵帶走。
          </div>
          <div className="hstack">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={Boolean(busy)}
              onClick={() => void doExport()}
            >
              {busy === 'export' ? <span className="spin" /> : <Icon name="download" size={13} />}
              匯出備份檔 (.json)
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={Boolean(busy)}
              onClick={() => void doImport()}
            >
              {busy === 'import' ? <span className="spin" /> : <Icon name="folder" size={13} />}
              匯入並合併還原
            </button>
          </div>
        </div>
      </div>
    </section>
  )
}

/** 從檔案路徑猜一個名字，省得使用者手打 */
function guessName(filePath: string): string {
  const base = filePath.split(/[\\/]/).pop() ?? '配置'
  return base.replace(/\.(json|txt)$/i, '')
}
