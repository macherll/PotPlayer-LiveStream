@echo off
set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "LNK=%STARTUP%\PotPlayer-LiveStream.lnk"
set "TARGET=%~dp0start-silent.vbs"

if exist "%LNK%" (
  del /f /q "%LNK%"
  echo [OK] Auto-startup DISABLED.
) else (
  powershell -NoProfile -Command "$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut('%LNK%'); $s.TargetPath = '%TARGET%'; $s.WorkingDirectory = '%~dp0'; $s.Save()"
  echo [OK] Auto-startup ENABLED (silent background mode).
)
pause
