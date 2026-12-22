---
doc_id: SPEC-FERRY-SCRUM-001
project_id: ferry
department: orchestration
doc_type: architecture-spec
owner: chief-of-staff
status: proposed
version: "1.0"
access_classification: internal
sources:
  - src/contracts.ts
  - src/dispatch.ts
  - src/ledger.ts
  - src/parser.ts
  - src/validate.ts
  - src/context.ts
  - .github/workflows/agent-event-bridge.yml
  - .github/workflows/director-approval.yml
  - .github/workflows/phase-tags.yml
supersedes: null
created_at: "2026-12-21"
updated_at: "2026-12-21"
---

# Architecture & Requirements Specification: Autonomous Scrum Team for The Ferry Project

## 1. System Overview & Design Principles

This specification defines a local-first, event-driven, fully autonomous Scrum Team operating on Antigravity for **The Ferry Project** (targeting `ThienNg65/ferry` exclusively in Phases 1-4, running 100% locally on the Windows workstation), built by upgrading the existing `ThienNg65/ThienLabs` runtime and GitHub Actions automation. `ferry-website` and `ferry-release` event bridges are explicitly deferred until after the `ferry` pilot is proven.

### 1.1 Core Design Principles

1. **Full Sprint Autonomy (Customer-Only Human Model):**
   - The Scrum Team executes end-to-end across backlog grooming, planning, plan review, implementation, code review, live Docker QA verification, and squash merge to `main` without human approval gates during normal sprint execution.
   - The repository owner (`ThienNg65`) operates strictly as the **End User / Customer**, testing shipped builds and filing bug reports or feature requests as GitHub Issues.
   - The legacy `director-approval` (`APR-*`) flow is deprecated from the automated sprint lifecycle. Unresolved technical or requirements conflicts are resolved internally via the bounded **Team Sync** protocol or cleanly deferred to the next sprint. Escalation to `needs-customer` is restricted solely to hard external dependencies (missing third-party credentials/secrets, billing/store account actions, or major strategic product pivots).
2. **Quality Strictly Overrides Quantity:**
   - The Product Owner targets ~10 prioritized stories per 1-week sprint (`YY.MM.[A|B|C|D]`).
   - Incomplete, unreviewed, or QA-failing stories are never force-merged to meet velocity targets. Stories that miss the sprint boundary carry over cleanly to the next sprint with full ledger state preserved.
   - If all stories in the active sprint reach `Done` early with at least 24 hours remaining in the sprint window, the PO pulls additional Definition-of-Ready (DoR) stories into the active sprint.
3. **GitHub Issue + Project v2 as Single Source of Truth:**
   - **The Ferry Project** (GitHub Projects v2) holds sprint membership (`Iteration`) and canonical workflow stage (`Status`).
   - Each story's GitHub Issue is the single live work ledger: its body maintains structured sections (`Story & Context`, `Acceptance Criteria`, `Technical Plan`, `QA Test Cases`), and every agent session appends a structured, machine-parseable checkpoint comment.
   - Local `ThienLabs/runtime/` stores only operational locks, leases, idempotency keys, and an append-only execution ledger (`runtime/ledger.jsonl`) for deterministic recovery and metrics.
4. **Fresh-Session Isolation & Context Discipline:**
   - Every role invocation runs in a fresh, isolated Antigravity session. No chat history is carried across roles or retries.
   - Each session receives only: (a) immutable shared team standards (`agents/shared/`), (b) its role contract (`agents/roles/<role>.md`), (c) project context (`projects/ferry/project-context.md`), and (d) the target Issue body, structured comment history, and PR diff/metadata.
5. **Deterministic Gatekeeping (Code Over Prompts):**
   - State transitions, SHA-pinning, WIP limits, retry caps, lock/lease acquisition, DoR checks, and DoD checks are enforced deterministically by the **Watchdog** (`ThienLabs` TypeScript CLI/runtime), never left to LLM self-reporting.

---

## 2. Audit Summary & Migration Plan

### 2.1 Repository Audit Findings & Technical Constraints

Auditing `ThienNg65/ThienLabs` and `ThienNg65/ferry` surfaced six concrete technical gaps and platform constraints that this specification directly resolves:

1. **Local Path Drift (`C:\toys\ferry-dev` vs `C:\projects`):**
   - `organization/project-registry.md`, `projects/ferry/project-context.md`, `projects/ferry/*/lead.md`, and `src/validate.ts` (line 81 hardcoded `c:/toys/ferry-dev/ferry`) still reference `C:\toys\ferry-dev\*`, whereas the active Windows workstation uses `C:\projects\ThienLabs`, `C:\projects\ferry`, and `C:\projects\ferry-website`.
   - **Mitigation:** Update registry and project context paths to `C:\projects\*`, support a `THIENLABS_WORKSPACE_ROOT` environment override in `src/parser.ts`, and remove the hardcoded `c:/toys/ferry-dev/ferry` string from `src/validate.ts`.
2. **GitHub Projects v2 Trigger & Token Constraints (Personal Account):**
   - `ThienNg65` is a personal user account, not a GitHub Organization. GitHub Actions does **not** support `on: projects_v2_item` webhooks for personal user-owned Projects v2, and the default `GITHUB_TOKEN` lacks `project` GraphQL scopes.
   - Local `gh auth status` currently has scopes `gist, read:org, repo, workflow` (missing `project` / `read:project`).
   - **Mitigation:**
     - Keep **The Ferry Project** **private** (public visibility is neither required nor desired; Projects v2 GraphQL requires token scopes regardless of visibility).
     - Run `gh auth refresh -s project` on the local Windows machine to add full read/write `project` scope to the local `gh` CLI token, and store a PAT with `repo`, `project`, and `workflow` scopes as `THIENLABS_GH_PROJECT_TOKEN` for Watchdog and cross-repo dispatches.
     - All agent-driven transitions perform an atomic dual-action: mutate Project v2 `Status` via GraphQL AND emit a `repository_dispatch` event.
     - Human/PO manual board moves (e.g., dragging an issue on The Ferry Project board) are detected by the Watchdog's 5-minute safety-net cron reconciling Project v2 GraphQL state against the local ledger.
3. **`repository_dispatch` Payload Limits & Cross-Repo Auth:**
   - GitHub enforces a maximum of **10 top-level properties** in `client_payload` and a 65 KB total payload limit; `event_type` max length is 100 characters.
   - A workflow's default `GITHUB_TOKEN` in `ferry` cannot trigger `repository_dispatch` on `ThienLabs`.
   - **Mitigation:** Keep `client_payload` strictly flat with <= 10 fields (IDs, repo slug, issue/PR number, HEAD SHA, event type, idempotency key). Never inline issue bodies or diffs in dispatch payloads. Store `THIENLABS_DISPATCH_TOKEN` in `ThienNg65/ferry` Actions secrets to dispatch directly to `ThienLabs`, where the local Windows self-hosted runner executes everything locally on this workstation (no cloud execution runners; `ferry-website` and `ferry-release` bridges remain out of scope for Phases 1-4).
4. **Node.js Runtime Version Mismatch:**
   - `ThienLabs` CI (`thienlabs-health.yml`, `thienlabs-outer-loop.yml`) runs Node `22`, while `ferry` (`package.json` `engines.node: ">=24.15.0"`, `ci.yml`) requires Node `24.22.3`.
   - **Mitigation:** Standardize the local Windows self-hosted runner and `ThienLabs` CI workflows on Node `24.22.3` (fully compatible with `ThienLabs`'s zero-native-addon TypeScript codebase).
5. **Docker Integration Test Shared-State Constraint (`ferry`):**
   - `ferry/vitest.config.ts` enforces `fileParallelism: false` because all 9 SSH/SFTP integration test files share `known_hosts.json` and connect to a single disposable container (`ferry-test-sftp`) bound to `127.0.0.1:2299`.
   - **Mitigation:** Even though global WIP allows 2 stories concurrently in Implement/QA, Watchdog enforces a singleton **`qa-docker` execution mutex** so only one QA session drives `127.0.0.1:2299` at a time.
6. **`ferry` Branch Protection & `ThienLabs` CI Guardrails:**
   - `ThienNg65/ferry` `main` currently reports `protected: false`. Autonomous squash-merging via `gh pr merge --squash --delete-branch` will not be blocked by missing human reviewer rules, but Watchdog MUST programmatically verify all required CI checks (`checks`, `remote-shell-integration`, `conventional-title`, plus path-triggered `verify` / `verify-macos-external-links` when present) before merging.
   - `ThienLabs/src/validate.ts` enforces a strict acyclic DAG (`SRC_LAYERS`: `contracts.ts` < `parser.ts, ledger.ts` < `context.ts, validate.ts` < `dispatch.ts` < `cli.ts`), bans `any`/`@ts-ignore`/workaround comments, and `thienlabs-health.yml` requires a `stateDiagram-v2` diff in `docs/`, `organization/`, or `projects/` whenever `src/dispatch.ts` or `src/ledger.ts` changes. All Phase 1-3 upgrades must preserve these invariants.

### 2.2 File, Workflow & Label Migration Table

#### A. `ThienNg65/ThienLabs` Assets

| Path / Asset | Action | Upgrade / Deprecation Details |
|---|---|---|
| `src/contracts.ts` | **Upgrade** | Add Scrum roles (`po`, `watchdog`, `dev-planner`, `dev-implementer`, `dev-reviewer`, `qa-engineer`), canonical 10+1 statuses, `CheckpointComment`, `IssueLedgerSections`, `LeaseRecord`, `RetryCounters`, and `TeamSyncRecord` schemas. Keep legacy types marked deprecated until Phase 4 cleanup. |
| `src/parser.ts` | **Upgrade** | Add deterministic parsers for Issue Body sections (`<!-- section:story -->` etc.), machine-parseable checkpoint comments (`<!-- thienlabs-checkpoint:v1 ... -->`), and workspace root env overrides. |
| `src/ledger.ts` | **Upgrade** | Extend `LedgerStatus` and `ALLOWED_LEDGER_TRANSITIONS` for Scrum states, add per-issue lease/lock helpers (`runtime/locks/issue-<N>.lock.json`), WIP counter, idempotency cache (`runtime/processed-events.jsonl`), and `qa-docker` mutex. |
| `src/context.ts` | **Upgrade** | Extend agent discovery beyond `projects/<id>/<dept>/*.md` to load `agents/shared/*.md` + `agents/roles/<role>.md` cleanly, enforcing classification ceilings and token budgets. |
| `src/validate.ts` | **Upgrade** | Validate `agents/shared/` and `agents/roles/` frontmatter, add CLI validation for Issue Body DoR/DoD and Checkpoint Comments, remove hardcoded `c:/toys/ferry-dev/ferry`, and extend `SRC_LAYERS` for any new modules (e.g., `watchdog.ts` at layer 3 alongside `dispatch.ts`). |
| `src/dispatch.ts` | **Upgrade** | Replace Level 3 `paused_for_approval` auto-pause for Scrum tasks with Watchdog-driven transition routing, SHA-pinned verification checks, and fresh-session prompt assembly for the 6 Scrum roles. |
| `src/cli.ts` | **Upgrade** | Add `watchdog` subcommands (`watchdog handle-event`, `watchdog reconcile`, `watchdog sprint-open`, `watchdog sprint-close`, `watchdog retro`, `watchdog status`) while keeping `validate`, `build-context`, `simulate`. Deprecate `approve`. |
| `.github/workflows/agent-event-bridge.yml` | **Upgrade** | Route `ferry-scrum-event` `repository_dispatch` events directly to the local Windows self-hosted runner (`runs-on: [self-hosted, windows, ferry-scrum]`) instead of HTTP POSTing to an unconfigured external URL. Keep 30-day event manifest artifact upload. |
| `.github/workflows/director-approval.yml` | **Deprecate** | Disable triggers (remove `issue_comment` / `pull_request_review`) in Phase 2 and delete in Phase 4 once pilot sprint succeeds. |
| `.github/workflows/phase-tags.yml` | **Deprecate** | Replace with Project v2 `Status` as canonical state. Disable in Phase 2 to prevent auto-recreating legacy `phase:*` and `approval:*` labels. |
| `.github/workflows/thienlabs-health.yml` | **Keep & Upgrade** | Bump Node to `24.22.3`; keep `typecheck`, `test`, `validate`, `simulate`, `stateDiagram-v2` gate, and public health checks. |
| `.github/workflows/thienlabs-outer-loop.yml` | **Keep & Upgrade** | Bump Node to `24.22.3`; add Scrum state-machine and Team Sync simulation scenarios to `cli.ts simulate`. |
| `.github/workflows/ferry-daily-audit.yml` | **Upgrade** | Route validated audit findings into `ThienNg65/ferry` `Backlog` issues (for PO triage) instead of applying `phase:qa` + `automation:queued`. |
| `organization/governance/approval-policy.md`, `director-policy.md` | **Upgrade** | Document full Scrum Team autonomy for Ferry sprint execution; scope Director/Customer escalation strictly to `needs-customer` external dependencies. |
| `organization/project-registry.md`, `projects/ferry/project-context.md` | **Upgrade** | Update local repo paths to `C:\projects\*`; add GitHub Project v2 ID/number and Sprint naming metadata. |
| `projects/ferry/decisions/APR-*.md` | **Keep (Archive)** | Retain historical decision records read-only; no new `APR-*` files emitted for sprint stories. |
| `.agent/handoff/handoff.md` | **Keep** | Keep for ad-hoc manual human sessions; automated Scrum runs use GitHub Issue checkpoints instead. |

#### B. `ThienNg65/ferry` Assets

| Path / Asset | Action | Upgrade / Deprecation Details |
|---|---|---|
| `.github/workflows/ci.yml` | **Keep** | Mandatory automated PR gate (`checks`, `remote-shell-integration`, path-gated `verify` and `verify-macos-external-links`). Never bypass. |
| `.github/workflows/pr-title.yml` | **Keep** | Enforces Conventional Commit PR titles required by `release-please`. |
| `.github/workflows/release.yml` | **Keep** | Automated Release Please PR accumulation and release publishing on `main`. |
| `.github/workflows/agent-event-bridge.yml` | **Upgrade** | Thin event emitter listening to `issues` (`opened`, `edited`, `labeled`), `issue_comment` (`created`), `pull_request` (`opened`, `synchronize`, `closed`), `pull_request_review` (`submitted`), and `check_suite` (`completed`). Filters noise and dispatches a compact `ferry-scrum-event` to `ThienNg65/ThienLabs` using `THIENLABS_DISPATCH_TOKEN`. |
| `.github/workflows/director-approval.yml` | **Deprecate** | Delete in Phase 2 (triggers conflict with autonomous PR reviews and comments). |
| `.github/workflows/phase-tags.yml` | **Deprecate** | Delete in Phase 2 (otherwise it fails on issues lacking old `workflow_phase` metadata and recreates `phase:*` labels). |

#### C. Repository Label Migration Plan (`ThienNg65/ferry` & `ThienNg65/ThienLabs`)

Workflow status lives on **The Ferry Project** `Status` field, NOT in `phase:*` labels. Labels are reserved strictly for **classification, type, CI triggers, and exception flags**.

| Legacy Label | Disposition | Replacement / Notes |
|---|---|---|
| `phase:intake`, `phase:discovery`, `phase:implementation`, `phase:qa`, `phase:director-approval`, `phase:release` | **Deprecate & Delete** | Replaced by Project v2 `Status` field (`Backlog` through `Done`). |
| `approval:required`, `approval:approved`, `approval:rejected` | **Deprecate & Delete** | Replaced by autonomous `Plan Review` / `Code Review` / `Ready to Test` gates and SHA-pinned checkpoint comments. |
| `automation:queued`, `automation:dispatched` | **Deprecate & Delete** | Replaced by local Watchdog lock/lease state and Issue checkpoint comments. |
| `in-progress` | **Deprecate & Delete** | Replaced by Project v2 `Status = In Progress`. |
| `needs-human` | **Rename / Migrate** | Replace with `needs-customer` (color `#B60205`: hard external dependency requiring repository owner as customer/account holder). |
| `bug`, `enhancement`, `documentation`, `epic`, `product-roadmap`, `autorelease:*`, `ci:full`, `ci:macos` | **Keep** | Standard issue typing, Release Please, and `ci.yml` path-override labels. |
| *(New)* `team-sync` | **Add** | Color `#FBCA04`. Applied by Watchdog when an issue enters `Blocked` and requires structured Team Sync resolution. |
| *(New)* `sprint-carryover` | **Add** | Color `#5319E7`. Applied by Watchdog when an incomplete story carries over to the next sprint so PO prioritizes it first. |
| *(New)* `scrum-retro` | **Add** | Color `#0E8A16` (on `ThienLabs` only). Applied to automated weekly retrospective PRs. |

**Zero-Drift Migration Sequence (Phase 2):**
1. Disable `phase-tags.yml` and `director-approval.yml` on both repos first so deleted labels are never recreated.
2. Migrate any open issue with `needs-human` to `needs-customer`.
3. Strip legacy `phase:*`, `approval:*`, `automation:*`, and `in-progress` labels from open issues and delete the label definitions from both repositories.

---

## 3. Event-Driven Architecture & Local Execution Topology

### 3.1 Local Trigger Transport Evaluation

| Criterion | Option 1: GitHub Self-Hosted Runner on Windows (Recommended) | Option 2: Local Webhook Daemon + Tunnel (Cloudflare/Tailscale/ngrok) |
|---|---|---|
| **Inbound Network Exposure** | None. Outbound HTTPS long-polling only (zero open ports, zero public URL). | Requires exposing a public HTTPS endpoint and maintaining tunnel uptime. |
| **Authentication & Security** | Native GitHub runner registration + short-lived job tokens; no custom HMAC webhook server to harden. | Must implement webhook HMAC-SHA256 verification, bearer auth, TLS termination, and replay protection. |
| **Offline / Sleep Recovery** | GitHub queues runner jobs for up to 24h while the Windows PC sleeps; Watchdog 5-min cron reconciles any older missed events on wake. | Webhooks fail with HTTP 502/504 while PC is asleep; GitHub does not auto-retry failed webhooks. |
| **Concurrency & Idempotency** | Native Actions `concurrency:` groups serialize per-issue or per-dispatch events before hitting disk. | Must build custom in-process queue, HTTP backpressure, and crash-safe persistence. |
| **Observability** | Full execution logs, step summaries, and 30-day event artifacts visible in GitHub Actions UI. | Requires custom local log rotation and external monitoring. |

**Decision:** Use **Option 1: GitHub Self-Hosted Runner on the local Windows machine** (installed as a Windows Service under `C:\actions-runner`, labeled `[self-hosted, windows, ferry-scrum]`, registered on `ThienNg65/ThienLabs`), paired with a **Windows Task Scheduler Watchdog Cron** (running every 5 minutes) as the offline/sleep recovery and Projects v2 reconciliation safety net.

### 3.2 End-to-End Event Flow

```mermaid
flowchart TD
    GH["GitHub: ThienNg65/ferry (Issue, PR, Comment, CI)"] -->|"GitHub Actions: agent-event-bridge.yml"| RD["repository_dispatch: ferry-scrum-event on ThienLabs"]
    P2["GitHub Projects v2: The Ferry Project (Status, Iteration)"] -.->|"Polled every 5 min (no personal-acct webhook)"| CRON["Windows Task Scheduler: Watchdog Cron (5 min)"]
    RD -->|"Outbound HTTPS Poll"| SHR["Local Windows Self-Hosted Runner (ThienLabs)"]
    SHR --> WD["Watchdog Orchestrator (thienlabs watchdog handle-event)"]
    CRON --> WD2["Watchdog Reconciler (thienlabs watchdog reconcile)"]
    WD --> IDEM["Idempotency Check + Issue Lease Lock + WIP Gate (Max 2)"]
    WD2 --> IDEM
    IDEM -->|"Authorized & Lease Acquired"| ROLE["Spawn Fresh Antigravity Session (PO / Planner / Implementer / Reviewer / QA)"]
    ROLE -->|"Implementer / QA only"| WT["Isolated Git Worktree: C:/projects/ferry-worktrees/issue-N"]
    ROLE -->|"QA only (Singleton Mutex)"| DOCK["Local Docker: ferry-test-sftp (127.0.0.1:2299)"]
    ROLE -->|"Structured Checkpoint Comment + Issue Body / PR"| GH
    WD -->|"Dual-Write Project v2 Status GraphQL"| P2
    WD -->|"Append State Transition"| LED["Local Ledger: ThienLabs/runtime/ledger.jsonl"]
```

### 3.3 Idempotency, Lock/Lease, WIP & Git Worktree Lifecycle

1. **Event Idempotency (`runtime/processed-events.jsonl`):**
   - Every incoming event computes a deterministic `idempotency_key`:
     - Issue/Comment/Review events: `<repo>#<number>:<event_type>:<entity_id_or_comment_id>`
     - PR/CI events: `<repo>#<pr_number>:<event_type>:<head_sha>:<check_suite_id>`
     - Reconcile synthetic triggers: `<repo>#<number>:reconcile:<status>:<issue_updated_at>:<head_sha>`
   - Watchdog acquires `runtime/ledger.jsonl.lock` (existing `withLedgerLock` primitive in `src/ledger.ts`), checks `processed-events.jsonl` (7-day rolling retention), and drops duplicates with exit code `0`.
2. **Issue-Level Lock & Lease (`runtime/locks/issue-<N>.lock.json`):**
   - Before invoking any role session on Issue `#N`, Watchdog atomically creates `runtime/locks/issue-<N>.lock.json` using `fs.openSync(..., 'wx')`:
     ```json
     {
       "issue_number": 42,
       "role": "dev-implementer",
       "run_id": "20261221-150405-a1b2c3",
       "pid": 18432,
       "acquired_at": "2026-12-21T15:04:05.000Z",
       "lease_expires_at": "2026-12-21T15:49:05.000Z",
       "head_sha": "abc1234"
     }
     ```
   - **Lease TTLs by role:**
     - `po`, `watchdog`: `15 minutes`
     - `dev-planner`, `dev-reviewer`: `20 minutes`
     - `dev-implementer`: `45 minutes`
     - `qa-engineer`: `35 minutes`
   - **Stale Lease Recovery:** On every 5-minute cron run, Watchdog checks all lock files. If `now > lease_expires_at` OR the recorded `pid` is no longer alive on Windows (`tasklist /FI "PID eq <pid>"`), Watchdog reclaims the lock, posts a `timeout_recovered` checkpoint comment on the issue, increments the session crash counter (max 1 auto-resume before escalating to `Blocked`), and re-dispatches the phase.
3. **Hard Local WIP Limit (Default: Max 2 Active Execution Stories):**
   - **WIP-Counted Statuses:** `In Progress`, `Code Review`, `Ready to Test`.
   - **Non-WIP Statuses:** `Backlog`, `Sprint Ready`, `Planning`, `Plan Review`, `Ready to Implement`, `Ready to Merge`, `Done`, `Blocked`.
   - Before transitioning any story from `Ready to Implement` -> `In Progress`, Watchdog counts all active-sprint stories currently in WIP-counted statuses. If `active_wip >= 2`, the story remains queued in `Ready to Implement` until a slot opens (when another story reaches `Ready to Merge`, `Done`, or `Blocked`).
   - **Singleton `qa-docker` Mutex (`runtime/locks/qa-docker.lock.json`):** Because `ferry-test-sftp` binds `127.0.0.1:2299` and `vitest.config.ts` shares `known_hosts.json`, QA Engineer must acquire `qa-docker.lock.json` (TTL: 25 min) before running Docker tests. If held by the other WIP story, Watchdog requeues the second QA run on the next 5-minute tick.
4. **Isolated Git Worktree Lifecycle (`C:\projects\ferry-worktrees\`):**
   - **Creation (on `Ready to Implement` -> `In Progress`):**
     - `git -C C:\projects\ferry fetch origin main`
     - Branch naming: `scrum/issue-<N>-<slug>` (e.g., `scrum/issue-142-sftp-symlink-guard`)
     - `git -C C:\projects\ferry worktree add -B scrum/issue-<N>-<slug> C:\projects\ferry-worktrees\issue-<N> origin/main`
     - Dependency hydration: `npm ci --registry=https://registry.npmjs.org` (or junction/copy from warm npm cache) inside the worktree.
   - **Reuse during Review/QA Fix Loops:**
     - If `Code Review` or `Ready to Test` returns fixes to `In Progress`, Implementer reuses `C:\projects\ferry-worktrees\issue-<N>`, rebases onto `origin/main` if behind, commits fixes, and force-pushes with lease (`git push --force-with-lease`).
     - QA Engineer runs live tests inside a clean detached/checked-out worktree `C:\projects\ferry-worktrees\qa-issue-<N>` at the exact PR `HEAD` SHA so QA never mutates Implementer's working tree.
   - **Teardown (on `Ready to Merge` -> `Done` or Sprint Deferral):**
     - Watchdog executes `git -C C:\projects\ferry worktree remove --force C:\projects\ferry-worktrees\issue-<N>` (and `qa-issue-<N>` if present), `git -C C:\projects\ferry worktree prune`, and deletes the remote/local branch (`gh pr merge --squash --delete-branch`).
   - **Orphan Sweeper:** Watchdog daily cleanup removes any worktree directory whose corresponding GitHub Issue is `closed` or not in the active sprint.

### 3.4 Fresh-Session Launcher Contract (`SessionLauncher`)

Because a Windows Self-Hosted Runner service does not inherit ephemeral `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` variables from the Antigravity desktop session, Watchdog uses a pluggable `SessionLauncher` interface with two local transports:

1. **`antigravity-queue` (Primary for Full Antigravity Sessions):**
   - Watchdog writes an atomic dispatch envelope (`runtime/dispatch-queue/<run_id>.json`) containing `role`, `issue_number`, `title`, `model`, `tags`, and the assembled `system_instruction` + `prompt`.
   - A lightweight Antigravity Scheduled Automation (running inside Antigravity with live `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN`) drains `runtime/dispatch-queue/`, spawns a fresh isolated conversation via `POST /product.v1.ConversationService/CreateConversation`, records `conversation_id` into the issue's lease file (`runtime/locks/issue-<N>.lock.json`), and polls `GetConversation` (`runState`) for stall detection.
2. **`cli-exec` (Headless Fallback / Direct Mode):**
   - Spawns a local CLI executor (e.g., `gemini` CLI or configured `THIENLABS_AGENT_CMD`) directly from the runner process with bounded timeout and captured stdout/stderr logs under `runtime/logs/<run_id>.log`.

---

## 4. Canonical State Machine & Transition Matrix

### 4.1 State Machine Diagram

```mermaid
stateDiagram-v2
    [*] --> Backlog : "Customer or Audit opens issue"
    Backlog --> SprintReady : "PO grooms + Watchdog DoR pass"
    SprintReady --> Planning : "Watchdog dispatches Planner"
    Planning --> PlanReview : "Planner writes Technical Plan"
    PlanReview --> ReadyToImplement : "Reviewer approves plan (plan_hash pinned)"
    PlanReview --> Planning : "Reviewer requests changes (plan_retries < 2)"
    PlanReview --> Blocked : "plan_retries >= 2"

    ReadyToImplement --> InProgress : "Watchdog WIP < 2 + worktree created"
    InProgress --> CodeReview : "Implementer opens/updates PR + CI green"
    CodeReview --> ReadyToTest : "Reviewer approves PR (head_sha pinned)"
    CodeReview --> InProgress : "Reviewer requests changes (review_retries < 2)"
    CodeReview --> Blocked : "review_retries >= 2"

    ReadyToTest --> ReadyToMerge : "QA PASS on exact head_sha + CI green"
    ReadyToTest --> InProgress : "QA FAIL with repro (qa_retries < 2)"
    ReadyToTest --> Blocked : "qa_retries >= 2 or testability blocker"

    ReadyToMerge --> Done : "Watchdog DoD pass + squash merge + cleanup"
    ReadyToMerge --> InProgress : "Merge conflict or new commit invalidates SHA"

    Planning --> Blocked : "Ambiguous AC or architecture conflict"
    InProgress --> Blocked : "Unresolvable impl blocker"

    Blocked --> Planning : "Team Sync resolved (replan)"
    Blocked --> InProgress : "Team Sync resolved (impl fix)"
    Blocked --> ReadyToTest : "Team Sync resolved (QA unblocked)"
    Blocked --> Backlog : "Team Sync exhausted (2 exchanges) -> Defer to next sprint"
    Done --> [*]
```

### 4.2 Authoritative Transition Matrix

| From Status | Trigger Event | Guard Conditions (Watchdog-Enforced) | Actor | Required Outputs | To Status | Retry / Breaker Rule |
|---|---|---|---|---|---|---|
| *(New)* | `issues.opened` | Issue in `ThienNg65/ferry` (or sub-repo) | Customer / Audit / PO | Issue added to The Ferry Project | `Backlog` | N/A |
| `Backlog` | `sprint-open` or `mid-sprint-pull` | Active sprint count < target (~10) or early-finish pull; DoR passes (`thienlabs validate-issue --dor`) | PO + Watchdog | `Story & Context` + `Acceptance Criteria` complete; Project `Iteration` set to active sprint | `Sprint Ready` | If DoR fails, stays `Backlog` with Watchdog comment |
| `Sprint Ready` | `status-changed` / `reconcile` | No active lease on issue; DoR valid | Watchdog -> Dev - Planner | Lease acquired (`20m`); Planner session launched | `Planning` | Session timeout -> 1 auto-retry |
| `Planning` | `checkpoint:plan_submitted` | Issue Body `Technical Plan` section non-empty, lists files, test plan, risks; `plan_hash` computed | Dev - Planner | Updated Issue Body + `plan_submitted` checkpoint | `Plan Review` | Missing sections -> rejected by Watchdog |
| `Planning` | `checkpoint:blocked` | Planner hits ambiguous AC or contradiction | Dev - Planner | `blocked` checkpoint naming target role (`po` or `dev-reviewer`) | `Blocked` | Enters Team Sync |
| `Plan Review` | `checkpoint:plan_approved` | Reviewer `plan_hash` == current Issue Body `Technical Plan` SHA-256 | Dev - Code Reviewer | `plan_approved` checkpoint with pinned `plan_hash` | `Ready to Implement` | Resets no other counters |
| `Plan Review` | `checkpoint:plan_changes_requested` | `plan_retries < 2` | Dev - Code Reviewer | Actionable numbered plan feedback in checkpoint | `Planning` | Increment `plan_retries`. If `== 2`, route to `Blocked` |
| `Ready to Implement` | `status-changed` / `wip-slot-freed` | `active_wip < 2`; `plan_hash` matches latest `plan_approved` | Watchdog -> Dev - Implementer | Git worktree created; lease acquired (`45m`); Implementer launched | `In Progress` | If `active_wip >= 2`, remain queued |
| `In Progress` | `checkpoint:pr_ready` + `check_suite.completed` | PR linked (`Closes #N`), non-draft, Conventional Commit title, `ci.yml` `checks` + `remote-shell-integration` green on `head_sha` | Dev - Implementer | PR opened/updated + `pr_ready` checkpoint with `head_sha` | `Code Review` | CI failure returns directly to Implementer (counts as `impl_ci_retries`, max 2) |
| `Code Review` | `checkpoint:code_approved` | Reviewer `head_sha` == PR `HEAD` SHA; fresh session (not Implementer) | Dev - Code Reviewer | GitHub PR Review (`COMMENT` or `APPROVE`) + `code_approved` checkpoint with `head_sha` | `Ready to Test` | Any new push invalidates `head_sha` -> returns to `Code Review` |
| `Code Review` | `checkpoint:code_changes_requested` | `review_retries < 2` | Dev - Code Reviewer | Line-specific PR review comments + `code_changes_requested` checkpoint | `In Progress` | Increment `review_retries`. If `== 2`, route to `Blocked` |
| `Ready to Test` | `checkpoint:qa_passed` | `qa-docker` mutex acquired/released; QA `head_sha` == PR `HEAD` SHA == `code_approved.head_sha`; all 5 TC categories pass | QA Engineer | Issue Body `QA Test Cases` updated + `qa_passed` checkpoint + test log evidence | `Ready to Merge` | Any new push invalidates QA -> returns to `Code Review` |
| `Ready to Test` | `checkpoint:qa_failed` | `qa_retries < 2` | QA Engineer | Reproducible bug report (steps, expected, actual, logs, failing TC ID) in checkpoint | `In Progress` | Increment `qa_retries`. If `== 2`, route to `Blocked` |
| `Ready to Test` | `checkpoint:blocked` | Missing testability hook, env issue, or ambiguous AC | QA Engineer | `blocked` checkpoint naming target role (`po` or `dev-implementer`) | `Blocked` | Enters Team Sync |
| `Ready to Merge` | `status-changed` / `reconcile` | Watchdog DoD check passes (SHA-pinned `plan_approved`, `code_approved`, `qa_passed`, all required CI checks green, branch mergeable) | Watchdog | Squash merge PR (`gh pr merge --squash --delete-branch`), remove worktrees, close issue, post `merged` checkpoint | `Done` | If merge conflict or SHA drift -> revert to `In Progress` |
| `Blocked` | `team-sync` exchange resolved | `sync_exchanges <= 2`; owning role posts `sync_resolved` checkpoint | PO / Planner / Implementer / Reviewer / QA | Resolution summary + updated AC/Plan/TCs; remove `team-sync` label | Target active status (`Planning` / `InProgress` / `Ready to Test`) | Retry counter for resumed phase resets by 1 (max 1 post-sync retry) |
| `Blocked` | `sync_exchanges > 2` OR external hard dependency | Unresolved after 2 exchanges | Watchdog | Remove from active sprint, add `sprint-carryover` (or `needs-customer` if external dependency), post root-cause deferral note, clean worktree, trigger PO mid-sprint pull | `Backlog` | Hard cap: never loops indefinitely |

### 4.3 Blocked & Team Sync Protocol

When any role hits a circuit breaker (`max_retries = 2`) or emits `status: blocked`, Watchdog moves the story to `Blocked`, adds label `team-sync`, and runs a bounded synchronous discussion on the GitHub Issue:

1. **Exchange 1 (Diagnosis & Proposal):**
   - The blocking role specifies `sync_target_role` (e.g., `po` for AC ambiguity, `dev-implementer` for missing testability hook, `dev-reviewer` for architectural disagreement) and asks up to 3 concrete questions.
   - Watchdog dispatches `sync_target_role` in a fresh session to read the Issue and post a `sync_response` checkpoint (updating AC/Plan if applicable).
2. **Exchange 2 (Confirmation or Resolution):**
   - Watchdog re-dispatches the blocking role (or a third tie-breaker role if Planner vs Reviewer disagree: `po` for scope/AC, `dev-planner` for architecture revision).
   - Outcome must be either `sync_resolved` (specifying `resume_status`) or `sync_unresolved`.
3. **Hard Cap (Max 2 Exchanges):**
   - If not resolved after 2 exchanges, Watchdog terminates Team Sync:
     - **Internal technical/scope deadlock:** Remove from active sprint Iteration, apply `sprint-carryover`, move Status to `Backlog`, post structured root-cause summary, clean up local worktree, and notify PO to pull a replacement DoR-ready story.
     - **Hard external dependency (credentials, billing/store account, strategic pivot):** Keep `Blocked`, apply `needs-customer`, post a concise 5-line Customer Action Request on the Issue, and free the WIP slot so the rest of the sprint continues unblocked.

---

## 5. Role Contracts & Responsibilities

Every role runs in a fresh Antigravity session with least-privilege permissions enforced by `src/context.ts` and Watchdog.

### 5.1 PO (`ferry-po`)
- **Inputs:** `ThienNg65/ferry` open backlog issues, `projects/ferry/project-vision.md`, `goals-and-metrics.md`, `ferry-website/PRODUCT.md`, active sprint capacity, carryover list.
- **Actions:**
  - Scans existing backlog issues and customer bug reports; creates new roadmap stories when backlog lacks DoR-ready items.
  - Prioritizes ~10 stories for the 1-week sprint (`sprint-carryover` and high-severity `bug` issues first).
  - Writes/refines `Story & Context` and binary, testable `Acceptance Criteria` (plus explicit `Out of Scope`) in the Issue Body.
  - Assigns stories to the active Sprint `Iteration` (`YY.MM.[A|B|C|D]`).
  - Pulls additional DoR-ready stories if the active sprint empties with >= 24h remaining.
  - Participates in `Blocked / Team Sync` to resolve ambiguous AC or scope tradeoffs.
- **Outputs:** Updated Issue Bodies meeting DoR; `po_groomed` or `sync_response` checkpoint comments.
- **Prohibitions:** Never edits source code, never approves technical plans or PRs, never pushes commits, never force-moves incomplete stories to `Done`.

### 5.2 Watchdog (`ferry-watchdog`, replaces Scrum Master)
- **Inputs:** GitHub `ferry-scrum-event` payloads, The Ferry Project GraphQL state, Issue checkpoint comments, PR CI check statuses, local `runtime/ledger.jsonl` and `runtime/locks/`.
- **Actions:**
  - Deterministic TypeScript runtime (non-LLM for state transitions, locks, DoR/DoD validation, merge execution; invokes LLM only for Weekly Retro synthesis and Customer Release Summary drafting).
  - Validates DoR before `Sprint Ready` -> `Planning` and full DoD + SHA-pinning before `Ready to Merge` -> `Done`.
  - Enforces WIP limit (max 2), issue leases, `qa-docker` singleton mutex, retry caps (`max_retries = 2`), and Team Sync exchange caps (max 2).
  - Executes squash merge (`gh pr merge --squash --delete-branch`), removes local git worktrees, and closes resolved issues.
  - Runs on 5-minute cron to recover from Windows sleep/restart, detect expired leases, and reconcile Project v2 state.
  - Drives Sprint Open, Carry-Over, Sprint Close, Automated Weekly Retro PR to `ThienLabs`, and End-User Sprint Release Summary.
- **Outputs:** Project v2 status mutations, role dispatches, `watchdog_*` audit comments, squash merges, retro PRs, sprint summaries.
- **Prohibitions:** Never writes application feature code, never waives failed CI/QA/DoD checks, never merges without SHA-matched approvals.

### 5.3 Dev - Planner (`ferry-dev-planner`)
- **Inputs:** Issue Body (`Story & Context`, `Acceptance Criteria`), `ferry/CLAUDE.md`, `ferry/.claude/PROJECT_MAP.md`, `ferry/DESIGN.md` (mandatory if UI files touched), read-only local `C:\projects\ferry` checkout.
- **Actions:**
  - Inspects actual code, IPC contracts (`src/shared/contract.ts`), stores, and test files (zero unverified assumptions).
  - Writes/updates the `Technical Plan` section on the GitHub Issue: exact files to modify/create, architecture/IPC/UI design decisions, edge cases, unit/integration test plan, and rollback/risk notes.
  - Addresses `Plan Review` feedback when returned to `Planning`.
- **Outputs:** Updated Issue Body `Technical Plan` section + `plan_submitted` checkpoint comment (with `plan_hash`).
- **Prohibitions:** Never modifies repository files, never creates branches or PRs, never self-approves its own plan.

### 5.4 Dev - Implementer (`ferry-dev-implementer`)
- **Inputs:** Approved `Technical Plan` (`plan_hash`), Issue AC, isolated git worktree `C:\projects\ferry-worktrees\issue-<N>`, `ferry/CLAUDE.md`, `ferry/DESIGN.md`, any `Code Review` or `QA` failure comments.
- **Actions:**
  - Implements the approved plan cleanly inside the issue worktree following Ferry guardrails (no added code comments, no AI commit attribution, Conventional Commits, Prism Glass / Ambient Inset Workbench tokens for UI).
  - Writes unit tests (and integration tests where applicable).
  - Runs `npm run typecheck`, `npm test`, and `npm run build` locally before pushing; records observed command outputs in evidence.
  - Opens or updates a non-draft PR against `main` with Conventional Commit title and `Closes #<N>` in body.
- **Outputs:** Pushed branch, PR against `main`, `pr_ready` checkpoint comment with `head_sha` and observed local check results.
- **Prohibitions:** Never pushes directly to `main`, never merges PRs, never weakens/skips existing tests to pass CI, never includes `Co-Authored-By` or AI trailers in commits.

### 5.5 Dev - Code Reviewer (`ferry-dev-reviewer`)
- **Inputs:**
  - *Gate 1 (Plan Review):* Issue Body (`Story & Context`, `Acceptance Criteria`, `Technical Plan`), read-only codebase.
  - *Gate 2 (Code Review):* Issue Body + Approved Plan + PR diff at `head_sha` + CI status.
- **Actions:**
  - **Plan Review:** Verifies plan covers every AC, respects Ferry architecture (`Neutralino + Node sidecar + Vue 3/Pinia`, DPAPI secret boundary, `DESIGN.md` Golden Rules, no layout animations on virtualizers/terminals), and has a realistic test strategy. Approves (`plan_approved`) or requests specific changes (`plan_changes_requested`).
  - **Code Review:** Independently inspects the PR diff for correctness, security, edge cases, test coverage, adherence to the approved plan, no added code comments, and no AI attribution. Submits GitHub PR review + `code_approved` or `code_changes_requested` checkpoint pinned to `head_sha`.
- **Outputs:** Pinned review verdict (`plan_hash` or `head_sha`) + actionable feedback on rejections.
- **Prohibitions:** Never pushes commits to the PR branch, never merges PRs, never approves stale SHAs or unverified diffs.

### 5.6 QA Engineer (`ferry-qa-engineer`)
- **Inputs:** Issue Body (`Story & Context`, `Acceptance Criteria`, `Technical Plan`), PR `head_sha`, clean QA worktree `C:\projects\ferry-worktrees\qa-issue-<N>`, local Docker `ferry-test-sftp` container contract, `ferry/.agents/skills/ferry-ui-verification/SKILL.md` (when UI touched).
- **Actions:**
  - Designs explicit Test Cases in the Issue Body `QA Test Cases` section covering all 5 Application Use-Case categories (Section 9.1).
  - Acquires `qa-docker` mutex, verifies/starts `ferry-test-sftp`, runs targeted and regression suites (`FERRY_REQUIRE_SSH_INTEGRATION=1`, `npm run typecheck`, `npm test`, `npm run build`, `npm run smoke:sidecar`, and UI verification against `out/renderer` when UI files changed).
  - Reports pass/fail results per TC ID with observed command outputs and artifacts.
  - On failure: files structured reproduction report (`qa_failed`) referencing failing TC IDs, expected vs actual, and exact logs.
  - On testability/AC/environment friction: triggers `Blocked / Team Sync` (`blocked`) with `sync_target_role` instead of guessing or failing blindly.
- **Outputs:** Populated `QA Test Cases` section in Issue Body + `qa_passed` / `qa_failed` / `blocked` checkpoint comment pinned to `head_sha`.
- **Prohibitions:** Never modifies application source code to make tests pass, never marks `qa_passed` when any integration suite was skipped, never bypasses the `qa-docker` mutex.

---

## 6. Shared Agent Context Directory Layout

All immutable team standards and role contracts live under `ThienLabs/agents/`, integrated with existing `projects/ferry/` and `organization/governance/` directories:

```text
ThienLabs/
  agents/
    shared/
      00-team-charter.md             # Autonomy model, customer-only human rule, quality-over-quantity
      01-state-machine-rules.md      # Canonical 10+1 statuses, SHA-pinning, retry & Team Sync caps
      02-issue-ledger-protocol.md    # Exact Issue Body sections & checkpoint comment JSON/YAML schema
      03-ferry-engineering-rules.md  # Ferry invariants (Neutralino/sidecar, DPAPI, DESIGN.md, no comments, no AI trailers)
      04-qa-use-case-standard.md     # 5-category use-case TC design rules & Docker execution contract
      05-security-and-isolation.md   # Untrusted-data boundary, private-vs-public repo isolation, zero secrets
    roles/
      po.md                          # Frontmatter AgentContract (agent_id: ferry-po) + PO playbook
      watchdog.md                    # Frontmatter AgentContract (agent_id: ferry-watchdog) + retro/summary prompts
      dev-planner.md                 # Frontmatter AgentContract (agent_id: ferry-dev-planner) + planning checklist
      dev-implementer.md             # Frontmatter AgentContract (agent_id: ferry-dev-implementer) + coding/PR checklist
      dev-reviewer.md                # Frontmatter AgentContract (agent_id: ferry-dev-reviewer) + dual-gate review rubric
      qa-engineer.md                 # Frontmatter AgentContract (agent_id: ferry-qa-engineer) + QA execution playbook
  projects/
    ferry/
      project-context.md             # Repo map (C:\projects\*), Project v2 IDs, sprint config
      project-vision.md              # Product direction for PO backlog grooming
      goals-and-metrics.md           # Baseline metrics & sprint KPIs
      wiki/                          # Structured Scrum Wiki (best-practice navigable hierarchy)
        README.md                    # Wiki Home: links to current sprint, team log, archive index
        team-log.md                  # Append-only chronological team engineering & process log
        sprints/
          README.md                  # Master sprint index table (Sprint ID, Dates, Shipped, Retro)
          26.12.C/                   # Dedicated folder per sprint (sprint-prefixed artifacts)
            26.12.C-sprint-plan.md   # Sprint goal, committed stories, capacity snapshot
            26.12.C-summary.md       # End-User Sprint Release Summary (shipped, carryover, needs-customer)
            26.12.C-retro.md         # Weekly Retrospective (metrics, failure patterns, prompt/checklist changes)
        playbooks/                   # Evergreen operational runbooks distilled from retros
          README.md
  runtime/                           # Gitignored local operational state
    ledger.jsonl                     # Append-only state transitions & timing metrics
    processed-events.jsonl           # 7-day idempotency log
    locks/
      issue-<N>.lock.json            # Per-issue active session lease
      qa-docker.lock.json            # Singleton Docker integration test mutex
```

**Integration with `src/context.ts` & `src/validate.ts`:**
- `listProjectAgents()` in `src/context.ts` is upgraded to scan `agents/roles/*.md` in addition to `projects/<id>/<dept>/*.md`.
- `buildContext()` automatically prepends `agents/shared/*.md` (sorted lexicographically) before `projects/ferry/project-context.md` and the target role contract, enforcing `maxTotalChars` and `access_classification`.
- `validateRepo()` in `src/validate.ts` validates YAML frontmatter on all files in `agents/shared/` (`assertGovernanceDoc`) and `agents/roles/` (`assertAgentContract`).
- **Weekly Retro PRs:** Target `projects/ferry/wiki/` (sprint retro, `team-log.md`, sprint index) plus scoped checklist/prompt improvements in `agents/roles/*.md` or `agents/shared/*.md`. Watchdog auto-merges retro PRs autonomously once `thienlabs-health.yml` and an independent Reviewer pass succeed.

---

## 7. Issue-as-Work-Ledger & Machine-Parseable Comment Protocol

### 7.1 Canonical GitHub Issue Body Schema

Every sprint story Issue Body in `ThienNg65/ferry` MUST contain four HTML-delimited sections so `src/parser.ts` can extract, hash (`plan_hash`), and validate each section deterministically without fragile heading heuristics:

```markdown
<!-- thienlabs-section:story:start -->
## Story & Context
- **Sprint:** `26.12.C`
- **Target Repo:** `ThienNg65/ferry`
- **User Value:** As a Windows SSH/SFTP user, I want ... so that ...
- **Context / References:** Links to related issues, PRs, or customer report.
- **Out of Scope:** Explicit list of excluded items.
<!-- thienlabs-section:story:end -->

<!-- thienlabs-section:ac:start -->
## Acceptance Criteria
- [ ] **AC-1:** Given ..., when ..., then ...
- [ ] **AC-2:** Given ..., when ..., then ...
- [ ] **AC-3:** Given ..., when ..., then ...
<!-- thienlabs-section:ac:end -->

<!-- thienlabs-section:plan:start -->
## Technical Plan
*(Populated by Dev - Planner)*
- **Files to Modify / Create:** ...
- **Architecture & Contracts:** ...
- **Edge Cases & Risks:** ...
- **Automated Test Plan:** ...
<!-- thienlabs-section:plan:end -->

<!-- thienlabs-section:qa:start -->
## QA Test Cases
*(Populated by QA Engineer)*
| TC ID | Category | Scenario | Preconditions | Steps | Expected Result | Status |
|---|---|---|---|---|---|---|
| TC-01 | Main Success | ... | ... | ... | ... | PENDING |
<!-- thienlabs-section:qa:end -->
```

**Hashing Rule (`plan_hash`):**
`src/parser.ts` extracts the trimmed UTF-8 text between `<!-- thienlabs-section:plan:start -->` and `<!-- thienlabs-section:plan:end -->`, normalizes `\r\n` to `\n`, and computes `sha256` (first 16 hex chars, prefixed `sha256:`). Any edit to the Technical Plan changes `plan_hash` and automatically invalidates prior `plan_approved` checkpoints.

### 7.2 Machine-Parseable Session Checkpoint Comment Schema

Every agent session MUST conclude by posting one structured comment on the GitHub Issue containing a human-readable summary AND a fenced YAML block inside an HTML marker (`<!-- thienlabs-checkpoint:v1 -->`):

```markdown
<!-- thienlabs-checkpoint:v1 -->
```yaml
schema_version: 1
event_id: "20261221T161500Z-dev-reviewer-42"
issue_number: 42
sprint: "26.12.C"
role: "dev-reviewer"
phase: "code_review"
result: "code_approved"
pr_number: 388
head_sha: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b"
plan_hash: "sha256:4e07408562bedb8b"
retry_count: 0
sync_target_role: null
resume_status: null
evidence:
  - "Reviewed 4 changed files on PR #388 @ 9f86d08"
  - "Verified IPC contract in src/shared/contract.ts and unit tests in src/main/fs/RemoteFsService.test.ts"
next_action: "Advance to Ready to Test for QA Docker verification"
```

### Summary (dev-reviewer | code_approved)
- **Work Completed:** Verified diff against AC-1..AC-3 and approved Technical Plan (`sha256:4e07408562bedb8b`).
- **Blockers / Sync Requests:** None.
- **Next Action:** Watchdog moves issue to `Ready to Test`.
```

### 7.3 Allowed `phase` and `result` Enumerations (`src/contracts.ts`)

| Role | Allowed `phase` | Allowed `result` |
|---|---|---|
| `po` | `grooming`, `team_sync` | `po_groomed`, `sync_response`, `sync_resolved` |
| `watchdog` | `orchestration`, `merge`, `sprint_lifecycle` | `dispatched`, `timeout_recovered`, `merged`, `deferred`, `escalated_customer` |
| `dev-planner` | `planning`, `team_sync` | `plan_submitted`, `blocked`, `sync_response`, `sync_resolved` |
| `dev-implementer` | `implementation`, `team_sync` | `pr_ready`, `blocked`, `sync_response`, `sync_resolved` |
| `dev-reviewer` | `plan_review`, `code_review`, `team_sync` | `plan_approved`, `plan_changes_requested`, `code_approved`, `code_changes_requested`, `blocked`, `sync_response`, `sync_resolved` |
| `qa-engineer` | `qa_verification`, `team_sync` | `qa_passed`, `qa_failed`, `blocked`, `sync_response`, `sync_resolved` |

**Validation Rule (`src/validate.ts`):** Comments missing the `<!-- thienlabs-checkpoint:v1 -->` marker, containing invalid YAML, missing required keys, or having an empty `evidence[]` array on a pass/approval verdict are rejected by Watchdog and do NOT trigger state transitions.

---

## 8. Definition of Ready (DoR) & Definition of Done (DoD)

All criteria below are binary and machine-verified by Watchdog (`thienlabs watchdog validate-dor` / `validate-dod`).

### 8.1 Definition of Ready (DoR: `Backlog` -> `Sprint Ready`)

| Check ID | Binary Criterion | Machine Verification |
|---|---|---|
| `DOR-1` | `story` section present and contains non-empty `User Value` and `Out of Scope` | `parser.ts` extracts `thienlabs-section:story` |
| `DOR-2` | `ac` section contains >= 1 numbered AC (`AC-1`, ...) using testable criteria (no `TBD` / `TODO`) | Regex check on `thienlabs-section:ac` |
| `DOR-3` | Target repo explicitly declared (`ThienNg65/ferry`, `ferry-release`, or `ferry-website`) | Regex check in `story` section |
| `DOR-4` | Issue has no open `needs-customer` label and no unresolved blocking issue dependency | GitHub Issues API label & body check |
| `DOR-5` | Issue is assigned to the active Sprint `Iteration` on The Ferry Project | GitHub Projects v2 GraphQL query |

### 8.2 Definition of Done (DoD: `Ready to Merge` -> `Done`)

| Check ID | Binary Criterion | Machine Verification |
|---|---|---|
| `DOD-1` | Linked open, non-draft PR targeting `main` with `Closes #<N>` in PR body and mergeable state (`MERGEABLE`) | `gh pr view --json state,isDraft,baseRefName,mergeable,headRefOid` |
| `DOD-2` | Latest `plan_approved` checkpoint `plan_hash` equals current Issue Body `Technical Plan` `plan_hash` | `parser.ts` hash comparison |
| `DOD-3` | Latest `code_approved` checkpoint `head_sha` equals PR current `headRefOid` | Exact 40-char SHA match |
| `DOD-4` | Latest `qa_passed` checkpoint `head_sha` equals PR current `headRefOid` AND `QA Test Cases` section has 0 `FAIL` / 0 `PENDING` rows | Exact 40-char SHA match + table parser |
| `DOD-5` | All required GitHub Actions checks on PR `headRefOid` have conclusion `SUCCESS`: `conventional-title`, `checks`, `remote-shell-integration`, plus `verify` / `verify-macos-external-links` if triggered by `changes` job | GitHub Check Runs API on `headRefOid` |
| `DOD-6` | Zero AI attribution trailers (`Co-Authored-By`, `Generated with`) in PR commit messages | Commit list regex scan on PR |
| `DOD-7` | All `AC-*` checkboxes checked or verified in `qa_passed` evidence, and no open `team-sync` or `needs-customer` label | Issue body & labels check |

### 8.3 SHA-Pinning & Invalidation Rules

- **Plan Mutation:** Editing `thienlabs-section:plan` changes `plan_hash`. Watchdog immediately invalidates any prior `plan_approved` checkpoint and requires a fresh `Plan Review` before `Ready to Implement`.
- **New Commits on PR (`pull_request.synchronize`):** Any new commit changes `headRefOid`. Watchdog immediately invalidates prior `code_approved` and `qa_passed` checkpoints. If the story was in `Ready to Test` or `Ready to Merge`, Watchdog automatically reverts Project `Status` to `Code Review` and dispatches `Dev - Code Reviewer` for the new `head_sha`.

---

## 9. QA Use-Case Testing Standard & Docker Integration Contract

### 9.1 Five-Category Application Use-Case Test Design

Before executing tests, QA Engineer populates `thienlabs-section:qa` on the Issue with explicit test cases covering all 5 mandatory categories (if a category is genuinely not applicable, QA must state why in 1 line with evidence rather than omitting it):

1. **Main Success Scenario (Happy Path):** End-to-end verification of every AC under normal valid inputs and live SSH/SFTP connection.
2. **Alternative Flows:** Secondary valid paths (keyboard shortcuts vs mouse clicks, multi-tab/concurrent sessions, light/dark themes, reduced transparency mode for UI stories).
3. **Exception & Error Handling:** Invalid inputs, dropped SSH connections, permission denied (`EACCES`), missing remote paths, timeout recovery, and user-facing error messages.
4. **Boundary & State Persistence:** Empty/max-length values, special characters/spaces in file paths, symlink/recursive boundaries, persistence across restart/reconnect (`known_hosts.json`, `SiteStore`, Pinia/localStorage state).
5. **Regression & Contract Check:** Existing unit/integration suites (`npm test`), IPC contract coverage (`src/sidecar/channelCoverage.test.ts`), bundled sidecar smoke test (`npm run smoke:sidecar`), and `ferry-ui-verification` checks against `out/renderer` when UI files changed.

### 9.2 Existing Local Docker Test Setup Contract (Reused As-Is)

QA Engineer reuses `ferry`'s existing disposable OpenSSH/SFTP container contract (matching `.github/workflows/ci.yml` and `src/main/ssh/RemoteShell.integration.test.ts`):

- **Container Name:** `ferry-test-sftp`
- **Pinned Image:** `lscr.io/linuxserver/openssh-server@sha256:c8431b8982e7eb3935ebf9c46607d19c6417e39c12ce884cc66945df2e9334e8`
- **Endpoint & Credentials (test-only loopback):** `127.0.0.1:2299` -> container `2222`, `USER_NAME=ferrytest`, `USER_PASSWORD=ferrytest123`, `BASE_DIR=/config/ferry-test`
- **Execution Sequence (inside `C:\projects\ferry-worktrees\qa-issue-<N>` while holding `qa-docker.lock.json`):**
  1. Ensure `ferry-test-sftp` is healthy (or recreate fresh container + `mkdir -p /config/ferry-test` + `chown ferrytest`).
  2. Run `npm run typecheck` and `npm run build`.
  3. Run unit + live SSH/SFTP integration suites with `$env:FERRY_REQUIRE_SSH_INTEGRATION='1'; npm test` (fails hard if container is unreachable; never silently skips).
  4. Run `npm run smoke:sidecar` (and `npm run smoke:neutralino` if `src/main/host/**` or packaging scripts changed).
  5. Execute story-specific live/UI test cases mapped to `TC-01..TC-N`.
  6. Clean `/config/ferry-test/*` test directories and release `qa-docker.lock.json`.

### 9.3 QA Reporting, Bug Report & Team Sync Escalation Rules

- **Pass Report (`qa_passed`):** Updates `QA Test Cases` table statuses to `PASS` on the Issue Body and posts a `qa_passed` checkpoint pinned to `head_sha` with command exit codes, test counts, and artifact paths.
- **Failure / Bug Report (`qa_failed`):** Updates failing TC rows to `FAIL` and posts a `qa_failed` checkpoint containing:
  - `Failing TC IDs` and `head_sha`
  - `Exact Reproduction Steps` (command or UI sequence)
  - `Expected vs Actual`
  - `Observed Logs / Error Snippet` (redacted of any secrets)
  - Watchdog routes the issue back to `In Progress` (incrementing `qa_retries`).
- **Team Sync Escalation (`blocked`):** If QA encounters an untestable requirement (e.g., missing test hook/data-testid), contradictory AC, or Docker environment incompatibility not caused by the PR diff, QA MUST NOT mark `qa_failed` blindly. QA emits `result: blocked` with `sync_target_role` (`po` or `dev-implementer`), triggering the bounded Team Sync protocol without burning a QA fix retry.

---

## 10. 1-Week Sprint Lifecycle & Self-Improvement Loop

### 10.1 Sprint Cadence & Naming

- **Cadence:** Fixed 1-week Scrum sprints running Monday 09:00 to Sunday 23:59 (`Asia/Ho_Chi_Minh`).
- **Naming Convention:** `YY.MM.[A|B|C|D|E]` aligned to standard calendar-month Mondays (`A` = 1st Monday, `B` = 2nd, `C` = 3rd, `D` = 4th, and `E` only when a month contains a 5th Monday, preserving strict 1-week cadence without date overlap across month boundaries).
- **Intake Target:** PO grooms ~10 DoR-ready stories per sprint in `ThienNg65/ferry` (prioritizing `sprint-carryover` first, then customer `bug` issues, then roadmap `enhancement` items).

### 10.2 Automated Weekly Lifecycle Schedule (Watchdog Cron)

| Event | Trigger Time (`Asia/Ho_Chi_Minh`) | Automated Actions |
|---|---|---|
| **Sprint Open** | Monday 09:00 | Watchdog resolves active `Iteration` (`YY.MM.[A|B|C|D]`), dispatches PO to groom backlog up to ~10 DoR-ready stories, validates DoR, moves ready stories to `Sprint Ready`, and starts Planning. |
| **Mid-Sprint Pull** | Continuous (Watchdog 5-min cron, Mon-Sat) | If all active-sprint stories are `Done` (or `Blocked` on `needs-customer`) AND >= 24h remain before Sunday 23:59, Watchdog dispatches PO to pull 2-3 additional DoR-ready stories into the active sprint. |
| **Sprint Close & Carry-Over** | Sunday 22:00 | Watchdog freezes new `Ready to Implement` dispatches for the closing sprint. Any story not in `Done` is moved cleanly to the next sprint's `Iteration` with label `sprint-carryover` and a ledger checkpoint preserving its current `Status` (or reset to `Backlog` if `Blocked`). Active worktrees for `Done` stories are pruned. |
| **Automated Weekly Retro & Team Log PR** | Sunday 22:30 | Watchdog aggregates the week's `runtime/ledger.jsonl` metrics (retry counts by phase, Team Sync causes, CI failures, timeout recoveries, cycle time). Watchdog spawns a Retro session that creates `projects/ferry/wiki/sprints/<SPRINT>/<SPRINT>-retro.md`, appends a dated entry to `projects/ferry/wiki/team-log.md`, updates `projects/ferry/wiki/sprints/README.md`, and opens a single scoped PR on `ThienNg65/ThienLabs` (label `scrum-retro`) including any targeted checklist/prompt refinements in `agents/roles/*.md` or `agents/shared/*.md`. After `Dev - Code Reviewer` approves and `thienlabs-health.yml` (`typecheck`, `test`, `validate`, `simulate`) is green, **Watchdog squash-merges the retro PR automatically** (zero human gate). |
| **Customer Delivery Summary** | Sunday 23:00 | Watchdog publishes a plain-language End-User Sprint Release Summary to `projects/ferry/wiki/sprints/<SPRINT>/<SPRINT>-summary.md` (included in the retro PR or committed via automated summary PR) and opens/updates a pinned Sprint Summary issue on `ThienNg65/ferry` listing: (1) Shipped features & fixes (links to merged PRs and upcoming Release Please version), (2) Carried-over stories with reasons, and (3) Any `needs-customer` items awaiting external input. |

---

## 11. Phased Implementation Roadmap

Implementation is split into four clean, independently verifiable phases. No phase advances until its exit criteria pass.

### Phase 1: Contracts, Shared Context & Local Path Alignment (`ThienLabs`)
- **Scope:**
  - Fix local path drift (`C:\projects\*`) in `organization/project-registry.md`, `projects/ferry/project-context.md`, `projects/ferry/*/lead.md`, and `src/validate.ts`.
  - Create `agents/shared/00..05*.md` and `agents/roles/{po,watchdog,dev-planner,dev-implementer,dev-reviewer,qa-engineer}.md`.
  - Upgrade `src/contracts.ts`, `src/parser.ts`, `src/ledger.ts`, `src/context.ts`, `src/validate.ts` (preserving `SRC_LAYERS` DAG and zero-workaround hygiene) with Scrum state machine, Issue Body section parser, `plan_hash`, Checkpoint Comment validator, lease/lock helpers, and unit tests.
  - Bump `ThienLabs` CI workflows to Node `24.22.3`.
- **Verification:** `npm run typecheck`, `npm test`, `npm run validate`, and `npm run simulate -- --project ferry --json` all pass with zero warnings/errors.

### Phase 2: Event Bridge, Self-Hosted Runner & Watchdog Core (`ThienLabs` + `ferry`)
- **Scope:**
  - Configure Windows self-hosted runner (`[self-hosted, windows, ferry-scrum]`), `THIENLABS_GH_PROJECT_TOKEN`, `THIENLABS_DISPATCH_TOKEN`, and local `gh auth refresh -s project`.
  - Migrate repository labels on `ferry` and `ThienLabs` (add `team-sync`, `sprint-carryover`, `needs-customer`, `scrum-retro`; remove `phase:*`, `approval:*`, `automation:*`, `in-progress`, `needs-human`).
  - Deprecate/remove `director-approval.yml` and `phase-tags.yml`; deploy upgraded `agent-event-bridge.yml` on `ferry` and `ThienLabs`.
  - Implement `src/watchdog.ts` (layer 3) and `cli.ts watchdog` subcommands (`handle-event`, `reconcile`, `validate-dor`, `validate-dod`, `sprint-open`, `sprint-close`), plus Windows Task Scheduler 5-minute cron.
- **Verification:** Dry-run event dispatch from a test issue in `ferry` reaches the local runner within 15 seconds, deduplicates duplicate events, enforces WIP=2, and reconciles Project v2 `Status` on simulated sleep/wake.

### Phase 3: End-to-End Role Runners & QA Docker Harness
- **Scope:**
  - Wire Antigravity fresh-session launcher in `src/dispatch.ts` / `src/watchdog.ts` for all 6 roles with role-specific lease TTLs and structured checkpoint posting.
  - Implement git worktree lifecycle manager (`C:\projects\ferry-worktrees\issue-<N>` and `qa-issue-<N>`) and `qa-docker` singleton mutex wrapper around `ferry-test-sftp`.
  - Implement automated Team Sync routing (max 2 exchanges), Weekly Retro PR generator, and Customer Delivery Summary generator.
- **Verification:** End-to-end synthetic story test covering: Happy Path (`Backlog` -> `Done` with live Docker QA + squash merge on a test branch/issue), Retry & SHA-invalidation loop, `Blocked / Team Sync` resolution, and 2-exchange deferral to `sprint-carryover`.

### Phase 4: Pilot Sprint `26.12.C` Dry-Run & Cutover
- **Scope:**
  - Run Sprint `26.12.C` on **The Ferry Project** starting with a controlled 3-story pilot batch before scaling to the full ~10-story target.
  - Observe Watchdog cron recovery, WIP=2 resource usage on Windows, Docker QA execution times, and first Automated Weekly Retro PR + Customer Delivery Summary.
  - Delete any remaining deprecated legacy workflow stubs (`director-approval.yml`, `phase-tags.yml`) and mark `SPEC-FERRY-SCRUM-001` `status: active`.
- **Verification:** >= 1 real Ferry story shipped cleanly to `main` end-to-end with zero human approval gates, zero state drift between GitHub Issues and The Ferry Project, and green `ci.yml` + `thienlabs-health.yml`.
