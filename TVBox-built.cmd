@echo off
chcp 65001 >nul
rem 秒開：用已經建置好的 out\ 直接起 Electron，不走 vite（不編譯、不等打包）。
rem 注意：看到的是上一次 npm run build 的快照；改了 src 就先 npm run build。
cd /d "%~dp0"
if not exist "%~dp0node_modules\electron\dist\electron.exe" (
  echo [TVBox] 沒找到 electron，請先在本目錄執行: npm install
  exit /b 1
)
"%~dp0node_modules\electron\dist\electron.exe" "%~dp0" %*
