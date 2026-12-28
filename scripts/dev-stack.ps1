# Starts, stops or reports the native local stack used to develop Dispatch on Windows without
# Docker: a project-local PostgreSQL 17 + PostGIS cluster on 127.0.0.1:55432 and Garnet (a
# Redis-compatible server) on 127.0.0.1:56379. Both bind to loopback only.
#
#   .\scripts\dev-stack.ps1 start    # start PostgreSQL and Garnet
#   .\scripts\dev-stack.ps1 status
#   .\scripts\dev-stack.ps1 stop
#
# The binaries are not part of the repository. See docs/runbook.md, "Native stack", for how
# .devstack\pgsql (PostgreSQL + PostGIS bundle) and .devstack\tools\garnet-server.exe were set up.
param([ValidateSet("start", "stop", "status")][string]$Action = "status")
$ErrorActionPreference = "Stop"
$root = (Resolve-Path "$PSScriptRoot\..").Path
$stack = Join-Path $root ".devstack"
$pgCtl = Join-Path $stack "pgsql\bin\pg_ctl.exe"
$pgData = Join-Path $stack "pgdata"
$pgLog = Join-Path $stack "postgres.log"
$garnet = Join-Path $stack "tools\garnet-server.exe"

function Test-Port([int]$port) {
  $c = New-Object Net.Sockets.TcpClient
  try { $c.Connect("127.0.0.1", $port); return $true } catch { return $false } finally { $c.Dispose() }
}

switch ($Action) {
  "start" {
    if (-not (Test-Path $pgCtl)) { throw "PostgreSQL binaries not found at $pgCtl (see docs/runbook.md)" }
    if (Test-Port 55432) { Write-Output "PostgreSQL already listening on 55432" }
    else { & $pgCtl -D $pgData -l $pgLog -o "-p 55432 -c listen_addresses=127.0.0.1" -w start }
    if (Test-Port 56379) { Write-Output "Garnet already listening on 56379" }
    elseif (Test-Path $garnet) {
      if (-not $env:DOTNET_ROOT) { $env:DOTNET_ROOT = Join-Path $env:USERPROFILE "dotnet" }
      Start-Process -FilePath $garnet -ArgumentList "--port", "56379", "--bind", "127.0.0.1" -WindowStyle Hidden
      Write-Output "Garnet started on 56379"
    }
    else { Write-Output "Garnet not found; run the API with -NoRedis to use the in-memory broker" }
  }
  "stop" {
    if (Test-Path $pgCtl) { & $pgCtl -D $pgData -m fast stop }
    Get-Process garnet-server -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $garnet } | Stop-Process
    Write-Output "Stopped"
  }
  "status" {
    Write-Output ("PostgreSQL 55432: " + $(if (Test-Port 55432) { "up" } else { "down" }))
    Write-Output ("Garnet     56379: " + $(if (Test-Port 56379) { "up" } else { "down" }))
    Write-Output ("API         8088: " + $(if (Test-Port 8088) { "up" } else { "down" }))
  }
}
