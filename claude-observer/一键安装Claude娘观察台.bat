@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
pushd "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 18+。
  pause
  popd
  exit /b 1
)
echo 正在部署「克劳德大小姐观察台」（Claude Desktop 原生 MCP + 自动托管挂件 + Skill）...
node "%~dp0setup.cjs" %*
if errorlevel 1 (
  echo.
  echo [安装失败] 请检查上方错误提示。
  pause
  popd
  exit /b 1
)
echo.
echo [完成] 已接入 Claude Desktop！
echo 提示：重启一次 Claude Desktop 后，克劳德大小姐将随客户端自动出现、退出自动关闭，无需再手动启动任何程序。
ping -n 4 127.0.0.1 >nul
popd
endlocal
