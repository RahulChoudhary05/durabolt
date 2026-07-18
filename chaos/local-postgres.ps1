# Throwaway local PostgreSQL for running the chaos suite on Windows — no admin,
# no Docker, nothing permanently installed. Downloads the official portable
# binaries once into %LOCALAPPDATA%\durabolt-chaos-pg and reuses them after that.
#
#   powershell -File chaos/local-postgres.ps1 start    # download (first time), init, start, migrate
#   powershell -File chaos/local-postgres.ps1 test     # ensure running, then run the chaos suite
#   powershell -File chaos/local-postgres.ps1 stop      # stop the server
#   powershell -File chaos/local-postgres.ps1 nuke      # stop and delete everything
#
# The connection string is:  postgres://postgres@localhost:5433/postgres

param([Parameter(Position = 0)][ValidateSet("start", "test", "stop", "nuke")] [string]$cmd = "start")

$ErrorActionPreference = "Stop"
$root  = Join-Path $env:LOCALAPPDATA "durabolt-chaos-pg"
$pgdir = Join-Path $root "pgsql"
$data  = Join-Path $root "pgdata"
$bin   = Join-Path $pgdir "bin"
$port  = 5433
$repo  = Split-Path $PSScriptRoot -Parent
$DB    = "postgres://postgres@localhost:$port/postgres"
$PG_URL = "https://get.enterprisedb.com/postgresql/postgresql-16.4-1-windows-x64-binaries.zip"

function Ensure-Binaries {
  if (Test-Path (Join-Path $bin "pg_ctl.exe")) { return }
  New-Item -ItemType Directory -Force -Path $root | Out-Null
  $zip = Join-Path $root "pg.zip"
  Write-Host "Downloading portable PostgreSQL (~330 MB, one time)..."
  curl.exe -sL -o $zip $PG_URL
  Write-Host "Extracting..."
  & "$env:SystemRoot\System32\tar.exe" -xf $zip -C $root
  Remove-Item $zip -Force
}

function Ensure-Cluster {
  if (Test-Path (Join-Path $data "PG_VERSION")) { return }
  Write-Host "Initializing database cluster..."
  & "$bin\initdb.exe" -D $data -U postgres -A trust --encoding=UTF8 | Out-Null
}

function Server-Running {
  try { & "$bin\pg_isready.exe" -p $port -h localhost 2>&1 | Out-Null; return ($LASTEXITCODE -eq 0) }
  catch { return $false }
}

function Start-Server {
  Ensure-Binaries; Ensure-Cluster
  if (Server-Running) { Write-Host "Postgres already running on $port." }
  else {
    Write-Host "Starting Postgres on port $port..."
    & "$bin\pg_ctl.exe" -D $data -l (Join-Path $root "pg.log") -o "-p $port" start | Out-Null
    Start-Sleep -Seconds 2
  }
  Write-Host "Applying chaos/setup.sql..."
  & "$bin\psql.exe" -p $port -U postgres -d postgres -f (Join-Path $repo "chaos\setup.sql") | Out-Null
  Write-Host "Ready.  DATABASE_URL=$DB"
}

switch ($cmd) {
  "start" { Start-Server }
  "test"  {
    Start-Server
    $env:DATABASE_URL = $DB
    Set-Location $repo
    npm run test:chaos
  }
  "stop"  {
    if (Test-Path (Join-Path $bin "pg_ctl.exe")) { & "$bin\pg_ctl.exe" -D $data stop -m fast | Out-Null; Write-Host "Stopped." }
  }
  "nuke"  {
    if (Test-Path (Join-Path $bin "pg_ctl.exe")) { try { & "$bin\pg_ctl.exe" -D $data stop -m immediate 2>&1 | Out-Null } catch {} }
    Remove-Item $root -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "Removed $root."
  }
}
