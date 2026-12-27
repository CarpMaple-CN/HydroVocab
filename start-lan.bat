@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-lan.ps1" %*
if errorlevel 1 (
  echo.
  echo 服务已停止，或启动失败。
)
endlocal
