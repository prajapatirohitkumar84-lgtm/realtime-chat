@echo off
title Chat - local demo
cd /d "%~dp0"

if not exist node_modules (
  echo Installing dependencies, this happens only once...
  call npm install --omit=dev
  if errorlevel 1 (
    echo.
    echo npm install failed. Check that Node.js 22+ is installed: node -v
    pause
    exit /b 1
  )
)

echo.
echo Starting the chat server. Keep this window open during the demo.
echo Opening two browser windows: one normal, one incognito (for the second account).
echo.

start "" http://localhost:3000
start "" chrome --incognito http://localhost:3000

node server.js
pause
