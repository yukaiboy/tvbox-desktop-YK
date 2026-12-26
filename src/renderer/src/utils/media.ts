import type { Line } from '@shared/types'

/** 看起來像影片直連網址的地址；不是直連網址的大機率得走解析介面（M4）或外部播放器 */
export function isDirectMedia(url: string): boolean {
  return /\.(m3u8|mp4|flv|mkv|ts|avi|mov|webm|m4v|rmvb|wmv|mp3|m4a)(\?|#|$)/i.test(url)
}

export function isHls(url: string): boolean {
  return /\.m3u8(\?|#|$)/i.test(url) || /\/hls(\/|\?)/i.test(url)
}

/**
 * 挑一條預設線路：優先第一條「地址看起來能直接播」的線路。
 *
 * 實測發現採集站常把網頁分享地址放在第 1 條線路，真正的 m3u8 在第 2 條
 * （例如量子資源的 liangzi 給的是 /share/xxx 分享頁，lzm3u8 才是 index.m3u8）。
 * 直接播第 0 條會黑屏，所以這裡先掃一遍。全都不是直連網址時退回第 0 條，
 * 交給外部播放器或後續的解析介面。
 */
export function pickPlayableLine(lines: Line[]): number {
  if (!lines.length) return 0
  const index = lines.findIndex((l) => l.episodes.length > 0 && isDirectMedia(l.episodes[0].url))
  return index >= 0 ? index : 0
}
