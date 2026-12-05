@echo off
setlocal
chcp 65001 >nul
set "PYTHONUTF8=1"
if not exist "%~dp0对白改稿\sync.py" goto not_extracted
where py.exe >nul 2>nul
if errorlevel 1 goto use_python
py -3 "%~dp0对白改稿\sync.py"
goto finish
:use_python
where python.exe >nul 2>nul
if errorlevel 1 goto no_python
python "%~dp0对白改稿\sync.py"
:finish
set "result=%errorlevel%"
if "%result%"=="0" echo 已更新三个插件的源码包。已安装的挂件请按说明更新并重启。
pause
exit /b %result%
:not_extracted
echo 没有找到对白改稿文件夹。请先把下载的压缩包“全部解压”到一个文件夹，再双击解压出来的文件夹里的本文件。
set "result=1"
pause
exit /b %result%
:no_python
echo 没有找到 Python。请先从 https://www.python.org 安装 Python 3，安装时勾选 Add python.exe to PATH，装好后重新双击本文件。
set "result=1"
pause
exit /b %result%
