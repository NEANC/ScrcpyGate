@echo off
setlocal
cd /d "%~dp0"
set "WEB_SCRCPY_DATA_DIR=%CD%\preview-data"
set "SCRCPYGATE_ROOT=%CD%"
set "GEO_DATABASE_DIR=%CD%\preview-data\geoip"
if not defined GEO_UPDATE_ENABLED set "GEO_UPDATE_ENABLED=false"
set "GEO_ACCOUNT_ID="
set "GEO_LICENSE_KEY="
set "GEO_LICENSE_KEY_FILE="
set "SG_RTC_BRIDGE=%CD%\bin\sg-bridge.exe"
set "SG_RTC_UDP_PORT=15001"
set "WEB_SCRCPY_INTERNAL_BIND=127.0.0.1"
set "WEB_SCRCPY_INTERNAL_PORT=15000"
set "INITIAL_ADMIN_PASSWORD="
set "INITIAL_ADMIN_PASSWORD_FILE="
set "SESSION_COOKIE_SECURE=false"
set "PUBLIC_BASE_URL="
set "ALAS_EMBED_ORIGIN="
set "SCRCPYGATE_CONFIG_FILE="
echo Open http://127.0.0.1:15000/login
echo First login: admin  -  see preview-data\initial_admin_password.txt
echo Press Ctrl+C to stop.
"%CD%\scrcpygate.exe" serve
if errorlevel 1 pause
