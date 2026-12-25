/**
 * 開發用截圖腳本：透過 CDP 驅動已經跑起來的 dev 視窗。
 *
 * 用法：
 *   node scripts/shot.mjs                      # 按固定順序拍全部
 *   node scripts/shot.mjs home sites           # 只拍指定的幾張
 *   node scripts/shot.mjs search --wd=某劇名    # 換搜尋關鍵詞
 *   node scripts/shot.mjs player --keep        # 不過載頁面，保留當前 store 狀態
 *
 * --keep 的用處：播放頁的「片源」列表來自記憶體裡的搜尋結果，
 * 過載一下 store 就空了，只能拍到「只找到這一個片源」。想拍帶片源列表的
 * 播放頁，先用 eval.mjs 搜一次再帶著 --keep 拍。
 *
 * 前置：
 *   1. 另一個終端跑著 npm run dev:debug
 *   2. 應用裡已新增配置源；--keep 模式下還需要先跑過搜尋
 */
import { writeFileSync } from 'node:fs'

const CDP = 'http://127.0.0.1:9222'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const argv = process.argv.slice(2)
const flags = argv.filter((a) => a.startsWith('--'))
const only = argv.filter((a) => !a.startsWith('--'))
const keep = flags.includes('--keep')
const pick = (key, fallback) => {
  const hit = argv.find((a) => a.startsWith(`--${key}=`))
  return hit ? hit.slice(key.length + 3) : fallback
}
const wd = pick('wd', '自檢')
const site = pick('site', 'self_cms_base')
const id = pick('id', '1')
const line = pick('line', '0')
const ep = pick('ep', '0')

const list = await (await fetch(`${CDP}/json/list`)).json()
const page =
  list.find((t) => t.type === 'page' && t.url.includes('localhost:5173')) ??
  list.find((t) => t.type === 'page')
if (!page) {
  console.error('沒有找到渲染程序頁面：', list.map((t) => `${t.type} ${t.url}`))
  process.exit(1)
}

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true })
  ws.addEventListener('error', rej, { once: true })
})

let seq = 0
const pending = new Map()
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data)
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg)
    pending.delete(msg.id)
  }
})

function send(method, params = {}) {
  const id = ++seq
  return new Promise((resolve, reject) => {
    pending.set(id, (msg) => (msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result)))
    ws.send(JSON.stringify({ id, method, params }))
  })
}

async function evalJs(expression) {
  const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.text)
  return res.result?.value
}

async function shot(hash, name, wait = 1000, after) {
  await evalJs(`location.hash = ${JSON.stringify(hash)}`)
  await sleep(wait)
  if (after) {
    await evalJs(after)
    await sleep(3000)
  }
  // 視窗不在前臺時 Chromium 會節流合成器，入場動畫可能被凍在中途；
  // 截圖前先把動畫與過渡關掉，拿到的才是穩定態。
  await evalJs(
    `(() => { let s = document.getElementById('__shot'); if (!s) { s = document.createElement('style'); s.id = '__shot'; s.textContent = '*,*::before,*::after{animation:none !important;transition:none !important}'; document.head.appendChild(s); } })()`
  )
  await sleep(150)
  // 視窗被遮擋 / 最小化時 captureScreenshot 會返回整張白圖，先把它提到前臺
  await send('Page.bringToFront')
  await sleep(200)
  const res = await send('Page.captureScreenshot', { format: 'png', fromSurface: true })
  writeFileSync(`shots/${name}.png`, Buffer.from(res.data, 'base64'))
  const note = await evalJs("document.querySelector('.page-title')?.textContent ?? document.body.innerText.slice(0, 40)")
  console.log(`shots/${name}.png  ← ${note}`)
}

// 先過載一次：Search 頁用 ref 記住「這個關鍵詞搜過了」，不過載的話
// 換關鍵詞可能不觸發新的搜尋。--keep 時跳過，保留記憶體裡的搜尋結果。
if (!keep) {
  await evalJs('location.reload()')
  await sleep(2500)
}

const all = [
  ['#/', 'firstrun', 1200],
  ['#/', 'home', 9000],
  [
    '#/',
    'home-rows',
    9000,
    `document.querySelectorAll('.section')[1]?.scrollIntoView({ block: 'start' })`
  ],
  ['#/sites', 'sites', 900],
  ['#/settings', 'settings', 900],
  [
    '#/settings',
    'settings-ai',
    1200,
    `[...document.querySelectorAll('.section-title')].find((e) => e.textContent === 'AI 總結')?.closest('.section')?.scrollIntoView({ block: 'start' })`
  ],
  [
    '#/settings',
    'settings-parse',
    1600,
    `[...document.querySelectorAll('.section-title')].find((e) => e.textContent === '解析介面')?.closest('.section')?.scrollIntoView({ block: 'start' })`
  ],
  [
    '#/settings',
    'settings-player',
    1600,
    `(() => {
       const label = [...document.querySelectorAll('.field > label')].find((e) => e.textContent.trim() === '本機播放器')
       label?.parentElement?.querySelector('button')?.click()
       setTimeout(() => label?.scrollIntoView({ block: 'center' }), 900)
     })()`
  ],
  [
    '#/live',
    'live',
    30000,
    `document.querySelectorAll('.live-channel')[0]?.click()`
  ],
  ['#/library', 'library', 1400],
  [
    '#/library',
    'library-history',
    1400,
    `[...document.querySelectorAll('.chip')].find((e) => e.textContent.startsWith('觀看歷史'))?.click()`
  ],
  [
    '#/live',
    'live-game',
    6500,
    `[...document.querySelectorAll('.live-group')].find((e) => e.textContent.includes('遊戲賽事'))?.click()`
  ],
  ['#/search', 'browse', 3500],
  [
    '#/search',
    'browse-sub',
    3500,
    `[...document.querySelectorAll('.cat-card')].find((e) => e.textContent.startsWith('電影'))?.click()`
  ],
  [`#/search?wd=${/%/.test(wd) ? wd : encodeURIComponent(wd)}`, 'search', 3000],
  [`#/detail/${site}/${id}`, 'detail', 1800],
  [`#/play/${site}/${id}/${line}/${ep}`, 'player', 2600]
]

for (const [hash, name, wait, after] of all) {
  if (only.length && !only.includes(name)) continue
  await shot(hash, name, wait, after)
}

ws.close()
