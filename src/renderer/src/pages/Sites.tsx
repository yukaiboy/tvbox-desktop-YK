import { useMemo, useState } from 'react'
import type { Site, SiteType } from '@shared/types'
import { SITE_TYPE_LABEL, SITE_TYPE_TAG } from '@shared/siteLabels'
import { Switch } from '@/components/Switch'
import { EmptyState } from '@/components/EmptyState'
import { Icon } from '@/components/icons'
import { useApp } from '@/store/useApp'

const TYPE_ORDER: SiteType[] = [3, 4, 1, 0, 2]

export function Sites(): JSX.Element {
  const sites = useApp((s) => s.sites)
  const setSiteEnabled = useApp((s) => s.setSiteEnabled)
  const setSitesEnabled = useApp((s) => s.setSitesEnabled)
  const setSitesOrder = useApp((s) => s.setSitesOrder)
  const refreshSites = useApp((s) => s.refreshSites)
  const notify = useApp((s) => s.notify)

  const [kw, setKw] = useState('')
  const [typeFilter, setTypeFilter] = useState<'all' | SiteType>('all')
  const [sourceFilter, setSourceFilter] = useState<string>('all')
  const [onlyEnabled, setOnlyEnabled] = useState(false)
  const [testing, setTesting] = useState<Record<string, boolean>>({})
  const [health, setHealth] = useState<Record<string, { ok: boolean; text: string }>>({})
  const [dragKey, setDragKey] = useState<string | null>(null)
  const [overKey, setOverKey] = useState<string | null>(null)

  const sourceNames = useMemo(
    () => Array.from(new Set(sites.map((s) => s.sourceName))).sort(),
    [sites]
  )

  const typeCounts = useMemo(() => {
    const map = new Map<SiteType, number>()
    for (const s of sites) map.set(s.type, (map.get(s.type) ?? 0) + 1)
    return map
  }, [sites])

  const filtered = useMemo(() => {
    const k = kw.trim().toLowerCase()
    return sites.filter((s) => {
      if (typeFilter !== 'all' && s.type !== typeFilter) return false
      if (sourceFilter !== 'all' && s.sourceName !== sourceFilter) return false
      if (onlyEnabled && !s.enabled) return false
      if (!k) return true
      return (
        s.name.toLowerCase().includes(k) ||
        s.key.toLowerCase().includes(k) ||
        s.api.toLowerCase().includes(k)
      )
    })
  }, [sites, kw, typeFilter, sourceFilter, onlyEnabled])

  async function test(site: Site): Promise<void> {
    setTesting((t) => ({ ...t, [site.key]: true }))
    try {
      const result = await window.api.sites.test(site.key)
      setHealth((h) => ({
        ...h,
        [site.key]: { ok: result.ok, text: result.ok ? `${result.ms}ms · ${result.message}` : result.message }
      }))
      if (!result.ok) notify(`${site.name}：${result.message}`, 'warn')
    } finally {
      setTesting((t) => {
        const next = { ...t }
        delete next[site.key]
        return next
      })
    }
  }

  async function testAllVisible(): Promise<void> {
    const targets = filtered.filter((s) => !s.unsupported && s.enabled)
    for (const site of targets) await test(site)
    notify(`已測試 ${targets.length} 個站點`, 'success')
  }

  const enabledKeys = filtered.filter((s) => s.enabled).map((s) => s.key)
  const canDrag = !kw.trim() && typeFilter === 'all' && sourceFilter === 'all' && !onlyEnabled

  async function moveSite(key: string, target: 'top' | 'up' | 'down'): Promise<void> {
    const keys = sites.map((s) => s.key)
    const idx = keys.indexOf(key)
    if (idx < 0) return
    if (target === 'top') {
      if (idx === 0) return
      keys.splice(idx, 1)
      keys.unshift(key)
    } else if (target === 'up') {
      if (idx === 0) return
      ;[keys[idx - 1], keys[idx]] = [keys[idx], keys[idx - 1]]
    } else {
      if (idx >= keys.length - 1) return
      ;[keys[idx + 1], keys[idx]] = [keys[idx], keys[idx + 1]]
    }
    await setSitesOrder(keys)
  }

  async function reorderByDrop(fromKey: string, toKey: string): Promise<void> {
    if (!fromKey || !toKey || fromKey === toKey) return
    const keys = sites.map((s) => s.key)
    const fromIdx = keys.indexOf(fromKey)
    const toIdx = keys.indexOf(toKey)
    if (fromIdx < 0 || toIdx < 0) return
    keys.splice(fromIdx, 1)
    keys.splice(toIdx, 0, fromKey)
    await setSitesOrder(keys)
  }

  if (!sites.length) {
    return (
      <div className="page">
        <div className="page-head">
          <div>
            <div className="page-title">影視源</div>
            <div className="page-sub">配置源中解析出的全部站點</div>
          </div>
        </div>
        <EmptyState
          icon={<Icon name="layers" size={26} />}
          title="還沒有任何影視源"
          desc="影視源來自你新增的 JSON 配置。到「設定」裡新增一個訂閱地址或本地設定檔，這裡就會列出全部站點。"
        />
      </div>
    )
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="page-title">影視源</div>
          <div className="page-sub">
            共 {sites.length} 個站點 · 啟用 {sites.filter((s) => s.enabled).length} 個 ·
            當前列表 {filtered.length} 個 · 越靠前優先權越高（可拖曳或點按鈕調整）
          </div>
        </div>
        <div className="page-actions">
          <button type="button" className="btn btn-sm" onClick={() => void refreshSites()}>
            <Icon name="refresh" size={14} /> 重新整理列表
          </button>
          <button type="button" className="btn btn-sm" onClick={() => void testAllVisible()}>
            <Icon name="check" size={14} /> 測試當前列表
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void setSitesEnabled(enabledKeys, false)}
            disabled={!enabledKeys.length}
          >
            全部禁用
          </button>
        </div>
      </div>

      <div className="filter-bar">
        <div className="search-box" style={{ width: 260 }}>
          <span className="search-icon">
            <Icon name="search" size={15} />
          </span>
          <input value={kw} placeholder="搜尋站點名稱 / key / 介面" onChange={(e) => setKw(e.target.value)} />
        </div>

        <div className="chips">
          <button
            type="button"
            className={`chip${typeFilter === 'all' ? ' active' : ''}`}
            onClick={() => setTypeFilter('all')}
          >
            全部型別 <span className="chip-count">{sites.length}</span>
          </button>
          {TYPE_ORDER.filter((t) => typeCounts.has(t)).map((t) => (
            <button
              key={t}
              type="button"
              className={`chip${typeFilter === t ? ' active' : ''}`}
              onClick={() => setTypeFilter(t)}
            >
              {SITE_TYPE_LABEL[t]} <span className="chip-count">{typeCounts.get(t)}</span>
            </button>
          ))}
        </div>

        <div className="grow" />

        {sourceNames.length > 1 ? (
          <select
            className="input"
            style={{ width: 170 }}
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value)}
          >
            <option value="all">全部配置源</option>
            {sourceNames.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        ) : null}

        <button
          type="button"
          className={`chip${onlyEnabled ? ' active' : ''}`}
          onClick={() => setOnlyEnabled((v) => !v)}
        >
          只看已啟用
        </button>
      </div>

      <div className="panel">
        <div className="list">
          {filtered.map((site) => {
            const h = health[site.key]
            const globalIndex = sites.findIndex((s) => s.key === site.key)
            const isDragging = dragKey === site.key
            const isOver = overKey === site.key && dragKey !== site.key
            return (
              <div
                className="list-row"
                key={site.key}
                draggable={canDrag}
                onDragStart={(e) => {
                  if (!canDrag) return
                  setDragKey(site.key)
                  e.dataTransfer.effectAllowed = 'move'
                }}
                onDragOver={(e) => {
                  if (!canDrag || !dragKey) return
                  e.preventDefault()
                  if (overKey !== site.key) setOverKey(site.key)
                }}
                onDrop={(e) => {
                  if (!canDrag || !dragKey) return
                  e.preventDefault()
                  const from = dragKey
                  setDragKey(null)
                  setOverKey(null)
                  void reorderByDrop(from, site.key)
                }}
                onDragEnd={() => {
                  setDragKey(null)
                  setOverKey(null)
                }}
                style={{
                  cursor: canDrag ? 'grab' : undefined,
                  opacity: isDragging ? 0.45 : undefined,
                  boxShadow: isOver ? 'inset 0 2px 0 var(--accent)' : undefined
                }}
              >
                <span
                  className="tag tag-outline"
                  title="優先順序（數字越小越優先）"
                  style={{ minWidth: 32, textAlign: 'center', fontVariantNumeric: 'tabular-nums' }}
                >
                  #{globalIndex + 1}
                </span>

                <Switch
                  checked={site.enabled}
                  disabled={Boolean(site.unsupported)}
                  onChange={(v) => void setSiteEnabled(site.key, v)}
                  title={site.unsupported ?? '啟用 / 停用該站點'}
                />

                <div className="list-row-main">
                  <div className="list-row-title site-name">
                    <span className="truncate">{site.name}</span>
                    <span className={`tag ${SITE_TYPE_TAG[site.type]}`}>{SITE_TYPE_LABEL[site.type]}</span>
                    {site.searchable ? <span className="tag tag-outline">可搜尋</span> : null}
                    {!site.searchable && !site.unsupported ? (
                      <span className="tag tag-outline">僅瀏覽</span>
                    ) : null}
                  </div>
                  <div className="list-row-sub">
                    <span className="site-key">{site.key}</span>
                    <span style={{ margin: '0 8px' }}>·</span>
                    {site.unsupported ? (
                      <span style={{ color: 'var(--warn)' }}>{site.unsupported}</span>
                    ) : (
                      <span className="mono">{site.api || '未配置介面'}</span>
                    )}
                  </div>
                </div>

                {h ? (
                  <span className="health" title={h.text}>
                    <span className={`dot ${h.ok ? 'ok' : 'bad'}`} />
                    {h.text.length > 26 ? `${h.text.slice(0, 26)}…` : h.text}
                  </span>
                ) : typeof site.health === 'number' ? (
                  <span className="health">
                    <span className={`dot ${site.health >= 0 ? 'ok' : 'bad'}`} />
                    {site.health >= 0 ? `${site.health}ms` : '失敗'}
                  </span>
                ) : (
                  <span className="health">未測試</span>
                )}

                <div className="list-row-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={globalIndex <= 0}
                    title="移到最優先（置頂）"
                    onClick={() => void moveSite(site.key, 'top')}
                  >
                    置頂
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={globalIndex <= 0}
                    title="提高優先順序"
                    onClick={() => void moveSite(site.key, 'up')}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={globalIndex >= sites.length - 1}
                    title="降低優先順序"
                    onClick={() => void moveSite(site.key, 'down')}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={Boolean(testing[site.key]) || Boolean(site.unsupported)}
                    onClick={() => void test(site)}
                  >
                    {testing[site.key] ? <span className="spin" /> : null} 測試
                  </button>
                </div>
              </div>
            )
          })}

          {!filtered.length ? (
            <EmptyState icon={<Icon name="search" size={26} />} title="沒有匹配的站點" desc="換個關鍵詞或清空篩選條件試試。" />
          ) : null}
        </div>
      </div>
    </div>
  )
}
