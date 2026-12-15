@echo off
setlocal
cd /d "%~dp0"
docker info --format "{{.ServerVersion}}" >nul 2>&1
if errorlevel 1 (
  docker desktop start --timeout 120
  if errorlevel 1 goto failure
)
docker compose --env-file .env -f compose.yaml up -d --no-build --wait --wait-timeout 90
if errorlevel 1 goto failure
echo LayerPier is ready at http://127.0.0.1:5173/
if /i not "%~1"=="--no-open" start "" "http://127.0.0.1:5173/"
exit /b 0
:failure
echo LayerPier could not start. See the Docker error above.
if /i not "%~1"=="--no-open" pause
exit /b 1
