@echo off
chcp 65001 >nul
title Z-Lib 小工具 - 调试窗口
set "APP=%~dp0"
set "NODE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if not exist "%NODE%" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not exist "%NODE%" set "NODE=node.exe"
pushd "%APP%"
echo 正在启动 Z-Lib 小工具...
echo 这个窗口会显示运行日志；日常使用请双击「启动.vbs」，它会在后台安静运行。
echo 按 Ctrl+C 或关闭本窗口可停止小工具（官方客户端保持运行）。
echo.
"%NODE%" server.mjs --open
echo.
pause
