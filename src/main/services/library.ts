import type { FavoriteItem, HistoryGroup, HistoryItem, LibrarySnapshot } from '@shared/types'
import { readStore, writeStore } from './store'

/**
 * 收藏與觀看歷史。
 *
 * 都按 `${siteKey}::${vodId}` 作為主鍵 —— 同一部片在不同站點算不同的條目，
 * 因為換源之後劇集地址完全不同，進度沒法通用。
 *
 * 歷史只保留最近 MAX_HISTORY 條，避免看久了檔案無限膨脹。
 */

const FAVORITES = 'favorites'
const HISTORY = 'history'
const MAX_HISTORY = 200

export const itemKey = (siteKey: string, vodId: string): string => `${siteKey}::${vodId}`

async function readFavorites(): Promise<FavoriteItem[]> {
  const list = await readStore<FavoriteItem[]>(FAVORITES, [])
  return Array.isArray(list) ? list : []
}

async function readHistory(): Promise<HistoryItem[]> {
  const list = await readStore<HistoryItem[]>(HISTORY, [])
  return Array.isArray(list) ? list : []
}

export async function listFavorites(): Promise<FavoriteItem[]> {
  const list = await readFavorites()
  return [...list].sort((a, b) => b.addedAt - a.addedAt)
}

/**
 * 片名的歸一化鍵：全形轉半形、統一小寫、去掉空格與標點。
 * 用來判斷「這幾個站上的是不是同一部劇」。
 *
 * 刻意保守：只做上面這些，不去剝「第二季」「(國語)」這類字尾。
 * 寧可漏合（「慶餘年」和「慶餘年 第二季」算兩條），也不要把不同季的進度串到一起。
 */
export function normalizeName(name: string): string {
  const key = name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '')
  return key || name.trim().toLowerCase()
}

/**
 * 按歸一化片名把「一個源一條」的記錄合成「一部劇一條」。
 * 組內按最近看過排序，items[0] 就是主記錄；組與組之間也按最近看過排。
 */
export async function listHistory(): Promise<HistoryGroup[]> {
  const list = await readHistory()
  const groups = new Map<string, HistoryGroup>()
  for (const item of list) {
    const key = normalizeName(item.name)
    const found = groups.get(key)
    if (found) found.items.push(item)
    else groups.set(key, { key, name: item.name, pic: item.pic, items: [item], updatedAt: item.updatedAt })
  }
  const out = [...groups.values()]
  for (const g of out) {
    g.items.sort((a, b) => b.updatedAt - a.updatedAt)
    g.name = g.items[0].name
    g.pic = g.items[0].pic ?? g.items.find((i) => i.pic)?.pic
    g.updatedAt = g.items[0].updatedAt
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt)
}

export async function getLibrary(): Promise<LibrarySnapshot> {
  const [favorites, history] = await Promise.all([listFavorites(), listHistory()])
  return { favorites, history }
}

/** 收藏 / 取消收藏，返回操作後的狀態，介面據此改按鈕 */
export async function toggleFavorite(
  input: Omit<FavoriteItem, 'addedAt'>
): Promise<{ favorited: boolean }> {
  const key = itemKey(input.siteKey, input.vodId)
  const list = await readFavorites()
  const idx = list.findIndex((f) => itemKey(f.siteKey, f.vodId) === key)
  if (idx >= 0) {
    list.splice(idx, 1)
    writeStore(FAVORITES, list)
    return { favorited: false }
  }
  list.push({ ...input, addedAt: Date.now() })
  writeStore(FAVORITES, list)
  return { favorited: true }
}

export async function removeFavorite(key: string): Promise<void> {
  const list = await readFavorites()
  writeStore(
    FAVORITES,
    list.filter((f) => itemKey(f.siteKey, f.vodId) !== key)
  )
}

export async function clearFavorites(): Promise<void> {
  writeStore(FAVORITES, [])
}

/** 詳情頁解析出正確海報圖時，順便同步更新已存在於收藏與歷史中的舊圖（例如修正過去抓到網站 Logo 的條目） */
export async function syncLibraryPic(siteKey: string, vodId: string, pic: string): Promise<void> {
  if (!pic) return
  const key = itemKey(siteKey, vodId)
  const favs = await readFavorites()
  let favChanged = false
  for (let i = 0; i < favs.length; i++) {
    if (itemKey(favs[i].siteKey, favs[i].vodId) === key && favs[i].pic !== pic) {
      favs[i] = { ...favs[i], pic }
      favChanged = true
    }
  }
  if (favChanged) writeStore(FAVORITES, favs)

  const hist = await readHistory()
  let histChanged = false
  for (let i = 0; i < hist.length; i++) {
    if (itemKey(hist[i].siteKey, hist[i].vodId) === key && hist[i].pic !== pic) {
      hist[i] = { ...hist[i], pic }
      histChanged = true
    }
  }
  if (histChanged) writeStore(HISTORY, hist)
}

/**
 * 記一次播放。同一個條目重複播放只更新進度與時間，不新增行，
 * 否則拖一次進度條就會多出一條歷史。
 *
 * 關鍵：**不允許用 0/0 覆蓋已有的真實進度**。
 * 播放頁掛載的瞬間就會先寫一條（那時 video 的 duration 還是 NaN），
 * 所以「開啟播放頁 → 立刻退出」「在播放頁上重新整理/重開應用」都會送進來一條
 * position 0 / duration 0 的記錄。如果無條件覆蓋，進度條就會永遠顯示不出來。
 * 只有在同一集的進度確實是新的（拿到了有效時長）時才覆蓋進度。
 */
export async function recordHistory(input: Omit<HistoryItem, 'updatedAt'>): Promise<void> {
  const key = itemKey(input.siteKey, input.vodId)
  const list = await readHistory()
  const idx = list.findIndex((h) => itemKey(h.siteKey, h.vodId) === key)
  const prev = idx >= 0 ? list[idx] : undefined

  let next: HistoryItem = { ...input, updatedAt: Date.now() }

  // 同一集時，只有這次真的拿到了時長才允許改寫進度；否則沿用上一次記下的進度。
  if (prev && prev.lineIndex === input.lineIndex && prev.epIndex === input.epIndex) {
    const known = input.duration > 0
    next = {
      ...next,
      position: known ? input.position : prev.position,
      duration: known ? input.duration : prev.duration
    }
  }

  if (idx >= 0) list.splice(idx, 1)
  list.unshift(next)

  // 若此片已收藏且最新海報圖有更新（例如修正過去抓到網站 Logo 的舊收藏），順便同步刷新
  if (input.pic) {
    const favs = await readFavorites()
    const favIdx = favs.findIndex((f) => itemKey(f.siteKey, f.vodId) === key)
    if (favIdx >= 0 && favs[favIdx].pic !== input.pic) {
      favs[favIdx] = { ...favs[favIdx], pic: input.pic }
      writeStore(FAVORITES, favs)
    }
  }

  // 超出上限時砍掉最舊的
  const trimmed = list
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_HISTORY)
  writeStore(HISTORY, trimmed)
}

/** 刪掉一整組 —— 同一部劇在**所有**源上的記錄一起去掉。key 是 normalizeName 的結果 */
export async function removeHistoryGroup(key: string): Promise<void> {
  const list = await readHistory()
  writeStore(
    HISTORY,
    list.filter((h) => normalizeName(h.name) !== key)
  )
}

export async function clearHistory(): Promise<void> {
  writeStore(HISTORY, [])
}
