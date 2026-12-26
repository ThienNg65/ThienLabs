import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type ConversationLiveness,
  type IssueLease,
  type ProjectStatus,
  computeCurrentSprintId,
} from './contracts.js';
import {
  FERRY_PROJECT_CONFIG,
  type ProjectItemSummary,
  type ProjectV2Config,
  listProjectItems,
} from './github.js';
import {
  type GateFailureRecord,
  type PhaseMetricRecord,
  countActiveWip,
  readGateFailures,
  readIssueLease,
  readPhaseMetrics,
  resolveRuntimeDir,
} from './ledger.js';
import {
  buildSprintRetroData,
  generateSprintWikiArtifacts,
  getWatchdogStatus,
  getWorktreePath,
  reconcileProject,
} from './watchdog.js';

export interface ControllerConfig {
  paused: boolean;
  intervalMs: number;
}

export interface BoardSnapshotItem {
  issueNumber: number;
  title: string;
  status: ProjectStatus | null;
  iteration: string | null;
  repo: string;
  lease: IssueLease | null;
  conversation: ConversationLiveness | null;
}

export interface QueueEnvelopeMeta {
  file: string;
  run_id?: string;
  issue_number?: number;
  role?: string;
  model?: string;
  sprint?: string;
  retry_count?: number;
  worktree_path?: string | null;
  head_sha?: string | null;
  created_at?: string;
  _drain_attempts?: number;
  _last_drain_error?: string;
}

export interface BoardSnapshot {
  timestamp: string;
  sprint: string;
  activeWip: number;
  items: BoardSnapshotItem[];
  queue: {
    pending: QueueEnvelopeMeta[];
    inflight: QueueEnvelopeMeta[];
    failed: QueueEnvelopeMeta[];
  };
  qaDockerLocked: boolean;
}

export interface ControllerTickResult {
  timestamp: string;
  status: 'ok' | 'skipped_locked' | 'refreshed' | 'error';
  reconcile?: unknown;
  drained: number;
  drain_errors: Array<{ file: string; issue_number?: number; attempts?: number; error: string }>;
  items: Array<{
    run_id: string;
    issue_number: number;
    role: string;
    model: string;
    conversation_id?: string | null;
    dry_run?: boolean;
  }>;
  swept: {
    archived: Array<{ id: string; title: string; reason: string }>;
    deleted: Array<{ id: string; title: string; reason: string }>;
  };
  retro?: unknown;
  board?: BoardSnapshot;
  error?: { message: string; stack?: string };
}

interface RawConversation {
  id?: string;
  state?: {
    runState?: string;
    updateTime?: string;
    summary?: string;
  };
  metadata?: {
    tags?: string[];
    createTime?: string;
  };
  annotations?: {
    archived?: boolean;
    title?: string;
  };
}

interface RawDispatchEnvelope {
  run_id?: string;
  issue_number?: number;
  role?: string;
  model?: string;
  sprint?: string;
  retry_count?: number;
  worktree_path?: string | null;
  head_sha?: string | null;
  created_at?: string;
  system_instruction?: string;
  prompt?: string;
  _drain_attempts?: number;
  _last_drain_error?: string;
}

export function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function readJsonSafe<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

export function clampIntervalMs(raw: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return 60_000;
  return Math.min(600_000, Math.max(15_000, Math.round(num)));
}

export function readControllerConfig(rootDir: string): ControllerConfig {
  const runtimeDir = resolveRuntimeDir(rootDir);
  const statePath = path.join(runtimeDir, 'controller-state.json');
  const parsed = readJsonSafe<Partial<ControllerConfig>>(statePath);
  return {
    paused: Boolean(parsed?.paused),
    intervalMs: clampIntervalMs(parsed?.intervalMs ?? 60_000),
  };
}

export function writeControllerConfig(
  rootDir: string,
  patch: Partial<ControllerConfig>,
): ControllerConfig {
  const current = readControllerConfig(rootDir);
  const next: ControllerConfig = {
    paused: patch.paused !== undefined ? Boolean(patch.paused) : current.paused,
    intervalMs:
      patch.intervalMs !== undefined ? clampIntervalMs(patch.intervalMs) : current.intervalMs,
  };
  const statePath = path.join(resolveRuntimeDir(rootDir), 'controller-state.json');
  writeJsonAtomic(statePath, next);
  return next;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === 'EPERM';
  }
}

function acquireControllerLock(locksDir: string): boolean {
  fs.mkdirSync(locksDir, { recursive: true });
  const lockPath = path.join(locksDir, 'controller.lock.json');
  const nowMs = Date.now();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      const record = {
        pid: process.pid,
        acquired_at: new Date(nowMs).toISOString(),
        expires_at: new Date(nowMs + 5 * 60_000).toISOString(),
      };
      try {
        fs.writeFileSync(fd, JSON.stringify(record, null, 2), 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') throw err;
      try {
        const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as {
          pid?: number;
          expires_at?: string;
        };
        const expiresMs = Date.parse(String(existing.expires_at ?? ''));
        const expired = Number.isFinite(expiresMs) && nowMs > expiresMs;
        if (expired || !isPidAlive(Number(existing.pid ?? 0))) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          return false;
        }
        continue;
      }
      return false;
    }
  }
  return false;
}

function releaseControllerLock(locksDir: string): void {
  const lockPath = path.join(locksDir, 'controller.lock.json');
  try {
    if (!fs.existsSync(lockPath)) return;
    const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid?: number };
    if (existing.pid === process.pid) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      return;
    }
  }
}

function appendControllerLog(runtimeDir: string, entry: Record<string, unknown>): void {
  fs.mkdirSync(runtimeDir, { recursive: true });
  const logPath = path.join(runtimeDir, 'controller.log');
  const existing = fs.existsSync(logPath)
    ? fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean)
    : [];
  existing.push(JSON.stringify(entry));
  const trimmed = existing.slice(-500);
  const tmpPath = `${logPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, trimmed.join('\n') + '\n', 'utf8');
  fs.renameSync(tmpPath, logPath);
}

function readQueueDirMeta(dirPath: string, limit = 100): QueueEnvelopeMeta[] {
  if (!fs.existsSync(dirPath)) return [];
  const files = fs
    .readdirSync(dirPath, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.json'))
    .map((e) => e.name)
    .sort()
    .slice(-limit);
  const results: QueueEnvelopeMeta[] = [];
  for (const file of files) {
    const parsed = readJsonSafe<RawDispatchEnvelope>(path.join(dirPath, file));
    if (!parsed) {
      results.push({ file });
      continue;
    }
    results.push({
      file,
      run_id: parsed.run_id,
      issue_number: parsed.issue_number,
      role: parsed.role,
      model: parsed.model,
      sprint: parsed.sprint,
      retry_count: parsed.retry_count,
      worktree_path: parsed.worktree_path,
      head_sha: parsed.head_sha,
      created_at: parsed.created_at,
      _drain_attempts: parsed._drain_attempts,
      _last_drain_error: parsed._last_drain_error,
    });
  }
  return results;
}

function buildBoardSnapshot(options: {
  rootDir: string;
  projectItems: ProjectItemSummary[];
  liveMap: Record<string, ConversationLiveness>;
  targetRepo: string;
  nowMs: number;
}): BoardSnapshot {
  const { rootDir, projectItems, liveMap, targetRepo, nowMs } = options;
  const runtimeDir = resolveRuntimeDir(rootDir);
  const queueDir = path.join(runtimeDir, 'dispatch-queue');
  const statusInfo = getWatchdogStatus(rootDir);
  const leaseMap = new Map<number, IssueLease>();
  for (const lease of statusInfo.active_leases) {
    leaseMap.set(lease.issue_number, lease);
  }

  const targetItems = projectItems.filter((i) => !i.repo || i.repo === targetRepo);
  const activeWip = countActiveWip(
    targetItems.map((i) => i.status).filter((s): s is ProjectStatus => s !== null),
  );

  const items: BoardSnapshotItem[] = targetItems.map((item) => {
    const lease = leaseMap.get(item.issueNumber) ?? null;
    const conversation =
      lease?.conversation_id && liveMap[lease.conversation_id]
        ? liveMap[lease.conversation_id] ?? null
        : null;
    return {
      issueNumber: item.issueNumber,
      title: item.title ?? `Issue #${item.issueNumber}`,
      status: item.status,
      iteration: item.iteration,
      repo: item.repo || targetRepo,
      lease,
      conversation,
    };
  });

  return {
    timestamp: new Date(nowMs).toISOString(),
    sprint: computeCurrentSprintId(nowMs),
    activeWip,
    items,
    queue: {
      pending: readQueueDirMeta(queueDir),
      inflight: readQueueDirMeta(path.join(queueDir, 'inflight')),
      failed: readQueueDirMeta(path.join(queueDir, 'failed')),
    },
    qaDockerLocked: statusInfo.qa_docker_locked,
  };
}

async function callConversationService(
  lsAddress: string,
  csrfToken: string,
  method: string,
  bodyObj: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await fetch(`http://${lsAddress}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrfToken,
    },
    body: JSON.stringify(bodyObj),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`${method} failed (${res.status}): ${errText}`);
  }
  return (await res.json()) as Record<string, unknown>;
}

async function fetchScrumConversations(
  lsAddress: string,
  csrfToken: string,
): Promise<RawConversation[]> {
  if (!csrfToken) return [];
  const data = await callConversationService(lsAddress, csrfToken, 'ListConversations', {
    pageSize: 100,
    tags: ['ferry-scrum'],
    includeArchived: true,
  });
  return Array.isArray(data.conversations) ? (data.conversations as RawConversation[]) : [];
}

async function sweepScrumConversations(options: {
  rootDir: string;
  conversations: RawConversation[];
  lsAddress: string;
  csrfToken: string;
  selfConversationId: string;
  dryRun: boolean;
}): Promise<{
  archived: Array<{ id: string; title: string; reason: string }>;
  deleted: Array<{ id: string; title: string; reason: string }>;
}> {
  const { rootDir, conversations, lsAddress, csrfToken, selfConversationId, dryRun } = options;
  const archived: Array<{ id: string; title: string; reason: string }> = [];
  const deleted: Array<{ id: string; title: string; reason: string }> = [];
  if (!csrfToken) return { archived, deleted };

  const runtimeDir = resolveRuntimeDir(rootDir);
  const doneIssuesDir = path.join(runtimeDir, 'done-issues');
  const archiveIdleHours = Number(process.env.THIENLABS_ARCHIVE_IDLE_HOURS || 2);
  const deleteArchivedDays = Number(process.env.THIENLABS_DELETE_ARCHIVED_DAYS || 7);
  const deleteDoneImmediately = process.env.THIENLABS_DELETE_DONE_IMMEDIATELY === '1';

  const nowMs = Date.now();
  const archiveCutoffMs = nowMs - archiveIdleHours * 3_600_000;
  const deleteCutoffMs = nowMs - deleteArchivedDays * 86_400_000;

  for (const conv of conversations) {
    const id = conv.id;
    if (!id || id === selfConversationId) continue;
    const tags = conv.metadata?.tags ?? [];
    if (!tags.includes('ferry-scrum')) continue;
    if (conv.state?.runState !== 'RUN_STATE_IDLE') continue;

    const updateMs = Date.parse(conv.state?.updateTime ?? conv.metadata?.createTime ?? '');
    const isArchived = Boolean(conv.annotations?.archived);
    const issueTag = tags.find((t) => /^issue-\d+$/.test(t));
    const isDoneStory = Boolean(
      issueTag && fs.existsSync(path.join(doneIssuesDir, `${issueTag}.json`)),
    );
    const title = conv.annotations?.title ?? conv.state?.summary ?? id;

    if (
      (deleteDoneImmediately && isDoneStory) ||
      (isArchived && Number.isFinite(updateMs) && updateMs < deleteCutoffMs)
    ) {
      if (!dryRun) {
        await callConversationService(lsAddress, csrfToken, 'DeleteConversation', {
          conversationId: id,
        });
      }
      deleted.push({ id, title, reason: isDoneStory ? 'done_story' : 'archived_ttl' });
      continue;
    }

    if (!isArchived && (isDoneStory || (Number.isFinite(updateMs) && updateMs < archiveCutoffMs))) {
      if (!dryRun) {
        await callConversationService(lsAddress, csrfToken, 'UpdateConversation', {
          conversationId: id,
          annotations: { archived: true },
        });
      }
      archived.push({ id, title, reason: isDoneStory ? 'done_story' : 'idle_ttl' });
    }
  }

  return { archived, deleted };
}

export async function runControllerTick(options: {
  rootDir: string;
  dryRun?: boolean;
  refreshBoardOnly?: boolean;
  lsAddress?: string;
  csrfToken?: string;
  projectId?: string;
  selfConversationId?: string;
  targetRepo?: string;
  config?: ProjectV2Config;
}): Promise<ControllerTickResult> {
  const {
    rootDir,
    dryRun = false,
    refreshBoardOnly = false,
    lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387',
    csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '',
    projectId = process.env.ANTIGRAVITY_PROJECT_ID || 'cf4a5b19-d687-4ef7-97f2-484868fdf627',
    selfConversationId = process.env.ANTIGRAVITY_CONVERSATION_ID || '',
    targetRepo = 'ThienNg65/ferry',
    config = FERRY_PROJECT_CONFIG,
  } = options;

  const runtimeDir = resolveRuntimeDir(rootDir);
  const locksDir = path.join(runtimeDir, 'locks');
  const queueDir = path.join(runtimeDir, 'dispatch-queue');
  const inflightDir = path.join(queueDir, 'inflight');
  const processedDir = path.join(queueDir, 'processed');
  const failedDir = path.join(queueDir, 'failed');
  const livenessPath = path.join(runtimeDir, 'live-conversations.json');
  const lastReconcilePath = path.join(runtimeDir, 'last-reconcile.json');
  const lastControllerPath = path.join(runtimeDir, 'last-controller.json');
  const lastErrorPath = path.join(runtimeDir, 'last-error.json');
  const boardSnapshotPath = path.join(runtimeDir, 'board-snapshot.json');
  const lastRetroSprintPath = path.join(runtimeDir, 'last-retro-sprint.txt');

  if (!dryRun && !acquireControllerLock(locksDir)) {
    const skipped: ControllerTickResult = {
      timestamp: new Date().toISOString(),
      status: 'skipped_locked',
      drained: 0,
      drain_errors: [],
      items: [],
      swept: { archived: [], deleted: [] },
    };
    appendControllerLog(runtimeDir, { timestamp: skipped.timestamp, status: 'skipped_locked' });
    return skipped;
  }

  try {
    const nowMs = Date.now();
    let conversations: RawConversation[] = [];
    let livenessAvailable = false;
    try {
      conversations = await fetchScrumConversations(lsAddress, csrfToken);
      livenessAvailable = Boolean(csrfToken);
    } catch {
      conversations = [];
      livenessAvailable = false;
    }

    const liveMap: Record<string, ConversationLiveness> = {};
    for (const conv of conversations) {
      if (!conv.id) continue;
      liveMap[conv.id] = {
        runState: conv.state?.runState ?? 'RUN_STATE_UNSPECIFIED',
        exists: true,
        updateTime: conv.state?.updateTime ?? undefined,
      };
    }

    if (!dryRun && livenessAvailable) {
      writeJsonAtomic(livenessPath, liveMap);
    }

    if (refreshBoardOnly) {
      const projectItems = listProjectItems(config);
      const board = buildBoardSnapshot({ rootDir, projectItems, liveMap, targetRepo, nowMs });
      if (!dryRun) {
        writeJsonAtomic(boardSnapshotPath, board);
        appendControllerLog(runtimeDir, {
          timestamp: board.timestamp,
          status: 'refreshed',
          activeWip: board.activeWip,
          items: board.items.length,
        });
      }
      return {
        timestamp: board.timestamp,
        status: 'refreshed',
        drained: 0,
        drain_errors: [],
        items: [],
        swept: { archived: [], deleted: [] },
        board,
      };
    }

    const reconcileSummary = reconcileProject({
      rootDir,
      config,
      dryRun,
      autoDispatch: !dryRun,
      liveConversations: livenessAvailable ? liveMap : undefined,
      targetRepo,
      nowMs,
    });

    if (!dryRun) {
      writeJsonAtomic(lastReconcilePath, {
        timestamp: new Date(nowMs).toISOString(),
        ...reconcileSummary,
      });
    }

    const files = fs.existsSync(queueDir)
      ? fs
          .readdirSync(queueDir, { withFileTypes: true })
          .filter((e) => e.isFile() && e.name.endsWith('.json'))
          .map((e) => e.name)
          .sort()
      : [];

    const items: ControllerTickResult['items'] = [];
    const drainErrors: ControllerTickResult['drain_errors'] = [];

    for (const file of files) {
      const fullPath = path.join(queueDir, file);
      const envelope = readJsonSafe<RawDispatchEnvelope>(fullPath);
      if (!envelope) {
        drainErrors.push({ file, error: 'Invalid JSON envelope' });
        continue;
      }

      const issueNum = Number(envelope.issue_number ?? 0);
      const role = String(envelope.role ?? 'dev-implementer');
      const sprint = String(envelope.sprint ?? computeCurrentSprintId(nowMs));
      const model =
        typeof envelope.model === 'string' && envelope.model.trim()
          ? envelope.model.trim()
          : role === 'dev-planner'
            ? 'gemini-pro-orchestrator'
            : role === 'dev-reviewer'
              ? 'gemini-4-neon-high'
              : 'gemini-helium-medium';
      const title = `[Ferry #${issueNum}] ${role} (${sprint})`;
      const tags = ['ferry-scrum', role, `issue-${issueNum}`];
      const promptText = `${envelope.system_instruction ?? ''}\n\n${envelope.prompt ?? ''}`;

      if (dryRun) {
        items.push({
          run_id: String(envelope.run_id ?? ''),
          issue_number: issueNum,
          role,
          model,
          dry_run: true,
        });
        continue;
      }

      fs.mkdirSync(inflightDir, { recursive: true });
      const inflightPath = path.join(inflightDir, file);
      fs.renameSync(fullPath, inflightPath);

      try {
        const created = await callConversationService(lsAddress, csrfToken, 'CreateConversation', {
          projectId,
          title,
          tags,
          model,
          prompt: [{ text: promptText }],
        });
        const convObj = created.conversation as { id?: string } | undefined;
        const conversationId = convObj?.id ?? null;

        const lockPath = path.join(locksDir, `issue-${issueNum}.lock.json`);
        if (conversationId && fs.existsSync(lockPath)) {
          const lockObj = readJsonSafe<Record<string, unknown>>(lockPath);
          if (lockObj) {
            lockObj.conversation_id = conversationId;
            writeJsonAtomic(lockPath, lockObj);
          }
        }

        fs.mkdirSync(processedDir, { recursive: true });
        fs.renameSync(inflightPath, path.join(processedDir, file));

        items.push({
          run_id: String(envelope.run_id ?? ''),
          issue_number: issueNum,
          role,
          model,
          conversation_id: conversationId,
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const attempts = Number(envelope._drain_attempts ?? 0) + 1;
        envelope._drain_attempts = attempts;
        envelope._last_drain_error = errMsg;
        if (attempts >= 3) {
          fs.mkdirSync(failedDir, { recursive: true });
          writeJsonAtomic(path.join(failedDir, file), envelope);
          fs.unlinkSync(inflightPath);
          const lockPath = path.join(locksDir, `issue-${issueNum}.lock.json`);
          if (fs.existsSync(lockPath)) {
            try {
              fs.unlinkSync(lockPath);
            } catch {
              // ignore unlock error
            }
          }
        } else {
          writeJsonAtomic(fullPath, envelope);
          fs.unlinkSync(inflightPath);
        }
        drainErrors.push({ file, issue_number: issueNum, attempts, error: errMsg });
      }
    }

    const swept = await sweepScrumConversations({
      rootDir,
      conversations,
      lsAddress,
      csrfToken,
      selfConversationId,
      dryRun,
    });

    let retroResult: unknown = null;
    if (!dryRun) {
      const vnDate = new Date(nowMs + 7 * 3_600_000);
      const isSundayNight =
        vnDate.getUTCDay() === 0 &&
        (vnDate.getUTCHours() > 23 || (vnDate.getUTCHours() === 23 && vnDate.getUTCMinutes() >= 30));
      if (isSundayNight) {
        const currentSprint = computeCurrentSprintId(nowMs);
        const prevRetro = fs.existsSync(lastRetroSprintPath)
          ? fs.readFileSync(lastRetroSprintPath, 'utf8').trim()
          : '';
        if (prevRetro !== currentSprint) {
          const retroData = buildSprintRetroData({ rootDir, sprint: currentSprint, targetRepo, config });
          retroResult = generateSprintWikiArtifacts({
            rootDir,
            sprint: currentSprint,
            dates: 'TBD',
            shipped: retroData.shipped,
            carriedOver: retroData.carriedOver,
            needsCustomer: retroData.needsCustomer,
            ledgerStats: retroData.ledgerStats,
            retroHighlights: retroData.retroHighlights,
          });
          fs.writeFileSync(lastRetroSprintPath, currentSprint, 'utf8');
        }
      }
    }

    let board: BoardSnapshot | undefined;
    try {
      const projectItems = listProjectItems(config);
      board = buildBoardSnapshot({ rootDir, projectItems, liveMap, targetRepo, nowMs });
      if (!dryRun) {
        writeJsonAtomic(boardSnapshotPath, board);
      }
    } catch {
      board = readBoardSnapshot(rootDir) ?? undefined;
    }

    const result: ControllerTickResult = {
      timestamp: new Date(nowMs).toISOString(),
      status: 'ok',
      reconcile: reconcileSummary,
      drained: items.length,
      drain_errors: drainErrors,
      items,
      swept,
      retro: retroResult,
      board,
    };

    if (!dryRun) {
      writeJsonAtomic(lastControllerPath, {
        timestamp: result.timestamp,
        reconcile: reconcileSummary,
        drained: items.length,
        drain_errors: drainErrors,
        items,
        swept,
        retro: retroResult,
      });
      appendControllerLog(runtimeDir, {
        timestamp: result.timestamp,
        status: 'ok',
        activeWip: reconcileSummary.activeWip,
        actions: reconcileSummary.actions.length,
        reaped: reconcileSummary.reapedLeases.length,
        drained: items.length,
        drainErrors: drainErrors.length,
        archived: swept.archived.length,
        deleted: swept.deleted.length,
      });
    }

    return result;
  } catch (err) {
    const errRecord = {
      timestamp: new Date().toISOString(),
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    };
    if (!dryRun) {
      writeJsonAtomic(lastErrorPath, errRecord);
      appendControllerLog(runtimeDir, {
        timestamp: errRecord.timestamp,
        status: 'error',
        error: errRecord.message,
      });
    }
    throw err;
  } finally {
    if (!dryRun) {
      releaseControllerLock(locksDir);
    }
  }
}

export function readBoardSnapshot(rootDir: string): BoardSnapshot | null {
  const snapshotPath = path.join(resolveRuntimeDir(rootDir), 'board-snapshot.json');
  return readJsonSafe<BoardSnapshot>(snapshotPath);
}

export function readControllerLogTail(rootDir: string, limit = 100): Record<string, unknown>[] {
  const clamped = Math.min(500, Math.max(1, limit));
  const logPath = path.join(resolveRuntimeDir(rootDir), 'controller.log');
  if (!fs.existsSync(logPath)) return [];
  const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean);
  const tail = lines.slice(-clamped).reverse();
  const entries: Record<string, unknown>[] = [];
  for (const line of tail) {
    try {
      entries.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      entries.push({ raw: line });
    }
  }
  return entries;
}

export function readRuntimeStateSnapshot(rootDir: string): {
  config: ControllerConfig;
  board: BoardSnapshot | null;
  leases: IssueLease[];
  qaDockerLocked: boolean;
  liveConversations: Record<string, ConversationLiveness>;
  queue: BoardSnapshot['queue'];
  lastReconcile: Record<string, unknown> | null;
  lastController: Record<string, unknown> | null;
  lastError: Record<string, unknown> | null;
  gateFailures: GateFailureRecord[];
  recentLogs: Record<string, unknown>[];
  recentMetrics: PhaseMetricRecord[];
} {
  const runtimeDir = resolveRuntimeDir(rootDir);
  const queueDir = path.join(runtimeDir, 'dispatch-queue');
  const statusInfo = getWatchdogStatus(rootDir);
  const liveConversations =
    readJsonSafe<Record<string, ConversationLiveness>>(
      path.join(runtimeDir, 'live-conversations.json'),
    ) ?? {};
  const board = readBoardSnapshot(rootDir);
  const queue: BoardSnapshot['queue'] = {
    pending: readQueueDirMeta(queueDir),
    inflight: readQueueDirMeta(path.join(queueDir, 'inflight')),
    failed: readQueueDirMeta(path.join(queueDir, 'failed')),
  };
  return {
    config: readControllerConfig(rootDir),
    board,
    leases: statusInfo.active_leases,
    qaDockerLocked: statusInfo.qa_docker_locked,
    liveConversations,
    queue,
    lastReconcile: readJsonSafe<Record<string, unknown>>(path.join(runtimeDir, 'last-reconcile.json')),
    lastController: readJsonSafe<Record<string, unknown>>(path.join(runtimeDir, 'last-controller.json')),
    lastError: readJsonSafe<Record<string, unknown>>(path.join(runtimeDir, 'last-error.json')),
    gateFailures: readGateFailures(rootDir).slice(-50).reverse(),
    recentLogs: readControllerLogTail(rootDir, 60),
    recentMetrics: readPhaseMetrics(rootDir).slice(-40).reverse(),
  };
}

export function readIssueDebugDetails(
  rootDir: string,
  issueNumber: number,
  workspaceRoot = 'C:\\projects',
): {
  issue_number: number;
  board_item: BoardSnapshotItem | null;
  lease: IssueLease | null;
  conversation: ConversationLiveness | null;
  phase_metrics: PhaseMetricRecord[];
  gate_failures: GateFailureRecord[];
  envelopes: {
    pending: QueueEnvelopeMeta[];
    inflight: QueueEnvelopeMeta[];
    failed: QueueEnvelopeMeta[];
    processed: QueueEnvelopeMeta[];
  };
  worktrees: {
    impl_path: string;
    impl_exists: boolean;
    qa_path: string;
    qa_exists: boolean;
  };
  debug_paths: {
    lock_file: string;
    transcript_file: string | null;
    last_error_file: string;
    controller_log_file: string;
  };
} {
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
    throw new Error(`Invalid issue number: ${String(issueNumber)}`);
  }
  const runtimeDir = resolveRuntimeDir(rootDir);
  const queueDir = path.join(runtimeDir, 'dispatch-queue');
  const board = readBoardSnapshot(rootDir);
  const boardItem = board?.items.find((i) => i.issueNumber === issueNumber) ?? null;
  const lease = readIssueLease(rootDir, issueNumber);
  const liveConversations =
    readJsonSafe<Record<string, ConversationLiveness>>(
      path.join(runtimeDir, 'live-conversations.json'),
    ) ?? {};
  const conversation =
    lease?.conversation_id && liveConversations[lease.conversation_id]
      ? liveConversations[lease.conversation_id] ?? null
      : null;

  const filterIssue = (list: QueueEnvelopeMeta[]): QueueEnvelopeMeta[] =>
    list.filter((e) => e.issue_number === issueNumber);

  const implPath = getWorktreePath(workspaceRoot, issueNumber, 'impl');
  const qaPath = getWorktreePath(workspaceRoot, issueNumber, 'qa');

  const brainRoot =
    process.env.THIENLABS_BRAIN_ROOT?.trim() ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  const convId = lease?.conversation_id;
  const transcriptPath =
    convId && /^[A-Za-z0-9_-]+$/.test(convId)
      ? path.join(brainRoot, convId, '.system_generated', 'logs', 'transcript.jsonl')
      : null;

  return {
    issue_number: issueNumber,
    board_item: boardItem,
    lease,
    conversation,
    phase_metrics: readPhaseMetrics(rootDir, { issueNumber }),
    gate_failures: readGateFailures(rootDir)
      .filter((g) => g.issue_number === issueNumber)
      .reverse(),
    envelopes: {
      pending: filterIssue(readQueueDirMeta(queueDir)),
      inflight: filterIssue(readQueueDirMeta(path.join(queueDir, 'inflight'))),
      failed: filterIssue(readQueueDirMeta(path.join(queueDir, 'failed'))),
      processed: filterIssue(readQueueDirMeta(path.join(queueDir, 'processed'), 150)).slice(-10).reverse(),
    },
    worktrees: {
      impl_path: implPath,
      impl_exists: fs.existsSync(implPath),
      qa_path: qaPath,
      qa_exists: fs.existsSync(qaPath),
    },
    debug_paths: {
      lock_file: path.join(runtimeDir, 'locks', `issue-${issueNumber}.lock.json`),
      transcript_file: transcriptPath && fs.existsSync(transcriptPath) ? transcriptPath : null,
      last_error_file: path.join(runtimeDir, 'last-error.json'),
      controller_log_file: path.join(runtimeDir, 'controller.log'),
    },
  };
}

export function forceReleaseIssueLease(
  rootDir: string,
  issueNumber: number,
): { released: boolean; previous_role?: string } {
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
    throw new Error(`Invalid issue number: ${String(issueNumber)}`);
  }
  const existing = readIssueLease(rootDir, issueNumber);
  if (!existing) {
    return { released: false };
  }
  const lockPath = path.join(resolveRuntimeDir(rootDir), 'locks', `issue-${issueNumber}.lock.json`);
  try {
    fs.unlinkSync(lockPath);
    return { released: true, previous_role: existing.role };
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return { released: false };
    }
    throw err;
  }
}
