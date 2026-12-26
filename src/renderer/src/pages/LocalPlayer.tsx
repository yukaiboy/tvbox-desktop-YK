import Artplayer from 'artplayer'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Icon } from '@/components/icons'
import { useApp } from '@/store/useApp'
import { createArt } from '@/utils/artplayer'

interface LocalVideoItem {
  name: string
  path?: string
  url: string
}

interface RecentLocalFile {
  name: string
  path: string
  url: string
  openedAt: number
}

const RECENT_KEY = 'tvbox:local-recent-v1'
const MAX_RECENT = 10

function loadRecent(): RecentLocalFile[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY)
    const parsed = raw ? (JSON.parse(raw) as unknown) : []
    return Array.isArray(parsed)
      ? parsed.filter(
          (x): x is RecentLocalFile =>
            Boolean(x) &&
            typeof (x as RecentLocalFile).name === 'string' &&
            typeof (x as RecentLocalFile).url === 'string'
        )
      : []
  } catch {
    return []
  }
}

function saveRecent(list: RecentLocalFile[]): void {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, MAX_RECENT)))
  } catch {
    /* 忽略 */
  }
}

export function LocalPlayer(): JSX.Element {
  const settings = useApp((s) => s.settings)
  const notify = useApp((s) => s.notify)

  const [current, setCurrent] = useState<LocalVideoItem | null>(null)
  const [playlist, setPlaylist] = useState<LocalVideoItem[]>([])
  const [recent, setRecent] = useState<RecentLocalFile[]>(() => loadRecent())
  const [dragging, setDragging] = useState(false)

  const stageRef = useRef<HTMLDivElement>(null)
  const artRef = useRef<Artplayer | null>(null)
  const blobUrlRef = useRef<string | null>(null)
  const preserveFsRef = useRef(false)

  const currentIdx = current ? playlist.findIndex((x) => x.url === current.url) : -1
  const hasPrev = currentIdx > 0
  const hasNext = currentIdx >= 0 && currentIdx < playlist.length - 1

  const pushRecent = useCallback((item: { name: string; path: string; url: string }): void => {
    const entry: RecentLocalFile = { ...item, openedAt: Date.now() }
    setRecent((prev) => {
      const next = [entry, ...prev.filter((x) => x.path !== item.path)].slice(0, MAX_RECENT)
      saveRecent(next)
      return next
    })
  }, [])

  const openVideoItem = useCallback(
    async (item: LocalVideoItem, loadSiblings = true, keepFs = false): Promise<void> => {
      if (keepFs && document.fullscreenElement) preserveFsRef.current = true
      setCurrent(item)
      if (item.path) {
        pushRecent({ name: item.name, path: item.path, url: item.url })
        if (loadSiblings) {
          const siblings = await window.api.local.listSiblings(item.path)
          setPlaylist(siblings.length > 1 ? siblings : [item])
        }
      } else if (loadSiblings) {
        setPlaylist([item])
      }
    },
    [pushRecent]
  )

  async function pickFile(): Promise<void> {
    const picked = await window.api.local.pickVideo()
    if (!picked) return
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current)
      blobUrlRef.current = null
    }
    await openVideoItem(picked, true, false)
  }

  function handleDrop(e: React.DragEvent<HTMLDivElement>): void {
    e.preventDefault()
    setDragging(false)
    const file = e.dataTransfer.files?.[0]
    if (!file) return
    if (/\.(srt|ass|ssa|vtt)$/i.test(file.name)) return
    if (!/\.(mp4|mkv|webm|mov|m4v|flv|ts|m3u8)$/i.test(file.name)) {
      notify('不支援此檔案格式，請選擇 mp4 / mkv / webm / mov / m3u8 影片檔', 'warn')
      return
    }
    if (blobUrlRef.current) URL.revokeObjectURL(blobUrlRef.current)
    const objUrl = URL.createObjectURL(file)
    blobUrlRef.current = objUrl
    void openVideoItem({ name: file.name, url: objUrl }, true, false)
  }

  // 鍵盤 N / P 切換同資料夾上下集
  useEffect(() => {
    if (playlist.length <= 1 || currentIdx < 0) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.ctrlKey || e.altKey || e.metaKey) return
      const t = e.target
      if (
        t instanceof HTMLElement &&
        (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)
      ) {
        return
      }
      if ((e.key === 'n' || e.key === 'N' || e.code === 'KeyN') && hasNext) {
        e.preventDefault()
        void openVideoItem(playlist[currentIdx + 1], false, true)
      } else if ((e.key === 'p' || e.key === 'P' || e.code === 'KeyP') && hasPrev) {
        e.preventDefault()
        void openVideoItem(playlist[currentIdx - 1], false, true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [playlist, currentIdx, hasNext, hasPrev, openVideoItem])

  useEffect(() => {
    const el = stageRef.current
    if (!el || !current) return
    el.innerHTML = ''
    const art = createArt(el, {
      url: current.url,
      title: current.name,
      accent: settings?.accent
    })
    artRef.current = art

    if (preserveFsRef.current) {
      preserveFsRef.current = false
      art.on('ready', () => {
        art.fullscreen = true
      })
    }

    art.on('video:error', () => {
      notify(
        '本機影片無法直接解碼（部分 HEVC/MKV 封裝瀏覽器不支援），建議改用外部播放器或轉檔為 MP4',
        'warn'
      )
    })

    art.on('video:ended', () => {
      if (art.template.$player.dataset.sleepAfterEp === '1') {
        art.template.$player.dataset.sleepAfterEp = ''
        art.notice.show = '睡眠定時：本集已播畢，已停止自動連播'
        return
      }
      if (hasNext) {
        void openVideoItem(playlist[currentIdx + 1], false, true)
      }
    })

    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: current.name,
        artist: 'TVBox Y.K · 本機播放'
      })
      navigator.mediaSession.setActionHandler('play', () => void art.play())
      navigator.mediaSession.setActionHandler('pause', () => art.pause())
      navigator.mediaSession.setActionHandler(
        'previoustrack',
        hasPrev ? () => void openVideoItem(playlist[currentIdx - 1], false, true) : null
      )
      navigator.mediaSession.setActionHandler(
        'nexttrack',
        hasNext ? () => void openVideoItem(playlist[currentIdx + 1], false, true) : null
      )
    }

    return () => {
      artRef.current = null
      art.destroy(false)
    }
  }, [current?.url, current?.name, settings?.accent, notify, hasNext, hasPrev, playlist, currentIdx, openVideoItem])

  useEffect(() => {
    return () => {
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current)
        blobUrlRef.current = null
      }
    }
  }, [])

  return (
    <div
      className="page"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault()
          setDragging(true)
        }
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
    >
      <div className="page-head">
        <div>
          <div className="page-title">本機影片播放</div>
          <div className="page-sub">
            {current
              ? `正在播放：${current.name}${playlist.length > 1 ? `（第 ${currentIdx + 1} / ${playlist.length} 部）` : ''}`
              : '選擇或直接拖曳本機影片檔進來，完整享用 CNN 超分、AI 動態補幀與即時 OCR 繁體字幕'}
          </div>
        </div>
        <div className="page-actions">
          {playlist.length > 1 ? (
            <>
              <button
                type="button"
                className="btn btn-sm"
                disabled={!hasPrev}
                onClick={() => void openVideoItem(playlist[currentIdx - 1], false, false)}
              >
                <Icon name="chevron-left" size={13} /> 上一部
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={!hasNext}
                onClick={() => void openVideoItem(playlist[currentIdx + 1], false, false)}
              >
                下一部 <Icon name="chevron-right" size={13} />
              </button>
            </>
          ) : null}
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void pickFile()}>
            <Icon name="folder" size={14} /> 選擇本機影片
          </button>
          {current?.path ? (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void window.api.player.open(current.path!, current.name)}
            >
              <Icon name="external" size={13} /> 外部播放器
            </button>
          ) : null}
        </div>
      </div>

      {current ? (
        <div className={playlist.length > 1 ? 'player-layout' : undefined} style={{ marginBottom: 16 }}>
          <div className={playlist.length > 1 ? 'player-main' : undefined}>
            <div className="player-stage">
              <div ref={stageRef} className="player-stage-inner" />
            </div>
          </div>
          {playlist.length > 1 ? (
            <aside className="player-side">
              <div className="player-side-label">
                <span>同資料夾清單</span>
                <span className="text-3 fs-12">{playlist.length} 部</span>
              </div>
              <div className="player-episodes" style={{ gridTemplateColumns: '1fr' }}>
                {playlist.map((item, idx) => (
                  <button
                    key={item.url}
                    type="button"
                    className={`episode episode-sm${idx === currentIdx ? ' active' : ''}`}
                    style={{ textAlign: 'left' }}
                    title={item.name}
                    onClick={() => void openVideoItem(item, false, false)}
                  >
                    {idx + 1}. {item.name}
                  </button>
                ))}
              </div>
            </aside>
          ) : null}
        </div>
      ) : (
        <div
          className="panel"
          onClick={() => void pickFile()}
          style={{
            padding: '56px 24px',
            textAlign: 'center',
            cursor: 'pointer',
            borderStyle: 'dashed',
            borderColor: dragging ? 'var(--accent)' : 'var(--border-strong)',
            background: dragging ? 'var(--accent-soft)' : 'var(--surface)'
          }}
        >
          <div style={{ display: 'inline-flex', marginBottom: 12, color: 'var(--accent)' }}>
            <Icon name="play" size={34} />
          </div>
          <div style={{ fontSize: 15, fontWeight: 600 }}>點擊選擇本機影片，或直接拖曳檔案到此處</div>
          <div className="text-3 fs-12" style={{ marginTop: 6 }}>
            支援 MP4 / WebM / MKV / MOV / M3U8，選檔自動載入同資料夾上下集連播，播放中可直接拖曳 .srt / .ass / .vtt 外掛字幕
          </div>
        </div>
      )}

      {recent.length > 0 ? (
        <section className="section">
          <div className="section-head">
            <div className="section-title">最近開啟的本機影片</div>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setRecent([])
                saveRecent([])
              }}
            >
              清空清單
            </button>
          </div>
          <div className="panel">
            <div className="list">
              {recent.map((item) => (
                <div className="list-row" key={item.path}>
                  <div className="list-row-main">
                    <div className="list-row-title">{item.name}</div>
                    <div className="list-row-sub mono">{item.path}</div>
                  </div>
                  <div className="list-row-actions">
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      onClick={() => void openVideoItem(item, true, false)}
                    >
                      <Icon name="play" size={12} /> 播放
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>
      ) : null}
    </div>
  )
}
