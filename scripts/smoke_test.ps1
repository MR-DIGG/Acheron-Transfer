# Starts the built exe, checks that its window (the local web page) comes up
# with the interface and icons bundled, then closes it again.
param([string]$Exe = "dist\AcheronTransfer.exe", [int]$TimeoutSec = 60)
$ErrorActionPreference = "Stop"

if (-not (Test-Path $Exe)) { throw "Missing $Exe" }
$proc = Start-Process -FilePath $Exe -PassThru
Write-Host "Started $Exe (pid $($proc.Id))"

$ok = $false
$deadline = (Get-Date).AddSeconds($TimeoutSec)
try {
  while ((Get-Date) -lt $deadline -and -not $ok) {
    Start-Sleep -Seconds 2
    if ($proc.HasExited) { throw "App exited early with code $($proc.ExitCode)" }
    foreach ($port in 8760..8779) {
      try {
        $page = Invoke-WebRequest -Uri "http://127.0.0.1:$port/" -UseBasicParsing -TimeoutSec 3
        if ($page.StatusCode -eq 200 -and $page.Content -match "Acheron Transfer") {
          foreach ($asset in "app.js", "styles.css", "favicon.png", "ferryman.js", "fonts/cinzel.woff2", "fonts/spectral-400.woff2", "fonts/courier-prime-400.woff2") {
            $r = Invoke-WebRequest -Uri "http://127.0.0.1:$port/$asset" -UseBasicParsing -TimeoutSec 3
            if ($r.StatusCode -ne 200) { throw "Bundled file $asset missing" }
          }
          Write-Host "App is up on port $port and serves its interface and icon."
          $ok = $true
          break
        }
      } catch [System.Net.WebException] { }
    }
  }
  Start-Sleep -Seconds 3
  if ($proc.HasExited) { throw "App stopped running after start-up (code $($proc.ExitCode))" }
} finally {
  if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force }
  Get-Process AcheronTransfer -ErrorAction SilentlyContinue | Stop-Process -Force
}
if (-not $ok) { throw "App did not come up within $TimeoutSec seconds" }
Write-Host "Smoke test passed."
