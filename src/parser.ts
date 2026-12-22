import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  type ClassificationTier,
  type ExternalRepoEntry,
  type IssueCheckpoint,
  type IssueLedgerSections,
  type ProjectRegistryEntry,
  type QaTestRow,
  type QaTestTableSummary,
  assertIssueCheckpoint,
  isClassificationTier,
} from './contracts.js';

export interface ParsedMarkdown {
  filePath: string;
  hasFrontmatter: boolean;
  frontmatter: Record<string, unknown> | null;
  body: string;
}

export function parseMarkdownFile(filePath: string): ParsedMarkdown {
  const raw = fs.readFileSync(filePath, 'utf8');
  return parseMarkdownContent(raw, filePath);
}

export function parseMarkdownContent(raw: string, filePath = '<memory>'): ParsedMarkdown {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    if (raw.startsWith('---\n') || raw.startsWith('---\r\n')) {
      throw new Error(`${filePath}: malformed YAML frontmatter (missing closing ---)`);
    }
    return { filePath, hasFrontmatter: false, frontmatter: null, body: raw };
  }
  const yamlText = match[1] ?? '';
  const body = match[2] ?? '';
  const parsed = parseYaml(yamlText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${filePath}: frontmatter must be a YAML mapping`);
  }
  return {
    filePath,
    hasFrontmatter: true,
    frontmatter: parsed as Record<string, unknown>,
    body,
  };
}

export function extractRelativeLinks(markdown: string): string[] {
  // Strip fenced code blocks before scanning for Markdown links
  const stripped = markdown.replace(/```[\s\S]*?```/g, '');
  const links: string[] = [];
  const regex = /\[[^\]]+\]\(([^)]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(stripped)) !== null) {
    const rawTarget = (match[1] ?? '').split('#')[0]?.trim() ?? '';
    if (!rawTarget || /^(https?:|mailto:)/i.test(rawTarget)) {
      continue;
    }
    links.push(rawTarget);
  }
  return links;
}

export function parseProjectRegistry(rootDir: string): ProjectRegistryEntry[] {
  const registryPath = path.join(rootDir, 'organization', 'project-registry.md');
  const { body } = parseMarkdownFile(registryPath);
  const entries: ProjectRegistryEntry[] = [];

  for (const line of body.split(/\r?\n/)) {
    if (!line.trim().startsWith('|')) continue;
    const cols = line
      .split('|')
      .slice(1, -1)
      .map((c) => c.trim());
    if (cols.length < 5) continue;
    const idCol = cols[0] ?? '';
    if (idCol === '`project_id`' || idCol.startsWith('---')) continue;

    const projectId = idCol.replace(/`/g, '').trim();
    const name = (cols[1] ?? '').trim();
    const status = (cols[2] ?? '').replace(/`/g, '').trim();
    const linkMatch = (cols[3] ?? '').match(/\(([^)]+)\)/);
    const relContextPath = linkMatch?.[1] ?? '';
    const contextPath = path.resolve(path.dirname(registryPath), relContextPath);

    const externalRepos: ExternalRepoEntry[] = [];
    const workspaceRoot = process.env.THIENLABS_WORKSPACE_ROOT?.trim();
    const repoMatches = (cols[4] ?? '').matchAll(/`([^`]+)`\s*\(`([^`]+)`\)/g);
    for (const rm of repoMatches) {
      const rawRepoPath = rm[1]?.trim() ?? '';
      const cls = rm[2]?.trim() ?? '';
      if (rawRepoPath && isClassificationTier(cls)) {
        const effectivePath = workspaceRoot
          ? path.join(workspaceRoot, path.win32.basename(rawRepoPath))
          : rawRepoPath;
        externalRepos.push({ localPath: path.resolve(effectivePath), classification: cls as ClassificationTier });
      }
    }

    entries.push({
      project_id: projectId,
      name,
      status,
      context_path: contextPath,
      external_repos: externalRepos,
    });
  }

  return entries;
}

export function computePlanHash(planSection: string): string {
  const normalized = planSection.replace(/\r\n/g, '\n').trim();
  const digest = crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
  return `sha256:${digest.slice(0, 16)}`;
}

function extractMarkedSection(body: string, name: 'story' | 'ac' | 'plan' | 'qa'): string | null {
  const pattern = new RegExp(
    `<!--\\s*thienlabs-section:${name}:start\\s*-->([\\s\\S]*?)<!--\\s*thienlabs-section:${name}:end\\s*-->`,
  );
  const match = body.match(pattern);
  if (!match) return null;
  return (match[1] ?? '').replace(/\r\n/g, '\n').trim();
}

export function parseIssueSections(body: string): IssueLedgerSections {
  const story = extractMarkedSection(body, 'story');
  const ac = extractMarkedSection(body, 'ac');
  const plan = extractMarkedSection(body, 'plan');
  const qa = extractMarkedSection(body, 'qa');
  return {
    story,
    ac,
    plan,
    qa,
    plan_hash: plan !== null ? computePlanHash(plan) : null,
  };
}

export function parseCheckpointComment(commentBody: string): IssueCheckpoint | null {
  if (!/<!--\s*thienlabs-checkpoint:v1\s*-->/.test(commentBody)) {
    return null;
  }
  const match = commentBody.match(/<!--\s*thienlabs-checkpoint:v1\s*-->[\s\S]*?```ya?ml\r?\n([\s\S]*?)\r?\n```/);
  if (!match) {
    throw new Error('Checkpoint comment missing fenced yaml block');
  }
  const parsed = parseYaml(match[1] ?? '');
  return assertIssueCheckpoint(parsed, 'comment:thienlabs-checkpoint:v1');
}

export function parseQaTestTable(qaSection: string): QaTestTableSummary {
  const rows: QaTestRow[] = [];
  const categories = new Set<string>();

  for (const line of qaSection.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) continue;
    const cols = trimmed
      .split('|')
      .slice(1, -1)
      .map((c) => c.trim());
    if (cols.length < 7) continue;
    const tcId = cols[0] ?? '';
    if (!tcId || tcId === 'TC ID' || /^-+$/.test(tcId)) continue;

    const rawStatus = (cols[6] ?? '').toUpperCase();
    const status: QaTestRow['status'] =
      rawStatus === 'PASS' ? 'PASS' : rawStatus === 'FAIL' ? 'FAIL' : 'PENDING';
    const category = cols[1] ?? '';
    if (category) categories.add(category);

    rows.push({
      tc_id: tcId,
      category,
      scenario: cols[2] ?? '',
      preconditions: cols[3] ?? '',
      steps: cols[4] ?? '',
      expected_result: cols[5] ?? '',
      status,
    });
  }

  return {
    total: rows.length,
    passed: rows.filter((r) => r.status === 'PASS').length,
    failed: rows.filter((r) => r.status === 'FAIL').length,
    pending: rows.filter((r) => r.status === 'PENDING').length,
    categories: Array.from(categories),
    rows,
  };
}
