@echo off
chcp 65001 >nul 2>&1
:loop
echo ============================================
echo   PotPlayer LiveStream Server
echo   Server: http://localhost:3001
echo   Login:  http://localhost:3001/login
echo ============================================
echo.
echo Supported platforms:
echo   Bilibili / Huya / Douyin / AcFun
echo   Douyu / Kuaishou / YY / CC / Twitch / Huajiao
echo.
echo Keep this window open while using PotPlayer.
echo Press Ctrl+C to stop the server.
echo.
cd /d "%~dp0"
node server.js
echo.
echo [!] Server stopped. Restarting in 3 seconds...
echo     (If you want to stop, close this window now)
timeout /t 3 /nobreak >nul
goto loop
