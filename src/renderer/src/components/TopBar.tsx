import { useEffect, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useApp } from '@/store/useApp'
import { Icon } from './icons'

export function TopBar(): JSX.Element {
  const navigate = useNavigate()
  const location = useLocation()
  const info = useApp((s) => s.info)
  const settings = useApp((s) => s.settings)
  const updateSettings = useApp((s) => s.updateSettings)
  const syncAll = useApp((s) => s.syncAll)
  const syncing = useApp((s) => s.syncing)

  const [keyword, setKeyword] = useState('')
  const busy = Object.keys(syncing).length > 0
  const isDark = settings?.theme === 'dark'

  // 從搜尋頁返回時把關鍵詞帶回輸入框
  useEffect(() => {
    if (location.pathname === '/search') {
      const wd = new URLSearchParams(location.search).get('wd') ?? ''
      setKeyword(wd)
    }
  }, [location])

  function submit(): void {
    const wd = keyword.trim()
    if (!wd) return
    navigate(`/search?wd=${encodeURIComponent(wd)}`)
  }

  return (
    <header className="topbar">
      <div className="search-box">
        <span className="search-icon">
          <Icon name="search" size={15} />
        </span>
        <input
          value={keyword}
          placeholder="搜尋影片、劇集、動漫…（回車聚合全部站點）"
          onChange={(e) => setKeyword(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submit()
          }}
        />
      </div>

      <div className="topbar-spacer" />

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
    </header>
  )
}
