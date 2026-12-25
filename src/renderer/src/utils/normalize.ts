/**
 * 片名歸一化與「解說類」內容識別。
 *
 * 歸一化的目的只有一個：讓不同站點上的同一部影片落到同一個 key 上。
 * 採集站對同一部劇的寫法千奇百怪，實際見過的有：
 *   慶餘年第二季 / 慶餘年 第二季 / 慶餘年（第二季） / 慶餘年第二季[全36集]
 *   慶餘年，全世界都以為我是廢物太子（慶餘年之大涼太子爺）
 * 這些應該合併；而下面這些必須保持區分，否則會把不同的作品合成一部：
 *   慶餘年第一季 / 慶餘年第二季 / 慶餘年之帝王業 / 慶餘年之風起滄州
 *
 * 所以規則是「只去掉不影響作品身份的噪聲」，季數、部數、副標題一律保留。
 */

/** 全形轉半形（只處理 ASCII 可見區，中文標點單獨在標點表裡） */
function toHalfWidth(text: string): string {
  return text.replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
}

/**
 * 會被丟掉的標點與符號。
 * 注意不要放「第」「季」「部」「集」這些能區分作品的字。
 */
const PUNCTUATION = /[\s·・:：;；\-—_~～.,，。!！?？'"“”‘’`^&*+=<>《》()（）[\]【】{}｛｝/\\|@#$%]/g

/**
 * 同一部作品的常見字尾/字首噪聲，去掉後不影響身份判定。
 * 這些詞在採集站上經常被隨意加上，加了就是同一部劇。
 */
const NOISE_WORDS =
  /(高畫質版?|高清版?|超清|藍光|蓝光|完整版?|全集|全\d+集|國語版?|国语版?|粵語版?|粤语版?|普通話版?|普通话版?|中字|雙語|双语|hd|bd|4k|1080p|720p|2160p)/gi

/**
 * 尾部的別名括號。採集站常把別名直接塞在片名後面，實際見過的有：
 *   慶餘年，全世界都以為我是廢物太子（慶餘年之大涼太子爺）
 * 括號裡只是同一部劇的另一個叫法，應該併到主名上。
 *
 * 但括號裡若是「第二季 / 第61-81集 / 特別篇」這種分季分集資訊就絕不能丟，
 * 否則會把第一季和第二季合成一部。
 */
const ALIAS_TAIL = /[（(]([^（()）]*)[)）]\s*$/
const SEASON_MARK = /第\s*[0-9一二三四五六七八九十百千]+\s*[季部集篇輯辑]|番外|特別篇|特别篇|前傳|前传|後傳|后传|續集|续集/

/** 去掉不影響作品身份的尾部括號別名；整名都是括號時保持原樣 */
function stripAliasTail(text: string): string {
  let out = text.trim()
  for (;;) {
    const m = out.match(ALIAS_TAIL)
    if (!m || SEASON_MARK.test(m[1])) return out
    const head = out.slice(0, m.index ?? 0).trim()
    if (!head) return out
    out = head
  }
}

/** 歸一化片名。空名字返回空串，呼叫方靠空串跳過。 */
export function normalizeName(name: string): string {
  if (!name) return ''
  return toHalfWidth(stripAliasTail(name))
    .replace(NOISE_WORDS, '')
    .replace(PUNCTUATION, '')
    .toLowerCase()
}

/**
 * 解說 / 二創類內容。使用者明確要求「去除掉每個源的電影解說」。
 *
 * 這些條目在採集站上通常是幾分鐘的解說短片，和正片同名同封面，
 * 混在搜尋結果裡非常干擾，而且點進去往往只有一集。
 *
 * 兩條線索都用上：
 *   · 片名，例如「慶餘年[電影解說]」「XX一口氣看完」
 *   · 分類，例如 vod_class/vod_type_name = 「影視解說」「電影解說」
 * 只按片名判斷會漏掉那些片名乾淨、靠分類標記的條目。
 */
const COMMENTARY_RE = /(解說|解说|速看|盤點|盘点|混剪|拆解|影評|影评|劇情介紹|剧情介绍|一口氣看完|一口气看完|分鐘看完|分钟看完)/

/** 片名或分類看起來是不是解說/二創內容 */
export function isCommentary(name: string, typeName?: string): boolean {
  return COMMENTARY_RE.test(name ?? '') || COMMENTARY_RE.test(typeName ?? '')
}

/**
 * 把同名影片的候選按「資訊量」排序，用來挑代表條目。
 * 有海報、有備註、有評分的排前面——這樣合併後的卡片看起來最完整。
 */
export function scoreCandidate(vod: {
  vod_pic?: string
  vod_remarks?: string
  vod_score?: string | number
}): number {
  let score = 0
  if (vod.vod_pic) score += 4
  if (vod.vod_remarks) score += 2
  if (vod.vod_score && Number(vod.vod_score) > 0) score += 1
  return score
}
