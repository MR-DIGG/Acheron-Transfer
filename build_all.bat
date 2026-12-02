@echo off
setlocal
title Build Acheron Transfer
cd /d "%~dp0"
echo ============================================================
echo   Building Acheron Transfer  (one app for both sides)
echo   Project: %~dp0
echo ============================================================

where python >nul 2>nul
if %errorlevel% neq 0 (
  echo [!] Python 3.9+ is required. Get it from https://www.python.org/downloads/
  echo     Tick "Add python.exe to PATH" during install, then run this again.
  pause & exit /b
)

REM --- Stop running copies: Windows locks a running exe, and a locked exe in
REM --- dist\ silently survives the build looking like "it didn't update".
taskkill /IM AcheronTransfer.exe /F >nul 2>nul
taskkill /IM AetherLink.exe /F >nul 2>nul
taskkill /IM AetherLink-Station.exe /F >nul 2>nul
taskkill /IM AetherLink-Node.exe /F >nul 2>nul

REM --- Remove old exes up front so a failed build can't masquerade as a
REM --- successful one. If deletion fails, something still has them open.
for %%N in (AcheronTransfer.exe AetherLink.exe AetherLink-Station.exe AetherLink-Node.exe) do (
  if exist "dist\%%N" del /f "dist\%%N" >nul 2>nul
  if exist "dist\%%N" (
    echo [!] Cannot replace dist\%%N - it is still in use.
    echo     Close Acheron Transfer ^(check the taskbar/console windows^) and re-run.
    pause & exit /b 1
  )
)

REM Use the venv's python directly (no activate.bat): activate scripts embed
REM the absolute path from creation time and break if the folder is moved.
set "VPY=%~dp0.venv\Scripts\python.exe"

if exist "%VPY%" (
  "%VPY%" -c "import sys" >nul 2>nul
  if errorlevel 1 (
    echo [*] Existing build environment is broken ^(folder moved?^); rebuilding...
    rmdir /s /q ".venv"
  )
)

if not exist "%VPY%" (
  echo [*] Creating build environment...
  python -m venv .venv
)

echo [*] Installing dependencies from offline bundle (no internet needed)...
"%VPY%" -m pip install --quiet --no-index --find-links offline_deps -r requirements-build.txt
if errorlevel 1 (
  echo [*] Offline install incomplete; trying online fallback...
  "%VPY%" -m pip install --quiet -r requirements-build.txt
)

echo [*] Building AcheronTransfer.exe ...
"%VPY%" -m PyInstaller --noconfirm --clean AcheronTransfer.spec
if errorlevel 1 goto :fail
if not exist "dist\AcheronTransfer.exe" goto :fail

echo [*] Creating the sendable sharing zip ...
"%VPY%" -c "import sys; sys.path.insert(0, '.'); from pathlib import Path; from station.packager import make_share_zip; make_share_zip(Path('dist/AcheronTransfer.exe'), Path('dist/AcheronTransfer-Share.zip'))"
if errorlevel 1 goto :fail

echo.
echo ============================================================
echo   DONE. Freshly built just now:
for %%F in ("dist\AcheronTransfer.exe" "dist\AcheronTransfer-Share.zip") do (
  echo     %%~fF   [%%~tF]
)
echo.
echo   AcheronTransfer.exe        - run this yourself
echo   AcheronTransfer-Share.zip  - send this to the other person
echo                           (same app; they unzip and run it)
echo ============================================================
pause
exit /b

:fail
echo.
echo [!] Build failed - dist\ does NOT contain a fresh build. Common fixes:
echo     - Re-run this file (first run sets up the environment).
echo     - Ensure the offline_deps folder is present next to this script.
echo     - Make sure no Acheron Transfer window is still open.
pause
exit /b 1
