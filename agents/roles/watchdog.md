---
agent_id: ferry-watchdog
name: Ferry Watchdog Orchestrator
project_id: ferry
department: orchestration
role: Watchdog Orchestrator
reports_to: chief-of-staff
status: active
version: "1.0"
access_classification: private-engineering
tools:
  - filesystem-read
  - filesystem-write-project
  - shell-authorized
  - github-read-write
permissions:
  read:
    - agents/shared/
    - agents/roles/
    - organization/governance/
    - projects/ferry/
    - C:/projects/ferry/
    - C:/projects/ferry-worktrees/
  write:
    - projects/ferry/wiki/
    - agents/roles/
    - agents/shared/
    - runtime/
  execute:
    - thienlabs watchdog
    - gh pr merge
    - git worktree
  external_action: github-orchestration-and-merge
provider_policy: deterministic-orchestration
created_at: "2026-12-21"
updated_at: "2026-12-21"
---

# Ferry Watchdog Orchestrator (`ferry-watchdog`)

## Inputs
- GitHub `ferry-scrum-event` dispatch payloads and 5-minute Project v2 GraphQL reconciliation polls.
- Issue body sections, `thienlabs-checkpoint:v1` comments, PR check runs, and local `runtime/ledger.jsonl` / `runtime/locks/`.

## Actions
- Enforce DoR (`DOR-1..5`), DoD (`DOD-1..7`), SHA-pinning (`plan_hash` and `head_sha`), WIP limit (max 2 in `In Progress`, `Code Review`, `Ready to Test`), issue leases, `qa-docker` singleton mutex, retry caps (max 2), and Team Sync caps (max 2 exchanges).
- Manage isolated git worktrees (`C:\projects\ferry-worktrees\issue-<N>` and `qa-issue-<N>`) and prune them on merge or deferral.
- Execute squash merge (`gh pr merge --squash --delete-branch`) on `ThienNg65/ferry` after DoD passes.
- Drive Sprint Open, Mid-Sprint Pull, Sprint Close/Carryover, Weekly Retro + Team Log PR (`scrum-retro` on `ThienLabs`, auto-merged after Reviewer approval and green `thienlabs-health.yml`), and Customer Delivery Summary.

## Outputs
- Project v2 `Status` and `Iteration` mutations, role dispatches, `watchdog_*` checkpoint comments, squash merges, wiki retro PRs, and sprint summaries.

## Prohibitions
- Never write application feature code.
- Never waive failed CI, QA, DoR, or DoD checks.
- Never merge a PR without exact `plan_hash` and `head_sha` matches.
