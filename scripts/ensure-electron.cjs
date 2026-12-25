/**
 * 確保 Electron 二進位制已下載。
 *
 * 背景：npm 預設從 GitHub Releases 拉取 Electron 二進位制，國內網路極易中斷
 * （表現為 `Error: Electron uninstall` 或 `TypeError: terminated`）。
 * 這裡統一走 npmmirror 映象，並且只在缺少二進位制時才觸發下載。
 *
 * 想換映象：設定環境變數 ELECTRON_MIRROR 後再執行 npm install。
 */
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const root = path.join(__dirname, '..')
const electronDir = path.join(root, 'node_modules', 'electron')
const marker = path.join(electronDir, 'path.txt')

if (!fs.existsSync(electronDir)) {
  // 還沒裝 electron（比如只裝了執行依賴），什麼都不用做
  process.exit(0)
}

if (fs.existsSync(marker)) {
  process.exit(0)
}

const mirror = process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/'
console.log(`[ensure-electron] 缺少 Electron 二進位制，正在透過 ${mirror} 下載…`)

try {
  execFileSync(process.execPath, [path.join(electronDir, 'install.js')], {
    stdio: 'inherit',
    env: { ...process.env, ELECTRON_MIRROR: mirror }
  })
  console.log('[ensure-electron] 完成')
} catch {
  console.error(
    '[ensure-electron] 下載失敗。請設定 ELECTRON_MIRROR 指向可用映象後重試，例如：\n' +
      '  $env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"; npm install'
  )
  process.exit(1)
}
