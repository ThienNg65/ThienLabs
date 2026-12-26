---
doc_id: DOC-ORG-WF-001
project_id: organization
department: orchestration
doc_type: implementation-plan
owner: chief-of-staff
status: active
version: "1.0"
access_classification: internal
sources:
  - src/cli.ts
  - src/ledger.ts
  - src/dispatch.ts
supersedes: null
created_at: "2026-11-24"
updated_at: "2026-12-21"
---

# ThienLabs Workflow & CLI Feature Map

Canonical reference for agents and operators interacting with the `thienlabs` runtime (`node dist/cli.js`).

## CLI Commands

| Command | Purpose | Key Flags | Output / Side Effect |
|---|---|---|---|
| `validate` | Verify YAML frontmatter, links, isolation, `src/` DAG, and zero-workaround rules | `--json` | Exit `0` on pass; `1` with actionable `[CODE]` diagnostics on failure |
| `build-context` | Assemble bounded, classification-filtered context envelope | `--project`, `--agent`, `--brief`, `--max-files`, `--max-chars` | JSON `{ loaded_files, skipped }` |
| `init-project` | Scaffold a new `projects/<id>/` unit and register it | `--id`, `--name`, `--dry-run` | Creates 9 files + updates `project-registry.md` |
| `dispatch` | Validate circuit breakers, build prompt, and record `dispatched` | `--brief`, `--dry-run` | JSON prompt payload + `runtime/ledger.jsonl` |
| `complete` | Validate `ExecutionResult`, handle `handoff` or Level 3 `APR-*` gate | `--brief`, `--result` | Records `completed`, `handoff`, `paused_for_approval`, or `blocked` |
| `retry` | Classify transient failure (`provider\|tool\|permission\|context\|ambiguity`) | `--brief`, `--failure-class`, `--summary` | Records `retried` or `escalated` at `retry_count >= 2` |
| `approve` | Record Director decision on a paused Level 3 task | `--task`, `--decision`, `--notes` | Updates `APR-*.md` + appends `approved` / `rejected` |
| `status` | Inspect latest task states in `runtime/ledger.jsonl` | `--project`, `--task` | JSON array of latest `LedgerEvent` per task |
| `simulate` | Run isolated end-to-end outer-loop multi-agent simulation | `--project`, `--json` | JSON report `{ ok, scenarios[] }` (exit `0`/`1`) |
| `watchdog` | Run Scrum Watchdog orchestrator | `handle-event`, `reconcile`, `validate-dor`, `validate-dod`, `dispatch-role`, `merge-ready`, `retro`, `status` | Mutates Project v2, leases, worktrees, or wiki artifacts |

## GitHub Approval & Phase Automation

| Workflow | Trigger | Outcome |
|---|---|---|
| `phase-tags.yml` | Issue/PR opened, edited, reopened, synchronized | Converts Workflow phase body metadata or optional `[FERRY:<PHASE>]` issue tags into `phase:<phase>` labels; missing phase defaults to `phase:intake`; APR marker adds `approval:required` |
| `director-approval.yml` | Director comment or submitted PR review | Verifies repository-owner identity, exact APR ID, and pending label; records decision and emits a `repository_dispatch` event |
| `agent-event-bridge.yml` | `repository_dispatch` for a task or Director decision | Uploads a durable event manifest and forwards to the configured agent runner; otherwise leaves it queued |
| `ferry-daily-audit.yml` | Daily at 08:00 Asia/Ho_Chi_Minh or manual dispatch | Creates/reuses a repository-wide Ferry audit issue and dispatches a task event |
| `thienlabs-outer-loop.yml` | Daily at 13:00 Asia/Ho_Chi_Minh or manual dispatch | Runs isolated handoff, retry, approval-resume, and context-isolation simulation; opens a deduplicated regression issue on failure |

**Comment commands:** `/approve APR-<TASK-ID>`, `APPROVED: APR-<TASK-ID>`, `/reject APR-<TASK-ID>`, `REJECTED: APR-<TASK-ID>`. Plain `approved` is deliberately insufficient. PR titles remain Conventional Commit compliant; the phase is shown by labels.

## Canonical Task & Approval Statechart

```mermaid
stateDiagram-v2
    [*] --> dispatched : "thienlabs dispatch"
    dispatched --> completed : "complete (level-1/2)"
    dispatched --> handoff : "complete (handoff, hop+1 < max_hops)"
    dispatched --> paused_for_approval : "complete (level-3 / needs_approval)"
    dispatched --> retried : "retry (< 2)"
    dispatched --> blocked : "complete (blocked)"
    dispatched --> escalated : "hop >= max_hops"

    handoff --> dispatched : "next owner dispatch"
    handoff --> blocked : "retry limit reached"
    handoff --> escalated : "hop >= max_hops"

    retried --> completed
    retried --> handoff
    retried --> paused_for_approval
    retried --> retried : "retry (< 2)"
    retried --> escalated : "retries >= 2"

    paused_for_approval --> approved : "thienlabs approve / Director GitHub signature"
    paused_for_approval --> rejected : "thienlabs reject / Director GitHub signature"

    approved --> dispatched : "resume next phase after approval"
    completed --> [*]
    rejected --> [*]
    blocked --> [*]
    escalated --> [*]
```

## Autonomous Scrum Statechart (The Ferry Project)

```mermaid
stateDiagram-v2
    [*] --> Backlog : "Customer or Audit opens issue"
    Backlog --> SprintReady : "PO grooms + Watchdog DoR pass"
    SprintReady --> Planning : "Watchdog dispatches Planner"
    Planning --> PlanReview : "Planner writes Technical Plan"
    PlanReview --> ReadyToImplement : "Reviewer approves plan (plan_hash pinned)"
    PlanReview --> Planning : "Reviewer requests changes (plan_retries < 2)"
    PlanReview --> Blocked : "plan_retries >= 2"

    ReadyToImplement --> InProgress : "Watchdog WIP < 2 + worktree created + session queued"
    InProgress --> InProgress : "CI pending (wait) or CI failed (re-dispatch Implementer)"
    InProgress --> CodeReview : "Implementer opens/updates PR + CI green"
    CodeReview --> ReadyToTest : "Reviewer approves PR (head_sha pinned)"
    CodeReview --> InProgress : "Reviewer requests changes (review_retries < 2)"
    CodeReview --> Blocked : "review_retries >= 2"

    ReadyToTest --> ReadyToMerge : "QA PASS on exact head_sha + CI green"
    ReadyToTest --> InProgress : "QA FAIL with repro (qa_retries < 2)"
    ReadyToTest --> Blocked : "qa_retries >= 2 or testability blocker"
    ReadyToTest --> CodeReview : "New PR commit invalidates code_approved SHA"

    ReadyToMerge --> Done : "Watchdog DoD pass + squash merge + cleanup"
    ReadyToMerge --> ReadyToMerge : "CI pending on DOD-5 (wait without rework)"
    ReadyToMerge --> CodeReview : "New PR commit invalidates verified SHA"
    ReadyToMerge --> InProgress : "Merge conflict or non-pending CI failure"

    Planning --> Blocked : "Ambiguous AC or architecture conflict"
    InProgress --> Blocked : "Unresolvable impl blocker"

    Blocked --> Planning : "Team Sync resolved (replan)"
    Blocked --> InProgress : "Team Sync resolved (impl fix)"
    Blocked --> ReadyToTest : "Team Sync resolved (QA unblocked)"
    Blocked --> Blocked : "Team Sync exchange 1/2 (sync_response)"
    Blocked --> Backlog : "Team Sync exhausted (2 exchanges) or sync_unresolved -> Defer"
    Done --> [*]
```
