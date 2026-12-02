@echo off
setlocal
title AetherLink Station
cd /d "%~dp0"

where python >nul 2>nul
if %errorlevel% neq 0 (
  echo [!] Python is not installed.
  echo     Install Python 3.9+ from https://www.python.org/downloads/
  echo     ^(tick "Add python.exe to PATH" during setup^), then run this again.
  pause & exit /b
)

REM Use the venv's python directly (no activate.bat): activate scripts embed
REM the absolute path from creation time and break if the folder is moved.
set "VPY=%~dp0.venv\Scripts\python.exe"

if exist "%VPY%" (
  "%VPY%" -c "import sys" >nul 2>nul
  if errorlevel 1 (
    echo [*] Existing environment is broken ^(folder moved?^); rebuilding it...
    rmdir /s /q ".venv"
  )
)

if not exist "%VPY%" (
  echo [*] Creating a local environment ^(one time^)...
  python -m venv .venv
)

"%VPY%" -c "import cryptography" 2>nul
if %errorlevel% neq 0 (
  echo [*] Installing dependency from the offline bundle ^(no internet needed^)...
  "%VPY%" -m pip install --quiet --no-index --find-links offline_deps cryptography
  if errorlevel 1 (
    echo [*] Offline install failed; trying online as a fallback...
    "%VPY%" -m pip install --quiet cryptography
  )
)

echo [*] Launching AetherLink Station in your browser...
"%VPY%" station\main.py
pause
