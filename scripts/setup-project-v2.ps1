param(
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

$projectId = 'PVT_kwHOBrF1Mc4BrS04'
$statusFieldId = 'PVTSSF_lAHOBrF1Mc4BrS04zhpmMI0'

$options = @(
  @{ name = 'Backlog'; color = 'GRAY'; description = 'Untriaged or future backlog item' },
  @{ name = 'Sprint Ready'; color = 'BLUE'; description = 'DoR passed and assigned to active sprint' },
  @{ name = 'Planning'; color = 'PURPLE'; description = 'Dev Planner drafting Technical Plan' },
  @{ name = 'Plan Review'; color = 'PINK'; description = 'Dev Reviewer auditing Technical Plan' },
  @{ name = 'Ready to Implement'; color = 'BLUE'; description = 'Plan approved; waiting for WIP slot' },
  @{ name = 'In Progress'; color = 'YELLOW'; description = 'Dev Implementer coding in worktree' },
  @{ name = 'Code Review'; color = 'ORANGE'; description = 'Dev Reviewer auditing PR diff' },
  @{ name = 'Ready to Test'; color = 'PURPLE'; description = 'QA Engineer running Docker integration tests' },
  @{ name = 'Ready to Merge'; color = 'GREEN'; description = 'QA passed; Watchdog verifying DoD' },
  @{ name = 'Done'; color = 'GREEN'; description = 'Squash merged to main and cleaned up' },
  @{ name = 'Blocked'; color = 'RED'; description = 'Team Sync or needs-customer escalation' }
)

Write-Host "Target Project: The Ferry Project ($projectId)"
Write-Host "Target Status Field: $statusFieldId"
Write-Host "Canonical Statuses ($($options.Count)): $($options.name -join ', ')"

if ($DryRun) {
  Write-Host '[DryRun] Skipping GraphQL mutation.'
  exit 0
}

$mutation = @'
mutation($fieldId: ID!, $options: [ProjectV2SingleSelectFieldOptionInput!]!) {
  updateProjectV2Field(input: {
    fieldId: $fieldId,
    name: "Status",
    singleSelectOptions: $options
  }) {
    projectV2Field {
      ... on ProjectV2SingleSelectField {
        id
        name
        options { id name }
      }
    }
  }
}
'@

$payload = @{
  query = $mutation
  variables = @{
    fieldId = $statusFieldId
    options = $options
  }
} | ConvertTo-Json -Depth 6

$result = $payload | gh api graphql --input - | ConvertFrom-Json
if (-not $result.data.updateProjectV2Field.projectV2Field.id) {
  throw "Failed to update Project v2 Status field."
}
Write-Host 'Updated Project v2 Status options successfully:'
$result.data.updateProjectV2Field.projectV2Field.options | ForEach-Object {
  Write-Host "  - $($_.name) ($($_.id))"
}
