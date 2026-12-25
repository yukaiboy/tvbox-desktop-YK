import Artplayer from 'artplayer'
import { useEffect, useRef, useState } from 'react'
import { Icon } from '@/components/icons'
import { useApp } from '@/store/useApp'
import { createArt } from '@/utils/artplayer'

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

  const [current, setCurrent] = useState<{ name: string; url: string; path?: string } | null>(null)
  const [recent, setRecent] = useState<RecentLocalFile[]>(() => loadRecent())
  const [dragging, setDragging] = useState(false)

  const stageRef = useRef<HTMLDivElement>(null)
  const artRef = useRef<Artplayer | null>(null)
  const blobUrlRef = useRef<string | null>(null)

  const pushRecent = (item: { name: string; path: string; url: string }): void => {
    const entry: RecentLocalFile = { ...item, openedAt: Date.now() }
    setRecent((prev) => {
      const next = [entry, ...prev.filter((x) => x.path !== item.path)].slice(0, MAX_RECENT)
      saveRecent(next)
      return next
    })
  }

  async function pickFile(): Promise<void> {
    const picked = await window.api.local.pickVideo()
    if (!picked) return
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current)
      blobUrlRef.current = null
    }
    setCurrent(picked)
    pushRecent(picked)
  }

  function handleDrop(e: React.DragEvent<HTMLDivElement>): void {
    e.preventDefault()
    setDragging(false)
    const file = e.dataTransfer.files?.[0]
    if (!file) return
    if (/\.(srt|ass|ssa|vtt)$/i.test(file.name)) {
      // 外掛字幕交由播放器內的 subtitleEngine 接手
      return
    }
    if (!/\.(mp4|mkv|webm|mov|m4v|flv|ts|m3u8)$/i.test(file.name)) {
      notify('不支援此檔案格式，請選擇 mp4 / mkv / webm / mov / m3u8 影片檔', 'warn')
      return
    }
    if (blobUrlRef.current) URL.revokeObjectURL(blobUrlRef.current)
    const objUrl = URL.createObjectURL(file)
    blobUrlRef.current = objUrl
    setCurrent({ name: file.name, url: objUrl })
  }

  useEffect(() => {
    const el = stageRef.current
    if (!el || !current) return
    el.innerHTML = ''
    const art = createArt(el, {
      url: current.url,
      accent: settings?.accent
    })
    artRef.current = art
    art.on('video:error', () => {
      notify('本機影片無法直接解碼（部分 HEVC/MKV 封裝瀏覽器不支援），建議改用外部播放器或轉檔為 MP4', 'warn')
    })

    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: current.name,
        artist: 'TVBox Y.K · 本機播放'
      })
      navigator.mediaSession.setActionHandler('play', () => void art.play())
      navigator.mediaSession.setActionHandler('pause', () => art.pause())
    }

    return () => {
      artRef.current = null
      art.destroy(false)
    }
  }, [current?.url, current?.name, settings?.accent, notify])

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
              ? `正在播放：${current.name}`
              : '選擇或直接拖曳本機影片檔進來，完整享用 CNN 超分、AI 動態補幀與即時 OCR 繁體字幕'}
          </div>
        </div>
        <div className="page-actions">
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
        <div className="player-stage" style={{ marginBottom: 16 }}>
          <div ref={stageRef} className="player-stage-inner" />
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
            支援 MP4 / WebM / MKV / MOV / M3U8，播放中也可直接拖曳 .srt / .ass / .vtt 外掛字幕進畫面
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
                      onClick={() => setCurrent(item)}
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
