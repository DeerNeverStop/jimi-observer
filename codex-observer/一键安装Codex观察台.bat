@echo off
setlocal
chcp 65001 >nul
title Codex 观察台安装
node "%~dp0setup.cjs"
set "result=%errorlevel%"
pause
exit /b %result%
