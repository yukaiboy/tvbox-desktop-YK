@echo off
chcp 65001 >nul
rem 開啟 TVBox 開發模式（vite dev + 熱更新，改 src 立即生效）。
rem 這也是 DSH「開啟程式」外掛面板裡那個 ▶ 要跑的東西。
cd /d "%~dp0"
call npm run dev
