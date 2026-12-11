@echo off
rem ============================================================
rem  QQ Bot (standalone) - Windows launcher
rem  Keep this file ASCII-only: cmd.exe parses .bat in the ANSI
rem  code page, so non-ASCII text here gets mangled. All Chinese
rem  messages are printed by src/main.mjs instead.
rem ============================================================
chcp 65001 >nul 2>nul
setlocal enabledelayedexpansion
cd /d "%~dp0"

set "NODE_BIN="
rem Prefer the portable Node that ships inside this folder (node\node.exe),
rem so the whole folder can be copied to a machine with no Node installed.
if exist "%~dp0node\node.exe" set "NODE_BIN=%~dp0node\node.exe"

if not defined NODE_BIN (
  where node >nul 2>nul
  if not errorlevel 1 set "NODE_BIN=node"
)

if not defined NODE_BIN if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_BIN=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_BIN if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_BIN=%ProgramFiles(x86)%\nodejs\node.exe"
if not defined NODE_BIN if exist "%LOCALAPPDATA%\nvm\current\node.exe" set "NODE_BIN=%LOCALAPPDATA%\nvm\current\node.exe"
if not defined NODE_BIN if exist "%APPDATA%\nvm\current\node.exe" set "NODE_BIN=%APPDATA%\nvm\current\node.exe"

if not defined NODE_BIN (
  echo.
  echo   [X] Node.js not found.
  echo.
  echo       Install Node.js 20 or newer first:
  echo         https://nodejs.org/
  echo.
  echo       Then close this window and double-click start.bat again.
  echo.
  pause
  exit /b 1
)

for /f "tokens=*" %%v in ('"%NODE_BIN%" -v') do set "NODEVER=%%v"
set "MAJOR=!NODEVER:~1,2!"
if !MAJOR! LSS 20 (
  echo.
  echo   [X] Node.js is too old: !NODEVER!
  echo       Version 20 or newer is required. Get it at https://nodejs.org/
  echo.
  pause
  exit /b 1
)

:run
rem Web "restart" makes the bot exit 75; relaunch it in this same window.
rem A detached child died with the paused console window (and raced for the port).
set "QQBOT_LAUNCHER=1"
"%NODE_BIN%" "%~dp0src\main.mjs" %*
set "CODE=!ERRORLEVEL!"
if "!CODE!"=="75" (
  echo.
  echo   Restarting...
  timeout /t 1 /nobreak >nul
  goto run
)

echo.
echo   Process exited with code !CODE!.
pause
exit /b !CODE!
