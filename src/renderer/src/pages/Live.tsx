import type { LiveChannelEntry, LiveHealth } from '@shared/types'
import { isHttpUrl, isRoomUrl, roomPlatform } from '@shared/liveUrl'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { NavLink } from 'react-router-dom'
import { EmptyState } from '@/components/EmptyState'
import { Icon } from '@/components/icons'
import { useApp } from '@/store/useApp'
import { createArt } from '@/utils/artplayer'

type HealthMap = Record<string, LiveHealth>

const LIVE_FAV_KEY = 'tvbox:live-favs-v1'
const LIVE_FAV_GROUP = '★ 我的收藏'

function loadLiveFavs(): string[] {
  try {
    const raw = localStorage.getItem(LIVE_FAV_KEY)
    const parsed = raw ? (JSON.parse(raw) as unknown) : []
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function saveLiveFavs(list: string[]): void {
  try {
    localStorage.setItem(LIVE_FAV_KEY, JSON.stringify(list))
  } catch {
    /* 忽略 */
  }
}

/** 一個頻道整體的線路狀態 */
interface ChannelHealth {
  ok: number
  dead: number
  unknown: number
}

function healthOf(urls: string[], table: HealthMap): ChannelHealth {
  let ok = 0
  let dead = 0
  let unknown = 0
  for (const u of urls) {
    if (!isHttpUrl(u)) {
      unknown++
      continue
    }
    const h = table[u]
    if (!h) unknown++
    else if (h.ok) ok++
    else dead++
  }
  return { ok, dead, unknown }
}

export function Live(): JSX.Element {
  const live = useApp((s) => s.live)
  const liveLoading = useApp((s) => s.liveLoading)
  const loadLive = useApp((s) => s.loadLive)
  const settings = useApp((s) => s.settings)
  const sources = useApp((s) => s.sources)
  const notify = useApp((s) => s.notify)

  const [group, setGroup] = useState<string>('')
  const [kw, setKw] = useState('')
  const [liveFavs, setLiveFavs] = useState<string[]>(() => loadLiveFavs())
  const [picked, setPicked] = useState<LiveChannelEntry | null>(null)
  const [lineIndex, setLineIndex] = useState(0)
  // 每點一次頻道就加一，用來觸發「把播放器拉回視野」那個 effect。
  // 不能拿 picked 當依賴：重複點同一個頻道時 picked 的引用沒變，effect 不會再跑。
  const [pickSeq, setPickSeq] = useState(0)

  // 線路體檢表：url -> 結果。用來優先播活的線路、把死頻道藏起來
  const [health, setHealth] = useState<HealthMap>({})
  const [showDead, setShowDead] = useState(false)
  const [probing, setProbing] = useState(false)
  const [picking, setPicking] = useState(false)
  /** 已經交給主程序探過的地址，避免每次切分組都重探一遍 */
  const warmedRef = useRef<Set<string>>(new Set())

  const stageWrapRef = useRef<HTMLDivElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const artRef = useRef<ReturnType<typeof createArt> | null>(null)

  const liveSourceCount = sources.reduce((sum, s) => sum + s.liveCount, 0)

  useEffect(() => {
    void loadLive()
  }, [loadLive])

  const rawGroups = live?.groups ?? []

  const groups = useMemo(() => {
    if (!liveFavs.length) return rawGroups
    const favSet = new Set(liveFavs)
    const favChannels: LiveChannelEntry[] = []
    const seen = new Set<string>()
    for (const g of rawGroups) {
      for (const ch of g.channels) {
        if (favSet.has(ch.name) && !seen.has(ch.name)) {
          seen.add(ch.name)
          favChannels.push(ch)
        }
      }
    }
    if (!favChannels.length) return rawGroups
    return [{ name: LIVE_FAV_GROUP, channels: favChannels }, ...rawGroups]
  }, [rawGroups, liveFavs])

  const toggleLiveFav = useCallback(
    (chName: string): void => {
      setLiveFavs((prev) => {
        const exists = prev.includes(chName)
        const next = exists ? prev.filter((x) => x !== chName) : [chName, ...prev]
        saveLiveFavs(next)
        notify(exists ? `已取消收藏頻道「${chName}」` : `已收藏頻道「${chName}」`, 'success')
        return next
      })
    },
    [notify]
  )

  // 頻道列表換了（重新拉取過）就把「探過」的記錄清掉，並把上次的體檢結果讀回來
  useEffect(() => {
    warmedRef.current = new Set()
    void window.api.live
      .health()
      .then(setHealth)
      .catch(() => undefined)
  }, [live])

  // 分組預設落在第一個（頻道最多的那個）
  useEffect(() => {
    if (!groups.length) return
    if (group && groups.some((g) => g.name === group)) return
    setGroup(groups[0].name)
  }, [groups, group])

  const channels = useMemo(() => {
    const word = kw.trim().toLowerCase()
    const all = groups.flatMap((g) => g.channels)
    if (word) return all.filter((c) => c.name.toLowerCase().includes(word))
    if (!group) return all
    return groups.find((g) => g.name === group)?.channels ?? []
  }, [groups, group, kw])

  /** 某條線路的體檢結果，用來在切線路的 chip 上打點 */
  const urlHealth = useCallback(
    (target: string): LiveHealth | undefined => (isHttpUrl(target) ? health[target] : undefined),
    [health]
  )

  const probe = useCallback(
    async (urls: string[], options?: { force?: boolean }): Promise<HealthMap | null> => {
      if (!urls.length) return null
      try {
        const next = await window.api.live.probe(urls, options)
        setHealth(next)
        return next
      } catch (err) {
        notify(`線路體檢失敗：${(err as Error).message}`, 'danger')
        return null
      }
    },
    [notify]
  )

  /**
   * 後臺預熱：公開直播源裡失效連結很多，與其等使用者一條條點，不如一進分組就悄悄
   * 把它們試出來 —— 死頻道自動沉下去，能播的線路在點開前就標好。
   * 只預熱前 60 個頻道，否則「地方頻道」一個分組 247 個會探很久。
   */
  const warm = useCallback(
    async (list: LiveChannelEntry[]): Promise<void> => {
      const urls = [...new Set(list.flatMap((c) => c.urls.map((u) => u.url)))]
        .filter(isHttpUrl)
        .filter((u) => !warmedRef.current.has(u))
      if (!urls.length) return
      for (const u of urls) warmedRef.current.add(u)
      setProbing(true)
      try {
        // 主程序單次上限 60 條，這裡再分小批，避免把同一條 CDN 打限速
        for (let i = 0; i < urls.length; i += 30) {
          const next = await probe(urls.slice(i, i + 30))
          if (!next) break
        }
      } finally {
        setProbing(false)
      }
    },
    [probe]
  )

  useEffect(() => {
    if (!channels.length) return
    const timer = setTimeout(() => void warm(channels.slice(0, 60)), 400)
    return () => clearTimeout(timer)
  }, [channels, warm])

  const rawUrl = picked?.urls[lineIndex]?.url ?? ''

  const [resolved, setResolved] = useState<{ url: string; referer: string; line?: string } | null>(null)
  const [resolving, setResolving] = useState(false)
  const [resolveError, setResolveError] = useState('')
  const [retrySeq, setRetrySeq] = useState(0)

  // 房間號頻道（huya:// / douyin://）沒有現成地址，點開時才去平台換。
  // 換出來的地址帶防盜鏈引數，只能當場用，所以不做任何快取。
  useEffect(() => {
    if (!rawUrl) {
      setResolved(null)
      setResolveError('')
      setResolving(false)
      return
    }
    if (!isRoomUrl(rawUrl)) {
      setResolved({ url: rawUrl, referer: '' })
      setResolveError('')
      setResolving(false)
      return
    }
    let cancelled = false
    setResolving(true)
    setResolved(null)
    setResolveError('')
    void window.api.live
      .resolve(rawUrl)
      .then((r) => {
        if (!cancelled) setResolved(r)
      })
      .catch((err: Error) => {
        if (!cancelled) setResolveError(err.message)
      })
      .finally(() => {
        if (!cancelled) setResolving(false)
      })
    return () => {
      cancelled = true
    }
  }, [rawUrl, retrySeq])

  const url = resolved?.url ?? ''

  // 播放器事件處理裡要讀到「最新一次選擇」，而播放器例項只在 url 變化時重建，
  // 用 ref 兜住，免得同一條地址被兩條線路共用時拿到過期的 lineIndex。
  const latestRef = useRef({ picked, lineIndex })
  useEffect(() => {
    latestRef.current = { picked, lineIndex }
  }, [picked, lineIndex])

  // 換頻道/換線路時重建播放器例項 —— Artplayer 的 url 不支援熱切換 hls 流
  useEffect(() => {
    const el = stageRef.current
    if (!el || !url) return
    el.innerHTML = ''
    const art = createArt(el, {
      url,
      title: picked?.name,
      referer: resolved?.referer || undefined,
      accent: settings?.accent,
      live: true
    })
    artRef.current = art
    art.on('video:error', () => {
      const { picked: cur, lineIndex: idx } = latestRef.current
      const total = cur?.urls.length ?? 0
      // 這條拉不起來就自己換下一條 —— 這正是「很多都不能觀看」的地方，
      // 不該讓人一條條手動試
      if (cur && idx + 1 < total) {
        setLineIndex(idx + 1)
        notify(`這條線路拉不起來，已自動換到第 ${idx + 2} / ${total} 條`, 'warn')
        return
      }
      art.notice.show = '這個頻道拉流失敗，換一條線路試試'
    })
    return () => {
      artRef.current = null
      art.destroy(false)
    }
  }, [url, resolved?.referer, settings?.accent, notify])

  /** 點頻道：先挑一條體檢透過的線路，沒有就當場探一遍 */
  const play = useCallback(
    async (channel: LiveChannelEntry): Promise<void> => {
      setPicked(channel)
      setPickSeq((n) => n + 1)

      const known = channel.urls.findIndex((u) => isHttpUrl(u.url) && health[u.url]?.ok)
      if (known >= 0) {
        setLineIndex(known)
        return
      }
      setLineIndex(0)

      const urls = channel.urls.map((u) => u.url).filter(isHttpUrl)
      if (!urls.length) return
      setPicking(true)
      try {
        const next = await probe(urls)
        const hit = next ? channel.urls.findIndex((u) => next[u.url]?.ok) : -1
        if (hit > 0) setLineIndex(hit)
        else if (next && hit < 0) {
          notify(`${channel.name}：${urls.length} 條線路都沒拉起來，可以換一個頻道試試`, 'warn')
        }
      } finally {
        setPicking(false)
      }
    },
    [health, notify, probe]
  )

  // 把播放器拉回視野。頻道多的時候（「地方頻道」一個分組就有 247 個），
  // 點列表靠下的頻道時播放器早就滾出螢幕了，不拉回來就只看得到聲音。
  // block:'nearest' 在播放器本來就在視野裡時不做任何滾動，所以不用自己算可見性。
  useEffect(() => {
    if (!pickSeq) return
    stageWrapRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }, [pickSeq])

  const openExternal = useCallback(async (): Promise<void> => {
    if (!picked || !url) return
    try {
      await window.api.player.open(url, picked.name)
    } catch (err) {
      notify(`開啟外部播放器失敗：${(err as Error).message}`, 'danger')
    }
  }, [picked, url, notify])

  const copyUrl = useCallback(async (): Promise<void> => {
    if (!url) return
    await navigator.clipboard.writeText(url)
    notify('播放地址已複製', 'success')
  }, [url, notify])

  const recheck = useCallback(async (): Promise<void> => {
    await window.api.live.clearHealth()
    warmedRef.current = new Set()
    setHealth({})
    const list = channels.slice(0, 60)
    notify(`正在重新體檢 ${list.length} 個頻道…`, 'info')
    await warm(list)
    notify('體檢完成', 'success')
  }, [channels, warm, notify])

  /**
   * 判定不可用 = 所有能探的線路都探過且全掛、又沒有房間號線路可試。
   * 還沒探過的頻道一律照常顯示 —— 體檢是後臺慢慢做的，不能讓介面閃來閃去。
   */
  const { visible, hidden } = useMemo(() => {
    const alive: LiveChannelEntry[] = []
    const dead: LiveChannelEntry[] = []
    for (const c of channels) {
      const h = healthOf(
        c.urls.map((u) => u.url),
        health
      )
      if (h.ok === 0 && h.unknown === 0) dead.push(c)
      else alive.push(c)
    }
    return { visible: alive, hidden: dead }
  }, [channels, health])

  const shown = showDead ? channels : visible

  if (!liveSourceCount && !live?.total) {
    return (
      <div className="page">
        <div className="page-head">
          <div>
            <div className="page-title">電視直播</div>
            <div className="page-sub">來自配置源 lives 欄位的直播頻道</div>
          </div>
        </div>
        <EmptyState
          icon={<Icon name="live" size={26} />}
          title="當前配置裡沒有直播源"
          desc="你新增的設定檔中 lives 欄位為空。換一個包含直播的配置源，或在設定檔裡補上 lives 後再同步。"
          actions={
            <NavLink to="/settings" className="btn btn-primary">
              管理配置源
            </NavLink>
          }
        />
      </div>
    )
  }

  const failed = live?.sources.filter((s) => s.error) ?? []
  const channelCount = groups.reduce((n, g) => n + g.channels.length, 0)

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="page-title">電視直播</div>
          <div className="page-sub">
            {liveLoading
              ? '正在拉取頻道列表…'
              : `${groups.length} 個分組 · ${channelCount} 個頻道 · 來自 ${live?.sources.length ?? 0} 個直播源`}
          </div>
        </div>
        <div className="page-actions">
          {probing ? (
            <span className="page-actions-note">
              <span className="spin" />
              正在體檢線路…
            </span>
          ) : null}
          <button
            type="button"
            className="btn btn-ghost"
            disabled={probing || liveLoading}
            onClick={() => void recheck()}
          >
            <Icon name="check" size={14} />
            體檢線路
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={liveLoading}
            onClick={() => void loadLive(true)}
          >
            {liveLoading ? <span className="spin" /> : <Icon name="refresh" size={14} />}
            重新拉取
          </button>
        </div>
      </div>

      {failed.length ? (
        <div className="banner banner-warn">
          {failed.length} 個直播源沒拉到頻道：{failed.map((s) => s.name).join('、')}
          <br />
          <span className="text-3 fs-12">{failed[0].error}</span>
        </div>
      ) : null}

      {live && !live.total ? (
        <EmptyState
          icon={<Icon name="live" size={26} />}
          title="直播源裡沒有解析出頻道"
          desc="可能是源已失效，或者用的是本站還不支援的格式。點右上角「重新拉取」再試一次。"
        />
      ) : null}

      {live?.total ? (
        <div className="live-layout">
          <aside className="live-groups">
            <div className="live-search">
              <Icon name="search" size={14} />
              <input
                className="input"
                placeholder="搜頻道名"
                value={kw}
                onChange={(e) => setKw(e.target.value)}
              />
            </div>
            <div className="live-group-list">
              {groups.map((g) => (
                <button
                  type="button"
                  key={g.name}
                  className={`live-group${!kw && g.name === group ? ' active' : ''}`}
                  onClick={() => {
                    setKw('')
                    setGroup(g.name)
                  }}
                >
                  <span className="grow truncate">{g.name}</span>
                  <span className="live-group-count">{g.channels.length}</span>
                </button>
              ))}
            </div>
          </aside>

          <div className="live-main">
            {picked ? (
              <div className="live-stage-wrap" ref={stageWrapRef}>
                <div className="live-stage-head">
                  <span className="live-stage-name">{picked.name}</span>
                  <span className="tag tag-outline">{picked.group}</span>
                  {picked.urls.length > 1 ? (
                    <span className="source-chips">
                      {picked.urls.map((u, i) => {
                        const h = urlHealth(u.url)
                        return (
                          <button
                            type="button"
                            key={u.url}
                            className={`chip chip-source${i === lineIndex ? ' active' : ''}`}
                            title={h ? `${u.url}（${h.ok ? `正常 ${h.ms}ms` : h.error}）` : u.url}
                            onClick={() => setLineIndex(i)}
                          >
                            {i === lineIndex ? <Icon name="check" size={12} /> : null}
                            {h ? <span className={`dot ${h.ok ? 'ok' : 'bad'}`} /> : null}
                            {u.source}
                          </button>
                        )
                      })}
                    </span>
                  ) : null}
                  <span className="grow" />
                  <button
                    type="button"
                    className={`btn btn-sm${liveFavs.includes(picked.name) ? ' btn-primary' : ' btn-ghost'}`}
                    onClick={() => toggleLiveFav(picked.name)}
                    title={liveFavs.includes(picked.name) ? '取消收藏此頻道' : '加入「★ 我的收藏」分組'}
                  >
                    <Icon name="star" size={13} />
                    {liveFavs.includes(picked.name) ? '已收藏' : '收藏頻道'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={!url}
                    onClick={() => void openExternal()}
                  >
                    <Icon name="external" size={13} />
                    外部播放器
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={!url}
                    onClick={() => void copyUrl()}
                  >
                    <Icon name="link" size={13} />
                    複製地址
                  </button>
                </div>
                {resolveError ? (
                  <div className="live-stage live-stage-msg">
                    <Icon name="alert" size={22} />
                    <div className="live-stage-msg-title">換不到播放地址</div>
                    <div className="live-stage-msg-desc">{resolveError}</div>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setRetrySeq((n) => n + 1)}
                    >
                      <Icon name="refresh" size={13} />
                      重試
                    </button>
                  </div>
                ) : resolving ? (
                  <div className="live-stage live-stage-msg">
                    <span className="spin" />
                    <div className="live-stage-msg-desc">
                      正在向{roomPlatform(rawUrl) ?? '平台'}換播放地址…
                    </div>
                  </div>
                ) : picking ? (
                  <div className="live-stage live-stage-msg">
                    <span className="spin" />
                    <div className="live-stage-msg-desc">正在挑一條能用的線路…</div>
                  </div>
                ) : (
                  <div className="live-stage" ref={stageRef} />
                )}
                <div className="player-url mono" title={url || rawUrl}>
                  <span className="player-url-text">{url || rawUrl}</span>
                </div>
              </div>
            ) : null}

            <div className="live-channels-head">
              <span>
                共 {channels.length} 個頻道
                {hidden.length ? ` · 其中 ${hidden.length} 個沒探到可用線路` : ''}
              </span>
              <span className="grow" />
              {hidden.length || showDead ? (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setShowDead((v) => !v)}
                >
                  {showDead ? `隱藏這 ${hidden.length} 個不可用` : `顯示 ${hidden.length} 個不可用`}
                </button>
              ) : null}
            </div>

            <div className="live-channels">
              {shown.map((c) => {
                const h = healthOf(
                  c.urls.map((u) => u.url),
                  health
                )
                const dead = h.ok === 0 && h.unknown === 0
                return (
                  <button
                    type="button"
                    key={`${c.group}::${c.name}`}
                    className={`live-channel${picked?.name === c.name ? ' active' : ''}${dead ? ' is-dead' : ''}`}
                    title={h.ok ? `${h.ok} 條線路已確認可用` : undefined}
                    onClick={() => void play(c)}
                  >
                    <span className="live-channel-name truncate">{c.name}</span>
                    {dead ? (
                      <span className="live-channel-lines live-channel-dead">不可用</span>
                    ) : c.urls.length > 1 ? (
                      <span className="live-channel-lines">
                        {h.ok ? `${h.ok}/${c.urls.length} 線` : `${c.urls.length} 線`}
                      </span>
                    ) : null}
                  </button>
                )
              })}
              {!shown.length ? (
                <div className="field-hint">
                  {kw
                    ? '沒有匹配的頻道。'
                    : hidden.length
                      ? `這個分組下 ${hidden.length} 個頻道都沒探到可用線路，可以點上面的「顯示」看看。`
                      : '這個分組下沒有頻道。'}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
