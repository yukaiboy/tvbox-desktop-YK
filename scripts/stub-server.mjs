/**
 * 本地樁伺服器：給自檢腳本和手工除錯提供可判定的假資料。
 *
 * 單獨啟動（會一直掛著，方便手工點介面看效果）：
 *   node scripts/stub-server.mjs
 *
 * 被 scripts/selftest.mjs 複用：
 *   import { createStub, BASE, MEDIA } from './stub-server.mjs'
 */
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'

export const PORT = 8899
export const BASE = `http://127.0.0.1:${PORT}`
export const MEDIA = `${BASE}/media/live.m3u8`

/** 1x1 透明 PNG，兜底用（真實站點偶爾會給個 1x1 追蹤畫素） */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)

/**
 * 海報佔點陣圖。用 SVG 而不是真圖，是為了截圖裡能看出「這張圖是哪部片的」，
 * 否則一片純色塊根本分不清是海報還是渲染壞了。
 */
const posterSvg = (title, n) => `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="450" viewBox="0 0 300 450">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#F2F5FA"/><stop offset="1" stop-color="#D6DEEC"/>
    </linearGradient>
  </defs>
  <rect width="300" height="450" fill="url(#g)"/>
  <circle cx="150" cy="176" r="64" fill="#C2CDDE" opacity="0.5"/>
  <text x="150" y="202" font-size="60" text-anchor="middle" fill="#57667F" font-family="Microsoft YaHei, sans-serif">${n}</text>
  <text x="150" y="322" font-size="23" text-anchor="middle" fill="#3C4A61" font-family="Microsoft YaHei, sans-serif">${title}</text>
  <text x="150" y="356" font-size="14" text-anchor="middle" fill="#7B889D" font-family="Microsoft YaHei, sans-serif">本地自檢 · 佔位海報</text>
</svg>`

/** 注意：這裡必須用字串拼接而不是模板字面量，`$$$` 在模板裡會被吃掉一個 `$` */
export const PLAY_A = ['自檢第01集$' + MEDIA, '自檢第02集$' + MEDIA, '自檢第03集$' + MEDIA].join('#')
export const PLAY_B = ['自檢第01集$' + MEDIA, '自檢第02集$' + MEDIA].join('#')
export const PLAY_FROM = '自檢線路1$$$自檢線路2'
export const PLAY_URL = PLAY_A + '$$$' + PLAY_B

export const POSTER_1 = `${BASE}/poster-1.svg`
export const POSTER_2 = `${BASE}/poster-2.svg`

export const MEDIA_2 = `${BASE}/media/live2.m3u8`
/** 故意 404 的地址，用來驗證線路體檢能把失效連結標出來、並把整個頻道藏起來 */
export const DEAD_MEDIA = `${BASE}/media/dead.m3u8`

/**
 * 直播源的兩個變體，用來驗證兩種格式都能吃：
 *   · LIVE_TXT —— 國內常見的 txt（分組,#genre#）
 *   · LIVE_M3U —— 標準 #EXTM3U
 * 兩邊都放了「自檢衛視」，用來驗證同一頻道跨源合併成一張卡、卡上列多條線路。
 * m3u 那邊還多一個「自檢停播臺」，它唯一的線路指向 404，用來驗證死頻道會被藏起來。
 */
export const LIVE_TXT = [
  '央影片道,#genre#',
  `CCTV-1 綜合,${MEDIA}`,
  `CCTV-2 財經,${MEDIA}`,
  '自檢衛視,#genre#',
  `自檢衛視,${MEDIA}`,
  `自檢衛視,${MEDIA_2}`
].join('\n')

export const LIVE_M3U = [
  '#EXTM3U',
  `#EXTINF:-1 tvg-name="自檢衛視" group-title="自檢衛視",自檢衛視`,
  MEDIA,
  `#EXTINF:-1 tvg-id="doc" tvg-name="自檢紀錄" group-title="紀錄頻道" tvg-logo="${POSTER_1}",自檢紀錄`,
  MEDIA,
  `#EXTINF:-1 tvg-name="自檢停播臺" group-title="自檢停播",自檢停播臺`,
  DEAD_MEDIA
].join('\n')

export const CMS_ITEMS = [
  {
    vod_id: 1,
    vod_name: '自檢影片甲',
    vod_pic: POSTER_1,
    vod_remarks: '更新至 03',
    vod_year: '2024',
    type_name: '自檢劇'
  },
  {
    vod_id: 2,
    vod_name: '自檢影片乙',
    vod_pic: POSTER_2,
    vod_remarks: '完結',
    vod_year: '2023',
    type_name: '自檢片'
  }
]

/**
 * 只在「真關鍵詞搜尋」時多塞兩條解說條目，用來驗證渲染層的解說過濾。
 * 連通性測試（wd 為空或「測試」）不帶它們，否則會把「正常，返回 2 條」的斷言搞亂。
 *
 * 兩條分別覆蓋兩種識別線索：
 *   · COMMENTARY_ITEM     片名裡就帶「電影解說」
 *   · COMMENTARY_ITEM_2   片名完全乾淨，只有 vod_class 是「影視解說」
 */
export const COMMENTARY_ITEM = {
  vod_id: 99,
  vod_name: '自檢影片甲[電影解說]',
  vod_pic: POSTER_1,
  vod_remarks: '解說',
  vod_year: '2024',
  type_name: '影視解說'
}

export const COMMENTARY_ITEM_2 = {
  vod_id: 98,
  // 片名刻意避開 COMMENTARY_RE 裡的每一個詞（「解讀」不等於「解說」/「拆解」），
  // 只有 type_name 能識破它
  vod_name: '自檢影片乙深度解讀',
  vod_pic: POSTER_2,
  vod_remarks: '解說',
  vod_year: '2024',
  type_name: '影視解說'
}

/** 樁裡的全部條目（含解說），供詳情頁兜底 */
const ALL_ITEMS = [...CMS_ITEMS, COMMENTARY_ITEM, COMMENTARY_ITEM_2]

export const DETAIL_EXTRA = {
  vod_content: '自檢簡介：這是一部用於端到端驗證的假影片。',
  vod_play_from: PLAY_FROM,
  vod_play_url: PLAY_URL
}

/** 最近一次請求的請求頭，用於斷言自訂 header 透傳 */
export const state = { lastHeaders: null, lastTypes: [], lastPage: 0, classHits: 0, pageCalls: [], typeCalls: [] }

/**
 * 分類樹。故意做成兩層，而且把真實採集站裡那幾個「坑」照著搬了進來：
 *   - 電影片(1) 自己不返回任何東西，必須展開成葉子（動作片 6 / 喜劇片 7）；
 *   - `記錄片`(20) 掛在電影片下面，寫的是「記錄」不是「紀錄」——歸併時不能漏，
 *     也不能讓它留在電影裡；
 *   - `倫理片`(34) 也掛在電影片下面，是子分類而不是頂層，SKIP 必須沿著祖先鏈生效，
 *     整棵子樹都要被丟掉；
 *   - `短劇`(36) 掛在連續劇(2) 下面，要歸到短劇而不是電視劇；
 *   - `動畫片`(49) 掛在動漫片(4) 下面，要歸到動漫；
 *   - `電影解說`(35) 是頂層，命中 SKIP 的「解說」。
 */
export const CLASS_TREE = [
  { type_id: 1, type_name: '電影片', type_pid: 0 },
  { type_id: 6, type_name: '動作片', type_pid: 1 },
  { type_id: 7, type_name: '喜劇片', type_pid: 1 },
  { type_id: 20, type_name: '記錄片', type_pid: 1 },
  { type_id: 34, type_name: '倫理片', type_pid: 1 },
  { type_id: 2, type_name: '連續劇', type_pid: 0 },
  { type_id: 13, type_name: '國產劇', type_pid: 2 },
  { type_id: 36, type_name: '短劇', type_pid: 2 },
  { type_id: 3, type_name: '綜藝片', type_pid: 0 },
  { type_id: 25, type_name: '大陸綜藝', type_pid: 3 },
  { type_id: 4, type_name: '動漫片', type_pid: 0 },
  { type_id: 49, type_name: '動畫片', type_pid: 4 },
  { type_id: 35, type_name: '電影解說', type_pid: 0 }
]

const TYPE_NAME = new Map(CLASS_TREE.map((c) => [c.type_id, c.type_name]))

/**
 * 分類瀏覽每頁給兩條。vod_id 裡帶上 type_id，這樣「全部」（每葉子各發一次請求）
 * 拿回來的條目不會因為 id 相同被去重掉；片名裡也帶 type_id，方便斷言
 * 「這一條到底是哪個子分類查出來的」。
 */
export const categoryItems = (page, typeId) =>
  [1, 2].map((n) => ({
    vod_id: 600 + typeId * 100 + page * 10 + n,
    vod_name: `自檢分類片${typeId}第${page}頁之${n}`,
    vod_pic: n === 1 ? POSTER_1 : POSTER_2,
    vod_remarks: `第 ${page} 頁`,
    type_name: TYPE_NAME.get(typeId) ?? String(typeId)
  }))

const listItems = (items) =>
  items
    .map(
      (i) =>
        `<li><h3><a href="/detail/${i.vod_id}">${i.vod_name}</a></h3>` +
        `<img src="/poster-${i.vod_id}.svg"><span class="note">${i.vod_remarks}</span></li>`
    )
    .join('')

export function createStub() {
  return createServer((req, res) => {
    const url = new URL(req.url, BASE)
    state.lastHeaders = req.headers
    const json = (payload) => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(payload))
    }
    const html = (body) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><title>自檢頁面</title></head><body>${body}</body></html>`
      )
    }

    /**
     * 蘋果CMS 搜尋用的條目集合。走真關鍵詞時額外帶上兩條解說條目，
     * 讓「無 ids 的探測請求」和「真搜尋」拿到不同的結果。
     */
    const searchHits = (wd) => {
      if (!wd || wd === '測試') return [...CMS_ITEMS]
      const base = CMS_ITEMS.filter((i) => i.vod_name.includes(wd))
      return base.length ? [...base, COMMENTARY_ITEM, COMMENTARY_ITEM_2] : base
    }

    /**
     * 網頁規則站的列表頁沒有分類欄位，應用那邊也拿不到 type_name
     * （searchHtml 寫的是 type_name: ''），所以這裡不放解說條目——
     * 放了就是在測一個現實中不存在的場景。
     */
    const htmlHits = (wd) => {
      if (!wd || wd === '測試') return [...CMS_ITEMS]
      return CMS_ITEMS.filter((i) => i.vod_name.includes(wd))
    }

    if (url.pathname === '/api.php/provide/vod') {
      const ids = url.searchParams.get('ids') ?? ''
      if (ids) {
        json({
          code: 1,
          msg: 'ok',
          list: CMS_ITEMS.filter((i) => String(i.vod_id) === ids).map((i) => ({ ...i, ...DETAIL_EXTRA }))
        })
        return
      }

      const ac = url.searchParams.get('ac') ?? ''
      const types = url.searchParams.getAll('t').filter(Boolean)

      // 分類列表：不帶 t 的 ac=list 才是要分類樹
      if (ac === 'list' && !types.length) {
        state.classHits += 1
        json({ code: 1, msg: 'ok', class: CLASS_TREE })
        return
      }

      // 分類瀏覽：帶 t 的請求。真實採集站每頁固定 20 條而應用 limit 是 30，
      // 所以樁必須自己報 pagecount —— 應用要讀這個欄位，不能靠「本頁滿沒滿」猜。
      if (types.length) {
        const pg = Number(url.searchParams.get('pg') ?? '1') || 1
        // 真實蘋果CMS 對同一個 t 只認一個值（重複 t 是「最後一個生效」而不是 OR），
        // 所以樁也按第一個 t 決定返回哪一批條目——多個 t 同時出現就說明
        // 呼叫方搞錯了，自檢會因此拿到不匹配的片名而失敗。
        const typeId = Number(types[0])
        const list = categoryItems(pg, typeId)
        state.lastTypes = types
        state.lastPage = pg
        state.pageCalls.push(pg)
        state.typeCalls.push([...types])
        json({
          code: 1,
          msg: 'ok',
          page: pg,
          pagecount: 3,
          limit: 20,
          total: 6,
          list
        })
        return
      }

      // 無 ids 的請求既用於連通性測試也用於搜尋；樁不真按關鍵詞過濾，
      // 否則「用測試關鍵詞發探測請求」會因為樁裡沒有這個片名而誤判失敗。
      const wd = url.searchParams.get('wd') ?? ''
      json({ code: 1, msg: 'ok', page: 1, list: searchHits(wd) })
      return
    }

    if (url.pathname === '/api-bad.php/provide/vod') {
      json({ code: 0, msg: '介面已停用', list: [] })
      return
    }

    if (url.pathname === '/search') {
      const wd = decodeURIComponent(url.searchParams.get('wd') ?? '')
      html(`<ul class="result-list">${listItems(htmlHits(wd))}</ul>`)
      return
    }

    // ---------- 解析介面相關的樁 ----------
    // /share/easy：一個「DPlayer 殼」分享頁，地址明文寫在腳本裡 —— 應用自己讀一遍就能拿到，
    //   根本用不到解析介面。素博的真實分享頁就是這種。
    if (url.pathname === '/share/easy') {
      html(
        '<div id="dplayer"></div>' +
          '<script>' +
          `const vid = '${MEDIA}';` +
          "const player = new DPlayer({ container: document.getElementById('dplayer'), video: { url: vid } });" +
          '</script>'
      )
      return
    }

    // /share/hard：什麼都讀不出來的分享頁（只有一句外鏈腳本），必須靠解析介面兜底
    if (url.pathname === '/share/hard') {
      html('<div id="player"></div><script src="/player.js"></script>')
      return
    }

    if (url.pathname === '/player.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
      res.end("console.log('nothing to see here')\n")
      return
    }

    // /parse-api?url=…：一個「好」的解析介面，回 JSON
    if (url.pathname === '/parse-api') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ code: 1, msg: 'ok', url: MEDIA_2 }))
      return
    }

    // /parse-bad?url=…：一個「壞」的解析介面，用來驗證失敗的會排到後面
    if (url.pathname === '/parse-bad') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ code: 0, msg: '介面已停用' }))
      return
    }

    if (/^\/detail\/\d+$/.test(url.pathname)) {
      const id = Number(url.pathname.slice('/detail/'.length))
      const item = ALL_ITEMS.find((i) => i.vod_id === id)
      html(
        `<h1 class="detail-title">${item ? item.vod_name : '未知影片'}</h1>` +
          '<div class="detail-content">自檢簡介：網頁規則站的詳情頁。</div>' +
          `<div class="playlist"><a href="${MEDIA}">第01集</a><a href="${MEDIA}">第02集</a></div>`
      )
      return
    }

    if (url.pathname === '/live.txt') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      res.end(LIVE_TXT)
      return
    }

    if (url.pathname === '/live.m3u') {
      res.writeHead(200, { 'content-type': 'audio/x-mpegurl; charset=utf-8', 'cache-control': 'no-store' })
      res.end(LIVE_M3U)
      return
    }

    if (url.pathname === '/media/live.m3u8' || url.pathname === '/media/live2.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
      res.end(
        '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:6.0,\nseg0.ts\n#EXT-X-ENDLIST\n'
      )
      return
    }

    if (url.pathname === '/poster-1.svg' || url.pathname === '/poster-2.svg') {
      const n = url.pathname.endsWith('1.svg') ? 1 : 2
      const item = CMS_ITEMS.find((i) => i.vod_id === n)
      res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'no-store' })
      res.end(posterSvg(item.vod_name, n === 1 ? '甲' : '乙'))
      return
    }

    if (url.pathname === '/p1.png' || url.pathname === '/p2.png') {
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
      res.end(PNG)
      return
    }

    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
  })
}

export const listen = (server) => new Promise((r) => server.listen(PORT, '127.0.0.1', r))

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createStub()
  await listen(server)
  console.log(`本地樁伺服器已啟動：${BASE}`)
  console.log(`  蘋果CMS 介面   ${BASE}/api.php/provide/vod`)
  console.log(`  分類樹         ${BASE}/api.php/provide/vod?ac=list`)
  console.log(`  分類瀏覽       ${BASE}/api.php/provide/vod?ac=detail&t=6&t=7&pg=1`)
  console.log(`  網頁規則站     ${BASE}/search?wd=自檢`)
  console.log(`  詳情頁         ${BASE}/detail/1`)
  console.log(`  假直播流       ${MEDIA}`)
  console.log(`  直播源 txt     ${BASE}/live.txt`)
  console.log(`  直播源 m3u     ${BASE}/live.m3u`)
  console.log('按 Ctrl+C 結束。')
}
