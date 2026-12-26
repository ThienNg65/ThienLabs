import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const queueDirFlagIdx = args.indexOf('--queue-dir');
const rootDir = 'C:\\projects\\ThienLabs';
const runtimeDir = path.join(rootDir, 'runtime');
const queueDir =
  queueDirFlagIdx >= 0 && args[queueDirFlagIdx + 1]
    ? path.resolve(args[queueDirFlagIdx + 1])
    : path.join(runtimeDir, 'dispatch-queue');
const inflightDir = path.join(queueDir, 'inflight');
const processedDir = path.join(queueDir, 'processed');
const failedDir = path.join(queueDir, 'failed');
const locksDir = path.join(runtimeDir, 'locks');
const doneIssuesDir = path.join(runtimeDir, 'done-issues');
const controllerLockPath = path.join(locksDir, 'controller.lock.json');
const livenessPath = path.join(runtimeDir, 'live-conversations.json');
const lastReconcilePath = path.join(runtimeDir, 'last-reconcile.json');
const lastControllerPath = path.join(runtimeDir, 'last-controller.json');
const lastErrorPath = path.join(runtimeDir, 'last-error.json');
const controllerLogPath = path.join(runtimeDir, 'controller.log');
const lastRetroSprintPath = path.join(runtimeDir, 'last-retro-sprint.txt');

const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387';
const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
const projectId = process.env.ANTIGRAVITY_PROJECT_ID || 'cf4a5b19-d687-4ef7-97f2-484868fdf627';
const selfConversationId = process.env.ANTIGRAVITY_CONVERSATION_ID || '';

const archiveIdleHours = Number(process.env.THIENLABS_ARCHIVE_IDLE_HOURS || 2);
const deleteArchivedDays = Number(process.env.THIENLABS_DELETE_ARCHIVED_DAYS || 7);
const deleteDoneImmediately = process.env.THIENLABS_DELETE_DONE_IMMEDIATELY === '1';

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function acquireControllerLock() {
  fs.mkdirSync(locksDir, { recursive: true });
  const nowMs = Date.now();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(controllerLockPath, 'wx');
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
      if (!err || err.code !== 'EEXIST') throw err;
      try {
        const existing = JSON.parse(fs.readFileSync(controllerLockPath, 'utf8'));
        const expiresMs = Date.parse(existing.expires_at);
        const expired = Number.isFinite(expiresMs) && nowMs > expiresMs;
        if (expired || !isPidAlive(existing.pid)) {
          fs.unlinkSync(controllerLockPath);
          continue;
        }
      } catch {
        fs.unlinkSync(controllerLockPath);
        continue;
      }
      return false;
    }
  }
  return false;
}

function releaseControllerLock() {
  try {
    if (!fs.existsSync(controllerLockPath)) return;
    const existing = JSON.parse(fs.readFileSync(controllerLockPath, 'utf8'));
    if (existing.pid === process.pid) {
      fs.unlinkSync(controllerLockPath);
    }
  } catch {
    try {
      fs.unlinkSync(controllerLockPath);
    } catch {
      return;
    }
  }
}

function appendControllerLog(entry) {
  fs.mkdirSync(runtimeDir, { recursive: true });
  const existing = fs.existsSync(controllerLogPath)
    ? fs.readFileSync(controllerLogPath, 'utf8').split(/\r?\n/).filter(Boolean)
    : [];
  existing.push(JSON.stringify(entry));
  const trimmed = existing.slice(-500);
  fs.writeFileSync(controllerLogPath, trimmed.join('\n') + '\n', 'utf8');
}

function computeCurrentSprintId(nowMs = Date.now()) {
  const vnMs = nowMs + 7 * 3_600_000;
  const vnDate = new Date(vnMs);
  const utcDay = vnDate.getUTCDay();
  const daysSinceMonday = utcDay === 0 ? 6 : utcDay - 1;
  const monday = new Date(vnMs - daysSinceMonday * 86_400_000);
  const year = monday.getUTCFullYear() % 100;
  const month = monday.getUTCMonth() + 1;
  const mondayDate = monday.getUTCDate();
  const letters = ['A', 'B', 'C', 'D', 'E'];
  const idx = Math.min(4, Math.max(0, Math.floor((mondayDate - 1) / 7)));
  return `${String(year).padStart(2, '0')}.${String(month).padStart(2, '0')}.${letters[idx]}`;
}

async function callConversationService(method, bodyObj) {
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
  return res.json();
}

async function fetchScrumConversations() {
  if (!csrfToken) return [];
  const data = await callConversationService('ListConversations', {
    pageSize: 100,
    tags: ['ferry-scrum'],
    includeArchived: true,
  });
  return data?.conversations || [];
}

async function sweepScrumConversations(conversations) {
  const archived = [];
  const deleted = [];
  const nowMs = Date.now();
  const archiveCutoffMs = nowMs - archiveIdleHours * 3_600_000;
  const deleteCutoffMs = nowMs - deleteArchivedDays * 86_400_000;

  for (const conv of conversations) {
    const id = conv.id;
    if (!id || id === selfConversationId) continue;
    const tags = conv.metadata?.tags || [];
    if (!tags.includes('ferry-scrum')) continue;
    if (conv.state?.runState !== 'RUN_STATE_IDLE') continue;

    const updateMs = Date.parse(conv.state?.updateTime || conv.metadata?.createTime || '');
    const isArchived = Boolean(conv.annotations?.archived);
    const issueTag = tags.find((t) => /^issue-\d+$/.test(t));
    const isDoneStory = Boolean(
      issueTag && fs.existsSync(path.join(doneIssuesDir, `${issueTag}.json`)),
    );
    const title = conv.annotations?.title || conv.state?.summary || id;

    if (
      (deleteDoneImmediately && isDoneStory) ||
      (isArchived && Number.isFinite(updateMs) && updateMs < deleteCutoffMs)
    ) {
      if (!dryRun) {
        await callConversationService('DeleteConversation', { conversationId: id });
      }
      deleted.push({ id, title, reason: isDoneStory ? 'done_story' : 'archived_ttl' });
      continue;
    }

    if (!isArchived && (isDoneStory || (Number.isFinite(updateMs) && updateMs < archiveCutoffMs))) {
      if (!dryRun) {
        await callConversationService('UpdateConversation', {
          conversationId: id,
          annotations: { archived: true },
        });
      }
      archived.push({ id, title, reason: isDoneStory ? 'done_story' : 'idle_ttl' });
    }
  }

  return { archived, deleted };
}

function releaseLeaseForFailedDrain(issueNumber) {
  const lockPath = path.join(locksDir, `issue-${issueNumber}.lock.json`);
  try {
    if (fs.existsSync(lockPath)) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    return;
  }
}

async function main() {
  if (!dryRun && !acquireControllerLock()) {
    const skipped = {
      timestamp: new Date().toISOString(),
      status: 'skipped_locked',
    };
    appendControllerLog(skipped);
    console.log(JSON.stringify(skipped, null, 2));
    return;
  }

  try {
    let conversations = [];
    let livenessAvailable = false;
    try {
      conversations = await fetchScrumConversations();
      livenessAvailable = Boolean(csrfToken);
    } catch {
      conversations = [];
      livenessAvailable = false;
    }

    const livenessMap = {};
    for (const conv of conversations) {
      if (!conv.id) continue;
      livenessMap[conv.id] = {
        runState: conv.state?.runState || 'RUN_STATE_UNSPECIFIED',
        exists: true,
        updateTime: conv.state?.updateTime || undefined,
      };
    }

    if (!dryRun && livenessAvailable) {
      fs.mkdirSync(runtimeDir, { recursive: true });
      fs.writeFileSync(livenessPath, JSON.stringify(livenessMap, null, 2), 'utf8');
    }

    let reconcileSummary = { skipped: true };
    if (!dryRun) {
      const cliPath = path.join(rootDir, 'dist', 'cli.js');
      if (fs.existsSync(cliPath)) {
        const reconcileArgs = [cliPath, 'watchdog', 'reconcile'];
        if (livenessAvailable && fs.existsSync(livenessPath)) {
          reconcileArgs.push('--liveness-file', livenessPath);
        }
        try {
          const rawOut = execFileSync(process.execPath, reconcileArgs, {
            cwd: rootDir,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 120_000,
            windowsHide: true,
          });
          reconcileSummary = JSON.parse(rawOut);
        } catch (err) {
          reconcileSummary = {
            error: err instanceof Error ? err.message : String(err),
          };
        }
        fs.mkdirSync(runtimeDir, { recursive: true });
        fs.writeFileSync(
          lastReconcilePath,
          JSON.stringify(
            {
              timestamp: new Date().toISOString(),
              ...reconcileSummary,
            },
            null,
            2,
          ),
          'utf8',
        );
      }
    }

    const files = fs.existsSync(queueDir)
      ? fs
          .readdirSync(queueDir, { withFileTypes: true })
          .filter((e) => e.isFile() && e.name.endsWith('.json'))
          .map((e) => e.name)
          .sort()
      : [];

    const items = [];
    const drainErrors = [];

    for (const file of files) {
      const fullPath = path.join(queueDir, file);
      let envelope;
      try {
        envelope = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      } catch (err) {
        drainErrors.push({ file, error: err instanceof Error ? err.message : String(err) });
        continue;
      }

      const model =
        typeof envelope.model === 'string' && envelope.model.trim()
          ? envelope.model.trim()
          : envelope.role === 'dev-planner'
            ? 'gemini-pro-orchestrator'
            : envelope.role === 'dev-reviewer'
              ? 'gemini-4-neon-high'
              : 'gemini-helium-medium';
      const title = `[Ferry #${envelope.issue_number}] ${envelope.role} (${envelope.sprint})`;
      const tags = ['ferry-scrum', String(envelope.role), `issue-${envelope.issue_number}`];
      const promptText = `${envelope.system_instruction}\n\n${envelope.prompt}`;

      if (dryRun) {
        items.push({
          run_id: envelope.run_id,
          issue_number: envelope.issue_number,
          role: envelope.role,
          model,
          title,
          dry_run: true,
        });
        continue;
      }

      fs.mkdirSync(inflightDir, { recursive: true });
      const inflightPath = path.join(inflightDir, file);
      fs.renameSync(fullPath, inflightPath);

      try {
        const created = await callConversationService('CreateConversation', {
          projectId,
          title,
          tags,
          model,
          prompt: [{ text: promptText }],
        });
        const conversationId = created?.conversation?.id ?? null;

        const lockPath = path.join(locksDir, `issue-${envelope.issue_number}.lock.json`);
        if (conversationId && fs.existsSync(lockPath)) {
          const lockObj = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
          lockObj.conversation_id = conversationId;
          fs.writeFileSync(lockPath, JSON.stringify(lockObj, null, 2), 'utf8');
        }

        fs.mkdirSync(processedDir, { recursive: true });
        fs.renameSync(inflightPath, path.join(processedDir, file));

        items.push({
          run_id: envelope.run_id,
          issue_number: envelope.issue_number,
          role: envelope.role,
          model,
          conversation_id: conversationId,
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const attempts = Number(envelope._drain_attempts || 0) + 1;
        envelope._drain_attempts = attempts;
        envelope._last_drain_error = errMsg;
        if (attempts >= 3) {
          fs.mkdirSync(failedDir, { recursive: true });
          fs.writeFileSync(path.join(failedDir, file), JSON.stringify(envelope, null, 2), 'utf8');
          fs.unlinkSync(inflightPath);
          releaseLeaseForFailedDrain(envelope.issue_number);
        } else {
          fs.writeFileSync(fullPath, JSON.stringify(envelope, null, 2), 'utf8');
          fs.unlinkSync(inflightPath);
        }
        drainErrors.push({ file, issue_number: envelope.issue_number, attempts, error: errMsg });
      }
    }

    const swept = await sweepScrumConversations(conversations);

    let retroResult = null;
    if (!dryRun) {
      const nowMs = Date.now();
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
          const cliPath = path.join(rootDir, 'dist', 'cli.js');
          if (fs.existsSync(cliPath)) {
            try {
              const rawRetro = execFileSync(
                process.execPath,
                [cliPath, 'watchdog', 'retro', '--sprint', currentSprint],
                {
                  cwd: rootDir,
                  encoding: 'utf8',
                  stdio: ['ignore', 'pipe', 'pipe'],
                  timeout: 60_000,
                  windowsHide: true,
                },
              );
              retroResult = JSON.parse(rawRetro);
              fs.writeFileSync(lastRetroSprintPath, currentSprint, 'utf8');
            } catch (err) {
              retroResult = { error: err instanceof Error ? err.message : String(err) };
            }
          }
        }
      }
    }

    const summary = {
      timestamp: new Date().toISOString(),
      reconcile: reconcileSummary,
      drained: items.length,
      drain_errors: drainErrors,
      items,
      swept,
      retro: retroResult,
    };

    if (!dryRun) {
      fs.mkdirSync(runtimeDir, { recursive: true });
      fs.writeFileSync(lastControllerPath, JSON.stringify(summary, null, 2), 'utf8');
      appendControllerLog({
        timestamp: summary.timestamp,
        activeWip: reconcileSummary.activeWip ?? null,
        actions: Array.isArray(reconcileSummary.actions) ? reconcileSummary.actions.length : 0,
        reaped: Array.isArray(reconcileSummary.reapedLeases) ? reconcileSummary.reapedLeases.length : 0,
        drained: items.length,
        drainErrors: drainErrors.length,
        archived: swept.archived.length,
        deleted: swept.deleted.length,
      });
    }

    console.log(JSON.stringify(summary, null, 2));
  } catch (err) {
    const errRecord = {
      timestamp: new Date().toISOString(),
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    };
    if (!dryRun) {
      fs.mkdirSync(runtimeDir, { recursive: true });
      fs.writeFileSync(lastErrorPath, JSON.stringify(errRecord, null, 2), 'utf8');
      appendControllerLog({ timestamp: errRecord.timestamp, error: errRecord.message });
    }
    console.error(JSON.stringify(errRecord, null, 2));
    process.exitCode = 1;
  } finally {
    if (!dryRun) {
      releaseControllerLock();
    }
  }
}

await main();
