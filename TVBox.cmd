@echo off
chcp 65001 >nul
rem 開啟 TVBox（開發模式：vite dev + 熱更新，跑的是 src 裡的當前程式碼）。
rem DSH「開啟程式」外掛面板裡 TVBox.cmd 那一行的 ▶ 就是執行本檔案；
rem 終端裡 Ctrl+C 結束，或直接關掉終端標籤。
cd /d "%~dp0"
call npm run dev %*
