/**
 * 直播源裡「房間號頻道」的寫法。
 *
 * 虎牙和抖音的真正播放地址都帶防盜鏈引數、幾小時就過期，沒法寫進直播源裡，
 * 所以源裡只寫房間號（`huya://10188`、`douyin://59288147052`），播放前再去換真地址。
 * 主程序（streamResolve.ts）和渲染程序（Live 頁的載入態）都要認這個寫法，所以放在 shared。
 */
export const ROOM_URL_RE = /^(huya|douyin):\/\/(\d+)$/i

export function isRoomUrl(url: string): boolean {
  return ROOM_URL_RE.test((url ?? '').trim())
}

/** 房間號頻道屬於哪個平台，用來在介面上說人話 */
export function roomPlatform(url: string): string | null {
  const m = (url ?? '').trim().match(ROOM_URL_RE)
  if (!m) return null
  return m[1].toLowerCase() === 'huya' ? '虎牙' : '抖音'
}

/**
 * 是不是能直接發請求的 http(s) 地址。
 *
 * 主程序（拉直播源、體檢線路）和渲染程序（判斷哪些線路能提前體檢）都要用：
 * `huya://` 這類房間號得現場換地址，既不能直接請求，也不該被當成壞線路。
 */
export function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test((url ?? '').trim())
}
