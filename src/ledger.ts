import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentContract,
  ConversationLiveness,
  ExecutionResult,
  FailureClass,
  IssueLease,
  ProjectStatus,
  ScrumRole,
  TaskBrief,
} from './contracts.js';
import { WIP_COUNTED_STATUSES } from './contracts.js';

export type LedgerStatus =
  | 'dispatched'
  | 'completed'
  | 'handoff'
  | 'retried'
  | 'escalated'
  | 'paused_for_approval'
  | 'approved'
  | 'rejected'
  | 'blocked'
  | 'failed';

export interface LedgerEvent {
  timestamp: string;
  task_id: string;
  project_id: string;
  owner_agent: string;
  provider: string;
  model?: string;
  hop_count: number;
  retry_count: number;
  status: LedgerStatus;
  summary?: string;
  evidence?: string[];
  approval_file?: string;
  handoff_to?: string;
  handoff_file?: string;
  failure_class?: FailureClass;
}

export const ALLOWED_LEDGER_TRANSITIONS: Record<LedgerStatus | 'none', readonly LedgerStatus[]> = {
  none: ['dispatched', 'escalated', 'blocked'],
  dispatched: ['completed', 'handoff', 'paused_for_approval', 'retried', 'blocked', 'failed', 'escalated'],
  handoff: ['dispatched', 'escalated', 'blocked'],
  retried: ['completed', 'handoff', 'paused_for_approval', 'retried', 'blocked', 'failed', 'escalated'],
  failed: ['dispatched', 'escalated'],
  paused_for_approval: ['approved', 'rejected'],
  completed: [],
  approved: ['dispatched'],
  rejected: [],
  blocked: [],
  escalated: [],
};

export function assertValidTransition(
  fromStatus: LedgerStatus | 'none',
  toStatus: LedgerStatus,
  taskId: string,
): void {
  const allowed = ALLOWED_LEDGER_TRANSITIONS[fromStatus];
  if (!allowed.includes(toStatus)) {
    throw new Error(
      `Invalid ledger transition for '${taskId}': '${fromStatus}' -> '${toStatus}' (allowed: ${allowed.join(', ') || 'none'})`,
    );
  }
}

export class CircuitBreakerError extends Error {
  constructor(
    public readonly breaker: 'duplicate_task' | 'max_handoff_hops' | 'max_step_retries',
    message: string,
  ) {
    super(message);
    this.name = 'CircuitBreakerError';
  }
}

/** Acquires an exclusive advisory lockfile around ledger mutations. */
export function withLedgerLock<T>(ledgerPath: string, fn: () => T): T {
  const dir = path.dirname(ledgerPath);
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = `${ledgerPath}.lock`;
  const deadline = Date.now() + 5000;
  const sleepSignal = new Int32Array(new SharedArrayBuffer(4));
  let fd: number | null = null;

  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, `${process.pid}\n${Date.now()}\n`, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > 10_000) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch (statErr) {
        const statCode = (statErr as NodeJS.ErrnoException).code;
        if (statCode === 'ENOENT') continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for ledger lock: ${lockPath}`);
      }
      Atomics.wait(sleepSignal, 0, 0, 10);
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close errors
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore unlink errors
    }
  }
}

function parseLedgerEvent(raw: unknown, lineNum: number): LedgerEvent {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Ledger line ${lineNum}: expected JSON object`);
  }
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.task_id !== 'string' ||
    !obj.task_id ||
    typeof obj.status !== 'string' ||
    !(obj.status in ALLOWED_LEDGER_TRANSITIONS) ||
    obj.status === 'none'
  ) {
    throw new Error(`Ledger line ${lineNum}: invalid task_id or status`);
  }
  return {
    timestamp: String(obj.timestamp ?? ''),
    task_id: obj.task_id,
    project_id: String(obj.project_id ?? ''),
    owner_agent: String(obj.owner_agent ?? ''),
    provider: String(obj.provider ?? ''),
    model: typeof obj.model === 'string' ? obj.model : undefined,
    hop_count: Number(obj.hop_count ?? 0),
    retry_count: Number(obj.retry_count ?? 0),
    status: obj.status as LedgerStatus,
    summary: typeof obj.summary === 'string' ? obj.summary : undefined,
    evidence: Array.isArray(obj.evidence) ? obj.evidence.map(String) : undefined,
    approval_file: typeof obj.approval_file === 'string' ? obj.approval_file : undefined,
    handoff_to: typeof obj.handoff_to === 'string' ? obj.handoff_to : undefined,
    handoff_file: typeof obj.handoff_file === 'string' ? obj.handoff_file : undefined,
    failure_class: typeof obj.failure_class === 'string' ? (obj.failure_class as FailureClass) : undefined,
  };
}

/** Reads and validates all events from the append-only JSONL ledger. */
export function readLedger(ledgerPath: string): LedgerEvent[] {
  if (!fs.existsSync(ledgerPath)) return [];
  const raw = fs.readFileSync(ledgerPath, 'utf8');
  const events: LedgerEvent[] = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? '').trim();
    if (!trimmed) continue;
    events.push(parseLedgerEvent(JSON.parse(trimmed), i + 1));
  }
  return events;
}

function appendLedgerEvent(ledgerPath: string, event: LedgerEvent): void {
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.appendFileSync(ledgerPath, JSON.stringify(event) + '\n', 'utf8');
}

/** Validates state-machine transition and appends an event to the ledger. */
export function recordLedgerTransition(ledgerPath: string, event: LedgerEvent): void {
  const events = readLedger(ledgerPath);
  const latest = getLatestTaskState(events, event.task_id);
  assertValidTransition(latest?.status ?? 'none', event.status, event.task_id);
  appendLedgerEvent(ledgerPath, event);
}

export function getLatestTaskState(events: LedgerEvent[], taskId: string): LedgerEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev && ev.task_id === taskId) return ev;
  }
  return undefined;
}

/** Verifies duplicate-task, hop-limit, and retry-limit circuit breakers before dispatch. */
export function assertCanDispatch(
  events: LedgerEvent[],
  brief: TaskBrief,
  hopCountOverride?: number,
): { retryCount: number } {
  const latest = getLatestTaskState(events, brief.doc_id);
  if (latest && (latest.status === 'dispatched' || latest.status === 'paused_for_approval')) {
    throw new CircuitBreakerError(
      'duplicate_task',
      `Task '${brief.doc_id}' is already '${latest.status}' (owner: ${latest.owner_agent})`,
    );
  }

  const hopCount = hopCountOverride ?? brief.hop_count;
  const maxHops = brief.max_hops || 4;
  if (hopCount >= maxHops) {
    throw new CircuitBreakerError(
      'max_handoff_hops',
      `Task '${brief.doc_id}' reached hop_count=${hopCount} (max_hops=${maxHops}); escalate to Director/Chief of Staff`,
    );
  }

  const retryCount = events.filter(
    (e) => e.task_id === brief.doc_id && (e.status === 'retried' || e.status === 'failed'),
  ).length;
  if (retryCount >= 2) {
    throw new CircuitBreakerError(
      'max_step_retries',
      `Task '${brief.doc_id}' reached max_step_retries (${retryCount}/2); halt and replan`,
    );
  }

  return { retryCount };
}

export function emitApprovalRequest(options: {
  rootDir: string;
  brief: TaskBrief;
  agentId: string;
  result: ExecutionResult;
}): string {
  const { rootDir, brief, agentId, result } = options;
  const today = new Date().toISOString().slice(0, 10);
  const aprId = `APR-${brief.doc_id}`;
  const approvalTag = `[TL-APR:${aprId}]`;
  const taskPhase = brief.workflow_phase ?? 'implementation';
  const outPath = path.join(rootDir, 'projects', brief.project_id, 'decisions', `${aprId}.md`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  const req = result.approval_request;
  const actionType = req?.action_type ?? 'Level 3 Director Approval';
  const target = req?.target ?? brief.doc_id;
  const reason = req?.reason ?? result.summary;
  const risks = req?.risks ?? 'Requires Director review before proceeding.';
  const rollback = req?.rollback_plan ?? 'No external state modified; reject request to cancel.';
  const evidenceLines =
    result.evidence.length > 0 ? result.evidence.map((e) => `- ${e}`).join('\n') : '- None reported';

  const content = `---
doc_id: ${aprId}
project_id: ${brief.project_id}
department: ${brief.department}
doc_type: approval-request
requested_by: ${agentId}
related_task_id: ${brief.doc_id}
status: pending
workflow_phase: director-approval
origin_phase: ${taskPhase}
github_approval_marker: "${approvalTag}"
required_labels:
  - phase:director-approval
  - approval:required
version: "1.0"
access_classification: ${brief.access_classification}
sources: []
supersedes: null
created_at: "${today}"
updated_at: "${today}"
---

# Director Approval Request: ${brief.doc_id}

## Proposed Action & Exact Scope
- **Action type:** ${actionType}
- **Target:** ${target}
- **Reason:** ${reason}

## Expected Impact & Risks
- ${risks}

## Validation Evidence
${evidenceLines}

## Rollback Plan
- ${rollback}

## Alternatives & Recommendation
- **Recommendation:** Review evidence and approve or reject via \`thienlabs approve --task ${brief.doc_id}\`.

## GitHub Approval Controls
- **Visible phase marker:** [FERRY:DIRECTOR-APPROVAL] (GitHub label: phase:director-approval)
- **Workflow phase:** director-approval
- **Approval ID:** ${aprId}
- **Approval marker:** ${approvalTag}
- **Required labels:** phase:director-approval, approval:required
- **PR title:** Keep the repository's Conventional Commit format; place approval metadata in the PR body, not the title.
- **Approve comment:** /approve ${aprId} or APPROVED: ${aprId}
- **Reject comment:** /reject ${aprId} or REJECTED: ${aprId}
- A GitHub APPROVED review counts only when submitted by the repository owner on this exact tagged item while approval:required is present.

## Director Decision
- **Status:** pending
- **Decision timestamp:** pending
- **Notes:** Awaiting Director decision.
`;

  fs.writeFileSync(outPath, content, 'utf8');
  return outPath;
}

export function emitHandoffDocument(options: {
  rootDir: string;
  brief: TaskBrief;
  fromAgent: string;
  toAgent: AgentContract;
  result: ExecutionResult;
}): string {
  const { rootDir, brief, fromAgent, toAgent, result } = options;
  if (!result.handoff) {
    throw new Error('emitHandoffDocument requires result.handoff');
  }
  const today = new Date().toISOString().slice(0, 10);
  const nextHop = brief.hop_count + 1;
  const hndId = `HND-${brief.doc_id}-H${nextHop}`;
  const outPath = path.join(rootDir, 'projects', brief.project_id, toAgent.department, `${hndId}.md`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  const sourceLines =
    result.evidence.length > 0 ? result.evidence.map((e) => `  - ${JSON.stringify(e)}`).join('\n') : '';
  const evidenceBullets =
    result.evidence.length > 0 ? result.evidence.map((e) => `- \`${e}\``).join('\n') : '- None reported';
  const deliverableBullets =
    result.handoff.deliverables.length > 0
      ? result.handoff.deliverables.map((d) => `- ${d}`).join('\n')
      : '- See summary';

  const content = `---
doc_id: ${hndId}
project_id: ${brief.project_id}
department: ${brief.department}-to-${toAgent.department}
doc_type: cross-department-handoff
from_agent: ${fromAgent}
to_agent: ${toAgent.agent_id}
related_task_id: ${brief.doc_id}
hop_count: ${nextHop}
max_hops: ${brief.max_hops}
status: open
version: "1.0"
access_classification: ${toAgent.access_classification}
sources:${sourceLines ? '\n' + sourceLines : ' []'}
supersedes: null
created_at: "${today}"
updated_at: "${today}"
---

# Cross-Department Handoff: ${brief.doc_id} (Hop ${nextHop})

## Purpose & Ownership Transfer
- **Purpose:** ${result.handoff.reason}
- **Ownership transfer:** \`${fromAgent}\` → \`${toAgent.agent_id}\`

## Context Envelope (Synthesized Brief)
- ${result.summary}

## Cited Sources & Evidence
${evidenceBullets}

## Required Action & Expected Deliverable
- **Action needed:** ${result.handoff.reason}
- **Expected deliverables:**
${deliverableBullets}
`;

  fs.writeFileSync(outPath, content, 'utf8');
  return outPath;
}

export const SCRUM_TRANSITIONS: Record<ProjectStatus, readonly ProjectStatus[]> = {
  Backlog: ['Sprint Ready', 'Blocked'],
  'Sprint Ready': ['Planning', 'Blocked', 'Backlog'],
  Planning: ['Plan Review', 'Blocked', 'Backlog'],
  'Plan Review': ['Ready to Implement', 'Planning', 'Blocked', 'Backlog'],
  'Ready to Implement': ['In Progress', 'Blocked', 'Backlog'],
  'In Progress': ['Code Review', 'Blocked', 'Backlog'],
  'Code Review': ['Ready to Test', 'In Progress', 'Blocked', 'Backlog'],
  'Ready to Test': ['Ready to Merge', 'In Progress', 'Code Review', 'Blocked', 'Backlog'],
  'Ready to Merge': ['Done', 'In Progress', 'Code Review', 'Blocked', 'Backlog'],
  Done: [],
  Blocked: ['Planning', 'In Progress', 'Ready to Test', 'Backlog'],
};

export function assertValidScrumTransition(
  fromStatus: ProjectStatus,
  toStatus: ProjectStatus,
  issueNumber: number,
): void {
  const allowed = SCRUM_TRANSITIONS[fromStatus];
  if (!allowed.includes(toStatus)) {
    throw new Error(
      `Invalid Scrum transition for issue #${issueNumber}: '${fromStatus}' -> '${toStatus}' (allowed: ${allowed.join(', ') || 'none'})`,
    );
  }
}

export function countActiveWip(statuses: readonly ProjectStatus[]): number {
  return statuses.filter((s) => WIP_COUNTED_STATUSES.includes(s)).length;
}

export function canStartImplementation(statuses: readonly ProjectStatus[], limit = 2): boolean {
  return countActiveWip(statuses) < limit;
}

export function resolveRuntimeDir(rootDir: string): string {
  const override = process.env.THIENLABS_RUNTIME_ROOT?.trim();
  return path.join(override || rootDir, 'runtime');
}

export function getIssueLeasePath(rootDir: string, issueNumber: number): string {
  return path.join(resolveRuntimeDir(rootDir), 'locks', `issue-${issueNumber}.lock.json`);
}

export function acquireIssueLease(rootDir: string, lease: IssueLease): boolean {
  const lockPath = getIssueLeasePath(rootDir, lease.issue_number);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  try {
    const fd = fs.openSync(lockPath, 'wx');
    try {
      fs.writeFileSync(fd, JSON.stringify(lease, null, 2), 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }
    throw err;
  }
}

export function readIssueLease(rootDir: string, issueNumber: number): IssueLease | null {
  const lockPath = getIssueLeasePath(rootDir, issueNumber);
  if (!fs.existsSync(lockPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(lockPath, 'utf8')) as IssueLease;
  } catch {
    return null;
  }
}

export function releaseIssueLease(rootDir: string, issueNumber: number, runId: string): boolean {
  const lockPath = getIssueLeasePath(rootDir, issueNumber);
  const existing = readIssueLease(rootDir, issueNumber);
  if (!existing || existing.run_id !== runId) {
    return false;
  }
  try {
    fs.unlinkSync(lockPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

export function reapStaleLeases(
  rootDir: string,
  options: {
    nowMs?: number;
    isPidAlive?: (pid: number) => boolean;
    liveConversations?: Record<string, ConversationLiveness>;
    minIdleGraceMs?: number;
  } = {},
): IssueLease[] {
  const {
    nowMs = Date.now(),
    isPidAlive,
    liveConversations,
    minIdleGraceMs = 60_000,
  } = options;
  const locksDir = path.join(resolveRuntimeDir(rootDir), 'locks');
  if (!fs.existsSync(locksDir)) return [];
  const reaped: IssueLease[] = [];

  for (const entry of fs.readdirSync(locksDir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^issue-\d+\.lock\.json$/.test(entry.name)) continue;
    const lockPath = path.join(locksDir, entry.name);
    let lease: IssueLease;
    try {
      lease = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as IssueLease;
    } catch {
      continue;
    }
    const expiresMs = Date.parse(lease.lease_expires_at);
    const expired = Number.isFinite(expiresMs) && nowMs > expiresMs;
    const deadPid = isPidAlive !== undefined && !isPidAlive(lease.pid);
    let idleConversation = false;
    if (liveConversations && lease.conversation_id) {
      const acquiredMs = Date.parse(lease.acquired_at);
      const pastGrace = !Number.isFinite(acquiredMs) || nowMs - acquiredMs >= minIdleGraceMs;
      if (pastGrace) {
        const live = liveConversations[lease.conversation_id];
        if (!live || !live.exists || live.runState === 'RUN_STATE_IDLE') {
          idleConversation = true;
        }
      }
    }
    if (expired || deadPid || idleConversation) {
      try {
        fs.unlinkSync(lockPath);
        reaped.push(lease);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
  }

  return reaped;
}

export function reapExpiredLeases(
  rootDir: string,
  nowMs: number = Date.now(),
  isPidAlive?: (pid: number) => boolean,
): IssueLease[] {
  return reapStaleLeases(rootDir, { nowMs, isPidAlive });
}

interface QaDockerMutexRecord {
  run_id: string;
  pid: number;
  acquired_at: string;
  expires_at: string;
}

function getQaDockerMutexPath(rootDir: string): string {
  return path.join(resolveRuntimeDir(rootDir), 'locks', 'qa-docker.lock.json');
}

export function isQaDockerMutexBusy(rootDir: string, nowMs: number = Date.now()): boolean {
  const mutexPath = getQaDockerMutexPath(rootDir);
  if (!fs.existsSync(mutexPath)) return false;
  try {
    const existing = JSON.parse(fs.readFileSync(mutexPath, 'utf8')) as QaDockerMutexRecord;
    const expiresMs = Date.parse(existing.expires_at);
    if (Number.isFinite(expiresMs) && nowMs > expiresMs) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function acquireQaDockerMutex(
  rootDir: string,
  runId: string,
  pid: number,
  ttlMinutes = 25,
  nowMs: number = Date.now(),
): boolean {
  const mutexPath = getQaDockerMutexPath(rootDir);
  fs.mkdirSync(path.dirname(mutexPath), { recursive: true });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(mutexPath, 'wx');
      const record: QaDockerMutexRecord = {
        run_id: runId,
        pid,
        acquired_at: new Date(nowMs).toISOString(),
        expires_at: new Date(nowMs + ttlMinutes * 60_000).toISOString(),
      };
      try {
        fs.writeFileSync(fd, JSON.stringify(record, null, 2), 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      try {
        const existing = JSON.parse(fs.readFileSync(mutexPath, 'utf8')) as QaDockerMutexRecord;
        const expiresMs = Date.parse(existing.expires_at);
        if (Number.isFinite(expiresMs) && nowMs > expiresMs) {
          fs.unlinkSync(mutexPath);
          continue;
        }
      } catch {
        return false;
      }
      return false;
    }
  }
  return false;
}

export function releaseQaDockerMutex(rootDir: string, runId: string): boolean {
  const mutexPath = getQaDockerMutexPath(rootDir);
  if (!fs.existsSync(mutexPath)) return false;
  try {
    const existing = JSON.parse(fs.readFileSync(mutexPath, 'utf8')) as QaDockerMutexRecord;
    if (existing.run_id !== runId) return false;
    fs.unlinkSync(mutexPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    return false;
  }
}

interface ProcessedEventRecord {
  key: string;
  recorded_at: string;
}

function getProcessedEventsPath(rootDir: string): string {
  return path.join(resolveRuntimeDir(rootDir), 'processed-events.jsonl');
}

function readActiveProcessedEvents(filePath: string, nowMs: number, retentionDays: number): ProcessedEventRecord[] {
  if (!fs.existsSync(filePath)) return [];
  const cutoffMs = nowMs - retentionDays * 86_400_000;
  const active: ProcessedEventRecord[] = [];
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed) as ProcessedEventRecord;
      const ts = Date.parse(rec.recorded_at);
      if (rec.key && Number.isFinite(ts) && ts >= cutoffMs) {
        active.push(rec);
      }
    } catch {
      continue;
    }
  }
  return active;
}

export function hasProcessedEvent(
  rootDir: string,
  key: string,
  nowMs: number = Date.now(),
  retentionDays = 7,
): boolean {
  const filePath = getProcessedEventsPath(rootDir);
  return readActiveProcessedEvents(filePath, nowMs, retentionDays).some((rec) => rec.key === key);
}

export function recordProcessedEvent(
  rootDir: string,
  key: string,
  nowMs: number = Date.now(),
  retentionDays = 7,
): boolean {
  const filePath = getProcessedEventsPath(rootDir);
  const ledgerLockTarget = path.join(resolveRuntimeDir(rootDir), 'ledger.jsonl');
  return withLedgerLock(ledgerLockTarget, () => {
    const active = readActiveProcessedEvents(filePath, nowMs, retentionDays);
    if (active.some((rec) => rec.key === key)) {
      return false;
    }
    active.push({ key, recorded_at: new Date(nowMs).toISOString() });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const serialized = active.map((r) => JSON.stringify(r)).join('\n') + '\n';
    fs.writeFileSync(filePath, serialized, 'utf8');
    return true;
  });
}

export interface GateFailureRecord {
  timestamp: string;
  issue_number: number;
  phase: string;
  failed_codes: string[];
  responsible_role: ScrumRole;
  summary: string;
}

function getGateFailuresPath(rootDir: string): string {
  return path.join(resolveRuntimeDir(rootDir), 'gate-failures.jsonl');
}

export function recordGateFailure(rootDir: string, record: GateFailureRecord): void {
  const filePath = getGateFailuresPath(rootDir);
  const ledgerLockTarget = path.join(resolveRuntimeDir(rootDir), 'ledger.jsonl');
  withLedgerLock(ledgerLockTarget, () => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, JSON.stringify(record) + '\n', 'utf8');
  });
}

export function readGateFailures(rootDir: string, sinceMs?: number): GateFailureRecord[] {
  const filePath = getGateFailuresPath(rootDir);
  if (!fs.existsSync(filePath)) return [];
  const results: GateFailureRecord[] = [];
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed) as GateFailureRecord;
      if (sinceMs !== undefined) {
        const ts = Date.parse(rec.timestamp);
        if (!Number.isFinite(ts) || ts < sinceMs) continue;
      }
      results.push(rec);
    } catch {
      continue;
    }
  }
  return results;
}

export interface PhaseMetricRecord {
  timestamp: string;
  issue_number: number;
  sprint: string;
  role: ScrumRole;
  status_from: ProjectStatus;
  status_to: ProjectStatus;
  outcome: string;
  rework_round: number;
  duration_sec: number;
  tool_calls: number;
  est_tokens: number;
  model: string;
  conversation_id?: string;
  lesson?: string;
}

export function getPhaseMetricsPath(rootDir: string): string {
  return path.join(resolveRuntimeDir(rootDir), 'phase-metrics.jsonl');
}

export function recordPhaseMetric(rootDir: string, record: PhaseMetricRecord): void {
  const filePath = getPhaseMetricsPath(rootDir);
  withLedgerLock(filePath, () => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, JSON.stringify(record) + '\n', 'utf8');
  });
}

export function readPhaseMetrics(
  rootDir: string,
  options?: { issueNumber?: number; sinceMs?: number },
): PhaseMetricRecord[] {
  const filePath = getPhaseMetricsPath(rootDir);
  if (!fs.existsSync(filePath)) return [];
  const results: PhaseMetricRecord[] = [];
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed) as PhaseMetricRecord;
      if (options?.issueNumber !== undefined && rec.issue_number !== options.issueNumber) continue;
      if (options?.sinceMs !== undefined) {
        const ts = Date.parse(rec.timestamp);
        if (!Number.isFinite(ts) || ts < options.sinceMs) continue;
      }
      results.push(rec);
    } catch {
      continue;
    }
  }
  return results;
}

export function collectLocalTranscriptMetrics(conversationId: string): {
  toolCalls: number;
  estTokens: number;
} {
  const trimmed = conversationId.trim();
  if (!trimmed || !/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    return { toolCalls: 0, estTokens: 0 };
  }
  const brainRoot =
    process.env.THIENLABS_BRAIN_ROOT?.trim() ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  const transcriptPath = path.join(
    brainRoot,
    trimmed,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  if (!fs.existsSync(transcriptPath)) {
    return { toolCalls: 0, estTokens: 0 };
  }
  try {
    const raw = fs.readFileSync(transcriptPath, 'utf8');
    let measuredTokens = 0;
    let toolCalls = 0;
    for (const line of raw.split(/\r?\n/)) {
      const entry = line.trim();
      if (!entry) continue;
      try {
        const obj = JSON.parse(entry) as Record<string, unknown>;
        if (obj.type === 'PLANNER_RESPONSE') {
          const inTok = typeof obj.input_tokens === 'number' ? obj.input_tokens : 0;
          const outTok = typeof obj.output_tokens === 'number' ? obj.output_tokens : 0;
          measuredTokens += inTok + outTok;
          if (Array.isArray(obj.tool_calls)) {
            toolCalls += obj.tool_calls.length;
          }
        } else if (obj.toolCalls !== undefined || obj.type === 'tool_call') {
          toolCalls += 1;
        }
      } catch {
        const matches = entry.match(/"toolCalls"\s*:|"tool_calls"\s*:|"type"\s*:\s*"tool_call"/g);
        if (matches) {
          toolCalls += matches.length;
        }
      }
    }
    const estTokens = measuredTokens > 0 ? measuredTokens : Math.round(Buffer.byteLength(raw, 'utf8') / 4);
    return { toolCalls, estTokens };
  } catch {
    return { toolCalls: 0, estTokens: 0 };
  }
}
