param(
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

$repos = @('ThienNg65/ferry', 'ThienNg65/ThienLabs')

$legacyLabels = @(
  'phase:intake',
  'phase:discovery',
  'phase:implementation',
  'phase:qa',
  'phase:director-approval',
  'phase:release',
  'approval:required',
  'approval:approved',
  'approval:rejected',
  'automation:queued',
  'automation:dispatched',
  'in-progress',
  'needs-human'
)

$newLabelsCommon = @(
  @{ name = 'needs-customer'; color = 'B60205'; description = 'Hard external dependency requiring End User / Customer action.' },
  @{ name = 'team-sync'; color = 'FBCA04'; description = 'Blocked issue undergoing bounded Team Sync resolution.' },
  @{ name = 'sprint-carryover'; color = '5319E7'; description = 'Carried over from previous sprint; prioritize first.' }
)

$scrumRetroLabel = @{ name = 'scrum-retro'; color = '0E8A16'; description = 'Automated weekly Scrum retro and wiki update PR.' }

foreach ($repo in $repos) {
  Write-Host "=== Processing $repo ==="

  $toEnsure = @($newLabelsCommon)
  if ($repo -eq 'ThienNg65/ThienLabs') {
    $toEnsure += $scrumRetroLabel
  }

  foreach ($lbl in $toEnsure) {
    if ($DryRun) {
      Write-Host "[DryRun] Ensure label '$($lbl.name)' on $repo"
    } else {
      gh label create $lbl.name --repo $repo --color $lbl.color --description $lbl.description --force | Out-Null
      Write-Host "Ensured label '$($lbl.name)' on $repo"
    }
  }

  $needsHumanIssues = gh issue list --repo $repo --label 'needs-human' --state open --json number --limit 100 | ConvertFrom-Json
  foreach ($iss in $needsHumanIssues) {
    if ($DryRun) {
      Write-Host "[DryRun] Migrate #$($iss.number) on $repo from needs-human to needs-customer"
    } else {
      gh issue edit $iss.number --repo $repo --add-label 'needs-customer' --remove-label 'needs-human' | Out-Null
      Write-Host "Migrated #$($iss.number) on $repo to needs-customer"
    }
  }

  $existing = (gh label list --repo $repo --limit 200 --json name | ConvertFrom-Json).name
  foreach ($legacy in $legacyLabels) {
    if ($existing -contains $legacy) {
      if ($DryRun) {
        Write-Host "[DryRun] Delete legacy label '$legacy' on $repo"
      } else {
        gh label delete $legacy --repo $repo --yes | Out-Null
        Write-Host "Deleted legacy label '$legacy' on $repo"
      }
    }
  }
}
