import { execFileSync } from 'node:child_process';
import { type ProjectStatus, isProjectStatus } from './contracts.js';

export interface GhRunner {
  exec(args: string[]): string;
}

export const defaultGhRunner: GhRunner = {
  exec(args: string[]): string {
    return execFileSync('gh', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  },
};

export interface ProjectV2Config {
  owner: string;
  projectNumber: number;
  projectId: string;
  statusFieldId: string;
  iterationFieldId: string;
}

export const FERRY_PROJECT_CONFIG: ProjectV2Config = {
  owner: 'ThienNg65',
  projectNumber: 3,
  projectId: 'PVT_kwHOBrF1Mc4BrS04',
  statusFieldId: 'PVTSSF_lAHOBrF1Mc4BrS04zhpmMI0',
  iterationFieldId: 'PVTIF_lAHOBrF1Mc4BrS04zhpmMTA',
};

export interface GitHubIssue {
  number: number;
  title: string;
  body: string;
  state: string;
  labels: string[];
  updatedAt: string;
}

export interface GitHubComment {
  id: number;
  body: string;
  author: string;
  createdAt: string;
}

export interface GitHubPr {
  number: number;
  state: string;
  isDraft: boolean;
  baseRefName: string;
  mergeable: string;
  headRefOid: string;
  headRefName?: string;
  body: string;
  title: string;
}

export interface ProjectItemSummary {
  itemId: string;
  issueNumber: number;
  repo: string;
  title?: string;
  status: ProjectStatus | null;
  iteration: string | null;
}

function parseJsonObject(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected JSON object from gh CLI');
  }
  return parsed as Record<string, unknown>;
}

function parseJsonArray(raw: string): Record<string, unknown>[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error('Expected JSON array from gh CLI');
  }
  return parsed.filter(
    (item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item),
  );
}

export function getIssue(repo: string, issueNumber: number, runner: GhRunner = defaultGhRunner): GitHubIssue {
  const raw = runner.exec([
    'issue',
    'view',
    String(issueNumber),
    '--repo',
    repo,
    '--json',
    'number,title,body,state,labels,updatedAt',
  ]);
  const obj = parseJsonObject(raw);
  const rawLabels = Array.isArray(obj.labels) ? obj.labels : [];
  const labels = rawLabels
    .map((l) => (l && typeof l === 'object' && !Array.isArray(l) ? String((l as Record<string, unknown>).name ?? '') : ''))
    .filter(Boolean);

  return {
    number: Number(obj.number ?? issueNumber),
    title: String(obj.title ?? ''),
    body: String(obj.body ?? ''),
    state: String(obj.state ?? ''),
    labels,
    updatedAt: String(obj.updatedAt ?? ''),
  };
}

export function listIssueComments(
  repo: string,
  issueNumber: number,
  runner: GhRunner = defaultGhRunner,
): GitHubComment[] {
  const raw = runner.exec(['api', `repos/${repo}/issues/${issueNumber}/comments`, '--paginate']);
  return parseJsonArray(raw).map((c) => {
    const user = c.user && typeof c.user === 'object' && !Array.isArray(c.user)
      ? (c.user as Record<string, unknown>)
      : {};
    return {
      id: Number(c.id ?? 0),
      body: String(c.body ?? ''),
      author: String(user.login ?? ''),
      createdAt: String(c.created_at ?? ''),
    };
  });
}

export function postIssueComment(
  repo: string,
  issueNumber: number,
  body: string,
  runner: GhRunner = defaultGhRunner,
): void {
  runner.exec(['issue', 'comment', String(issueNumber), '--repo', repo, '--body', body]);
}

export function addIssueLabels(
  repo: string,
  issueNumber: number,
  labels: string[],
  runner: GhRunner = defaultGhRunner,
): void {
  if (labels.length === 0) return;
  runner.exec(['issue', 'edit', String(issueNumber), '--repo', repo, '--add-label', labels.join(',')]);
}

export function removeIssueLabel(
  repo: string,
  issueNumber: number,
  label: string,
  runner: GhRunner = defaultGhRunner,
): void {
  runner.exec(['issue', 'edit', String(issueNumber), '--repo', repo, '--remove-label', label]);
}

export function findLinkedPr(
  repo: string,
  issueNumber: number,
  runner: GhRunner = defaultGhRunner,
): GitHubPr | null {
  const raw = runner.exec([
    'pr',
    'list',
    '--repo',
    repo,
    '--state',
    'open',
    '--json',
    'number,state,isDraft,baseRefName,mergeable,headRefOid,headRefName,body,title',
    '--limit',
    '50',
  ]);
  const closesRegex = new RegExp(`(?:Closes|Fixes|Resolves)\\s+#${issueNumber}\\b`, 'i');
  const branchPrefix = `scrum/issue-${issueNumber}-`;
  for (const pr of parseJsonArray(raw)) {
    const body = String(pr.body ?? '');
    const headRefName = String(pr.headRefName ?? '');
    if (!closesRegex.test(body) && !headRefName.startsWith(branchPrefix)) continue;
    return {
      number: Number(pr.number ?? 0),
      state: String(pr.state ?? ''),
      isDraft: Boolean(pr.isDraft),
      baseRefName: String(pr.baseRefName ?? ''),
      mergeable: String(pr.mergeable ?? 'UNKNOWN'),
      headRefOid: String(pr.headRefOid ?? ''),
      headRefName: headRefName || undefined,
      body,
      title: String(pr.title ?? ''),
    };
  }
  return null;
}

export function classifyPrChecks(
  checks: Array<{ name: string; conclusion: string }>,
): {
  status: 'success' | 'pending' | 'failed' | 'none';
  failedNames: string[];
  pendingNames: string[];
} {
  if (checks.length === 0) {
    return { status: 'none', failedNames: [], pendingNames: [] };
  }
  const alwaysRequired = new Set(['conventional-title', 'checks', 'remote-shell-integration']);
  const pendingStates = new Set([
    'PENDING',
    'QUEUED',
    'IN_PROGRESS',
    'EXPECTED',
    'WAITING',
    'REQUESTED',
  ]);
  const failedNames: string[] = [];
  const pendingNames: string[] = [];

  for (const c of checks) {
    const conclusion = c.conclusion.toUpperCase();
    if (pendingStates.has(conclusion)) {
      pendingNames.push(c.name);
      continue;
    }
    if (alwaysRequired.has(c.name)) {
      if (conclusion !== 'SUCCESS') failedNames.push(c.name);
    } else if (conclusion !== 'SUCCESS' && conclusion !== 'SKIPPED' && conclusion !== 'NEUTRAL') {
      failedNames.push(c.name);
    }
  }

  if (failedNames.length > 0) {
    return { status: 'failed', failedNames, pendingNames };
  }
  if (pendingNames.length > 0) {
    return { status: 'pending', failedNames, pendingNames };
  }
  return { status: 'success', failedNames, pendingNames };
}

export function getPrChecks(
  repo: string,
  prNumber: number,
  runner: GhRunner = defaultGhRunner,
): Array<{ name: string; conclusion: string }> {
  const raw = runner.exec(['pr', 'checks', String(prNumber), '--repo', repo, '--json', 'name,state']);
  return parseJsonArray(raw).map((c) => ({
    name: String(c.name ?? ''),
    conclusion: String(c.state ?? ''),
  }));
}

export function getPrCommitMessages(
  repo: string,
  prNumber: number,
  runner: GhRunner = defaultGhRunner,
): string[] {
  const raw = runner.exec(['pr', 'view', String(prNumber), '--repo', repo, '--json', 'commits']);
  const obj = parseJsonObject(raw);
  const commits = Array.isArray(obj.commits) ? obj.commits : [];
  return commits
    .filter((c): c is Record<string, unknown> => Boolean(c) && typeof c === 'object' && !Array.isArray(c))
    .map((c) => {
      const headline = String(c.messageHeadline ?? '');
      const body = String(c.messageBody ?? '');
      return body ? `${headline}\n\n${body}` : headline;
    });
}

export function squashMergePr(
  repo: string,
  prNumber: number,
  runner: GhRunner = defaultGhRunner,
): void {
  runner.exec(['pr', 'merge', String(prNumber), '--repo', repo, '--squash', '--delete-branch']);
}

export function resolveProjectStatusOptions(
  config: ProjectV2Config,
  runner: GhRunner = defaultGhRunner,
): Record<string, string> {
  const raw = runner.exec(['project', 'field-list', String(config.projectNumber), '--owner', config.owner, '--format', 'json']);
  const obj = parseJsonObject(raw);
  const fields = Array.isArray(obj.fields) ? obj.fields : [];
  const optionsMap: Record<string, string> = {};

  for (const f of fields) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) continue;
    const field = f as Record<string, unknown>;
    if (String(field.id ?? '') !== config.statusFieldId && String(field.name ?? '') !== 'Status') continue;
    const options = Array.isArray(field.options) ? field.options : [];
    for (const opt of options) {
      if (!opt || typeof opt !== 'object' || Array.isArray(opt)) continue;
      const o = opt as Record<string, unknown>;
      const name = String(o.name ?? '');
      const id = String(o.id ?? '');
      if (name && id) optionsMap[name] = id;
    }
  }
  return optionsMap;
}

export function listProjectItems(
  config: ProjectV2Config,
  runner: GhRunner = defaultGhRunner,
): ProjectItemSummary[] {
  const raw = runner.exec([
    'project',
    'item-list',
    String(config.projectNumber),
    '--owner',
    config.owner,
    '--limit',
    '500',
    '--format',
    'json',
  ]);
  const obj = parseJsonObject(raw);
  const items = Array.isArray(obj.items) ? obj.items : [];
  const results: ProjectItemSummary[] = [];

  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const content = rec.content && typeof rec.content === 'object' && !Array.isArray(rec.content)
      ? (rec.content as Record<string, unknown>)
      : {};
    const issueNumber = Number(content.number ?? 0);
    if (!Number.isInteger(issueNumber) || issueNumber <= 0) continue;

    const rawStatus = rec.status;
    const status = isProjectStatus(rawStatus) ? rawStatus : null;
    const iterObj = rec.iteration && typeof rec.iteration === 'object' && !Array.isArray(rec.iteration)
      ? (rec.iteration as Record<string, unknown>)
      : null;
    const iteration = iterObj ? String(iterObj.title ?? '') : typeof rec.iteration === 'string' ? rec.iteration : null;

    const rawTitle = rec.title ?? content.title;
    const title = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim() : undefined;

    results.push({
      itemId: String(rec.id ?? ''),
      issueNumber,
      repo: String(content.repository ?? ''),
      title,
      status,
      iteration: iteration || null,
    });
  }
  return results;
}

export function updateProjectItemStatus(
  config: ProjectV2Config,
  itemId: string,
  optionId: string,
  runner: GhRunner = defaultGhRunner,
): void {
  const query =
    'mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) { updateProjectV2ItemFieldValue(input: { projectId: $projectId, itemId: $itemId, fieldId: $fieldId, value: { singleSelectOptionId: $optionId } }) { projectV2Item { id } } }';
  runner.exec([
    'api',
    'graphql',
    '-f',
    `query=${query}`,
    '-F',
    `projectId=${config.projectId}`,
    '-F',
    `itemId=${itemId}`,
    '-F',
    `fieldId=${config.statusFieldId}`,
    '-F',
    `optionId=${optionId}`,
  ]);
}

export function listOpenIssues(
  repo: string,
  limit = 50,
  runner: GhRunner = defaultGhRunner,
): GitHubIssue[] {
  const raw = runner.exec([
    'issue',
    'list',
    '--repo',
    repo,
    '--state',
    'open',
    '--limit',
    String(limit),
    '--json',
    'number,title,body,state,labels,updatedAt',
  ]);
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  const results: GitHubIssue[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const num = Number(obj.number ?? 0);
    if (!Number.isInteger(num) || num <= 0) continue;
    const rawLabels = Array.isArray(obj.labels) ? obj.labels : [];
    const labels = rawLabels
      .map((l) =>
        l && typeof l === 'object' && !Array.isArray(l)
          ? String((l as Record<string, unknown>).name ?? '')
          : typeof l === 'string'
            ? l
            : '',
      )
      .filter(Boolean);
    results.push({
      number: num,
      title: String(obj.title ?? ''),
      body: String(obj.body ?? ''),
      state: String(obj.state ?? 'OPEN'),
      labels,
      updatedAt: String(obj.updatedAt ?? ''),
    });
  }
  return results;
}

export function addIssueToProject(
  config: ProjectV2Config,
  repo: string,
  issueNumber: number,
  runner: GhRunner = defaultGhRunner,
): string {
  const raw = runner.exec([
    'project',
    'item-add',
    String(config.projectNumber),
    '--owner',
    config.owner,
    '--url',
    `https://github.com/${repo}/issues/${issueNumber}`,
    '--format',
    'json',
  ]);
  const obj = parseJsonObject(raw);
  const id = String(obj.id ?? '').trim();
  if (!id) {
    throw new Error(`gh project item-add did not return an item id for ${repo}#${issueNumber}`);
  }
  return id;
}

export function resolveActiveIteration(
  config: ProjectV2Config,
  nowMs = Date.now(),
  runner: GhRunner = defaultGhRunner,
): { id: string; title: string } | null {
  const query =
    'query($projectId: ID!) { node(id: $projectId) { ... on ProjectV2 { field(name: "Iteration") { ... on ProjectV2IterationField { configuration { iterations { id title startDate duration } } } } } } }';
  const raw = runner.exec(['api', 'graphql', '-f', `query=${query}`, '-F', `projectId=${config.projectId}`]);
  const parsed = parseJsonObject(raw);
  const data = parsed.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const node = (data as Record<string, unknown>).node;
  if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
  const field = (node as Record<string, unknown>).field;
  if (!field || typeof field !== 'object' || Array.isArray(field)) return null;
  const conf = (field as Record<string, unknown>).configuration;
  if (!conf || typeof conf !== 'object' || Array.isArray(conf)) return null;
  const rawIterations = (conf as Record<string, unknown>).iterations;
  if (!Array.isArray(rawIterations) || rawIterations.length === 0) return null;

  let firstValid: { id: string; title: string } | null = null;
  for (const item of rawIterations) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const it = item as Record<string, unknown>;
    const id = String(it.id ?? '').trim();
    const title = String(it.title ?? '').trim();
    if (!id || !title) continue;
    if (!firstValid) firstValid = { id, title };
    const startMs = Date.parse(String(it.startDate ?? ''));
    const durationDays = Number(it.duration ?? 7);
    if (Number.isFinite(startMs) && Number.isFinite(durationDays) && durationDays > 0) {
      const endMs = startMs + durationDays * 86_400_000;
      if (nowMs >= startMs && nowMs < endMs) {
        return { id, title };
      }
    }
  }
  return firstValid;
}

export function updateProjectItemIteration(
  config: ProjectV2Config,
  itemId: string,
  iterationId: string,
  runner: GhRunner = defaultGhRunner,
): void {
  const query =
    'mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $iterationId: String!) { updateProjectV2ItemFieldValue(input: { projectId: $projectId, itemId: $itemId, fieldId: $fieldId, value: { iterationId: $iterationId } }) { projectV2Item { id } } }';
  runner.exec([
    'api',
    'graphql',
    '-f',
    `query=${query}`,
    '-F',
    `projectId=${config.projectId}`,
    '-F',
    `itemId=${itemId}`,
    '-F',
    `fieldId=${config.iterationFieldId}`,
    '-F',
    `iterationId=${iterationId}`,
  ]);
}
