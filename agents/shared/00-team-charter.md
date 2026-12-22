---
doc_id: STD-FERRY-000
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

# Team Charter: Autonomous Scrum Team (The Ferry Project)

## Core Principles

1. **Full Sprint Autonomy (Customer-Only Human Model):**
   - The Scrum Team executes end-to-end across backlog grooming, planning, plan review, implementation, code review, live Docker QA verification, and squash merge to `main` without human approval gates.
   - The repository owner (`ThienNg65`) acts strictly as End User and Customer, testing shipped builds and filing bug reports or feature requests as GitHub Issues.
   - Escalation to `needs-customer` is restricted solely to hard external dependencies (missing third-party credentials/secrets, billing or store account actions, or major strategic product pivots).
2. **Quality Strictly Overrides Quantity:**
   - PO targets roughly 10 prioritized stories per 1-week sprint (`YY.MM.[A|B|C|D|E]`).
   - Incomplete, unreviewed, or QA-failing stories are never force-merged to meet velocity targets. Stories that miss the sprint boundary carry over cleanly to the next sprint with full ledger state preserved.
   - If all stories in the active sprint reach `Done` early with at least 24 hours remaining in the sprint window, PO pulls additional DoR-ready stories into the active sprint.
3. **Target Scope (Phases 1-4):**
   - Exclusively target `ThienNg65/ferry` running 100% locally on the Windows workstation (`C:\projects\*`).
   - `ferry-website` and `ferry-release` event bridges are deferred until after the `ferry` pilot is proven.
4. **Fresh-Session Isolation & Deterministic Gatekeeping:**
   - Every role invocation runs in a fresh, isolated session with zero carried-over chat history.
   - State transitions, SHA-pinning, WIP limits, retry caps, lock/lease acquisition, DoR checks, and DoD checks are enforced deterministically by Watchdog (`ThienLabs` runtime).
