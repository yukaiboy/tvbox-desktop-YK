import { useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import type { AiFrame, AiSummaryInput, AiSummaryResult } from '@shared/types'
import { Icon } from '@/components/icons'
import { formatClock } from '@/utils/format'
import { captureFrames, planFrames, type FrameProgress } from '@/utils/frames'

interface Props {
  /** 這一集的資料，變化時由外面用 key 重建元件，所以這裡不用自己清狀態 */
  input: AiSummaryInput
  /** 設定頁裡填過 API Key 沒有 */
  hasKey: boolean
  /** 取當前播放器的 <video>。抽幀要用，拿不到就退化成只看資料 */
  getVideo: () => HTMLVideoElement | null
}

/** 抽幀間隔。寫死 20 秒：一集 45 分鐘約 135 幀，再密就超介面單次張數上限了 */
const INTERVAL = 20
const MAX_FRAMES = 120
/** 一次請求最多帶多少幀（主程序那邊也有一個上限，這裡先擋一道） */
const SEND_FRAMES = MAX_FRAMES

type Phase = 'idle' | 'capture' | 'summarize'

/**
 * 播放頁影片地址下面的 AI 劇情總結。
 *
 * 兩條路，都**點了才請求**（自動調會白花錢，使用者也可能不想看）：
 * 1. 「看一遍再總結」：用 canvas 從正在播的 <video> 上按 20 秒抽一幀，
 *    把幾十張畫面連同劇集資料交給 deepseek-flash。它有多模態能力，
 *    所以寫的是畫面裡實際發生的事，而不是拿劇名去猜。
 * 2. 「只看資料」：不抽幀，讓模型依據自己的劇集知識和站點簡介寫。便宜、快，
 *    但對新劇或冷門劇基本是瞎猜。
 *
 * API Key 不出主程序（services/ai.ts），這裡只負責抽幀和互動。
 */
export function AiSummary({ input, hasKey, getVideo }: Props): JSX.Element {
  const [phase, setPhase] = useState<Phase>('idle')
  const [progress, setProgress] = useState<FrameProgress | null>(null)
  const [frames, setFrames] = useState<AiFrame[]>([])
  const [mode, setMode] = useState<'visual' | 'text'>('visual')
  const [result, setResult] = useState<AiSummaryResult | null>(null)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const cancelRef = useRef({ current: false })

  const busy = phase !== 'idle'

  const idle = (): void => {
    setPhase('idle')
    setProgress(null)
    cancelRef.current = { current: false }
  }

  const reset = (): void => {
    idle()
    setResult(null)
    setError('')
    setCopied(false)
    setFrames([])
  }

  /** 只看資料：不抽幀，直接問 */
  const runText = async (): Promise<void> => {
    setMode('text')
    setResult(null)
    setError('')
    setCopied(false)
    setPhase('summarize')
    try {
      setResult(await window.api.ai.summarize(input))
    } catch (err) {
      setError((err as Error).message)
    } finally {
      idle()
    }
  }

  /** 看一遍：先抽幀，再把畫面交給模型 */
  const runVisual = async (): Promise<void> => {
    const video = getVideo()
    if (!video) {
      setError('播放器還沒準備好。等畫面出來再點，或者先點「只看資料」跳過著片。')
      return
    }
    setMode('visual')
    setResult(null)
    setError('')
    setCopied(false)
    setFrames([])
    cancelRef.current = { current: false }
    setPhase('capture')

    let shots: AiFrame[] = []
    try {
      shots = await captureFrames(video, {
        interval: INTERVAL,
        maxFrames: MAX_FRAMES,
        width: 512,
        quality: 0.7,
        onProgress: setProgress,
        cancel: cancelRef.current
      })
    } catch (err) {
      setError((err as Error).message)
      idle()
      return
    }
    if (cancelRef.current.current || !shots.length) {
      idle()
      return
    }

    setFrames(shots)
    setPhase('summarize')
    try {
      setResult(await window.api.ai.summarizeVisual(input, shots.slice(0, SEND_FRAMES)))
    } catch (err) {
      setError((err as Error).message)
    } finally {
      idle()
    }
  }

  const video0 = getVideo()
  const duration = video0 && Number.isFinite(video0.duration) ? video0.duration : 0
  const estimate = planFrames(duration, { interval: INTERVAL, maxFrames: MAX_FRAMES }).length

  const percent =
    progress && progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0

  return (
    <div className="ai-block">
      <div className="ai-head">
        <div className="ai-head-text">
          <div className="ai-title">
            <Icon name="sparkle" size={14} /> AI 劇情總結
          </div>
          <div className="ai-sub text-3 fs-12">
            {input.epName} · 讓 DeepSeek 看一遍這一集，點了才開始
          </div>
        </div>

        {result ? (
          <div className="hstack">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                void navigator.clipboard.writeText(result.text).then(
                  () => setCopied(true),
                  () => setCopied(false)
                )
              }}
            >
              <Icon name="link" size={12} /> {copied ? '已複製' : '複製'}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy}
              onClick={() => void runVisual()}
            >
              {busy ? <span className="spin" /> : <Icon name="refresh" size={12} />} 重新看一遍
            </button>
            <button type="button" className="btn btn-sm" onClick={reset}>
              <Icon name="close" size={12} /> 收起
            </button>
          </div>
        ) : (
          <div className="hstack">
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy || !hasKey}
              onClick={() => void runText()}
              title="不抽畫面，只把劇集資料發給模型。快、便宜，但沒有看片準"
            >
              只看資料
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy || !hasKey}
              onClick={() => void runVisual()}
            >
              {busy ? <span className="spin" /> : <Icon name="sparkle" size={13} />}
              {phase === 'capture' ? '正在抽幀…' : phase === 'summarize' ? '正在看片…' : '看一遍再總結'}
            </button>
          </div>
        )}
      </div>

      {!hasKey ? (
        <div className="ai-body ai-hint">
          還沒有配置 DeepSeek API Key，
          <Link to="/settings">去「設定 → AI 總結」</Link> 填一下就能用了。
        </div>
      ) : null}

      {!result && !busy && hasKey ? (
        <div className="ai-body ai-hint">
          點「看一遍再總結」會先把這一集快速過一遍，每 {INTERVAL} 秒抓一張畫面
          {estimate ? `（約 ${estimate} 張）` : ''} 再交給 deepseek-flash。
          <br />
          抓畫面會把整集緩衝一遍，通常要 1 分鐘左右；畫面沒有聲音，所以帶硬字幕的片讀得準，
          不帶字幕的只能看出畫面在演什麼。
        </div>
      ) : null}

      {phase === 'capture' && progress ? (
        <div className="ai-body">
          <div className="ai-hint">
            <span className="spin" /> 正在抽幀 {progress.done} / {progress.total} ·{' '}
            {formatClock(progress.at)} · {percent}%
          </div>
          <div className="ai-bar">
            <div className="ai-bar-fill" style={{ width: `${percent}%` }} />
          </div>
          <div className="ai-foot text-3 fs-12">
            抽幀是把整集拉一遍，不要在進度中間關頁面
            <button
              type="button"
              className="btn btn-sm"
              style={{ marginLeft: 8 }}
              onClick={() => {
                cancelRef.current.current = true
              }}
            >
              停止
            </button>
          </div>
        </div>
      ) : null}

      {phase === 'summarize' && !result ? (
        <div className="ai-body ai-hint">
          <span className="spin" />{' '}
          {mode === 'visual'
            ? `正在讓 DeepSeek 看這 ${frames.length || estimate} 張畫面並寫劇情…`
            : '正在讓 DeepSeek 寫這一集的劇情，通常幾秒就好…'}
        </div>
      ) : null}

      {error ? (
        <div className="ai-body">
          <div className="banner banner-danger">{error}</div>
        </div>
      ) : null}

      {result ? (
        <>
          <div className="ai-body ai-text">{result.text}</div>
          <div className="ai-foot text-3 fs-12">
            {result.model} · 耗時 {(result.ms / 1000).toFixed(1)}s
            {result.usage ? ` · ${result.usage.total} tokens` : ''}
            {mode === 'visual' && frames.length ? ` · 看了 ${frames.length} 張畫面` : ' · 只看資料'}·
            <span className="ai-warn"> AI 生成，可能不準，僅供參考</span>
          </div>
        </>
      ) : null}
    </div>
  )
}
