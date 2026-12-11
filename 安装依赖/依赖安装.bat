@echo off
rem ============================================================
rem  QQ Bot (standalone) - Dependency installer for Windows
rem  Keep this file ASCII-only: cmd.exe parses .bat in ANSI code
rem  page. All readable messages come from deps.ps1 (PowerShell).
rem
rem  Usage (this file's name is localized; call it by double-click):
rem    <installer>.bat                 install missing deps
rem    <installer>.bat -Force          reinstall
rem    <installer>.bat -NodeOnly       node only
rem    <installer>.bat -FfmpegOnly     ffmpeg only
rem ============================================================
chcp 65001 >nul 2>nul
setlocal
rem 本文件在 安装依赖\ 里，真正要装到的是上一层的程序目录
cd /d "%~dp0.."

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deps.ps1" %*
set "CODE=%ERRORLEVEL%"

echo.
echo   Installer exited with code %CODE%.
pause
exit /b %CODE%
