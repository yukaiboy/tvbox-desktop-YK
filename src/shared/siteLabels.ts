import type { SiteType } from './types'

/** 站點型別的中文說明，主程序與介面共用，避免兩處文案不一致 */
export const SITE_TYPE_LABEL: Record<SiteType, string> = {
  0: '需 Spider',
  1: '網頁規則',
  2: '未知型別',
  3: '蘋果CMS',
  4: 'CMS 變體'
}

/** 徽標配色，對應 global.css 裡的 tag-* 類 */
export const SITE_TYPE_TAG: Record<SiteType, string> = {
  0: 'tag-warn',
  1: 'tag-accent',
  2: 'tag-danger',
  3: 'tag-success',
  4: 'tag-outline'
}
