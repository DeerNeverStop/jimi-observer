@echo off
setlocal
chcp 65001 >nul
title Codex 观察台卸载
node "%~dp0setup.cjs" --uninstall
set "result=%errorlevel%"
pause
exit /b %result%
