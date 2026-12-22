param(
  [string]$RunnerDir = 'C:\actions-runner',
  [string]$RunnerName = "$env:COMPUTERNAME-ferry-scrum",
  [switch]$InstallService,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$repo = 'ThienNg65/ThienLabs'
$labels = 'self-hosted,windows,ferry-scrum'

Write-Host "Runner Directory: $RunnerDir"
Write-Host "Runner Name: $RunnerName"
Write-Host "Labels: $labels"

if ($DryRun) {
  Write-Host '[DryRun] Would download latest actions/runner win-x64 release, fetch registration token via gh api, and configure runner.'
  exit 0
}

New-Item -ItemType Directory -Force -Path $RunnerDir | Out-Null
$configCmd = Join-Path $RunnerDir 'config.cmd'

if (-not (Test-Path $configCmd)) {
  $release = Invoke-RestMethod -Uri 'https://api.github.com/repos/actions/runner/releases/latest'
  $asset = $release.assets | Where-Object { $_.name -match 'actions-runner-win-x64-.*\.zip$' } | Select-Object -First 1
  if (-not $asset) { throw 'Could not find Windows x64 actions-runner release asset.' }
  $zipPath = Join-Path $RunnerDir $asset.name
  Write-Host "Downloading $($asset.name)..."
  Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $zipPath
  Expand-Archive -Path $zipPath -DestinationPath $RunnerDir -Force
  Remove-Item $zipPath -Force
}

$tokenResp = gh api "repos/$repo/actions/runners/registration-token" -X POST | ConvertFrom-Json
if (-not $tokenResp.token) { throw 'Failed to obtain runner registration token via gh api.' }

Push-Location $RunnerDir
try {
  if (Test-Path (Join-Path $RunnerDir '.runner')) {
    $removeResp = gh api "repos/$repo/actions/runners/remove-token" -X POST | ConvertFrom-Json
    if (-not $removeResp.token) { throw 'Failed to obtain runner remove token via gh api.' }
    & .\config.cmd remove --token $removeResp.token
    if ($LASTEXITCODE -ne 0) { throw "config.cmd remove failed with exit code $LASTEXITCODE" }
  }

  $configArgs = @(
    '--url', "https://github.com/$repo",
    '--token', $tokenResp.token,
    '--name', $RunnerName,
    '--labels', $labels,
    '--work', '_work',
    '--unattended',
    '--replace'
  )
  if ($InstallService) {
    $configArgs += '--runasservice'
  }
  & .\config.cmd @configArgs
  if ($LASTEXITCODE -ne 0) { throw "config.cmd failed with exit code $LASTEXITCODE" }

  if ($InstallService) {
    Write-Host 'Self-hosted runner installed and started as a Windows service.'
  } else {
    Write-Host "Runner configured. Start interactively with: $RunnerDir\run.cmd (or re-run with -InstallService in an Admin shell)."
  }
} finally {
  Pop-Location
}
