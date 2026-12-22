param(
  [string]$TaskName = 'ThienLabs-Watchdog-Reconcile',
  [string]$RepoRoot = 'C:\projects\ThienLabs',
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

$nodePath = (Get-Command node -ErrorAction Stop).Source
$cliPath = Join-Path $RepoRoot 'dist\cli.js'

Write-Host "Task Name: $TaskName"
Write-Host "Command: $nodePath `"$cliPath`" watchdog reconcile"

if ($DryRun) {
  Write-Host '[DryRun] Would register 5-minute Scheduled Task.'
  exit 0
}

$action = New-ScheduledTaskAction -Execute $nodePath -Argument "`"$cliPath`" watchdog reconcile" -WorkingDirectory $RepoRoot
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Write-Host "Registered Scheduled Task '$TaskName' (every 5 minutes)."
