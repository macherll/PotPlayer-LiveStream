@echo off
setlocal

:: Auto-request Administrator privileges if needed
net session >nul 2>&1
if %errorlevel% neq 0 (
  echo Requesting Administrator privileges...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

echo ============================================
echo   PotPlayer LiveStream Plugin Installer v3.1
echo ============================================
echo.

where node >nul 2>&1
if %errorlevel% neq 0 (
  echo [ERROR] Node.js not found! Install from https://nodejs.org
  pause
  exit /b 1
)
for /f "delims=" %%v in ('node -v') do echo [OK] Node.js %%v
echo.

cd /d "%~dp0"
if not exist "node_modules" (
  echo [*] Installing npm dependencies...
  call npm install --omit=dev
  if %errorlevel% neq 0 (
    echo [ERROR] npm install failed!
    pause
    exit /b 1
  )
)

set "POTPLAYER_DIR="

:: 1. Detect PotPlayer installation directory from Windows Registry first
for /f "usebackq delims=" %%p in (`powershell -NoProfile -Command "$keys = @('HKCU:\Software\DAUM\PotPlayer64','HKCU:\Software\DAUM\PotPlayer','HKLM:\SOFTWARE\DAUM\PotPlayer64','HKLM:\SOFTWARE\DAUM\PotPlayer','HKLM:\SOFTWARE\WOW6432Node\DAUM\PotPlayer'); foreach ($k in $keys) { if (Test-Path $k) { $props = Get-ItemProperty $k -ErrorAction SilentlyContinue; foreach ($name in @('ProgramPath','InstallPath')) { $v = $props.$name; if ($v) { $dir = if ($v -match '\.exe$') { Split-Path -Parent $v } else { $v }; if ($dir -and (Test-Path $dir)) { Write-Output $dir; exit 0 } } } } }"`) do (
  if not defined POTPLAYER_DIR set "POTPLAYER_DIR=%%p"
)

:: 2. Fallback to common disk paths (first match wins)
if not defined POTPLAYER_DIR if exist "C:\Program Files\DAUM\PotPlayer" set "POTPLAYER_DIR=C:\Program Files\DAUM\PotPlayer"
if not defined POTPLAYER_DIR if exist "C:\Program Files (x86)\DAUM\PotPlayer" set "POTPLAYER_DIR=C:\Program Files (x86)\DAUM\PotPlayer"
if not defined POTPLAYER_DIR if exist "D:\Program Files\DAUM\PotPlayer" set "POTPLAYER_DIR=D:\Program Files\DAUM\PotPlayer"
if not defined POTPLAYER_DIR if exist "D:\DAUM\PotPlayer" set "POTPLAYER_DIR=D:\DAUM\PotPlayer"
if not defined POTPLAYER_DIR if exist "E:\Program Files\DAUM\PotPlayer" set "POTPLAYER_DIR=E:\Program Files\DAUM\PotPlayer"
if not defined POTPLAYER_DIR if exist "F:\Program Files\DAUM\PotPlayer" set "POTPLAYER_DIR=F:\Program Files\DAUM\PotPlayer"
if not defined POTPLAYER_DIR if exist "C:\Program Files\PotPlayer" set "POTPLAYER_DIR=C:\Program Files\PotPlayer"
if not defined POTPLAYER_DIR if exist "D:\PotPlayer" set "POTPLAYER_DIR=D:\PotPlayer"

if not defined POTPLAYER_DIR (
  echo [!] PotPlayer folder not auto-detected.
  set /p "POTPLAYER_DIR=Enter PotPlayer install path: "
)

echo [*] PotPlayer Dir: %POTPLAYER_DIR%
set "PLAYPARSE=%POTPLAYER_DIR%\Extension\Media\PlayParse"
set "URLLIST=%POTPLAYER_DIR%\Extension\Media\UrlList"
if not exist "%PLAYPARSE%" mkdir "%PLAYPARSE%"
if not exist "%URLLIST%" mkdir "%URLLIST%"

echo [*] Copying PlayParse and UrlList plugins...
copy /Y "%~dp0PotPlayer\PlayParse\MediaPlayParse - LiveStream.as" "%PLAYPARSE%\"
if %errorlevel% neq 0 (
  echo [ERROR] Failed to copy MediaPlayParse - LiveStream.as!
  pause
  exit /b 1
)
copy /Y "%~dp0PotPlayer\UrlList\MediaUrlList - LiveStream.as" "%URLLIST%\"
if %errorlevel% neq 0 (
  echo [ERROR] Failed to copy MediaUrlList - LiveStream.as!
  pause
  exit /b 1
)

echo.
echo [OK] Plugins installed successfully!
echo   - %PLAYPARSE%\MediaPlayParse - LiveStream.as
echo   - %URLLIST%\MediaUrlList - LiveStream.as
echo.
echo Next steps:
echo   1. Restart PotPlayer
echo   2. Open a live stream URL (Ctrl+U) and press Alt+V to switch quality
echo   3. Web console: http://127.0.0.1:3001/login
echo.
pause
