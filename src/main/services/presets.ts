import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import type { ConfigSource, SourcePresetInfo } from '@shared/types'
import { addSource, listSources, syncSource } from './sources'
import { readStore, writeStore } from './store'

/** 記住「內建訂閱已經送過了」，避免使用者刪光後重新啟動又冒出來 */
const BUNDLED_FLAG = 'bundled-sources'

/**
 * 內建推薦訂閱。
 *
 * 打包版走 `ensureBundledSources()`：裝完直接就是「帶源」狀態，開啟就能搜。
 * 設定頁裡仍然把它列出來，使用者可以隨時刪掉，刪乾淨了也不會自己長回來。
 *
 * 點「新增」時會把配置內容落到 <資料目錄>/presets/<id>.json，
 * 而不是引用倉庫裡的 samples/，這樣倉庫刪了、應用換臺機器也能繼續用。
 */
export interface SourcePreset {
  id: string
  name: string
  desc: string
  /** 給介面顯示用：這個訂閱裡有幾個站點 */
  siteCount: number
  /** 給介面顯示用：這個訂閱裡有幾個直播源 */
  liveCount: number
  config: {
    format: string
    name: string
    note: string
    sites: Record<string, unknown>[]
    lives: Record<string, unknown>[]
    tvboxDesktop?: Record<string, unknown>
  }
}

const PUBLIC_CMS: SourcePreset = {
  id: 'public-cms',
  name: '公開可用源（蘋果CMS 採集站）',
  desc: '實測存活的 5 個公開採集介面 + 2 個公開直播源。這類源隨時可能失效，失效後在「影視源」「電視直播」頁一看便知。',
  siteCount: 5,
  liveCount: 2,
  config: {
    format: 'tvbox-desktop/1',
    name: '公開可用源（蘋果CMS 採集站）',
    note: '實測存活的公開採集介面，全部是標準蘋果CMS v10 的 /api.php/provide/vod。判斷標準有三條：列表介面有資料、帶 wd 的搜尋有結果、詳情能解析出劇集地址。直播源一 txt 一 m3u，用來覆蓋兩種解析格式。',
    sites: [
      {
        key: 'ffzy',
        name: '非凡資源',
        type: 'cms',
        api: 'https://api.ffzyapi.com/api.php/provide/vod',
        searchable: 1
      },
      {
        key: 'lzi',
        name: '量子資源',
        type: 'cms',
        api: 'https://cj.lziapi.com/api.php/provide/vod',
        searchable: 1
      },
      {
        key: 'dyttzy',
        name: '電影天堂資源',
        type: 'cms',
        api: 'https://caiji.dyttzyapi.com/api.php/provide/vod',
        searchable: 1
      },
      {
        key: 'guangsu',
        name: '光速資源',
        type: 'cms',
        api: 'https://api.guangsuapi.com/api.php/provide/vod',
        searchable: 1
      },
      {
        key: 'subo',
        name: '素博資源',
        type: 'cms',
        api: 'https://subocaiji.com/api.php/provide/vod',
        searchable: 1
      }
    ],
    // 只留 IPv4 那一條。實測 Gather.m3u 的 123 條線路裡 108 條（88%）拉不起來，
    // 而且它和 iptv4.txt 一個重名的頻道都沒有（補不上線路），留著只會讓頻道列表
    // 裡多出一堆點開就失敗的卡。
    lives: [
      {
        name: '公開直播源·IPv4（txt）',
        type: 0,
        url: 'https://live.zbds.top/tv/iptv4.txt'
      }
    ],
    // 首頁內容位。寫在這裡的行優先於「每個源一條最近更新」的預設行為，
    // 讓首啟就有幾行帶分類的內容，而不是五條一模一樣的「最近更新」。
    // typeId 用的是蘋果CMS v10 的預設分類 id（6=動作片、13=國產劇、42=日本動漫），
    // 這五條都在真實源上逐條驗證過 20 條有內容。
    tvboxDesktop: {
      home: {
        sections: [
          { title: '電影 · 最近更新', site: 'dyttzy' },
          { title: '電影 · 動作片', site: 'ffzy', typeId: 6 },
          { title: '電視劇 · 國產劇', site: 'lzi', typeId: 13 },
          { title: '動漫 · 日本', site: 'guangsu', typeId: 42 },
          { title: '綜藝 · 最近更新', site: 'subo' }
        ]
      }
    }
  }
}

export const SOURCE_PRESETS: SourcePreset[] = [PUBLIC_CMS]

export function listPresets(): SourcePresetInfo[] {
  return SOURCE_PRESETS.map(({ id, name, desc, siteCount, liveCount }) => ({
    id,
    name,
    desc,
    siteCount,
    liveCount
  }))
}

/** 把預設落成資料目錄裡的一個本地設定檔，再註冊成配置源 */
export async function addPreset(id: string): Promise<ConfigSource> {
  const preset = SOURCE_PRESETS.find((p) => p.id === id)
  if (!preset) throw new Error('沒有這個內建訂閱')

  const dir = join(app.getPath('userData'), 'presets')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${preset.id}.json`)
  writeFileSync(file, JSON.stringify(preset.config, null, 2), 'utf8')

  const existing = await listSources()
  const already = existing.find((s) => s.url === file)
  if (already) throw new Error('這個內建訂閱已經新增過了')
  return addSource({ name: preset.name, url: file, kind: 'file' })
}

/**
 * 首啟把內建訂閱裝好，讓打包版「裝完即用」。
 *
 * 只在一個配置源都沒有的時候執行 —— 使用者自己刪光了就不該再冒出來。
 * 裝上之後立刻同步一次，這樣首屏的「影視源」和「電視直播」就有資料，
 * 不用等使用者手動點「同步配置」。
 *
 * 只帶**訂閱源**，不帶設定：API Key、外部播放器路徑、收藏與觀看歷史
 * 都屬於使用者的個人資料，絕不能跟著安裝包發出去。
 *
 * 用一個標誌位記住「已經送過了」：使用者之後自己把源刪光、重新啟動，不會又長回來。
 */
export async function ensureBundledSources(): Promise<boolean> {
  if (SOURCE_PRESETS.length === 0) return false
  if (await readStore<boolean>(BUNDLED_FLAG, false)) return false
  const existing = await listSources()
  if (existing.length) {
    await writeStore(BUNDLED_FLAG, true)
    return false
  }
  try {
    const source = await addPreset(SOURCE_PRESETS[0].id)
    await writeStore(BUNDLED_FLAG, true)
    await syncSource(source.id)
    return true
  } catch (err) {
    // 寫不進去就退回首啟引導頁，使用者仍然可以手動新增
    console.error('[presets] 首啟寫入內建訂閱失敗：', err)
    return false
  }
}

