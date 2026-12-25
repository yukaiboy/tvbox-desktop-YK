import { connect } from 'node:net'
import { session } from 'electron'

/** 拿什麼地址去問系統代理 —— 只需要一個 http(s) 目標，不需要真能連上。 */
const PROBE_TARGET = 'https://www.example.com'
/** 代理埠探測超時。本地代理要麼在要麼不在，給太長會拖慢啟動。 */
const CONNECT_TIMEOUT = 800

interface ProxyTarget {
  host: string
  port: number
}

/**
 * resolveProxy 返回的是 Chromium 的代理規則串，形如：
 *   "DIRECT"
 *   "PROXY 127.0.0.1:7897"
 *   "HTTPS 127.0.0.1:7897; DIRECT"
 *   "SOCKS5 127.0.0.1:1080"
 * 取出裡面所有帶埠的候選，按出現順序保留。
 */
function parseProxyChain(rule: string): ProxyTarget[] {
  const out: ProxyTarget[] = []
  const re = /\b(?:PROXY|HTTPS|SOCKS4|SOCKS5)\s+([^\s;:]+):(\d+)/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(rule))) {
    const port = Number(m[2])
    if (port > 0 && port < 65536) out.push({ host: m[1], port })
  }
  return out
}

function canConnect({ host, port }: ProxyTarget): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port })
    const finish = (ok: boolean): void => {
      socket.removeAllListeners()
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(CONNECT_TIMEOUT)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

/**
 * 系統代理開著、代理軟體卻沒在跑的時候，Chromium 會把**每一個**請求都打成
 * net::ERR_PROXY_CONNECTION_FAILED —— 海報、m3u8、分片全軍覆沒，介面看起來
 * 就是「影片全播放不了」。而主程序的 Node fetch 不讀系統代理，搜尋 / 詳情
 * 一切正常，所以特別容易誤判成播放器壞了。
 *
 * 啟動時探一次：規則裡只要有一個代理埠真的在監聽就照舊走系統代理，
 * 一個都連不上才把這個會話切成直連。代理真在跑時行為完全不變。
 */
export async function ensureReachableProxy(): Promise<void> {
  try {
    const rule = await session.defaultSession.resolveProxy(PROBE_TARGET)
    const chain = parseProxyChain(rule)
    if (!chain.length) return

    for (const target of chain) {
      if (await canConnect(target)) return
    }

    await session.defaultSession.setProxy({ mode: 'direct' })
    console.warn(
      `[proxy] 系統代理 ${chain.map((t) => `${t.host}:${t.port}`).join(' / ')} 都連不上，本次執行改為直連`
    )
  } catch (err) {
    console.warn('[proxy] 檢查系統代理失敗，保持預設設定：', err)
  }
}
