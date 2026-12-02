@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
pushd "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo [错误] 未检测到 Node.js。
  pause
  popd
  exit /b 1
)
node "%~dp0setup.cjs" --uninstall %*
echo.
pause
popd
endlocal
