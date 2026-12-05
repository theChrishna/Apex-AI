# One command to bring the MeshHeal AI demo up for a live presentation (Windows, PowerShell).
#   powershell -ExecutionPolicy Bypass -File scripts\demo_viva.ps1          # start (or reuse) everything, then check it
#   powershell -ExecutionPolicy Bypass -File scripts\demo_viva.ps1 -Stop    # stop what this script started
#
# Reads the cluster only (kubectl get / port-forward); it never applies, patches or deletes anything.
# Starts, each only if it is not already answering:
#   - Bookinfo productpage port-forward on the first local port 9080-9089 that is free or already serves productpage
#     (on this laptop NahimicService.exe holds 9080 and answers HTTP 301, so 9081 is normally used)
#   - traffic_gen.py against that port (Bookinfo has no in-cluster load generator; without it the collector sees no calls)
#   - fleet API port-forward on 8780, demo API (replay of the 26 Oct shadow run) on 8765
#   - the built dashboard (vite preview) on 4173, building it first if Frontend_v3\dist is missing
# Then it checks every piece and prints what to open. Press P on the page for the presenter tour.
param([switch]$Stop, [switch]$Rebuild)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$Run = Join-Path $env:TEMP "meshheal-demo"
$PidFile = Join-Path $Run "pids.txt"
New-Item -ItemType Directory -Force $Run | Out-Null
$Py = Join-Path $Root ".venv\Scripts\python.exe"

function Say($msg, $color = "Gray") { Write-Host ("[{0}] {1}" -f (Get-Date -Format HH:mm:ss), $msg) -ForegroundColor $color }

if ($Stop) {
  if (Test-Path $PidFile) {
    foreach ($p in Get-Content $PidFile) { try { Stop-Process -Id ([int]$p) -Force -ErrorAction Stop; Say "stopped $p" } catch { } }
    Remove-Item $PidFile
  } else { Say "nothing recorded in $PidFile" }
  exit 0
}

function Get-Status([string]$url) {
  try { (Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 4 -MaximumRedirection 0).StatusCode }
  catch { if ($_.Exception.Response) { [int]$_.Exception.Response.StatusCode } else { 0 } }
}
function Test-Listening([int]$port) { [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) }
function Start-Bg([string]$name, [string]$exe, [string[]]$argList, [string]$cwd = $Root) {
  $log = Join-Path $Run "$name.log"
  $p = Start-Process -FilePath $exe -ArgumentList $argList -WorkingDirectory $cwd -WindowStyle Hidden -PassThru `
       -RedirectStandardOutput $log -RedirectStandardError "$log.err"
  Add-Content $PidFile $p.Id
  Say "started $name (pid $($p.Id), log $log)"
}
function Wait-For([string]$what, [scriptblock]$ok, [int]$seconds = 40) {
  for ($i = 0; $i -lt $seconds; $i++) { if (& $ok) { return $true }; Start-Sleep 1 }
  Say "$what did not come up within $seconds s" "Red"; return $false
}

# 0. cluster reachable (read-only)
Say "checking the cluster (read-only)"
$pods = kubectl get pods -n meshheal-system --no-headers 2>&1
if ($LASTEXITCODE -ne 0) { Say "kubectl cannot reach the cluster: $pods" "Red"; Say "Start Docker Desktop and the k3d cluster first (see CLAUDE.md)." "Yellow"; exit 1 }
$notReady = ($pods | Where-Object { $_ -notmatch '\s(\d+)/\1\s+Running' })
if ($notReady) { Say "pods not ready in meshheal-system:`n$($notReady -join "`n")" "Yellow" }

# 1. productpage port-forward on a port that is free or already serves productpage
$ppPort = $null
foreach ($port in 9080..9089) {
  if (Test-Listening $port) {
    if ((Get-Status "http://127.0.0.1:$port/productpage") -eq 200) { $ppPort = $port; Say "productpage already served on $port"; break }
    Say "port $port is taken by something else; skipping it" "DarkGray"
  } else {
    Start-Bg "pf-productpage" "kubectl" @("port-forward", "-n", "aws-us-east", "svc/productpage", "${port}:9080")
    if (Wait-For "productpage on $port" { (Get-Status "http://127.0.0.1:$port/productpage") -eq 200 }) { $ppPort = $port }
    break
  }
}
if (-not $ppPort) { Say "no productpage port-forward: Bookinfo will get no traffic" "Red" }

# 2. Bookinfo traffic
$tg = Get-CimInstance Win32_Process -Filter "Name='python.exe'" | Where-Object { $_.CommandLine -match 'traffic_gen\.py' }
if ($tg) { Say "traffic_gen.py already running" }
elseif ($ppPort) { Start-Bg "traffic" $Py @("-u", "traffic_gen.py", "http://localhost:$ppPort/productpage") }

# 3. fleet API port-forward
if ((Get-Status "http://127.0.0.1:8780/api/v1/clusters") -eq 401) { Say "fleet API already on 8780" }
else {
  Start-Bg "pf-fleet" "kubectl" @("port-forward", "-n", "meshheal-system", "svc/meshheal-fleet", "8780:8780")
  Wait-For "fleet API" { (Get-Status "http://127.0.0.1:8780/api/v1/clusters") -eq 401 } | Out-Null
}

# 4. demo API (replay of the recorded shadow run)
if ((Get-Status "http://127.0.0.1:8765/api/state") -eq 200) { Say "demo API already on 8765" }
else {
  Start-Bg "demo-api" $Py @("Frontend_v3\api\meshheal_api.py", "--mode", "replay", "--speed", "10")
  Wait-For "demo API" { (Get-Status "http://127.0.0.1:8765/api/state") -eq 200 } | Out-Null
}

# 5. dashboard (production build, served by vite preview with the same /api proxies as the dev server)
$fe = Join-Path $Root "Frontend_v3"
if ((Get-Status "http://localhost:4173/") -eq 200) { Say "dashboard already on 4173" }
else {
  if ($Rebuild -or -not (Test-Path (Join-Path $fe "dist\index.html"))) {
    Say "building the dashboard"
    Push-Location $fe; npm run build | Out-Host; Pop-Location
  }
  # node directly (not via npm), so -Stop ends the server itself and not just a wrapper
  Start-Bg "dashboard" "node" @("node_modules\vite\bin\vite.js", "preview", "--port", "4173", "--strictPort") $fe
  Wait-For "dashboard" { (Get-Status "http://localhost:4173/") -eq 200 } | Out-Null
}

# 6. check everything once more
Say "checking"
$checks = [ordered]@{
  "Bookinfo productpage"          = if ($ppPort) { (Get-Status "http://127.0.0.1:$ppPort/productpage") -eq 200 } else { $false }
  "fleet API (401 without token)" = (Get-Status "http://127.0.0.1:8780/api/v1/clusters") -eq 401
  "demo API replay"               = (Get-Status "http://127.0.0.1:8765/api/state") -eq 200
  "dashboard"                     = (Get-Status "http://localhost:4173/") -eq 200
}
foreach ($k in $checks.Keys) { Say ("{0,-30} {1}" -f $k, $(if ($checks[$k]) { "OK" } else { "NOT OK" })) $(if ($checks[$k]) { "Green" } else { "Red" }) }
Say "Bookinfo needs about 2 minutes of traffic before its Fleet island fills in (the first checks can raise shadow-only alarms)." "Yellow"
Say "The replay reaches its first controller decision about 3 minutes after the demo API starts (06:19:42 recorded time at 10x)." "Yellow"
Say "Open http://localhost:4173  -  press P for the presenter tour (Right/Space next, Left back, P pause, Esc exit)." "Cyan"
Say "Stop with: powershell -ExecutionPolicy Bypass -File scripts\demo_viva.ps1 -Stop" "DarkGray"
