@echo off
setlocal
chcp 65001 >nul
set "PYTHONUTF8=1"
where py.exe >nul 2>nul
if errorlevel 1 goto use_python
py -3 "%~dp0对白改稿\sync.py"
goto finish
:use_python
python "%~dp0对白改稿\sync.py"
:finish
set "result=%errorlevel%"
if "%result%"=="0" echo 已更新三个插件的源码包。已安装的挂件请按说明更新并重启。
pause
exit /b %result%
