import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const queueDirFlagIdx = args.indexOf('--queue-dir');
const rootDir = 'C:\\projects\\ThienLabs';
const queueDir =
  queueDirFlagIdx >= 0 && args[queueDirFlagIdx + 1]
    ? path.resolve(args[queueDirFlagIdx + 1])
    : path.join(rootDir, 'runtime', 'dispatch-queue');
const processedDir = path.join(queueDir, 'processed');
const locksDir = path.join(rootDir, 'runtime', 'locks');
const doneIssuesDir = path.join(rootDir, 'runtime', 'done-issues');

const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387';
const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
const projectId = process.env.ANTIGRAVITY_PROJECT_ID || 'cf4a5b19-d687-4ef7-97f2-484868fdf627';
const selfConversationId = process.env.ANTIGRAVITY_CONVERSATION_ID || '';

const archiveIdleHours = Number(process.env.THIENLABS_ARCHIVE_IDLE_HOURS || 2);
const deleteArchivedDays = Number(process.env.THIENLABS_DELETE_ARCHIVED_DAYS || 7);
const deleteDoneImmediately = process.env.THIENLABS_DELETE_DONE_IMMEDIATELY === '1';
const reconcileIntervalMs = Number(process.env.THIENLABS_RECONCILE_INTERVAL_MS || 300_000);
const lastReconcilePath = path.join(rootDir, 'runtime', 'last-reconcile.txt');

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

async function sweepScrumConversations() {
  const archived = [];
  const deleted = [];
  const nowMs = Date.now();
  const archiveCutoffMs = nowMs - archiveIdleHours * 3_600_000;
  const deleteCutoffMs = nowMs - deleteArchivedDays * 86_400_000;

  let conversations = [];
  try {
    const data = await callConversationService('ListConversations', {
      pageSize: 100,
      tags: ['ferry-scrum'],
      includeArchived: true,
    });
    conversations = data?.conversations || [];
  } catch {
    return { archived, deleted };
  }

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

let reconcileSummary = { skipped: true };
if (!dryRun) {
  const cliPath = path.join(rootDir, 'dist', 'cli.js');
  if (fs.existsSync(cliPath)) {
    const lastMs = fs.existsSync(lastReconcilePath)
      ? Number(fs.readFileSync(lastReconcilePath, 'utf8').trim())
      : 0;
    const nowMs = Date.now();
    if (!Number.isFinite(lastMs) || nowMs - lastMs >= reconcileIntervalMs) {
      fs.mkdirSync(path.dirname(lastReconcilePath), { recursive: true });
      fs.writeFileSync(lastReconcilePath, String(nowMs), 'utf8');
      try {
        const rawOut = execFileSync(process.execPath, [cliPath, 'watchdog', 'reconcile'], {
          cwd: rootDir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 90_000,
          windowsHide: true,
        });
        reconcileSummary = JSON.parse(rawOut);
      } catch (err) {
        reconcileSummary = {
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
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

for (const file of files) {
  const fullPath = path.join(queueDir, file);
  const envelope = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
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
  fs.renameSync(fullPath, path.join(processedDir, file));

  items.push({
    run_id: envelope.run_id,
    issue_number: envelope.issue_number,
    role: envelope.role,
    model,
    conversation_id: conversationId,
  });
}

const swept = await sweepScrumConversations();
const summary = {
  timestamp: new Date().toISOString(),
  reconcile: reconcileSummary,
  drained: items.length,
  items,
  swept,
};
if (!dryRun) {
  const summaryPath = path.join(rootDir, 'runtime', 'last-drainer.json');
  fs.mkdirSync(path.dirname(summaryPath), { recursive: true });
  fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2), 'utf8');
}

console.log(JSON.stringify(summary, null, 2));
