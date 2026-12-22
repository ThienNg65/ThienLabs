param(
  [Parameter(Mandatory = $true)]
  [int]$IssueNumber,
  [string]$WorktreePath = "C:\projects\ferry-worktrees\qa-issue-$IssueNumber",
  [string]$RepoRoot = 'C:\projects\ThienLabs',
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

$locksDir = Join-Path $RepoRoot 'runtime\locks'
$mutexPath = Join-Path $locksDir 'qa-docker.lock.json'
$containerName = 'ferry-test-sftp'
$image = 'lscr.io/linuxserver/openssh-server@sha256:c8431b8982e7eb3935ebf9c46607d19c6417e39c12ce884cc66945df2e9334e8'
$runId = "$(Get-Date -Format 'yyyyMMddHHmmss')-$PID"

if ($DryRun) {
  $summary = @{
    dry_run = $true
    issue_number = $IssueNumber
    worktree = $WorktreePath
    mutex = $mutexPath
    container = $containerName
    image = $image
    commands = @('npm run typecheck', 'npm run build', 'FERRY_REQUIRE_SSH_INTEGRATION=1 npm test', 'npm run smoke:sidecar')
  }
  $summary | ConvertTo-Json -Depth 4
  exit 0
}

New-Item -ItemType Directory -Force -Path $locksDir | Out-Null
$now = [DateTimeOffset]::UtcNow
if (Test-Path $mutexPath) {
  try {
    $existing = Get-Content $mutexPath -Raw | ConvertFrom-Json
    $exp = [DateTimeOffset]::Parse($existing.expires_at)
    if ($now -gt $exp) {
      Remove-Item $mutexPath -Force
    } else {
      throw "qa-docker mutex is held by run_id=$($existing.run_id) until $($existing.expires_at)"
    }
  } catch {
    throw $_
  }
}

$lockPayload = @{
  run_id = $runId
  pid = $PID
  acquired_at = $now.ToString('o')
  expires_at = $now.AddMinutes(25).ToString('o')
} | ConvertTo-Json

$stream = [System.IO.File]::Open($mutexPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
try {
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($lockPayload)
  $stream.Write($bytes, 0, $bytes.Length)
} finally {
  $stream.Dispose()
}

try {
  $running = docker ps -q -f "name=^$containerName$"
  if (-not $running) {
    docker rm -f $containerName 2>$null | Out-Null
    docker run -d --name $containerName -p 127.0.0.1:2299:2222 `
      -e PUID=1000 -e PGID=1000 -e TZ=UTC `
      -e PASSWORD_ACCESS=true -e USER_NAME=ferrytest -e USER_PASSWORD=ferrytest123 `
      $image | Out-Null
    Start-Sleep -Seconds 3
  }
  docker exec $containerName sh -c 'mkdir -p /config/ferry-test && chown -R 1000:1000 /config/ferry-test' | Out-Null

  if (-not (Test-Path $WorktreePath)) {
    throw "QA worktree not found: $WorktreePath"
  }

  Push-Location $WorktreePath
  try {
    if (-not (Test-Path 'node_modules')) {
      npm ci --registry=https://registry.npmjs.org
      if ($LASTEXITCODE -ne 0) { throw "npm ci failed" }
    }
    npm run typecheck
    if ($LASTEXITCODE -ne 0) { throw "typecheck failed" }
    npm run build
    if ($LASTEXITCODE -ne 0) { throw "build failed" }
    $env:FERRY_REQUIRE_SSH_INTEGRATION = '1'
    npm test
    $testExit = $LASTEXITCODE
    Remove-Item Env:\FERRY_REQUIRE_SSH_INTEGRATION -ErrorAction SilentlyContinue
    if ($testExit -ne 0) { throw "npm test failed with FERRY_REQUIRE_SSH_INTEGRATION=1" }
    npm run smoke:sidecar
    if ($LASTEXITCODE -ne 0) { throw "smoke:sidecar failed" }
  } finally {
    Pop-Location
  }

  docker exec $containerName sh -c 'rm -rf /config/ferry-test/*' | Out-Null
  @{
    ok = $true
    issue_number = $IssueNumber
    worktree = $WorktreePath
    run_id = $runId
    container = $containerName
  } | ConvertTo-Json -Depth 4
} finally {
  if (Test-Path $mutexPath) {
    try {
      $cur = Get-Content $mutexPath -Raw | ConvertFrom-Json
      if ($cur.run_id -eq $runId) {
        Remove-Item $mutexPath -Force
      }
    } catch {
      Remove-Item $mutexPath -Force -ErrorAction SilentlyContinue
    }
  }
}
