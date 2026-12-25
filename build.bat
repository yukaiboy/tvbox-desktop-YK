@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo [TVBox] 正在執行型別檢查與建置...
call npm run typecheck
if errorlevel 1 (
  echo.
  echo [TVBox] 型別檢查失敗，已中止建置。
  pause
  exit /b 1
)

call npm run build
if errorlevel 1 (
  echo.
  echo [TVBox] 建置失敗。
  pause
  exit /b 1
)

echo.
echo [TVBox] 建置完成！現在可以直接點桌面捷徑開啟最新版本。
pause
