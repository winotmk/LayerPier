@echo off
setlocal
cd /d "%~dp0"
docker compose --env-file .env -f compose.yaml stop
if errorlevel 1 (
  if /i not "%~1"=="--quiet" pause
  exit /b 1
)
exit /b 0
