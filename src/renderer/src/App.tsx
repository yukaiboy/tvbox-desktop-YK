import { useEffect, useState } from 'react'
import { NavLink, Route, Routes } from 'react-router-dom'
import { Sidebar } from '@/components/Sidebar'
import { TopBar } from '@/components/TopBar'
import { Toasts } from '@/components/Toasts'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { Icon } from '@/components/icons'
import { useApp } from '@/store/useApp'
import { Home } from '@/pages/Home'
import { Search } from '@/pages/Search'
import { Detail } from '@/pages/Detail'
import { Player } from '@/pages/Player'
import { Live } from '@/pages/Live'
import { Library } from '@/pages/Library'
import { Sites } from '@/pages/Sites'
import { Settings } from '@/pages/Settings'
import { LocalPlayer } from '@/pages/LocalPlayer'
import { YouTube } from '@/pages/YouTube'
import '@/styles/pages.css'

export default function App(): JSX.Element {
  const ready = useApp((s) => s.ready)
  const init = useApp((s) => s.init)
  const sources = useApp((s) => s.sources)

  useEffect(() => {
    void init()
  }, [init])

  if (!ready) {
    return (
      <div className="boot">
        <div className="boot-logo">T</div>
        <div className="boot-text">正在載入本地配置…</div>
      </div>
    )
  }

  const noSources = sources.length === 0

  return (
    <ErrorBoundary>
      <div className="app-shell">
        <Sidebar />
        <div className="app-main">
          <TopBar />
          <main className="app-content">
            <Routes>
              <Route path="/" element={noSources ? <FirstRun /> : <Home />} />
              <Route path="/search" element={<Search />} />
              <Route path="/detail/:siteKey/:vodId" element={<Detail />} />
              <Route path="/play/:siteKey/:vodId/:lineIndex/:epIndex" element={<Player />} />
              <Route path="/live" element={<Live />} />
              <Route path="/youtube" element={<YouTube />} />
              <Route path="/local" element={<LocalPlayer />} />
              <Route path="/library" element={<Library />} />
              <Route path="/sites" element={<Sites />} />
              <Route path="/settings" element={<Settings />} />
              <Route path="*" element={noSources ? <FirstRun /> : <Home />} />
            </Routes>
          </main>
        </div>
        <Toasts />
      </div>
    </ErrorBoundary>
  )
}

/** 首次啟動：還沒有任何配置源，直接引導到配置頁而不是給一個空殼 */
function FirstRun(): JSX.Element {
  const presets = useApp((s) => s.presets)
  const addPreset = useApp((s) => s.addPreset)
  const [busy, setBusy] = useState('')

  return (
    <div className="page">
      <div className="first-run">
        <div className="first-run-logo">T</div>
        <h1 className="first-run-title">歡迎使用 TVBox Desktop</h1>
        <p className="first-run-desc">
          這是一個純白極簡的 Windows 影視聚合用戶端。軟體本身不提供任何內容，
          請先新增一個 JSON 配置源（訂閱地址或本地設定檔），之後即可聚合搜尋、多線路選集播放。
        </p>
        <div className="first-run-actions">
          <NavLink to="/settings" className="btn btn-primary">
            前往新增配置源
          </NavLink>
          <NavLink to="/sites" className="btn">
            檢視影視源
          </NavLink>
        </div>

        {presets.length ? (
          <div className="first-run-presets">
            <div className="first-run-presets-title">或者一鍵新增內建推薦訂閱</div>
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
                  className="btn btn-sm btn-primary"
                  disabled={busy === preset.id}
                  onClick={async () => {
                    setBusy(preset.id)
                    await addPreset(preset.id)
                    setBusy('')
                  }}
                >
                  {busy === preset.id ? <span className="spin" /> : <Icon name="plus" size={13} />}
                  新增
                </button>
              </div>
            ))}
          </div>
        ) : null}

        <div className="first-run-steps">
          <div className="first-run-step">
            <span className="first-run-num">1</span>
            <div>
              <b>新增配置源</b>
              <div className="text-3 fs-12">填入訂閱 URL，或選擇一個本地 .json 設定檔</div>
            </div>
          </div>
          <div className="first-run-step">
            <span className="first-run-num">2</span>
            <div>
              <b>啟用影視源</b>
              <div className="text-3 fs-12">在「影視源」頁測試連通性，關掉速度慢或失效的站點</div>
            </div>
          </div>
          <div className="first-run-step">
            <span className="first-run-num">3</span>
            <div>
              <b>搜尋並播放</b>
              <div className="text-3 fs-12">頂部搜尋框回車即可同時查詢全部站點</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
