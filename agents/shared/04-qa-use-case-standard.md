---
doc_id: STD-FERRY-004
project_id: ferry
department: education
doc_type: team-standard
owner: chief-of-staff
status: active
version: "1.0"
access_classification: private-engineering
created_at: "2026-12-21"
updated_at: "2026-12-21"
---

# QA Use-Case Testing Standard & Docker Contract

## Five Mandatory Use-Case Test Categories

Before executing tests, `qa-engineer` populates `thienlabs-section:qa` on the Issue with test cases covering all 5 categories (state a 1-line reason with evidence if a category does not apply):

1. **Main Success Scenario:** End-to-end verification of every AC under normal valid inputs and live SSH/SFTP connection.
2. **Alternative Flows:** Secondary valid paths (keyboard shortcuts vs mouse clicks, multi-tab/concurrent sessions, light/dark themes, reduced transparency mode for UI stories).
3. **Exception & Error Handling:** Invalid inputs, dropped SSH connections, permission denied (`EACCES`), missing remote paths, timeout recovery, and user-facing error messages.
4. **Boundary & State Persistence:** Empty/max-length values, special characters/spaces in file paths, symlink/recursive boundaries, persistence across restart/reconnect (`known_hosts.json`, `SiteStore`, Pinia/localStorage).
5. **Regression & Contract Check:** Existing unit/integration suites (`npm test`), IPC contract coverage (`src/sidecar/channelCoverage.test.ts`), bundled sidecar smoke test (`npm run smoke:sidecar`), and `ferry-ui-verification` checks against `out/renderer` when UI files changed.

## Local Docker Integration Contract (`ferry-test-sftp`)

- **Container:** `ferry-test-sftp` (`lscr.io/linuxserver/openssh-server@sha256:c8431b8982e7eb3935ebf9c46607d19c6417e39c12ce884cc66945df2e9334e8`)
- **Loopback Endpoint:** `127.0.0.1:2299` -> container `2222`, `USER_NAME=ferrytest`, `USER_PASSWORD=ferrytest123`, `BASE_DIR=/config/ferry-test`
- **Mutex & Worktree:** Acquire `runtime/locks/qa-docker.lock.json` before starting/using `ferry-test-sftp`. Execute inside clean `C:\projects\ferry-worktrees\qa-issue-<N>` at exact PR `head_sha` with `FERRY_REQUIRE_SSH_INTEGRATION=1` so skipped integration tests fail hard. Clean `/config/ferry-test/*` and release the mutex in `finally`.

## Reporting vs Team Sync Escalation

- **Pass (`qa_passed`):** All `QA Test Cases` rows set to `PASS`, pinned to exact `head_sha`, with observed exit codes and test counts.
- **Fail (`qa_failed`):** Failing rows set to `FAIL`, with failing TC IDs, `head_sha`, exact reproduction steps, expected vs actual, and redacted logs.
- **Blocked (`blocked`):** Untestable requirement, missing test hook, or environment/AC contradiction not caused by the PR diff must emit `blocked` with `sync_target_role` instead of burning a QA retry.
