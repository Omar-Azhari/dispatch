# Starts the Dispatch API against the local dev stack (Windows, no Docker).
# Assumes PostgreSQL + PostGIS on 127.0.0.1:55432 and, optionally, a Redis-compatible server on
# 127.0.0.1:56379 (see docs/runbook.md). Credentials below are local-development values only.
param(
  [switch]$Build,
  [switch]$Seed,
  [switch]$NoRedis,
  [string]$WebDist = ""
)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
if (-not $root) { $root = (Resolve-Path "$PSScriptRoot\..").Path }
$root = (Resolve-Path "$PSScriptRoot\..").Path
$go = Join-Path $env:USERPROFILE "sdk\go1.27.5\go\bin"
if (Test-Path $go) { $env:PATH = "$go;$env:PATH" }

$env:DATABASE_URL = if ($env:DATABASE_URL) { $env:DATABASE_URL } else { "postgres://dispatch:dispatch_local_dev@127.0.0.1:55432/dispatch?sslmode=disable" }
$env:STORAGE_DIR = Join-Path $root ".devstack\objects"
$env:DISPATCH_ADDR = "127.0.0.1:8088"
if (-not $NoRedis) { $env:REDIS_URL = "redis://127.0.0.1:56379/0" } else { Remove-Item Env:REDIS_URL -ErrorAction SilentlyContinue }
if ($WebDist) { $env:WEB_DIST_DIR = (Resolve-Path $WebDist).Path }

$bin = Join-Path $root ".devstack\bin\dispatch-api.exe"
if ($Build -or -not (Test-Path $bin)) {
  Push-Location (Join-Path $root "api")
  go build -o $bin ./cmd/dispatch-api
  Pop-Location
}
if ($Seed) { & $bin seed }
& $bin serve
