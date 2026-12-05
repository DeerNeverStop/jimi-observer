@echo off
setlocal
chcp 65001 >nul
if not exist "%~dp0setup.cjs" goto not_extracted
if not exist "%~dp0hub\providers.cjs" goto not_extracted
where node >nul 2>nul
if errorlevel 1 goto no_node
node "%~dp0setup.cjs" --uninstall
set "result=%errorlevel%"
goto finish
:not_extracted
echo 没有找到完整的安装文件。请先把下载的压缩包“全部解压”到一个文件夹，再双击解压出来的文件夹里的本文件。
set "result=1"
goto finish
:no_node
echo 没有找到 Node.js。请先从 https://nodejs.org 下载安装 22.13 或更新的 LTS 版本，装好后重新双击本文件。
set "result=1"
:finish
pause
exit /b %result%
