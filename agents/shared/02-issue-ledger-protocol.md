---
doc_id: STD-FERRY-002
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

# Issue-as-Work-Ledger & Checkpoint Comment Protocol

## Canonical GitHub Issue Body Sections

Every sprint story Issue Body in `ThienNg65/ferry` must contain four HTML-delimited sections:

1. `<!-- thienlabs-section:story:start -->` ... `<!-- thienlabs-section:story:end -->`
   - Includes Sprint ID (`YY.MM.[A|B|C|D|E]`), Target Repo (`ThienNg65/ferry`), `User Value`, Context/References, and `Out of Scope`.
2. `<!-- thienlabs-section:ac:start -->` ... `<!-- thienlabs-section:ac:end -->`
   - Numbered binary testable criteria (`AC-1`, `AC-2`, ...) with zero `TBD` or `TODO` placeholders.
3. `<!-- thienlabs-section:plan:start -->` ... `<!-- thienlabs-section:plan:end -->`
   - Populated by `dev-planner`. Trimmed `\r\n`-normalized UTF-8 content hashes to `plan_hash` (`sha256:<16hex>`).
4. `<!-- thienlabs-section:qa:start -->` ... `<!-- thienlabs-section:qa:end -->`
   - Populated by `qa-engineer` using the 7-column Markdown table (`TC ID | Category | Scenario | Preconditions | Steps | Expected Result | Status`).

## Machine-Parseable Checkpoint Comment (`thienlabs-checkpoint:v1`)

Every session must post one comment containing `<!-- thienlabs-checkpoint:v1 -->` followed by a fenced `yaml` block with:
`schema_version: 1`, `event_id`, `issue_number`, `sprint`, `role`, `phase`, `result`, `pr_number`, `head_sha`, `plan_hash`, `retry_count`, `sync_target_role`, `resume_status`, `evidence[]`, `next_action`.

### Allowed `(role, phase, result)` Pairs

- `po`: phases `grooming`, `team_sync`; results `po_groomed`, `sync_response`, `sync_resolved`
- `watchdog`: phases `orchestration`, `merge`, `sprint_lifecycle`; results `dispatched`, `timeout_recovered`, `merged`, `deferred`, `escalated_customer`
- `dev-planner`: phases `planning`, `team_sync`; results `plan_submitted`, `blocked`, `sync_response`, `sync_resolved`
- `dev-implementer`: phases `implementation`, `team_sync`; results `pr_ready`, `blocked`, `sync_response`, `sync_resolved`
- `dev-reviewer`: phases `plan_review`, `code_review`, `team_sync`; results `plan_approved`, `plan_changes_requested`, `code_approved`, `code_changes_requested`, `blocked`, `sync_response`, `sync_resolved`
- `qa-engineer`: phases `qa_verification`, `team_sync`; results `qa_passed`, `qa_failed`, `blocked`, `sync_response`, `sync_resolved`

## Binary DoR (`DOR-1..5`) & DoD (`DOD-1..7`)

- **DoR:** `DOR-1` (`story` has `User Value` and `Out of Scope`), `DOR-2` (`>= 1` `AC-N` without `TBD`/`TODO`), `DOR-3` (declared Target Repo), `DOR-4` (no `needs-customer` label or unresolved blocker), `DOR-5` (assigned to active Sprint `Iteration`).
- **DoD:** `DOD-1` (linked open non-draft PR targeting `main`, `Closes #N`, `MERGEABLE`), `DOD-2` (latest `plan_approved.plan_hash` matches current plan), `DOD-3` (latest `code_approved.head_sha` matches PR `HEAD`), `DOD-4` (latest `qa_passed.head_sha` matches PR `HEAD` and QA table has `total >= 1`, `failed == 0`, `pending == 0`), `DOD-5` (all required CI checks `SUCCESS`), `DOD-6` (zero AI attribution trailers in PR commits), `DOD-7` (all `AC-*` checked and no `team-sync` / `needs-customer` label).
