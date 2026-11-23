@echo off
setlocal
cd /d "%~dp0"
echo ================================================
echo   dsh-lan-bridge  installer / upgrader
echo   (installs the zip sitting in this folder)
echo ================================================
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-lan-bridge.ps1"
set RC=%ERRORLEVEL%
echo.
if "%RC%"=="0" (echo DONE - please restart DSH.) else (echo FAILED - see the log file next to this script.)
echo.
pause
