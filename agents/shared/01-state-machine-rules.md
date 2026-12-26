---
doc_id: STD-FERRY-001
project_id: ferry
department: orchestration
doc_type: team-standard
owner: chief-of-staff
status: active
version: "1.0"
access_classification: internal
created_at: "2026-12-21"
updated_at: "2026-12-21"
---

# State Machine & Orchestration Rules

## Canonical 10+1 Statuses

- **Non-WIP Statuses:** `Backlog`, `Sprint Ready`, `Planning`, `Plan Review`, `Ready to Implement`, `Ready to Merge`, `Done`, `Blocked`.
- **WIP-Counted Statuses (Max 2 Active Stories):** `In Progress`, `Code Review`, `Ready to Test`.

## SHA-Pinning & Invalidation

- **Plan Mutation:** Editing the `Technical Plan` section changes `plan_hash` (`sha256:<16hex>`). Any prior `plan_approved` checkpoint is immediately invalidated and requires a fresh `Plan Review`.
- **PR Commit Mutation:** Any new commit on a PR (`pull_request.synchronize`) changes `head_sha`. Prior `code_approved` and `qa_passed` checkpoints are immediately invalidated. If the story was in `Ready to Test` or `Ready to Merge`, Watchdog reverts Status to `Code Review` and dispatches `dev-reviewer`.

## Retry Caps & Bounded Team Sync

- **Phase Retry Cap:** Maximum 2 rejections in `Plan Review` (`plan_retries`), `Code Review` (`review_retries`), or `Ready to Test` (`qa_retries`). On the 2nd rejection, Watchdog routes the issue to `Blocked` and adds the `team-sync` label.
- **Team Sync Cap:** Maximum 2 structured exchanges on the GitHub Issue between the blocking role and `sync_target_role`.
  - If resolved (`sync_resolved`), Watchdog moves the issue to `resume_status` and removes `team-sync`.
  - If unresolved after 2 exchanges: internal technical/scope deadlocks are deferred to `Backlog` with `sprint-carryover`; hard external dependencies stay `Blocked` with `needs-customer`.

## Lease TTLs & Singleton Docker Mutex

- `po`, `watchdog`: 15 minutes
- `dev-planner`, `dev-reviewer`: 20 minutes
- `dev-implementer`: 45 minutes
- `qa-engineer`: 35 minutes
- `qa-docker` singleton mutex (`runtime/locks/qa-docker.lock.json`): 25 minutes TTL, protecting shared `127.0.0.1:2299` (`ferry-test-sftp`) and `known_hosts.json`.

## Model Tier & Context Budget Policy (Helium to Neon)

- **Unified Local Controller (`ferry-scrum-queue-drainer`):** Deterministic Node.js sidecar running every 60 seconds (`CRON_TZ=Asia/Ho_Chi_Minh */1 * * * *`) under the local Windows user (0 LLM tokens). Executes `ListConversations` liveness snapshot, `watchdog reconcile --liveness-file`, crash-safe `inflight/` queue draining, idle/done conversation sweeping, and Sunday 23:30+ weekly `watchdog retro`.
- **Watchdog Orchestration:** 0 LLM tokens for reconcile, DoR/DoD, WIP, CI gates, and squash merges; `gemini-helium-medium` once per week for Sunday Retro & Summary.
- **PO (`ferry-po`):** `gemini-helium-medium` (`24,000` char context cap).
- **QA Engineer (`ferry-qa-engineer`):** `gemini-helium-medium` (`32,000` char context cap).
- **Dev Implementer (`ferry-dev-implementer`):** `gemini-helium-high` (`48,000` char context cap; escalates to `gemini-4-neon-medium` on `retry_count >= 1`).
- **Dev Planner (`ferry-dev-planner`):** `gemini-pro-orchestrator` in strict Plan Mode (`48,000` char context cap).
- **Dev Code Reviewer (`ferry-dev-reviewer`):** `gemini-4-neon-high` (`48,000` char context cap).

## Session Memory & Cleanup Policy

- **Done-Story Archive:** When `executeReadyToMerge` completes a story, Watchdog writes `runtime/done-issues/issue-<N>.json`. On the next 5-minute tick, `drain-dispatch-queue.mjs` immediately archives all `RUN_STATE_IDLE` `ferry-scrum` sessions tagged `issue-<N>`.
- **Idle Session Archive:** Unarchived `RUN_STATE_IDLE` `ferry-scrum` sessions older than `THIENLABS_ARCHIVE_IDLE_HOURS` (default `2` hours) are automatically archived.
- **Archived Pruning:** Archived `RUN_STATE_IDLE` `ferry-scrum` sessions older than `THIENLABS_DELETE_ARCHIVED_DAYS` (default `7` days) are permanently deleted (`DeleteConversation`). Active (`RUN_STATE_RUNNING`) sessions are never touched.

## Self-Healing Gate Diagnostics & Learning Loop

- **Per-Phase Metrics & Story Delivery Table:** Every valid `thienlabs-checkpoint:v1` transition records a `PhaseMetricRecord` in `runtime/phase-metrics.jsonl` (`rework_round`, `duration_sec`, `tool_calls`, `est_tokens`, `model`, `conversation_id`, and `lesson` on rework or `blocked`). When Watchdog squash-merges a PR in `Ready to Merge`, it posts a `### Story Delivery & Phase Metrics` Markdown table on the GitHub Issue summarizing every phase's rework, duration, tool calls, and estimated tokens, plus captured lessons and gate holds.
- **Clear Gate Hold Explanations:** Whenever `Ready to Merge` fails a `DOD-1..7` check, Watchdog records the failure in `runtime/gate-failures.jsonl`, posts a deduplicated diagnostic comment on the GitHub Issue explaining the exact failing check codes and fix hints, and auto-dispatches the responsible role (`qa-engineer` for `DOD-4`/`DOD-7`, `dev-reviewer` for `DOD-2`/`DOD-3`, `dev-implementer` for `DOD-1`/`DOD-5`/`DOD-6`).
- **Stuck-Phase & Zombie Reconcile Recovery:** On every 60-second reconcile tick (triggered by `drain-dispatch-queue.mjs`), `watchdog reconcile` converges every Project #3 status (`Backlog`, `Sprint Ready`, `Planning`, `Plan Review`, `Ready to Implement`, `In Progress`, `Code Review`, `Ready to Test`, `Ready to Merge`, `Blocked`): advancing completed checkpoints, self-healing malformed checkpoint YAML, checking `ListConversations` liveness (`RUN_STATE_IDLE` after 60s grace) to reclaim dead sessions early, enforcing CI-aware transitions (`pr_ready` and `DOD-5` wait when CI is pending), and re-dispatching lease-free zombie stories with guaranteed worktree setup.
- **Autonomous PO Replenishment (Max 5 Pipeline Buffer, WIP 2) & Intake:** When a new `ThienNg65/ferry` issue is opened (`issues.opened`), Watchdog adds it to Project #3 (`Backlog` + active `Iteration`). Whenever `reconcileProject` sees fewer than 5 in-flight stories (`Sprint Ready` through `Ready to Merge`, plus `Blocked` excluding `needs-customer`, plus active `po` leases), it picks the highest-priority open `ThienNg65/ferry` issues (`sprint-carryover` first, then newest `bug`, then newest enhancement/other, skipping `needs-customer` and `Done`), attaches them to Project #3 (`Backlog` + active `Iteration`), and dispatches `po`. Execution WIP remains capped at 2 stories in `In Progress` / `Code Review` / `Ready to Test`. When `po_groomed` passes `DOR-1..5`, Watchdog promotes `Backlog -> Sprint Ready -> Planning` and dispatches `dev-planner`; if `DOR-1..5` fails, it posts a diagnostic `Watchdog Gate Hold` and re-dispatches `po`.
- **Weekly Retro Learning Loop:** `watchdog retro` aggregates both `runtime/phase-metrics.jsonl` (tokens, tool calls, duration, rework counts, and lessons) and `runtime/gate-failures.jsonl` into the weekly `<SPRINT>-retro.md` so recurring rework and gate failures become permanent updates to `agents/roles/*.md` checklists.
