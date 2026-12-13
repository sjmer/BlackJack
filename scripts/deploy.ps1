<#
.SYNOPSIS
    One-command passwordless code-only deploy script for a Linux systemd Blackjack 21 server.
.DESCRIPTION
    Runs pnpm check (which builds packages/client/dist) locally unless -SkipCheck is set,
    packages ONLY runtime files (explicitly excluding .env, node_modules, HANDOFF.md, and tests),
    uploads over SSH key auth, installs @bj/server production dependencies only when
    pnpm-lock.yaml changed, restarts systemd, and verifies /api/health with retries.
.EXAMPLE
    .\scripts\deploy.ps1
    .\scripts\deploy.ps1 -SkipCheck
    .\scripts\deploy.ps1 -HostAddr 100.x.y.z
#>

[CmdletBinding()]
param(
    [string]$HostAddr = "",
    [string]$User = "",
    [int]$Port = 0,
    [string]$RemoteDir = "",
    [string]$ServiceName = "",
    [string]$ServiceUser = "",
    [int]$HealthPort = 0,
    [string]$NpmRegistry = "",
    [switch]$SkipCheck,
    [switch]$SkipInstall
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ConfigPath = Join-Path $RepoRoot ".deploy.local.json"

$cfg = $null
if (Test-Path $ConfigPath) {
    $cfg = Get-Content -Raw -Encoding UTF8 $ConfigPath | ConvertFrom-Json
}

if (-not $HostAddr -and $cfg -and $cfg.host) { $HostAddr = [string]$cfg.host }
if (-not $User) { $User = if ($cfg -and $cfg.user) { [string]$cfg.user } else { "root" } }
if ($Port -le 0) { $Port = if ($cfg -and $cfg.port) { [int]$cfg.port } else { 22 } }
if (-not $RemoteDir) { $RemoteDir = if ($cfg -and $cfg.remote_dir) { [string]$cfg.remote_dir } else { "/opt/blackjack" } }
if (-not $ServiceName) { $ServiceName = if ($cfg -and $cfg.service) { [string]$cfg.service } else { "blackjack" } }
if (-not $ServiceUser) { $ServiceUser = if ($cfg -and $cfg.service_user) { [string]$cfg.service_user } else { "blackjack" } }
if ($HealthPort -le 0) { $HealthPort = if ($cfg -and $cfg.health_port) { [int]$cfg.health_port } else { 3000 } }
if (-not $NpmRegistry) { $NpmRegistry = if ($cfg -and $cfg.npm_registry) { [string]$cfg.npm_registry } else { "https://registry.npmmirror.com" } }

if (-not $HostAddr -or $HostAddr -eq "your-server-ip-or-tailscale-ip") {
    Write-Error "Missing deployment host. Copy .deploy.local.json.example to .deploy.local.json or pass -HostAddr <IP>."
    exit 1
}

$target = "${User}@${HostAddr}"
$sw = [System.Diagnostics.Stopwatch]::StartNew()

if (-not $SkipCheck) {
    Write-Host "[1/4] Running pnpm check (guard + typecheck + test + client build)..." -ForegroundColor Cyan
    pnpm --dir $RepoRoot check
    if ($LASTEXITCODE -ne 0) {
        throw "pnpm check failed (exit $LASTEXITCODE)."
    }
} else {
    Write-Host "[1/4] Skipping pnpm check (-SkipCheck)." -ForegroundColor DarkGray
}

$distIndex = Join-Path $RepoRoot "packages\client\dist\index.html"
if (-not (Test-Path $distIndex)) {
    throw "packages/client/dist/index.html not found. Run without -SkipCheck first."
}

$timestamp = Get-Date -Format "yyyyMMdd_HHmmss"
$localArchive = Join-Path $env:TEMP "blackjack_deploy_${timestamp}.tar.gz"
$remoteArchive = "/tmp/blackjack_deploy_${timestamp}.tar.gz"

try {
    Write-Host "[2/4] Packaging runtime bundle (excluding .env, node_modules, tests)..." -ForegroundColor Cyan
    tar.exe -czf $localArchive -C $RepoRoot `
        --exclude="*.test.ts" `
        --exclude="*.test.tsx" `
        package.json `
        pnpm-workspace.yaml `
        pnpm-lock.yaml `
        packages/game/package.json `
        packages/game/src `
        packages/server/package.json `
        packages/server/src `
        packages/client/package.json `
        packages/client/dist
    if ($LASTEXITCODE -ne 0) {
        throw "tar packaging failed (exit $LASTEXITCODE)."
    }

    $sizeKB = [math]::Round((Get-Item $localArchive).Length / 1KB, 1)
    Write-Host "[3/4] Uploading archive (${sizeKB} KB) to ${target}..." -ForegroundColor Cyan
    scp.exe -P $Port -o BatchMode=yes -o StrictHostKeyChecking=accept-new $localArchive "${target}:${remoteArchive}"
    if ($LASTEXITCODE -ne 0) {
        throw "SCP upload failed (exit $LASTEXITCODE). Verify SSH key auth to ${target}."
    }

    Write-Host "[4/4] Extracting, updating prod deps if needed, restarting ${ServiceName}, and verifying health..." -ForegroundColor Cyan
    $skipInstallFlag = if ($SkipInstall) { "1" } else { "0" }

    $remoteScript = @"
set -e
REMOTE_DIR='$RemoteDir'
REMOTE_ARCHIVE='$remoteArchive'
SERVICE_NAME='$ServiceName'
SERVICE_USER='$ServiceUser'
HEALTH_PORT='$HealthPort'
NPM_REGISTRY='$NpmRegistry'
SKIP_INSTALL='$skipInstallFlag'

if [ ! -d "`$REMOTE_DIR" ]; then
  echo "ERROR: `$REMOTE_DIR does not exist on server." >&2
  exit 1
fi

rm -rf "`$REMOTE_DIR/packages/client/dist" "`$REMOTE_DIR/packages/game/src" "`$REMOTE_DIR/packages/server/src"
tar -xzf "`$REMOTE_ARCHIVE" -C "`$REMOTE_DIR"
rm -f "`$REMOTE_ARCHIVE"

if [ "`$SKIP_INSTALL" != "1" ]; then
  LOCK_HASH=`$(sha256sum "`$REMOTE_DIR/pnpm-lock.yaml" | awk '{print `$1}')
  OLD_HASH=""
  if [ -f "`$REMOTE_DIR/.pnpm-lock.sha256" ]; then
    OLD_HASH=`$(cat "`$REMOTE_DIR/.pnpm-lock.sha256")
  fi
  if [ "`$LOCK_HASH" != "`$OLD_HASH" ] || [ ! -d "`$REMOTE_DIR/node_modules/tsx" ]; then
    echo "Installing @bj/server production dependencies..."
    CI=true pnpm --dir "`$REMOTE_DIR" install --prod --frozen-lockfile --filter @bj/server... --registry="`$NPM_REGISTRY"
    echo "`$LOCK_HASH" > "`$REMOTE_DIR/.pnpm-lock.sha256"
  fi
fi

if id -u "`$SERVICE_USER" >/dev/null 2>&1; then
  chown -R "`$SERVICE_USER:`$SERVICE_USER" "`$REMOTE_DIR"
  if [ -f "`$REMOTE_DIR/.env" ]; then
    chmod 600 "`$REMOTE_DIR/.env"
  fi
fi

systemctl restart "`$SERVICE_NAME"

HEALTH=""
for i in 1 2 3 4 5; do
  sleep 1
  if HEALTH=`$(curl -sf "http://127.0.0.1:`$HEALTH_PORT/api/health" 2>/dev/null); then
    break
  fi
done

STATE=`$(systemctl is-active "`$SERVICE_NAME")
echo "systemd_state=`$STATE"
if [ -z "`$HEALTH" ]; then
  echo "ERROR: health check failed on 127.0.0.1:`$HEALTH_PORT" >&2
  journalctl -u "`$SERVICE_NAME" -n 25 --no-pager >&2
  exit 1
fi
echo "health=`$HEALTH"
"@

    $remoteScript | ssh.exe -p $Port -o BatchMode=yes -o StrictHostKeyChecking=accept-new $target "tr -d '\r' | bash -s"
    if ($LASTEXITCODE -ne 0) {
        throw "Remote deployment failed (exit $LASTEXITCODE)."
    }

    $sw.Stop()
    Write-Host ("Deploy succeeded in {0:N1}s." -f $sw.Elapsed.TotalSeconds) -ForegroundColor Green
}
finally {
    if (Test-Path $localArchive) {
        Remove-Item -Force $localArchive -ErrorAction SilentlyContinue
    }
}
