/** 相對時間：剛剛 / 5 分鐘前 / 3 小時前 / 2 天前 / 具體日期 */
export function relativeTime(ts: number): string {
  if (!ts) return '從未同步'
  const diff = Date.now() - ts
  if (diff < 60_000) return '剛剛'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分鐘前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小時前`
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`
  return new Date(ts).toLocaleDateString('zh-CN')
}

/** 秒數轉時鐘：95 → 1:35，1387 → 23:07，4000 → 1:06:40 */
export function formatClock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  const m = Math.floor(s / 60)
  const h = Math.floor(m / 60)
  const mm = String(m % 60).padStart(2, '0')
  const ss = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`
}

/** 觀看進度百分比；時長未知（直播、或者還沒讀出時長）時返回 null，介面上就不畫進度 */
export function watchPercent(item: { position: number; duration: number }): number | null {
  if (!item.duration || item.duration <= 0) return null
  return Math.min(100, Math.max(0, Math.round((item.position / item.duration) * 100)))
}

/** 截斷長文字，保留頭尾，中間用省略號 */
export function ellipsis(text: string, head = 42, tail = 18): string {
  if (!text) return ''
  if (text.length <= head + tail + 3) return text
  return `${text.slice(0, head)}…${text.slice(-tail)}`
}
