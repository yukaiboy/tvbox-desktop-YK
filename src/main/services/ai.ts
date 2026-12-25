import type { AiFrame, AiSummaryInput, AiSummaryResult } from '@shared/types'
import { getSettings } from './settings'
import { toTraditional } from './zhConvert'

/**
 * 用 DeepSeek 給「當前這一集」寫一段劇情總結。兩條路：
 *
 * 1. summarizeEpisode()       只看文字資料。站點側只給得到整部劇的資料
 *                             （片名 / 型別 / 演員 / 簡介），沒有分集字幕，
 *                             所以模型只能在自己已有的劇集知識上推。不靠譜。
 * 2. summarizeEpisodeVisual() 渲染程序從正在播的 <video> 上按 20 秒一幀抽出畫面
 *                             （utils/frames.ts），這裡把它們按時間順序交給
 *                             deepseek-flash —— 它是多模態的，能真的「看」。
 *                             提示詞裡寫死了這次沒有聲音，不許編對白。
 *
 * 想換成別的 OpenAI 相容服務，改設定頁裡的 baseUrl 和 model 就行。
 * 注意視覺只有 deepseek-flash 支援，deepseek-v4-pro 會拒圖。
 */

const OFFICIAL_BASE = 'https://api.deepseek.com'
const DEFAULT_MODEL = 'deepseek-flash'
/** 純文字那條路很快 */
const TIMEOUT = 90_000
/** 視覺那條路要傳幾十張圖，基線給寬一點，再按幀數往上加（上限見下面） */
const VISUAL_TIMEOUT = 120_000
const VISUAL_TIMEOUT_MAX = 300_000
/** 單次請求最多塞多少幀，防止一次性把 600 的介面上限撞穿 */
const MAX_FRAMES = 140

const SYSTEM_TEXT = [
  '你是一箇中文影視劇劇情助手。使用者會給你一部劇（或番劇、綜藝、動漫）的資料，以及他當前正在看的集數。',
  '請針對「這一集」輸出內容，不要複述整部劇的簡介。',
  '',
  '輸出格式（純文字，不要用 Markdown 標題符號）：',
  '第一段：用 2 到 4 句話說清這一集講了什麼。',
  '然後另起一行寫「本集看點」，下面用「- 」列 3 到 5 條。',
  '',
  '硬性要求：',
  '1. 如果資料不足以確定這一集的具體情節，就在第一段裡如實說明「僅憑現有資料無法確定這一集的具體情節」，然後只寫你能推斷的內容，絕對不要編造具體的人物、臺詞或事件。',
  '2. 不要寫「好的」「以下是」這類客套話。',
  '3. 不要重複使用者給你的原始資料。',
  '4. 全文控制在 400 字以內，用簡體中文。'
].join('\n')

const SYSTEM_VISUAL = [
  '你是一箇中文影視劇劇情解說。使用者會給你一部劇集的資料，以及**按時間順序從這一集裡抽出來的畫面**——每張圖前面標著它在片中的時間點。',
  '你要根據這些畫面寫出這一集實際發生了什麼，而不是根據劇名去猜。',
  '',
  '輸出格式（純文字，不要用 Markdown 標題符號）：',
  '第一段：用 3 到 6 句話說清這一集的劇情走向，按時間順序。',
  '然後另起一行寫「劇情節點」，下面用「- [時間] 內容」的形式列 4 到 8 條關鍵節點。把相鄰的畫面合併成一條，不要一幀一條。',
  '然後另起一行寫「本集看點」，下面用「- 」列 2 到 4 條。',
  '',
  '硬性要求：',
  '1. 這些畫面是每 20 秒抽一幀得到的，而且**沒有聲音**。所以：畫面上出現字幕或文字時可以照實引用；但**不要編造對白、人物姓名，或畫面上根本看不到的情節**；只描述你確實從畫面裡看到的東西，拿不準的地方就明說看不出來。',
  '2. 如果畫面幾乎全是片頭、黑屏、靜態圖或者內容高度重複，就在第一段裡直接說明「這一集抽到的畫面資訊量很少」，不要硬編。',
  '3. 不要寫「好的」「以下是」這類客套話，不要重複使用者給你的資料。',
  '4. 全文控制在 600 字以內，用簡體中文。'
].join('\n')

function nonEmpty(label: string, value?: string): string {
  const text = (value ?? '').trim()
  return text ? `${label}：${text}` : ''
}

function buildUser(input: AiSummaryInput): string {
  const meta = [
    nonEmpty('片名', input.vodName),
    nonEmpty('型別', input.typeName),
    nonEmpty('年份', input.year),
    nonEmpty('地區', input.area),
    nonEmpty('導演', input.director),
    nonEmpty('演員', input.actor),
    nonEmpty('評分', input.score),
    nonEmpty('備註', input.remarks)
  ].filter(Boolean)

  const total = input.epTotal > 0 ? input.epTotal : '?'
  const line = input.lineName ? `，線路「${input.lineName}」` : ''
  const episode = `當前正在看：${input.epName}（第 ${input.epIndex + 1} 集 / 共 ${total} 集${line}）`

  const intro = (input.content ?? '').trim()

  return [
    '【影片資料】',
    meta.join('\n'),
    '',
    episode,
    intro ? `\n【整部劇的簡介】\n${intro.slice(0, 1200)}` : ''
  ]
    .filter((part) => part !== '')
    .join('\n')
}

/** 把秒數寫成 mm:ss，給模型當時間錨點 */
function stamp(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  const m = Math.floor(s / 60)
  return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: string } }

function buildVisualUser(input: AiSummaryInput, frames: AiFrame[]): ContentBlock[] {
  const blocks: ContentBlock[] = [
    { type: 'text', text: buildUser(input) },
    {
      type: 'text',
      text: `\n【按時間順序抽取的畫面】共 ${frames.length} 幀，每幀前標著它在片中的時間點。`
    }
  ]
  for (const frame of frames) {
    blocks.push({ type: 'text', text: `[${stamp(frame.t)}]` })
    blocks.push({
      type: 'image_url',
      // detail:'low' 會先縮到 512×512 再推理，省錢也更快；這些圖本來就只有 512 寬
      image_url: { url: `data:image/jpeg;base64,${frame.b64}`, detail: 'low' }
    })
  }
  return blocks
}

interface ApiChoice {
  message?: { content?: string }
}
interface ApiUsage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
}
interface ApiResponse {
  choices?: ApiChoice[]
  usage?: ApiUsage
  error?: { message?: string; type?: string }
}

/** 把 HTTP 狀態碼翻譯成人能看懂的話 */
function explainStatus(status: number, detail: string): string {
  if (status === 401) return 'DeepSeek 說這個 API Key 不對（401）。去「設定 → AI 總結」裡檢查一下。'
  if (status === 402) return 'DeepSeek 賬戶餘額不足（402），去 platform.deepseek.com 充值後再試。'
  if (status === 404) return `模型名可能不對（404）。${detail}`
  if (status === 413) return '這次傳的畫面太多了，介面拒收（413）。把「抽幀間隔」調大一點再試。'
  if (status === 429) return '請求太頻繁被限流了（429），等一會兒再試。'
  if (status >= 500) return `DeepSeek 服務端出錯（HTTP ${status}），稍後再試。`
  return `DeepSeek 返回了 HTTP ${status}。${detail}`
}

interface Config {
  apiKey: string
  model: string
  base: string
  url: string
}

async function loadConfig(): Promise<Config> {
  const settings = await getSettings()
  const apiKey = (settings.ai?.apiKey ?? '').trim()
  if (!apiKey) {
    throw new Error('還沒有配置 DeepSeek API Key。去「設定 → AI 總結」裡填一下就能用了。')
  }
  const model = (settings.ai?.model ?? '').trim() || DEFAULT_MODEL
  const base = ((settings.ai?.baseUrl ?? '').trim() || OFFICIAL_BASE).replace(/\/+$/, '')
  return { apiKey, model, base, url: `${base}/chat/completions` }
}

interface CallOptions {
  system: string
  user: string | ContentBlock[]
  maxTokens: number
  timeout: number
}

async function callDeepSeek(cfg: Config, opts: CallOptions): Promise<AiSummaryResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeout)
  const startedAt = Date.now()

  let res: Response
  try {
    res = await fetch(cfg.url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${cfg.apiKey}`
      },
      body: JSON.stringify({
        model: cfg.model,
        messages: [
          { role: 'system', content: opts.system },
          { role: 'user', content: opts.user }
        ],
        // 寫摘要不需要思維鏈：關掉它，快很多也便宜很多
        thinking: { type: 'disabled' },
        max_tokens: opts.maxTokens,
        stream: false
      })
    })
  } catch (err) {
    const e = err as Error
    if (e.name === 'AbortError') {
      throw new Error(
        `等 DeepSeek 回覆超過 ${Math.round(opts.timeout / 1000)} 秒，先不等了。可以再點一次重試。`
      )
    }
    throw new Error(`連不上 ${cfg.base}：${e.message}。檢查網路，或者系統代理是不是開著但沒跑起來。`)
  } finally {
    clearTimeout(timer)
  }

  const raw = await res.text()
  let json: ApiResponse = {}
  try {
    json = JSON.parse(raw) as ApiResponse
  } catch {
    // 保持 json 為空物件，下面按狀態碼報錯
  }

  if (!res.ok) {
    const detail = (json.error?.message ?? raw.slice(0, 200)).trim()
    throw new Error(explainStatus(res.status, detail))
  }

  const text = json.choices?.[0]?.message?.content?.trim() ?? ''
  if (!text) {
    throw new Error('DeepSeek 這次沒返回任何內容，再點一次試試。')
  }

  return {
    text: toTraditional(text),
    model: cfg.model,
    ms: Date.now() - startedAt,
    usage: json.usage
      ? {
          prompt: json.usage.prompt_tokens ?? 0,
          completion: json.usage.completion_tokens ?? 0,
          total: json.usage.total_tokens ?? 0
        }
      : undefined
  }
}

/** 只看站點資料，讓模型依據自己的劇集知識寫。看不清片的時候用這條。 */
export async function summarizeEpisode(input: AiSummaryInput): Promise<AiSummaryResult> {
  const cfg = await loadConfig()
  return callDeepSeek(cfg, {
    system: SYSTEM_TEXT,
    user: buildUser(input),
    maxTokens: 900,
    timeout: TIMEOUT
  })
}

/** 抽了畫面，讓模型真的看一遍。frames 為空時退回文字那條路。 */
export async function summarizeEpisodeVisual(
  input: AiSummaryInput,
  frames: AiFrame[]
): Promise<AiSummaryResult> {
  const usable = frames.filter((f) => typeof f?.b64 === 'string' && f.b64.length > 64).slice(0, MAX_FRAMES)
  if (!usable.length) return summarizeEpisode(input)

  const cfg = await loadConfig()
  return callDeepSeek(cfg, {
    system: SYSTEM_VISUAL,
    user: buildVisualUser(input, usable),
    maxTokens: 1600,
    // 幀多了以後上傳 + 推理都慢，按幀數把超時放寬
    timeout: Math.min(VISUAL_TIMEOUT + usable.length * 1000, 300_000)
  })
}
