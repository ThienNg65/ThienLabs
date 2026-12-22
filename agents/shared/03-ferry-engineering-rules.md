---
doc_id: STD-FERRY-003
project_id: ferry
department: development
doc_type: team-standard
owner: chief-of-staff
status: active
version: "1.0"
access_classification: private-engineering
created_at: "2026-12-21"
updated_at: "2026-12-21"
---

# Ferry Engineering Rules

## Architecture & Security Invariants

1. **Runtime Split:** Neutralinojs (`WebView2`) + Node.js `24.22.3` sidecar + Vue 3 / Pinia (`src/shared/contract.ts`, `src/main/ipc/registerSidecar.ts`).
2. **DPAPI Secret Boundary:** Secrets are encrypted/decrypted only via Windows DPAPI (`src/main/host/dpapiKey.ts`) and never cross IPC in plaintext or appear in logs, issues, or PRs.
3. **Protocol & Platform Scope:** Windows 10/11 (64-bit), SSH and SFTP only (no FTP, FTPS, SCP, S3, RDP, VNC, or X11).
4. **UI Design System (`DESIGN.md`):** Follow all 15 Golden Rules of the Ambient Inset Workbench design system. Keep Layer 1 workspace panels free of `backdrop-filter`, keep `TerminalView` (`xterm.js`) permanently mounted via `v-show`, use the `4px`/`8px` spacing and 3-step concentric radius scales, and never animate layout properties (`width`, `height`) on panels containing virtualizers or terminals.
5. **Vitest Integration Constraint:** `vitest.config.ts` enforces `fileParallelism: false` because SSH/SFTP integration tests share `known_hosts.json` and `127.0.0.1:2299`.

## Code, Commit & Verification Hygiene

- **Code Comments:** Do not add comments when implementing code (no inline, block, JSDoc, or explanatory comments). Leave existing unrelated comments untouched.
- **Commits & PR Titles:** Use Conventional Commits (`feat:`, `fix:`, `perf:`, `chore:`, `docs:`, `refactor:`, `test:`) with zero AI attribution (`Co-Authored-By`, `Generated with`, or AI trailers are strictly forbidden).
- **Mandatory Local Checks:** Always run `npm run typecheck`, `npm test`, and `npm run build` in the target worktree before marking a PR ready, and report observed outputs verbatim.
- **Package Installs:** Always pass `--registry=https://registry.npmjs.org` when installing npm packages on this machine.
