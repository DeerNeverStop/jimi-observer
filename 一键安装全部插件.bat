@echo off
setlocal
chcp 65001 >nul
node "%~dp0setup.cjs"
set "result=%errorlevel%"
pause
exit /b %result%
