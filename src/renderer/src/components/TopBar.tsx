import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useLocation, useNavigate } from 'react-router-dom'
import { useApp } from '@/store/useApp'
import { Icon } from './icons'

const SEARCH_HIST_KEY = 'tvbox:search-history-v1'
const MAX_HIST = 12

function loadSearchHistory(): string[] {
  try {
    const raw = localStorage.getItem(SEARCH_HIST_KEY)
    const parsed = raw ? (JSON.parse(raw) as unknown) : []
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, MAX_HIST) : []
  } catch {
    return []
  }
}

function saveSearchHistory(list: string[]): void {
  try {
    localStorage.setItem(SEARCH_HIST_KEY, JSON.stringify(list.slice(0, MAX_HIST)))
  } catch {
    /* 忽略 */
  }
}

export function TopBar(): JSX.Element {
  const navigate = useNavigate()
  const location = useLocation()
  const info = useApp((s) => s.info)
  const settings = useApp((s) => s.settings)
  const updateSettings = useApp((s) => s.updateSettings)
  const syncAll = useApp((s) => s.syncAll)
  const syncing = useApp((s) => s.syncing)

  const [keyword, setKeyword] = useState('')
  const [history, setHistory] = useState<string[]>(() => loadSearchHistory())
  const [dropOpen, setDropOpen] = useState(false)
  const [pinned, setPinned] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)
  const boxRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const busy = Object.keys(syncing).length > 0
  const isDark = settings?.theme === 'dark'

  useEffect(() => {
    void window.api.window.getAlwaysOnTop().then(setPinned).catch(() => undefined)
  }, [])

  // 從搜尋頁返回時把關鍵詞帶回輸入框
  useEffect(() => {
    if (location.pathname === '/search') {
      const wd = new URLSearchParams(location.search).get('wd') ?? ''
      setKeyword(wd)
    }
  }, [location])

  // 全局快捷鍵：Ctrl+K 或 / 快速聚焦搜尋框、? 開啟快捷鍵一覽、F9 老闆鍵（同時比對 e.code 相容中文輸入法）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      const target = e.target
      const typing =
        target instanceof HTMLElement &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)

      if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K' || e.code === 'KeyK')) {
        e.preventDefault()
        inputRef.current?.focus()
        inputRef.current?.select()
        setDropOpen(true)
        return
      }
      if (!typing && !e.ctrlKey && !e.altKey && !e.metaKey && (e.key === '?' || e.key === '？' || (e.code === 'Slash' && e.shiftKey))) {
        e.preventDefault()
        setHelpOpen((v) => !v)
        return
      }
      if (!typing && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && (e.key === '/' || e.code === 'Slash')) {
        e.preventDefault()
        inputRef.current?.focus()
        inputRef.current?.select()
        setDropOpen(true)
        return
      }
      if (e.key === 'F9' || e.code === 'F9') {
        e.preventDefault()
        void window.api.window.minimize()
        return
      }
      if (e.key === 'Escape' || e.code === 'Escape') {
        setHelpOpen(false)
      }
    }
    const onDocClick = (e: MouseEvent): void => {
      if (boxRef.current && e.target instanceof Node && !boxRef.current.contains(e.target)) {
        setDropOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    document.addEventListener('mousedown', onDocClick)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('mousedown', onDocClick)
    }
  }, [])

  function recordKeyword(wd: string): void {
    const next = [wd, ...history.filter((x) => x !== wd)].slice(0, MAX_HIST)
    setHistory(next)
    saveSearchHistory(next)
  }

  function submit(customWd?: string): void {
    const wd = (customWd ?? keyword).trim()
    if (!wd) return
    setKeyword(wd)
    recordKeyword(wd)
    setDropOpen(false)
    inputRef.current?.blur()
    navigate(`/search?wd=${encodeURIComponent(wd)}`)
  }

  function removeHistoryItem(wd: string): void {
    const next = history.filter((x) => x !== wd)
    setHistory(next)
    saveSearchHistory(next)
  }

  function clearHistory(): void {
    setHistory([])
    saveSearchHistory([])
  }

  return (
    <header className="topbar">
      <div className="search-box" ref={boxRef}>
        <span className="search-icon">
          <Icon name="search" size={15} />
        </span>
        <input
          ref={inputRef}
          value={keyword}
          placeholder="搜尋影片、劇集、動漫…（Ctrl+K 快速搜尋）"
          onFocus={() => setDropOpen(true)}
          onChange={(e) => setKeyword(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submit()
            if (e.key === 'Escape') {
              setDropOpen(false)
              inputRef.current?.blur()
            }
          }}
        />
        {dropOpen && history.length > 0 ? (
          <div
            style={{
              position: 'absolute',
              top: 'calc(100% + 6px)',
              left: 0,
              right: 0,
              background: 'var(--surface)',
              border: '1px solid var(--border-strong)',
              borderRadius: 'var(--radius-l)',
              boxShadow: 'var(--shadow-pop)',
              padding: 10,
              zIndex: 60
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                marginBottom: 8,
                fontSize: 11.5,
                color: 'var(--text-3)'
              }}
            >
              <span>最近搜尋</span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ height: 22, padding: '0 6px', fontSize: 11 }}
                onClick={clearHistory}
              >
                清空
              </button>
            </div>
            <div className="chips">
              {history.map((item) => (
                <span
                  key={item}
                  className="chip"
                  style={{ paddingRight: 6 }}
                  onClick={() => submit(item)}
                >
                  <span>{item}</span>
                  <button
                    type="button"
                    aria-label={`刪除 ${item}`}
                    style={{
                      border: 'none',
                      background: 'transparent',
                      color: 'var(--text-3)',
                      cursor: 'pointer',
                      padding: '0 2px',
                      lineHeight: 1,
                      fontSize: 13
                    }}
                    onClick={(e) => {
                      e.stopPropagation()
                      removeHistoryItem(item)
                    }}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      <div className="topbar-spacer" />

      <button
        type="button"
        className={`btn btn-sm${pinned ? ' btn-primary' : ' btn-ghost'}`}
        onClick={async () => {
          const next = await window.api.window.setAlwaysOnTop(!pinned)
          setPinned(next)
        }}
        title={pinned ? '取消視窗置頂' : '將視窗釘選在最上層（Always on Top）'}
      >
        <Icon name="monitor" size={14} /> {pinned ? '已置頂' : '置頂'}
      </button>

      <button
        type="button"
        className="btn btn-ghost btn-sm"
        onClick={() => setHelpOpen((v) => !v)}
        title="快捷鍵一覽（按 ? 開啟）"
      >
        ?
      </button>

      <button
        type="button"
        className="btn btn-ghost btn-sm"
        onClick={() => void updateSettings({ theme: isDark ? 'light' : 'dark' })}
        title={isDark ? '切換為淺色主題' : '切換為深色主題'}
      >
        <Icon name={isDark ? 'sun' : 'moon'} size={14} /> {isDark ? '淺色' : '深色'}
      </button>

      <button
        type="button"
        className="btn btn-ghost btn-sm"
        disabled={busy}
        onClick={() => void syncAll()}
        title="重新拉取所有已啟用的配置源"
      >
        {busy ? <span className="spin" /> : <Icon name="refresh" size={14} />} 同步配置
      </button>

      <span className="tag tag-outline mono" title={`使用者資料目錄：${info?.userData ?? ''}`}>
        v{info?.version ?? '0.1.0'}
      </span>

      {helpOpen
        ? createPortal(
            <div
              onClick={() => setHelpOpen(false)}
              style={{
                position: 'fixed',
                inset: 0,
                background: 'rgba(0, 0, 0, 0.5)',
                backdropFilter: 'blur(4px)',
                zIndex: 9999,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                padding: 16
              }}
            >
              <div
                onClick={(e) => e.stopPropagation()}
                style={{
                  width: 440,
                  maxWidth: '92vw',
                  maxHeight: '85vh',
                  overflowY: 'auto',
                  background: 'var(--surface)',
                  border: '1px solid var(--border-strong)',
                  borderRadius: 'var(--radius-xl)',
                  boxShadow: 'var(--shadow-pop)',
                  padding: 20
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
                  <b style={{ fontSize: 15 }}>快捷鍵一覽</b>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setHelpOpen(false)}>
                    <Icon name="close" size={14} />
                  </button>
                </div>
                <div className="list">
                  {[
                    ['Ctrl + K 或 /', '全局快速聚焦搜尋框'],
                    ['?', '開啟／關閉此快捷鍵一覽'],
                    ['Space', '播放／暫停'],
                    ['滑鼠滾輪', '在播放畫面上直接調整音量（±5%）'],
                    ['← / →（短按）', '快退／快進 5 秒'],
                    ['Shift + ← / →', '快退／快進 1 分鐘'],
                    ['→（長按）', '臨時 3× 倍速快進（放開恢復原速）'],
                    ['N / P', '切換下一集／上一集（保持全螢幕）'],
                    ['H', '立即隱藏播放控制列與游標'],
                    ['S', '一鍵高清截圖（擷取畫質增強後畫面）'],
                    ['Alt + S', '開啟本機截圖資料夾'],
                    ['F9', '老闆鍵（瞬間暫停、靜音並最小化視窗）'],
                    ['F / Esc', '進入／退出全螢幕']
                  ].map(([k, desc]) => (
                    <div className="kv" key={k} style={{ padding: '7px 4px' }}>
                      <span className="kv-key mono" style={{ flex: '0 0 132px', color: 'var(--accent)', fontWeight: 600 }}>
                        {k}
                      </span>
                      <span className="kv-value">{desc}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>,
            document.body
          )
        : null}
    </header>
  )
}
