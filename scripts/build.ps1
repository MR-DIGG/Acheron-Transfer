<#
.SYNOPSIS
  Builds dist\AcheronTransfer.exe and dist\AcheronTransfer-Share.zip on your own PC.

.DESCRIPTION
  You normally don't need this: every change to main is built on GitHub and
  published on the Releases page. Use it to build locally (for example offline).
  Needs Python 3.9+ on PATH. Run from anywhere:  powershell -File scripts\build.ps1
#>
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if (-not (Get-Command python -ErrorAction SilentlyContinue)) {
  throw "Python 3.9+ is required: https://www.python.org/downloads/ (tick 'Add python.exe to PATH')."
}

# A running exe is locked by Windows and would silently survive the build.
Get-Process AcheronTransfer -ErrorAction SilentlyContinue | Stop-Process -Force
foreach ($f in "dist\AcheronTransfer.exe", "dist\AcheronTransfer-Share.zip") {
  if (Test-Path $f) { Remove-Item $f -Force }
}

# Isolated build environment in .venv (rebuilt if the folder was moved).
$py = Join-Path $root ".venv\Scripts\python.exe"
if (Test-Path $py) {
  & $py -c "import sys" 2>$null
  if ($LASTEXITCODE -ne 0) { Remove-Item .venv -Recurse -Force }
}
if (-not (Test-Path $py)) { Write-Host "Creating build environment..."; python -m venv .venv }

Write-Host "Installing build tools..."
if (Test-Path offline_deps) {
  & $py -m pip install --quiet --no-index --find-links offline_deps -e ".[build]"
  if ($LASTEXITCODE -ne 0) { & $py -m pip install --quiet -e ".[build]" }
} else {
  & $py -m pip install --quiet -e ".[build]"
}
if ($LASTEXITCODE -ne 0) { throw "Installing build tools failed." }

Write-Host "Building AcheronTransfer.exe..."
& $py -m PyInstaller --noconfirm --clean AcheronTransfer.spec
if ($LASTEXITCODE -ne 0 -or -not (Test-Path dist\AcheronTransfer.exe)) { throw "Build failed: dist\ has no fresh exe." }

& $py -c "from pathlib import Path; from acheron.app.packager import make_share_zip; make_share_zip(Path('dist/AcheronTransfer.exe'), Path('dist/AcheronTransfer-Share.zip'))"
if ($LASTEXITCODE -ne 0) { throw "Making the sharing zip failed." }

Write-Host ""
Write-Host "Done:"
Write-Host "  dist\AcheronTransfer.exe        run this yourself"
Write-Host "  dist\AcheronTransfer-Share.zip  send this to the other person"
