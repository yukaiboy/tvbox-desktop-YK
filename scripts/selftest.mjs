/**
 * 端到端自檢腳本（開發用）。
 *
 * 它做兩件事：
 *   1. 起一個本地樁伺服器（見 scripts/stub-server.mjs），提供蘋果CMS 介面、異常返回、網頁規則頁、假直播流；
 *   2. 透過 CDP 連到已經用 `--remote-debugging-port=9222` 啟動的 dev 視窗，走一遍
 *      「加配置源 → 同步 → 站點列表 → 連通性測試 → 搜尋 → 詳情 → 選集 → 播放器 → 分類瀏覽」的真實鏈路。
 *
 * 用法：
 *   終端 A： npm run dev:debug
 *   終端 B： npm run selftest
 *
 * 依賴：samples/selftest-config.json
 */
import { createStub, listen, state, BASE, MEDIA, MEDIA_2, DEAD_MEDIA, POSTER_1, POSTER_2 } from './stub-server.mjs'

const DETAIL_URL = `${BASE}/detail/1`

const CDP = 'http://127.0.0.1:9222'

const stub = createStub()
await listen(stub)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let targets
try {
  targets = await (await fetch(`${CDP}/json`)).json()
} catch {
  console.error(`連不上除錯埠 ${CDP}。請先用「npm run dev:debug」啟動開發視窗。`)
  stub.close()
  process.exit(1)
}

const page = targets.find((t) => t.type === 'page' && /localhost:5173/.test(t.url)) ?? targets.find((t) => t.type === 'page')
if (!page) {
  console.error('除錯埠裡沒有頁面目標。')
  stub.close()
  process.exit(1)
}

const ws = new WebSocket(page.webSocketDebuggerUrl)
let id = 0
const pending = new Map()
const pageErrors = []

function send(method, params = {}) {
  const msgId = ++id
  ws.send(JSON.stringify({ id: msgId, method, params }))
  return new Promise((resolve) => pending.set(msgId, resolve))
}

/**
 * 這些報錯是瀏覽器媒體規範本身產生的噪聲，不是應用的問題：
 * - play() 被新的 load() 打斷 / 元素被移出文件：切線路、翻集、熱更新過載都會觸發它，
 *   是 HTMLMediaElement 的既定行為（見 https://goo.gl/LdLk22）。
 * 不濾掉的話自檢結果會隨「跑之前改沒改過程式碼」漂移。
 */
const BENIGN_ERROR = /AbortError: The play\(\) request was interrupted/i
const recordError = (text) => {
  if (BENIGN_ERROR.test(text)) return
  pageErrors.push(text)
}

ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data)
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg.result)
    pending.delete(msg.id)
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    recordError(
      msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text
    )
  }
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
    recordError('[console.error] ' + msg.params.args.map((a) => a.value ?? a.description).join(' '))
  }
})

await new Promise((r) => ws.addEventListener('open', r))
await send('Runtime.enable')

// 視窗被遮擋 / 最小化時 document.visibilityState 是 hidden，rAF 與 IntersectionObserver
// 會被完全節流（一次回撥都不發）。「滾到底自動載入」這類斷言依賴渲染幀，不先把頁面
// 弄成可見 + 聚焦，測出來永遠是「沒反應」。
await send('Page.enable')
await send('Page.bringToFront')
await send('Page.setWebLifecycleState', { state: 'active' })
try {
  await send('Emulation.setFocusEmulationEnabled', { enabled: true })
} catch {
  // 老版本 Chromium 沒有這個域，忽略
}

// 編輯程式碼時的中途儲存可能給 Vite 留下一次失敗的 HMR 報錯（"Failed to reload …"），
// 它會一直掛在頁面 console 裡，被後面每一條「沒有 JS 異常」斷言當成新錯誤抓到。
// 先重新整理一次，既清掉這類陳舊報錯，也保證下面跑的是當前這份程式碼。
pageErrors.length = 0
await send('Page.reload')
await new Promise((r) => setTimeout(r, 3500))

const evalJs = async (expr) => {
  const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
  if (res?.exceptionDetails) return `THREW: ${res.exceptionDetails.exception?.description}`
  return res?.result?.value
}

/**
 * 輪詢等某個表示式的值滿足條件（預設最多 12s），返回最後讀到的值。
 * 搜尋結果是一條條推過來的、詳情頁要等主程序解析，死等固定毫秒數會在
 * 機器慢一點或被別的程序搶 IO 時假失敗。
 */
const waitFor = async (expr, ok, timeout = 12000) => {
  const deadline = Date.now() + timeout
  let value = await evalJs(expr)
  while (!ok(value) && Date.now() < deadline) {
    await sleep(200)
    value = await evalJs(expr)
  }
  return value
}

/**
 * 切到指定路由。給了 expect 時會輪詢等標題變成期望值（最多 5s），
 * 而不是死等固定 800ms —— 渲染慢一點就誤報「實際是上一個頁面」。
 */
const goto = async (hash, expect) => {
  const readTitle =
    "document.querySelector('.page-title')?.textContent?.trim() ?? document.querySelector('h1')?.textContent?.trim() ?? ''"
  const deadline = Date.now() + 8000
  let title = ''
  for (;;) {
    // 每次都重設一次 hash：渲染程序正忙時偶爾會漏掉第一次導航（表現為
    // 「上一個頁面還留在螢幕上」的假失敗）。hash 沒變時不會觸發 hashchange，
    // 所以重複設定是安全的。
    await evalJs(`location.hash = ${JSON.stringify(hash)}`)
    await sleep(200)
    title = await evalJs(readTitle)
    if (!expect || title === expect || Date.now() > deadline) break
  }
  return {
    title,
    rows: await evalJs("document.querySelectorAll('.list-row').length")
  }
}

const checks = []
const check = (name, actual, expected) => {
  const pass = typeof expected === 'function' ? expected(actual) : JSON.stringify(actual) === JSON.stringify(expected)
  checks.push({ name, pass, actual })
  console.log(`  ${pass ? '✓' : '✗'} ${name}${pass ? '' : `  實際 ${JSON.stringify(actual)}`}`)
}

// 自檢會自己收藏、自己播片寫歷史，而 [9/13] 段還要把收藏與歷史清乾淨才對得上
// 數目。所以**在動任何東西之前**先把你真實的收藏與觀看記錄備份下來，腳本最後
// 再還原（見末尾）。時間戳沒法原樣寫回（recordHistory 裡一定會蓋 Date.now()），
// 還原時按從舊到新的順序補進去，至少把內容和排序保住。
const libraryBackup = JSON.parse(await evalJs('window.api.library.get().then(l => JSON.stringify(l))'))

console.log('\n[1/13] 六個路由都能渲染出標題')
for (const [hash, title] of [
  ['#/search', '分類瀏覽'],
  ['#/live', '電視直播'],
  ['#/library', '收藏與歷史'],
  ['#/sites', '影視源'],
  ['#/settings', '設定']
]) {
  const got = await goto(hash, title)
  check(`${hash} → ${title}`, got.title, title)
}

console.log('\n[2/13] 新增本地自檢配置並同步')
for (const sid of JSON.parse(await evalJs('window.api.sources.list().then(l => JSON.stringify(l.map(s => s.id)))'))) {
  await evalJs(`window.api.sources.remove(${JSON.stringify(sid)})`)
}
const added = await evalJs(
  `window.api.sources.add({ name: '本地自檢', url: ${JSON.stringify(new URL('../samples/selftest-config.json', import.meta.url).pathname.slice(1))}, kind: 'file' }).then(s => JSON.stringify(s))`
)
const sourceId = JSON.parse(added).id
const synced = JSON.parse(
  await evalJs(
    `window.api.sources.sync(${JSON.stringify(sourceId)}).then(s => JSON.stringify({ error: s.error ?? null, siteCount: s.siteCount, liveCount: s.liveCount, parseCount: s.parseCount }))`
  )
)
check('同步無錯誤', synced.error, null)
check('解析出 5 個站點', synced.siteCount, 5)
check('解析出 2 個直播源', synced.liveCount, 2)
check('解析出 1 個解析介面', synced.parseCount, 1)

// 配置源是在渲染程序背後換掉的（上面直接調的 window.api.sources.*），
// 不重新整理的話渲染程序裡還留著上一套 categories / live，
// 後面的介面斷言就會拿舊資料去比 —— 表現成「自檢第一次跑必掛，第二次才過」。
// （第一次跑時應用配的是真實源，第二次跑時已經是樁源了，所以第二次反而對得上。）
pageErrors.length = 0
await send('Page.reload')
await new Promise((r) => setTimeout(r, 3500))

console.log('\n[3/13] 站點型別歸一化')
const sites = JSON.parse(
  await evalJs(
    `window.api.sites.list().then(l => JSON.stringify(Object.fromEntries(l.map(s => [s.key, { type: s.type, searchable: s.searchable, unsupported: s.unsupported ?? null }]))))`
  )
)
check('字串 cms → type 3', sites.self_cms_base?.type, 3)
check('數字 3 保持 type 3', sites.self_cms_tpl?.type, 3)
check('字串 html → type 1', sites.self_html_ok?.type, 1)

console.log('\n[4/13] 連通性測試（本地樁，結果可判定）')
const tests = {}
for (const key of ['self_cms_base', 'self_cms_tpl', 'self_html_ok', 'self_html_bad', 'self_cms_bad']) {
  tests[key] = JSON.parse(await evalJs(`window.api.sites.test(${JSON.stringify(key)}).then(r => JSON.stringify(r))`))
  console.log(`      ${key.padEnd(14)} ${tests[key].ok ? 'OK ' : 'ERR'} ${tests[key].message}`)
}
check('基地址式 CMS 測試透過', tests.self_cms_base.ok, true)
check('CMS 能取到影片名', tests.self_cms_base.sample, '自檢影片甲')
check('佔位符式 CMS 測試透過', tests.self_cms_tpl.ok, true)
check('網頁規則站選擇器匹配成功', tests.self_html_ok.ok, true)
check('選擇器失效時如實報錯', tests.self_html_bad.ok, false)
check('CMS 異常碼被識別', tests.self_cms_bad.ok, false)
check('站點自訂請求頭被帶上', state.lastHeaders?.['x-self-test'], '1')

console.log('\n[5/13] 介面渲染')
await evalJs('location.reload()')
await sleep(2500)
check('影視源頁渲染 5 行', (await goto('#/sites')).rows, 5)
await goto('#/')
check('首頁標題', await evalJs("document.querySelector('h1')?.textContent ?? ''"), 'TVBox Desktop')
check(
  '首頁統計卡有 6 張',
  await evalJs("document.querySelectorAll('.stat').length"),
  6
)
check('里程碑 5 個', await evalJs("document.querySelectorAll('.milestone').length"), 5)
const errorsBeforeUi = pageErrors.length
check('M1 階段沒有 JS 異常 / console.error', pageErrors, [])

console.log('\n[6/13] M2：聚合搜尋 → 詳情 → 選集 → 播放器')

// 解說過濾的開關是持久化的，上一次跑或使用者手動關過都會影響斷言。
// 先顯式開啟再重新整理：重新整理是為了讓渲染程序的 store 重新從主程序讀一遍設定。
await evalJs("window.api.settings.set({ filterCommentary: true })")
await evalJs('location.reload()')
await sleep(2500)
check(
  '解說過濾開關處於開啟狀態',
  await evalJs("window.api.settings.get().then(s => s.filterCommentary)"),
  true
)

check(
  '能訂閱搜尋進度事件',
  await evalJs(`
    (() => {
      window.__progress = []
      if (window.__off) window.__off()
      window.__off = window.api.search.onProgress((p) => {
        window.__progress.push({ site: p.result.siteKey, done: p.done, total: p.total, ok: p.result.ok, count: p.result.list.length })
      })
      return true
    })()
  `),
  true
)

const search = JSON.parse(
  await evalJs(
    `window.api.search.run('自檢', { sites: ['self_cms_base','self_cms_tpl','self_html_ok','self_html_bad','self_cms_bad'] })
       .then(r => JSON.stringify(r)).catch(e => JSON.stringify({ error: e.message }))`
  )
)
const seen = JSON.parse(await evalJs('JSON.stringify(window.__progress)'))
await evalJs('window.__off && window.__off()')

check('搜尋覆蓋 5 個站點', search.total, 5)
check('返回 5 份站點結果', search.results?.length, 5)
const byKey = Object.fromEntries((search.results ?? []).map((r) => [r.siteKey, r]))

/** 原始命中裡的全部片名（未合併、未過濾） */
const rawNames = (search.results ?? []).flatMap((r) => r.list.map((v) => v.vod_name))
// 搜尋時樁會額外塞兩條解說條目，所以能返回資料的站點各有 4 條；
// 介面上應該只剩 2 張卡（解說被擋掉了）。
check('蘋果CMS 搜到 4 條（含 2 條解說）', byKey.self_cms_base?.list?.length, 4)
check('佔位符式 CMS 搜到 4 條（含 2 條解說）', byKey.self_cms_tpl?.list?.length, 4)
check('網頁規則站搜到 2 條（列表頁沒有分類欄位，樁不放解說）', byKey.self_html_ok?.list?.length, 2)
check('網頁規則站取到詳情頁地址', byKey.self_html_ok?.list?.[0]?.vod_id, DETAIL_URL)
check('網頁規則站海報補成絕對地址', byKey.self_html_ok?.list?.[0]?.vod_pic, POSTER_1)
check('異常碼站點如實報錯', byKey.self_cms_bad?.ok, false)
check('選擇器失效站點如實報錯', byKey.self_html_bad?.ok, false)
check('進度事件推了 5 次', seen.length, 5)
check('最後一次進度是 5/5', `${seen.at(-1)?.done}/${seen.at(-1)?.total}`, '5/5')
check('進度事件帶站點標識', typeof seen.at(-1)?.site, 'string')
check('搜尋請求帶上了站點自訂請求頭', state.lastHeaders?.['x-self-test'], '1')

const cmsDetail = JSON.parse(
  await evalJs(
    `window.api.detail.get('self_cms_base','1').then(d => JSON.stringify({
       name: d.vod_name,
       lines: d.lines.length,
       eps: d.lines.map(l => l.episodes.length),
       lineNames: d.lines.map(l => l.name),
       first: d.lines[0] && d.lines[0].episodes[0],
       content: d.vod_content
     })).catch(e => JSON.stringify({ error: e.message }))`
  )
)
check('CMS 詳情取到片名', cmsDetail.name, '自檢影片甲')
check('CMS 詳情解析出 2 條線路', cmsDetail.lines, 2)
check('兩條線路各自的集數解析正確', JSON.stringify(cmsDetail.eps), '[3,2]')
check('線路名解析正確', JSON.stringify(cmsDetail.lineNames), '["自檢線路1","自檢線路2"]')
check('第一集名稱正確', cmsDetail.first?.name, '自檢第01集')
check('第一集地址正確', cmsDetail.first?.url, MEDIA)
check('詳情帶上了簡介', /自檢簡介/.test(cmsDetail.content ?? ''), true)

const htmlDetail = JSON.parse(
  await evalJs(
    `window.api.detail.get('self_html_ok','${DETAIL_URL}').then(d => JSON.stringify({
       name: d.vod_name,
       eps: d.lines[0] && d.lines[0].episodes.length,
       url: d.lines[0] && d.lines[0].episodes[0] && d.lines[0].episodes[0].url,
       content: d.vod_content
     })).catch(e => JSON.stringify({ error: e.message }))`
  )
)
check('網頁規則站詳情取到片名', htmlDetail.name, '自檢影片甲')
check('網頁規則站解析出 2 集', htmlDetail.eps, 2)
check('網頁規則站劇集地址正確', htmlDetail.url, MEDIA)
check('網頁規則站詳情取到內容', /網頁規則站的詳情頁/.test(htmlDetail.content ?? ''), true)

const players = JSON.parse(
  await evalJs(
    "window.api.player.detect().then(l => JSON.stringify(l)).catch(e => JSON.stringify({ error: e.message }))"
  )
)
check('外部播放器探測返回陣列', Array.isArray(players), true)
console.log(
  '      本機檢測到的播放器：' +
    (Array.isArray(players) && players.length
      ? players.map((p) => `${p.name} @ ${p.path}`).join(' | ')
      : '（沒有 PotPlayer / mpv / VLC）')
)

await evalJs("location.hash = '#/search?wd=' + encodeURIComponent('自檢')")
// 能返回資料的 3 個站點裡，兩條解說條目各命中 2 次；同名合併 + 過濾解說後應該只剩 2 張卡
await waitFor("document.querySelectorAll('.vod-card').length", (v) => v >= 2, 15000)
check('同名影片合併後只剩 2 張卡', await evalJs("document.querySelectorAll('.vod-card').length"), 2)
check(
  '帶解說的片名被擋掉了（原始命中裡確實有它們）',
  rawNames.filter((n) => n.includes('解說')).length,
  2
)
check(
  '片名乾淨但分類是「影視解說」的也被擋掉了',
  rawNames.filter((n) => n.includes('深度解讀')).length,
  2
)
check(
  '搜尋頁提示擋掉了多少條解說',
  await evalJs("!!/已擋掉 \\d+ 條解說/.test(document.querySelector('.page-sub')?.textContent || '')"),
  true
)
check('搜尋頁給出站點篩選 chips', await evalJs("document.querySelectorAll('.chip').length"), (v) => v >= 4)
// 海報用的是 loading="lazy"：視窗不在前臺時 Chromium 不會去載入它，
// 所以這裡不去斷言 naturalWidth，而是斷言「地址正確」且「渲染程序真的能取到這張圖」。
check(
  '海報地址都指向真實圖床',
  await evalJs(
    "JSON.stringify([...document.querySelectorAll('.poster img')].map(i => i.src).sort())"
  ),
  JSON.stringify([POSTER_1, POSTER_2])
)
check(
  '海報圖能從渲染程序取到（CSP 與網路都通）',
  await evalJs(
    `fetch(${JSON.stringify(POSTER_1)}).then(r => r.ok && r.headers.get('content-type').startsWith('image/')).catch(() => false)`
  ),
  true
)

await evalJs("location.hash = '#/detail/self_cms_base/1'")
await waitFor("document.querySelectorAll('.episode').length", (v) => v >= 3)
check('詳情頁渲染色集按鈕', await evalJs("document.querySelectorAll('.episode').length"), 3)
check('詳情頁有線路切換', await evalJs("document.querySelectorAll('.section .chip').length"), 2)
check(
  '詳情頁列出可切換的片源（含當前這條）',
  await evalJs("document.querySelectorAll('#source-picker .source-item').length"),
  (v) => v >= 2
)
check(
  '當前片源在列表裡被標成「正在看」',
  await evalJs(
    "!!document.querySelector('#source-picker .source-item.active .source-name')?.textContent?.includes('正在看')"
  ),
  true
)

await evalJs("location.hash = '#/play/self_cms_base/1/0/0'")
await waitFor("document.querySelectorAll('.player-stage video').length", (v) => v >= 1, 15000)
check('播放器已掛到頁面上', await evalJs("document.querySelectorAll('.art-video-player').length"), 1)
check('播放器裡有 video 元素', await evalJs("document.querySelectorAll('.player-stage video').length"), 1)
check('播放頁側欄列出 3 集', await evalJs("document.querySelectorAll('.player-episodes .episode').length"), 3)
check('播放頁高亮當前集', await evalJs("document.querySelectorAll('.player-episodes .episode.active').length"), 1)
check(
  '播放頁有下一集按鈕',
  await evalJs("[...document.querySelectorAll('.player-bar .btn')].some(b => b.textContent.includes('下一集'))"),
  true
)
check(
  '播放地址展示出來了',
  await evalJs("!!document.querySelector('.player-url')?.textContent?.includes('.m3u8')"),
  true
)
check(
  '播放地址做成了可點的小方框（帶瀏覽器開啟按鈕）',
  await evalJs("!!document.querySelector('button.player-url .player-url-go')"),
  true
)
check(
  '播放頁列出了可切換的片源',
  await evalJs("document.querySelectorAll('.chip-source').length"),
  (v) => v >= 2
)
check(
  '當前片源在播放頁被高亮',
  await evalJs("document.querySelectorAll('.chip-source.active').length"),
  1
)

check(
  '搜尋 / 詳情 / 播放全程沒有 JS 異常',
  pageErrors.filter((e) => !/hls|manifest|frag|MEDIA_ERR|影片|網路/i.test(e)),
  []
)
if (pageErrors.length > errorsBeforeUi) {
  console.log(`      （播放器階段另有 ${pageErrors.length - errorsBeforeUi} 條與假影片流相關的報錯，屬預期）`)
}

console.log('\n[7/13] 分類瀏覽（大類 → 子分類 → 滾動自動載入）')

state.lastTypes = []
state.lastPage = 0
state.pageCalls = []
state.typeCalls = []

const cats = await evalJs(
  `(async () => {
     const list = await window.api.category.list()
     return list.map((b) => ({
       name: b.name,
       subs: b.subs.map((s) => ({
         name: s.name,
         sites: s.sites.length,
         ids: s.sites.map((x) => x.typeIds.join(','))
       }))
     }))
   })()`
)
const allLeafIds = cats.flatMap((c) => c.subs).flatMap((s) => s.sites).flatMap((x) => x.typeIds)
const subOf = (bucket) => cats.find((c) => c.name === bucket)?.subs ?? []

check(
  '大類按順序歸併出來',
  cats.map((c) => c.name),
  ['電影', '電視劇', '動漫', '綜藝', '紀錄片', '短劇']
)
// 真實站點裡「記錄片」掛在電影片下面、寫的是「記錄」不是「紀錄」，
// 漏了這個字它就會留在電影裡（這是真出現過的 bug）。
check(
  '「記錄片」歸到了紀錄片而不是電影',
  subOf('紀錄片').map((s) => s.ids[0]),
  ['20']
)
check(
  '「短劇」從連續劇裡拆出來歸到短劇',
  subOf('短劇').map((s) => s.ids[0]),
  ['36']
)
check(
  '「動畫片」歸到了動漫',
  subOf('動漫').map((s) => s.ids[0]),
  ['49']
)
// 父分類 id 打頭的是 1/2/3/4，葉子是 6/7/13/…，出現 1 就說明沒展開成葉子。
check(
  '大類下面的子分類是葉子 id 而不是父分類 id',
  subOf('電影').map((s) => `${s.name}:${s.ids[0]}`),
  ['動作:6', '喜劇:7']
)
check('子分類裡的「倫理片」整棵子樹被丟掉', allLeafIds.includes('34'), false)
check(
  '頂層「電影解說」也沒進目錄',
  cats.some((c) => /解說/.test(c.name)) || allLeafIds.includes('35'),
  false
)
check(
  '每個子分類都覆蓋樁上的 2 個站點',
  cats.every((c) => c.subs.every((s) => s.sites === 2)),
  true
)

await goto('#/search', '分類瀏覽')
const catCards = await waitFor("document.querySelectorAll('.cat-card').length", (v) => v >= 6)
check('目錄頁列出分類卡片', catCards, (v) => v >= 6)
check(
  '分類卡上標出子分類個數',
  await evalJs("document.querySelector('.cat-card .cat-meta')?.textContent ?? ''"),
  (v) => String(v).includes('個子分類')
)
check(
  '目錄頁副標題提示先選分類',
  await evalJs("document.querySelector('.page-sub')?.textContent ?? ''"),
  (v) => /選一個分類/.test(String(v))
)
check('還沒有選分類時不出內容', await evalJs("document.querySelectorAll('.vod-card').length"), 0)

// ---- 選中大類：預設落在第一個子分類 ----
await evalJs(
  "[...document.querySelectorAll('.cat-card')].find((b) => b.textContent.startsWith('電影')).click()"
)
const firstPage = await waitFor("document.querySelectorAll('.vod-card').length", (v) => v >= 2, 15000)
check('選中大類後出海報卡', firstPage, (v) => v >= 2)
check(
  '大類裡預設選中第一個子分類',
  await evalJs("document.querySelector('.page-sub')?.textContent ?? ''"),
  (v) => /電影 · 動作/.test(String(v))
)
const subChips = await evalJs(
  "[...document.querySelectorAll('.sub-bar .chip')].map((e) => e.textContent).join('|')"
)
check(
  '子分類條列出「全部」加每個子分類',
  ['全部', '動作', '喜劇'].every((n) => String(subChips).includes(n)),
  true
)
check('預設那一屏只查了葉子 6', state.typeCalls.every((t) => t.length === 1 && t[0] === '6'), true)
// 樁每頁只給 2 條，一屏裝不滿，哨兵一開始就在視口裡，所以自動載入會緊接著把
// 第 2 頁也拉過來（pageCalls 變成 [1,1,2,2]）。這裡只斷言「頭兩次是第 1 頁」。
check('首屏把兩個站點都請求了第 1 頁', state.pageCalls.slice(0, 2), [1, 1])

// ---- 切到「全部」：每個葉子各發一次請求，絕不併列進同一個 t ----
state.pageCalls = []
state.typeCalls = []
await evalJs(
  "[...document.querySelectorAll('.sub-bar .chip')].find((e) => e.textContent.includes('全部')).click()"
)
const allDeadline = Date.now() + 20000
while (
  !(
    state.typeCalls.some((t) => t[0] === '6') && state.typeCalls.some((t) => t[0] === '7')
  ) &&
  Date.now() < allDeadline
) {
  await sleep(300)
}
check(
  '「全部」把兩個葉子都查了',
  [state.typeCalls.some((t) => t[0] === '6'), state.typeCalls.some((t) => t[0] === '7')],
  [true, true]
)
check(
  '每個請求只帶一個葉子（重複 t 是「最後一個生效」，不能並列）',
  state.typeCalls.every((t) => t.length === 1),
  true
)
check('沒有請求父分類 1 或倫理片 34', !state.typeCalls.some((t) => t[0] === '1' || t[0] === '34'), true)

// ---- 滾到底自動載入 ----
// 翻頁不能把已經上屏的卡片重排：新一頁裡和前面同名的條目會讓那一組多出一個源，
// 而預設排序的第一關鍵字就是源數，整塊會跳到最前面 —— 看起來就是「一翻頁全部重新整理」。
const cardsBeforeMore = await evalJs("document.querySelectorAll('.vod-card').length")
const headBeforeMore = await evalJs(
  "[...document.querySelectorAll('.vod-card-title')].slice(0, 3).map((e) => e.textContent).join('|')"
)
state.pageCalls = []
await evalJs("document.querySelector('.app-content').scrollTop = 999999")
const scrolled = await waitFor(
  "document.querySelector('.load-more')?.textContent ?? ''",
  (v) => /第 [2-9]/.test(String(v)) || /到底了/.test(String(v)),
  20000
)
const cardsAfterMore = await waitFor(
  "document.querySelectorAll('.vod-card').length",
  (v) => v > cardsBeforeMore,
  20000
)
// 這裡刻意斷言「卡片變多了」而不是「又發了第 2 頁的請求」：
// 首屏畫完後後臺已經把第 2 頁預取好了，滾動時直接用現成的，不會再發請求。
check('滾到底後接上了下一頁', cardsAfterMore > cardsBeforeMore, true)
check('載入狀態在頁面上有回顯', /第 [2-9]|到底了/.test(String(scrolled)), true)

const headAfterMore = await evalJs(
  "[...document.querySelectorAll('.vod-card-title')].slice(0, 3).map((e) => e.textContent).join('|')"
)
if (headBeforeMore) {
  check('翻頁後開頭幾張卡的位置沒變', headAfterMore, headBeforeMore)
}

check(
  '分類瀏覽全程沒有 JS 異常',
  pageErrors.filter((e) => !/hls|manifest|frag|MEDIA_ERR|影片|網路/i.test(e)),
  []
)

console.log('\n[8/13] 電視直播（m3u / txt 兩種格式 + 跨源合併）')

const liveInfo = await evalJs(
  `window.api.live.load().then((r) => JSON.stringify({
     groups: r.groups.map((g) => g.name),
     total: r.total,
     merged: r.groups.reduce((n, g) => n + g.channels.length, 0),
     room: (r.groups.find((g) => g.name === '遊戲賽事')?.channels ?? []).map((c) => ({
       name: c.name,
       url: c.urls[0]?.url
     })),
     sources: r.sources.map((s) => ({ name: s.name, channels: s.channels, error: s.error ?? null }))
   }))`
)
const live = JSON.parse(liveInfo)
const liveByName = Object.fromEntries(live.sources.map((s) => [s.name, s.channels]))
// 樁裡：txt 源 4 條（央影片道 2 + 自檢衛視 2）、m3u 源 3 條（自檢衛視 + 自檢紀錄 + 自檢停播臺），
// 合併後 6 個不同頻道。另外主程序永遠會塞一路內建頻道（danking直播），所以總數都比樁多 1。
check('內建自訂頻道始終在，且只有 1 條', liveByName['內建自訂頻道'], 1)
check(
  '兩個樁直播源都拉到了頻道',
  [liveByName['自檢直播源（txt）'], liveByName['自檢直播源（m3u）']],
  [4, 3]
)
check('跨源合併成 6 個頻道（原始 8 條）', [live.merged, live.total], [6, 8])
check('歸併出 5 個分組（含內建頻道帶來的遊戲賽事）', live.groups, (v) => {
  const names = String(v).split(',')
  return names.length === 5 && names.includes('遊戲賽事')
})
check('內建的房間頻道用 huya:// 寫法', live.room, [{ name: 'danking直播', url: 'huya://10188' }])
check(
  '分組名裡的裝飾符已被清掉',
  live.groups.filter((n) => /[•·「」【】]/.test(n)),
  []
)
check(
  '房間號必須是純數字，否則直接拒絕',
  await evalJs(`window.api.live.resolve('huya://abc').then(() => 'ok').catch((e) => e.message)`),
  (v) => /不認識的房間地址/.test(String(v))
)

await goto('#/live', '電視直播')
check(
  '直播頁副標題報出分組與頻道數',
  await evalJs("document.querySelector('.page-sub')?.textContent ?? ''"),
  (v) => /5 個分組/.test(String(v)) && /6 個頻道/.test(String(v))
)
check('左側列出全部 5 個分組', await evalJs("document.querySelectorAll('.live-group').length"), 5)
// 預設落在頻道最多的分組（央影片道，2 個頻道）
check('預設分組列出它的頻道', await evalJs("document.querySelectorAll('.live-channel').length"), 2)

await evalJs("[...document.querySelectorAll('.live-group')].find((b) => b.textContent.includes('自檢衛視')).click()")
const multi = await waitFor("document.querySelectorAll('.live-channel').length", (v) => v >= 1)
check('切到自檢衛視分組只剩 1 個頻道', multi, 1)
check(
  '同名頻道跨源合併成 2 條線路',
  await evalJs("document.querySelector('.live-channel-lines')?.textContent ?? ''"),
  '2 線'
)

await evalJs("document.querySelector('.live-channel').click()")
// 點頻道時若這條還沒輪到後臺預熱體檢，play() 會當場探一遍再掛播放器，
// 而單條探測的超時上限是 12s（liveHealth.ts 的 min(settings.timeout, 12)）。
// 等待必須明顯大於 12s，否則預熱還沒輪到該頻道時會假失敗（曾偶發 176/177）。
const mounted = await waitFor("document.querySelectorAll('.live-stage video').length", (v) => v >= 1, 30000)
check('點頻道後播放器掛起來了', mounted, (v) => v >= 1)
check(
  '播放器上標出當前頻道',
  await evalJs("document.querySelector('.live-stage-name')?.textContent ?? ''"),
  '自檢衛視'
)

// React 是受控輸入：直接改 .value 再派發 input 事件不會觸發 onChange，
// 必須走原型上的原生 setter 改寫，React 的值追蹤器才會認為值變了。
await evalJs(
  `(() => {
     const input = document.querySelector('.live-search input')
     const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
     setter.call(input, 'CCTV')
     input.dispatchEvent(new Event('input', { bubbles: true }))
   })()`
)
const searched = await waitFor("document.querySelectorAll('.live-channel').length", (v) => v >= 2)
check('搜尋頻道名能跨分組過濾', searched, 2)

// ---------- 線路體檢 ----------
// 直播頁進分組後 400ms 會自己在後臺預熱，這裡顯式跑一遍好斷言。
const healthInfo = await evalJs(
  `window.api.live.probe(${JSON.stringify([MEDIA, MEDIA_2, DEAD_MEDIA])}, { force: true }).then((h) => JSON.stringify({
     asked: Object.keys(h).length,
     live: h[${JSON.stringify(MEDIA)}],
     dead: h[${JSON.stringify(DEAD_MEDIA)}]
   }))`
)
const health = JSON.parse(healthInfo)
check('體檢表按地址記結果', health.asked, (v) => v >= 3)
check(
  '能拉起來的線路標成可用',
  { ok: health.live?.ok, err: health.live?.error ?? null },
  { ok: true, err: null }
)
check(
  '404 的線路標成不可用並寫清原因',
  { ok: health.dead?.ok, err: health.dead?.error },
  { ok: false, err: 'HTTP 404' }
)
check(
  '體檢結果會留在磁碟上（下次開啟不用重探）',
  await evalJs(`window.api.live.health().then((h) => Boolean(h[${JSON.stringify(MEDIA)}]?.ok))`),
  true
)

// 失效連結頻道預設被藏起來：切到「自檢停播」分組，等後臺體檢跑完，那張卡應該消失
await evalJs(
  "[...document.querySelectorAll('.live-group')].find((b) => b.textContent.includes('自檢停播'))?.click()"
)
const deadHidden = await waitFor("document.querySelectorAll('.live-channel').length", (v) => v === 0, 15000)
check('整組都是失效連結時頻道預設被藏起來', deadHidden, 0)
check(
  '頂部給出「顯示 N 個不可用」開關',
  await evalJs("[...document.querySelectorAll('.live-channels-head button')].map((b) => b.textContent.trim())"),
  (v) => String(v).includes('顯示 1 個不可用')
)
await evalJs("document.querySelector('.live-channels-head button')?.click()")
check(
  '點開後能看到被藏起來的頻道，並標成不可用',
  await waitFor("document.querySelectorAll('.live-channel.is-dead').length", (v) => v >= 1, 8000),
  (v) => v >= 1
)
// 樁的地址不該留在體檢表裡陪跑真實源
check('清空體檢表', await evalJs('window.api.live.clearHealth().then((h) => Object.keys(h).length)'), 0)

check(
  '電視直播全程沒有 JS 異常',
  pageErrors.filter((e) => !/hls|manifest|frag|MEDIA_ERR|影片|網路/i.test(e)),
  []
)

console.log('\n[9/13] 收藏與觀看歷史')

// 先把收藏與歷史清乾淨，否則上一次跑留下的資料會讓數目對不上。
// 備份在腳本開頭就做好了（那時還沒跑過任何一段），還原在腳本末尾。
await evalJs('window.api.library.clearFavorites()')
await evalJs('window.api.library.clearHistory()')

await evalJs("location.hash = '#/detail/self_cms_base/1'")
await waitFor(
  "[...document.querySelectorAll('.detail-actions .btn')].some(b => b.textContent.includes('收藏'))",
  (v) => v === true,
  15000
)
check(
  '詳情頁有收藏按鈕，初始是未收藏',
  await evalJs(
    "(() => { const b = [...document.querySelectorAll('.detail-actions .btn')].find(x => x.textContent.includes('收藏')); return b ? b.textContent.trim() : '' })()"
  ),
  '收藏'
)

await evalJs(
  "[...document.querySelectorAll('.detail-actions .btn')].find(b => b.textContent.includes('收藏')).click()"
)
const favBtn = await waitFor(
  "(() => { const b = [...document.querySelectorAll('.detail-actions .btn')].find(x => x.textContent.includes('收藏')); return b ? b.textContent.trim() : '' })()",
  (v) => v === '已收藏'
)
check('點收藏後按鈕變成已收藏', favBtn, '已收藏')
check(
  '收藏落到了資料檔案裡',
  JSON.parse(
    await evalJs("window.api.library.get().then(l => JSON.stringify(l.favorites.length))")
  ),
  1
)

// 重新進詳情頁，驗證收藏是持久化的而不是隻活在記憶體裡
await goto('#/sites', '影視源')
await evalJs("location.hash = '#/detail/self_cms_base/1'")
const persisted = await waitFor(
  "(() => { const b = [...document.querySelectorAll('.detail-actions .btn')].find(x => x.textContent.includes('收藏')); return b ? b.textContent.trim() : '' })()",
  (v) => v === '已收藏',
  15000
)
check('重新進入詳情頁收藏狀態還在', persisted, '已收藏')

// 播放一次，看歷史有沒有記下「第 2 集」
await evalJs("location.hash = '#/play/self_cms_base/1/0/1'")
await waitFor("document.querySelectorAll('.player-stage video').length", (v) => v >= 1, 15000)
const recorded = await waitFor(
  "window.api.library.get().then(l => l.history.length)",
  (v) => v >= 1,
  10000
)
check('播放後自動記了一條觀看歷史', recorded, (v) => v >= 1)
check(
  '歷史裡記的是當前這一集',
  JSON.parse(
    await evalJs(
      // 注意 history 是「一部劇一條」的分組，真正的記錄在 items[0]
      "window.api.library.get().then(l => JSON.stringify({ ep: l.history[0]?.items?.[0]?.epName, line: l.history[0]?.items?.[0]?.lineIndex, ep2: l.history[0]?.items?.[0]?.epIndex, name: l.history[0]?.items?.[0]?.name }))"
    )
  ),
  { ep: '自檢第02集', line: 0, ep2: 1, name: '自檢影片甲' }
)

await goto('#/library', '收藏與歷史')
check('收藏頁顯示 1 張收藏卡', await evalJs("document.querySelectorAll('.vod-card').length"), 1)
check(
  '收藏頁副標題報出收藏數與歷史數',
  await evalJs("document.querySelector('.page-sub')?.textContent ?? ''"),
  (v) => /收藏 1 部/.test(String(v)) && /觀看記錄 1 條/.test(String(v))
)

await evalJs(
  "[...document.querySelectorAll('.chips .chip')].find(c => c.textContent.includes('觀看歷史')).click()"
)
const histRows = await waitFor("document.querySelectorAll('.history-row').length", (v) => v >= 1)
check('歷史欄列出 1 條記錄', histRows, 1)
check(
  '歷史行裡有繼續觀看按鈕',
  await evalJs(
    "[...document.querySelectorAll('.history-actions .btn')].some(b => b.textContent.includes('繼續觀看'))"
  ),
  true
)

// 首頁的「繼續觀看」用的就是同一份歷史
await goto('#/', '')
check('首頁出現繼續觀看區塊', await evalJs("document.querySelectorAll('.continue-card').length"), 1)

// 取消收藏，確認能回到 0
await goto('#/library', '收藏與歷史')
await evalJs("document.querySelector('.vod-card .btn-ghost')?.click()")
const afterRemove = await waitFor("document.querySelectorAll('.vod-card').length", (v) => v === 0)
check('取消收藏後收藏清零', afterRemove, 0)

// 同一部劇換個源再看一次：歷史裡應該還是**一條**，並且給出可切換的源
await evalJs("location.hash = '#/play/self_cms_tpl/1/0/0'")
await waitFor("document.querySelectorAll('.player-stage video').length", (v) => v >= 1, 15000)
const mergedCount = await waitFor(
  "window.api.library.get().then(l => l.history.length)",
  (v) => v === 1,
  10000
)
check('同一部劇在兩個源上只算一條歷史', mergedCount, 1)
check(
  '這條歷史裡收著兩個源的記錄',
  JSON.parse(
    await evalJs(
      "window.api.library.get().then(l => JSON.stringify({ n: l.history[0]?.items?.length ?? 0, src: (l.history[0]?.items ?? []).map(i => i.siteKey).sort().join(',') }))"
    )
  ),
  (v) => v.n === 2 && v.src === 'self_cms_base,self_cms_tpl'
)

await goto('#/library', '收藏與歷史')
await evalJs(
  "[...document.querySelectorAll('.chips .chip')].find(c => c.textContent.includes('觀看歷史')).click()"
)
const srcChips = await waitFor("document.querySelectorAll('.history-sources .chip').length", (v) => v === 2)
check('歷史行上給出兩個源可以切換', srcChips, 2)
check('兩個源時歷史仍然只有一行', await evalJs("document.querySelectorAll('.history-row').length"), 1)

check(
  '收藏與歷史全程沒有 JS 異常',
  pageErrors.filter((e) => !/hls|manifest|frag|MEDIA_ERR|影片|網路/i.test(e)),
  []
)

console.log('\n[10/13] AI 劇情總結（點選才請求）')

check(
  'window.api.ai.summarize 是函式',
  await evalJs('typeof window.api.ai?.summarize'),
  'function'
)

check(
  'window.api.ai.summarizeVisual 是函式（看片模式）',
  await evalJs('typeof window.api.ai?.summarizeVisual'),
  'function'
)

// 有人在設定裡填過真 Key 時，這裡刻意**不**發請求：自檢不該花使用者的錢，
// 也不該依賴外網。所以只按「有沒有 Key」分別斷言介面該有的樣子。
const hasKey = JSON.parse(
  await evalJs(
    "window.api.settings.get().then((s) => JSON.stringify(Boolean((s.ai?.apiKey ?? '').trim())))"
  )
)

if (!hasKey) {
  // 沒 Key 時主程序在發請求之前就拋了，這條同時證明它不會偷偷聯網
  const noKey = await evalJs(
    "window.api.ai.summarize({ vodName: '自檢影片甲', epName: '第01集', epIndex: 0, epTotal: 2 })" +
      ".then(() => 'ok', (e) => e.message)"
  )
  check('沒配 API Key 時給出明確提示', /還沒有配置 DeepSeek API Key/.test(noKey), true)
}

await goto('#/play/self_cms_base/1/0/1', '自檢影片甲')
await waitFor("document.querySelectorAll('.ai-block').length", (v) => v >= 1)

const ai = JSON.parse(
  await evalJs(`JSON.stringify({
    blocks: document.querySelectorAll('.ai-block').length,
    sub: document.querySelector('.ai-sub')?.textContent?.trim() ?? '',
    hint: document.querySelector('.ai-hint')?.textContent?.trim() ?? '',
    primary: document.querySelector('.ai-head .btn-primary')?.textContent?.trim() ?? '',
    disabled: document.querySelector('.ai-head .btn')?.disabled ?? null,
    body: document.body.innerText.replace(/\\s+/g, ' ').slice(0, 160),
    hash: location.hash,
    title: document.querySelector('.page-title')?.textContent?.trim() ?? '',
    afterUrl: (() => {
      const url = document.querySelector('.player-url')
      const block = document.querySelector('.ai-block')
      if (!url || !block) return false
      return Boolean(url.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING)
    })()
  })`)
)

check('AI 區塊只出現一次', ai.blocks, 1)
console.log(`    （診斷）頁面開頭：${ai.body}`)
console.log(`    （診斷）hash=${ai.hash} title=${ai.title}`)
check('AI 區塊排在影片地址下面', ai.afterUrl, true)
check('區塊說明寫明點了才開始', /點了才開始/.test(ai.sub), true)
check('主動作是「看一遍再總結」而不是純文字推斷', /看一遍再總結/.test(ai.primary), true)

if (hasKey) {
  check('配了 Key 時按鈕可以點', ai.disabled, false)
  check('配了 Key 時不顯示設定引導', /還沒有配置/.test(ai.hint), false)
  check('開始時說明會抽幀、以及畫面沒有聲音', /抓一張畫面/.test(ai.hint) && /沒有聲音/.test(ai.hint), true)
} else {
  check('沒配 Key 時按鈕是禁用的', ai.disabled, true)
  check('沒配 Key 時給出設定入口', /設定/.test(ai.hint), true)
}

console.log('\n[11/13] 解析介面（本地樁：讀分享頁 / 兜底問介面 / 壞的排後面）')

// 這一段的樁都在本地，不碰外網。跑完只刪自己加的那兩條，不碰你自己的解析介面。
const existingParses = JSON.parse(
  await evalJs('window.api.parse.list().then(l => JSON.stringify(l.map(p => p.url)))')
)
const PARSE_OK = `${BASE}/parse-api?url=`
const PARSE_BAD = `${BASE}/parse-bad?url=`

/** resolve 一次，只把關心的幾個欄位帶回來（attempts 太長） */
const resolveOne = async (url, options) => {
  const raw = await evalJs(
    `window.api.parse.resolve(${JSON.stringify(url)}, ${JSON.stringify(options ?? {})}).then(r => JSON.stringify(r))`
  )
  const r = JSON.parse(raw)
  return {
    ok: r.ok,
    url: r.url,
    direct: r.direct,
    who: r.parseName,
    n: r.attempts.length,
    err: r.error,
    tries: r.attempts.map((a) => (a.ok ? 'ok' : a.name)).join(',')
  }
}

// 0. 自檢配置裡自己帶了一條 parses：「自檢解析」。它應該跟著配置源一起出現在列表裡，
//    來源標成 config（這條介面地址在樁上是故意不存在的，正好順便看看會不會被判失敗）。
const fromConfig = JSON.parse(
  await evalJs(
    'window.api.parse.list().then(l => JSON.stringify(l.filter(p => p.origin === "config").map(p => p.name)))'
  )
)
check('配置裡帶的解析介面會出現在列表裡', fromConfig, ['自檢解析'])

// 1. 本來就是直連網址的，不該白跑一趟解析
const asDirect = await resolveOne(MEDIA)
check('直連網址原樣返回、標成 direct', { ok: asDirect.ok, direct: asDirect.direct, url: asDirect.url }, {
  ok: true,
  direct: true,
  url: MEDIA
})
check('直連網址不做任何嘗試', asDirect.n, 0)

// 2. 分享頁把地址寫在腳本裡 —— 應用自己讀一遍就夠，用不到解析介面
const easy = await resolveOne(`${BASE}/share/easy`)
check('分享頁裡能直接讀出 m3u8', { ok: easy.ok, url: easy.url }, { ok: true, url: MEDIA })
check('這條路標成「直接從播放頁裡取」', easy.who, '直接從播放頁裡取')

// 3. 什麼都讀不出來的分享頁，必須靠解析介面兜底
await evalJs(
  `window.api.parse.add(${JSON.stringify({ name: '自檢解析（可用）', url: PARSE_OK, flags: [] })})`
)
await evalJs(
  `window.api.parse.add(${JSON.stringify({ name: '自檢解析（停用）', url: PARSE_BAD, flags: [] })})`
)
const hard = await resolveOne(`${BASE}/share/hard`)
check('讀不出來時兜底問解析介面', { ok: hard.ok, url: hard.url }, { ok: true, url: `${BASE}/media/live2.m3u8` })
check('用的是那個可用的介面', hard.who, '自檢解析（可用）')
// 這條證明它是「輪詢」而不是隻問一條 —— 至少走了「自己讀一遍 + 問介面」兩條路子
check('兜底時會往下輪詢，不是隻問一條就放棄', hard.n > 1, true)

// 3b. 失敗輪詢 + 可用性排行：只留那條停用的介面，應當被真的問一遍並且記下失敗；
//     再把可用的加回來，下一次就應當繞過失敗的那條、直接用可用的。
await evalJs(`window.api.parse.remove(${JSON.stringify(PARSE_OK)})`)
const onlyBad = await resolveOne(`${BASE}/share/hard`)
check('只剩壞介面時如實報失敗', onlyBad.ok, false)
check('壞介面確實被問過一遍（不是跳過了事）', /自檢解析（停用）/.test(onlyBad.tries), true)

await evalJs(
  `window.api.parse.add(${JSON.stringify({ name: '自檢解析（可用）', url: PARSE_OK, flags: [] })})`
)
const afterFail = await resolveOne(`${BASE}/share/hard`)
check('失敗過的介面沉到後面，下次直接用成功過的', afterFail.who, '自檢解析（可用）')

// 4. 壞介面會被標成失敗，並且排到後面去
const badTest = JSON.parse(
  await evalJs(`window.api.parse.test(${JSON.stringify(PARSE_BAD)}).then(r => JSON.stringify(r))`)
)
check('停用的介面被測出失敗', badTest.ok, false)
check('失敗原因寫清楚了', /介面已停用|沒有拿到/.test(badTest.error ?? ''), true)

const afterTests = JSON.parse(
  await evalJs(
    `window.api.parse.list().then(l => JSON.stringify(l.filter(p => p.url === ${JSON.stringify(PARSE_BAD)})[0]))`
  )
)
check('失敗一次會記進戰績', afterTests.stat.fail >= 1, true)

// 戰績是分開記的：成功過的那條記 ok，失敗過的那條記 fail。
// （「誰排在誰前面」不在這裡斷言 —— parse.list() 給的是插入順序，
//  真正的排行走的是 resolve 時的 orderParses()，上面 3b 已經用實際解析結果驗過了。）
const allStats = JSON.parse(
  await evalJs(
    `window.api.parse.list().then(l => JSON.stringify(Object.fromEntries(l.map(p => [p.url, p.stat]))))`
  )
)
check(
  '戰績分開記：成功過的記 ok、失敗過的記 fail、而且不互相汙染',
  {
    okOk: allStats[PARSE_OK]?.ok >= 1,
    okFail: allStats[PARSE_OK]?.fail,
    badFail: allStats[PARSE_BAD]?.fail >= 1,
    badOk: allStats[PARSE_BAD]?.ok
  },
  { okOk: true, okFail: 0, badFail: true, badOk: 0 }
)

// 5. 收拾乾淨：只刪自己加的那兩條
for (const url of [PARSE_OK, PARSE_BAD]) {
  await evalJs(`window.api.parse.remove(${JSON.stringify(url)})`)
}
const leftOver = JSON.parse(
  await evalJs('window.api.parse.list().then(l => JSON.stringify(l.map(p => p.url)))')
)
check('跑完沒有留下自檢用的解析介面', leftOver, existingParses)

console.log('\n[12/13] 首頁內容位（配置裡的 home.sections 優先）')
const homeSections = JSON.parse(
  await evalJs(
    `window.api.home.sections(true).then(s => JSON.stringify(s.map(x => ({ title: x.title, origin: x.origin, siteKey: x.siteKey ?? null, n: x.items.length, first: x.items[0]?.vod_name ?? null, error: x.error ?? null }))))`
  )
)
check(
  '配置裡寫了幾條就是幾條（走的是 tvboxDesktop.home.sections 這個名稱空間）',
  homeSections.map((s) => s.title),
  ['自檢·最近更新（按站點 key）', '自檢·分類推薦（按中文名 + 指定分類）', '自檢·寫了個不存在的源']
)
check('來自配置的內容位標成 config 而不是走預設', homeSections.map((s) => s.origin), ['config', 'config', 'config'])
// 不指定 typeId 時拉的是「最近更新」（ac=detail&pg=1，不帶 t）
check('按站點 key 找得到源並拉到內容', homeSections[0].siteKey === 'self_cms_base' && homeSections[0].n > 0, true)
// 配置裡寫的是中文名，得能對上站點
check('按中文名也能找到源', homeSections[1].siteKey, 'self_cms_tpl')
// 指定了 typeId 就得走分類瀏覽的地址（樁上 t=6 返回的是「自檢分類片6第N頁之M」）
check(
  '指定了分類就按分類拉，而不是拿最近更新糊弄',
  /^自檢分類片6第1頁之\d+$/.test(homeSections[1].first ?? ''),
  true
)
check(
  '寫錯的源只讓那一行報錯，不拖累別的行',
  homeSections[2].n === 0 && /這個站點不存在/.test(homeSections[2].error ?? ''),
  true
)

// 介面：首頁得真的把內容位畫出來。寫錯的第三條沒有內容、只有一行錯誤文字，
// 所以只有兩行 .home-row —— 這本身就說明錯誤的那條沒把別人帶壞。
await goto('#/', 'TVBox Desktop')
await sleep(600)
const homeDom = JSON.parse(
  await evalJs(
    `JSON.stringify({ rows: document.querySelectorAll('.home-row').length, cards: document.querySelectorAll('.home-row .vod-card').length, first: document.querySelector('.home-row .vod-card-title')?.textContent?.trim() ?? '' })`
  )
)
check('首頁把拉到的內容位畫成了兩條橫排（寫錯的那條只有文字）', homeDom.rows, 2)
check('內容位裡的卡片真的渲染出來了', homeDom.cards > 0, true)
check('第一條卡片有片名', homeDom.first.length > 0, true)

console.log('\n[13/13] 外部播放器（檢測 + 兜底的地址校驗）')
// 這一步在每臺機器上的結果都不一樣（誰的電腦上裝了什麼播放器就有什麼），
// 所以只能斷言「形狀對」和「非法輸入會被擋住」，不能斷言找到幾個。
const localPlayers = JSON.parse(await evalJs('window.api.player.detect().then(p => JSON.stringify(p))'))
check('檢測本機播放器返回的是陣列', Array.isArray(localPlayers), true)
check(
  '檢測出來的每一條都有名字和路徑',
  localPlayers.every(
    (p) => typeof p.name === 'string' && p.name.length > 0 && typeof p.path === 'string' && p.path.length > 0
  ),
  true
)
check(
  '檢測出來的都是 exe',
  localPlayers.every((p) => /\.exe$/i.test(p.path)),
  true
)
// openInPlayer 先校驗協議、再去找播放器，所以這條不會真的彈出播放器視窗
const badProtocol = await evalJs(
  `window.api.player.open('javascript:alert(1)', '').then(() => 'opened', (e) => String(e && e.message))`
)
check('外部播放器不認的協議會被擋住', /不是受支援的協議/.test(badProtocol), true)

// 介面：設定頁那塊的按鈕得在，點了之後得給出「找到 N 個」或「一個都沒找到」
await goto('#/settings', '設定')
const playerDom = JSON.parse(
  await evalJs(
    `(() => {
       const label = [...document.querySelectorAll('.field > label')].find((e) => e.textContent.trim() === '本機播放器')
       const btn = label?.parentElement?.querySelector('button')
       if (!btn) return JSON.stringify({ btn: false })
       btn.click()
       return JSON.stringify({ btn: true, text: btn.textContent.trim() })
     })()`
  )
)
check('設定頁有「檢測本機播放器」按鈕', playerDom.btn && /檢測本機播放器/.test(playerDom.text ?? ''), true)
await sleep(1200)
const playerResult = await evalJs(
  `(() => {
     const label = [...document.querySelectorAll('.field > label')].find((e) => e.textContent.trim() === '本機播放器')
     return label?.parentElement?.querySelector('.fs-12')?.textContent?.trim() ?? ''
   })()`
)
check('點完會給出結果，而不是一直轉圈', /找到 \d+ 個|一個都沒找到/.test(playerResult), true)
console.log(`    （診斷）本機播放器：${localPlayers.length} 個，介面提示：${playerResult}`)

// 把使用者原本的收藏與觀看記錄放回去。放在最後是因為 [10/13] 也會開播放頁、
// 也會往歷史裡寫一條。
await evalJs('window.api.library.clearFavorites()')
await evalJs('window.api.library.clearHistory()')
for (const f of [...(libraryBackup.favorites ?? [])].reverse()) {
  await evalJs(`window.api.library.toggleFavorite(${JSON.stringify(f)})`)
}
for (const g of [...(libraryBackup.history ?? [])].reverse()) {
  for (const h of [...(g.items ?? [])].reverse()) {
    await evalJs(`window.api.library.record(${JSON.stringify(h)})`)
  }
}
const restored = JSON.parse(
  await evalJs(
    'window.api.library.get().then(l => JSON.stringify({ fav: l.favorites.length, hist: l.history.length, histItems: l.history.reduce((n, g) => n + g.items.length, 0) }))'
  )
)
const before = {
  fav: (libraryBackup.favorites ?? []).length,
  items: (libraryBackup.history ?? []).reduce((n, g) => n + (g.items?.length ?? 0), 0)
}
console.log(
  `\n已還原你原本的收藏與觀看記錄：${restored.fav} 部收藏 / ${restored.histItems} 條歷史` +
    `（分組後 ${restored.hist} 組；原來 ${before.fav} / ${before.items}）`
)
if (restored.fav !== before.fav || restored.histItems !== before.items) {
  console.log('  ⚠️ 還原後的條數和原來對不上，請檢查')
}

const failed = checks.filter((c) => !c.pass)
console.log(`\n結果：${checks.length - failed.length}/${checks.length} 透過`)
if (failed.length) console.log('失敗項：' + failed.map((f) => f.name).join('、'))

ws.close()
stub.close()
process.exit(failed.length ? 1 : 0)
