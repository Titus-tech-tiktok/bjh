@echo off
title BaiJinLai Dev Launcher
cd /d "%~dp0"

echo [1/3] Cleaning old processes...
taskkill /F /IM electron.exe >nul 2>&1
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":5173"') do taskkill /F /PID %%a >nul 2>&1
timeout /t 1 /nobreak >nul

echo [2/3] Configuring Node environment...
set "NODE_HOME=C:\Users\Administrator\.trae-cn\binaries\node\versions\26.13.1"
set "PATH=%NODE_HOME%;%PATH%"
where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] node.exe not found. Check NODE_HOME: %NODE_HOME%
  pause
  exit /b 1
)
echo node:
node -v
echo npm:
call npm -v

echo [3/3] Starting dev environment (Vite + Electron)...
call npm run dev
if errorlevel 1 (
  echo.
  echo [INFO] Dev process exited. Press any key to close this window...
  pause >nul
)
