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

const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387';
const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
const projectId = process.env.ANTIGRAVITY_PROJECT_ID || 'cf4a5b19-d687-4ef7-97f2-484868fdf627';
const selfConversationId = process.env.ANTIGRAVITY_CONVERSATION_ID || '';

async function archiveSelfIfEmpty() {
  if (dryRun || !selfConversationId) return;
  try {
    await fetch(`http://${lsAddress}/product.v1.ConversationService/UpdateConversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken,
      },
      body: JSON.stringify({
        conversationId: selfConversationId,
        annotations: { archived: true },
      }),
    });
  } catch {
    // best-effort archive
  }
}

if (!fs.existsSync(queueDir)) {
  await archiveSelfIfEmpty();
  console.log(JSON.stringify({ drained: 0, items: [] }));
  process.exit(0);
}

const files = fs
  .readdirSync(queueDir, { withFileTypes: true })
  .filter((e) => e.isFile() && e.name.endsWith('.json'))
  .map((e) => e.name)
  .sort();

if (files.length === 0) {
  await archiveSelfIfEmpty();
  console.log(JSON.stringify({ drained: 0, items: [] }));
  process.exit(0);
}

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

  const res = await fetch(
    `http://${lsAddress}/product.v1.ConversationService/CreateConversation`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken,
      },
      body: JSON.stringify({
        projectId,
        title,
        tags,
        model,
        prompt: [{ text: promptText }],
      }),
    },
  );

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`CreateConversation failed (${res.status}): ${errText}`);
  }

  const created = await res.json();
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

console.log(JSON.stringify({ drained: items.length, items }, null, 2));
