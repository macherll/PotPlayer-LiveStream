@echo off
echo Stopping PotPlayer LiveStream Server on port 3001...
powershell -NoProfile -Command "$pids = (Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue).OwningProcess | Sort-Object -Unique; if ($pids) { foreach ($p in $pids) { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue; Write-Host ('Stopped PID: ' + $p) } } else { Write-Host 'No running server found.' }"
timeout /t 2 /nobreak >nul
