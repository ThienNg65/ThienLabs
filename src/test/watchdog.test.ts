import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { computeCurrentSprintId } from '../contracts.js';
import type { GhRunner } from '../github.js';
import { acquireIssueLease, acquireQaDockerMutex, collectLocalTranscriptMetrics, readIssueLease, reapStaleLeases } from '../ledger.js';
import { computePlanHash } from '../parser.js';
import {
  type ScrumEventPayload,
  handleScrumEvent,
  reconcileProject,
  validateIssueDoDFromGitHub,
  validateIssueDoRFromGitHub,
} from '../watchdog.js';

const HEAD_SHA = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b';

function makeCheckpointBody(opts: {
  role: string;
  phase: string;
  result: string;
  retryCount?: number;
  headSha?: string | null;
  planHash?: string | null;
  syncTarget?: string | null;
  resumeStatus?: string | null;
}): string {
  return `<!-- thienlabs-checkpoint:v1 -->
\`\`\`yaml
schema_version: 1
event_id: "ev-1"
issue_number: 42
sprint: "26.12.C"
role: "${opts.role}"
phase: "${opts.phase}"
result: "${opts.result}"
pr_number: 388
head_sha: ${opts.headSha === null ? 'null' : `"${opts.headSha ?? HEAD_SHA}"`}
plan_hash: ${opts.planHash === null ? 'null' : `"${opts.planHash ?? 'sha256:4e07408562bedb8b'}"`}
retry_count: ${opts.retryCount ?? 0}
sync_target_role: ${opts.syncTarget ? `"${opts.syncTarget}"` : 'null'}
resume_status: ${opts.resumeStatus ? `"${opts.resumeStatus}"` : 'null'}
evidence:
  - "Verified step"
next_action: "Proceed"
\`\`\`
`;
}

function makeMockRunner(state: {
  items: Array<{ id: string; status: string; iteration?: string; number: number }>;
  comments?: string[];
  issueBody?: string;
  issueLabels?: string[];
  mutations?: string[];
  addedLabels?: string[];
  removedLabels?: string[];
}): GhRunner {
  return {
    exec(args: string[]): string {
      const cmd = args.slice(0, 2).join(' ');
      if (cmd === 'project item-list') {
        return JSON.stringify({
          items: state.items.map((i) => ({
            id: i.id,
            status: i.status,
            iteration: i.iteration ? { title: i.iteration } : null,
            content: { number: i.number, repository: 'ThienNg65/ferry' },
          })),
        });
      }
      if (cmd === 'project field-list') {
        return JSON.stringify({
          fields: [
            {
              id: 'PVTSSF_lAHOBrF1Mc4BrS04zhpmMI0',
              name: 'Status',
              options: [
                { id: 'opt-backlog', name: 'Backlog' },
                { id: 'opt-sr', name: 'Sprint Ready' },
                { id: 'opt-plan', name: 'Planning' },
                { id: 'opt-pr', name: 'Plan Review' },
                { id: 'opt-rti', name: 'Ready to Implement' },
                { id: 'opt-ip', name: 'In Progress' },
                { id: 'opt-cr', name: 'Code Review' },
                { id: 'opt-rtt', name: 'Ready to Test' },
                { id: 'opt-rtm', name: 'Ready to Merge' },
                { id: 'opt-done', name: 'Done' },
                { id: 'opt-blocked', name: 'Blocked' },
              ],
            },
          ],
        });
      }
      if (cmd === 'api graphql') {
        state.mutations?.push(args.join(' '));
        return '{}';
      }
      if (args[0] === 'api' && args[1]?.includes('/comments')) {
        return JSON.stringify(
          (state.comments ?? []).map((body, idx) => ({
            id: idx + 1,
            body,
            user: { login: 'ThienNg65' },
            created_at: '2026-12-22T00:00:00Z',
          })),
        );
      }
      if (cmd === 'issue edit') {
        const addIdx = args.indexOf('--add-label');
        if (addIdx >= 0 && args[addIdx + 1]) state.addedLabels?.push(args[addIdx + 1]!);
        const remIdx = args.indexOf('--remove-label');
        if (remIdx >= 0 && args[remIdx + 1]) state.removedLabels?.push(args[remIdx + 1]!);
        return '';
      }
      if (cmd === 'issue view') {
        return JSON.stringify({
          number: 42,
          title: 'Fix symlink loop',
          body: state.issueBody ?? '',
          state: 'OPEN',
          labels: (state.issueLabels ?? []).map((name) => ({ name })),
          updatedAt: '2026-12-22T00:00:00Z',
        });
      }
      if (cmd === 'pr list') {
        return JSON.stringify([
          {
            number: 388,
            state: 'OPEN',
            isDraft: false,
            baseRefName: 'main',
            mergeable: 'MERGEABLE',
            headRefOid: HEAD_SHA,
            body: 'Closes #42',
            title: 'fix: handle symlink loops',
          },
        ]);
      }
      if (cmd === 'pr checks') {
        return JSON.stringify([
          { name: 'conventional-title', state: 'SUCCESS' },
          { name: 'checks', state: 'SUCCESS' },
          { name: 'remote-shell-integration', state: 'SUCCESS' },
        ]);
      }
      if (cmd === 'pr view') {
        return JSON.stringify({
          commits: [{ messageHeadline: 'fix: handle symlink loops', messageBody: '' }],
        });
      }
      return '{}';
    },
  };
}

describe('Watchdog event routing, SHA invalidation, WIP=2, and DoR/DoD', () => {
  it('deduplicates repeated events and invalidates SHA-pinning on pull_request.synchronize', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thienlabs-wd-'));
    try {
      const mutations: string[] = [];
      const runner = makeMockRunner({
        items: [{ id: 'item-42', status: 'Ready to Test', number: 42 }],
        mutations,
      });
      const payload: ScrumEventPayload = {
        event_version: 1,
        event_type: 'pull_request.synchronize',
        repo: 'ThienNg65/ferry',
        issue_number: 42,
        pr_number: 388,
        head_sha: HEAD_SHA,
        entity_id: 'pr-388',
        actor: 'ThienNg65',
        idempotency_key: 'ferry#42:pull_request.synchronize:388',
        occurred_at: '2026-12-22T00:00:00.000Z',
      };

      const first = handleScrumEvent({ rootDir: tmp, payload, runner });
      assert.equal(first.action, 'sha_pin_invalidated');
      assert.equal(first.to_status, 'Code Review');
      assert.equal(first.dispatched_role, 'dev-reviewer');
      assert.equal(mutations.length, 1);

      const second = handleScrumEvent({ rootDir: tmp, payload, runner });
      assert.equal(second.deduplicated, true);
      assert.equal(mutations.length, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('routes checkpoint transitions, retry cap -> Blocked + team-sync, and sync_resolved', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thienlabs-wd-cp-'));
    try {
      const addedLabels: string[] = [];
      const removedLabels: string[] = [];

      const planRes = handleScrumEvent({
        rootDir: tmp,
        runner: makeMockRunner({
          items: [{ id: 'item-42', status: 'Planning', number: 42 }],
          comments: [
            makeCheckpointBody({
              role: 'dev-planner',
              phase: 'planning',
              result: 'plan_submitted',
              headSha: null,
            }),
          ],
          mutations: [],
        }),
        payload: {
          event_version: 1,
          event_type: 'issue_comment.created',
          repo: 'ThienNg65/ferry',
          issue_number: 42,
          pr_number: null,
          head_sha: null,
          entity_id: 'c1',
          actor: 'ThienNg65',
          occurred_at: '2026-12-22T00:00:00.000Z',
        },
      });
      assert.equal(planRes.to_status, 'Plan Review');
      assert.equal(planRes.dispatched_role, 'dev-reviewer');

      const blockedRes = handleScrumEvent({
        rootDir: tmp,
        runner: makeMockRunner({
          items: [{ id: 'item-42', status: 'Ready to Test', number: 42 }],
          comments: [
            makeCheckpointBody({
              role: 'qa-engineer',
              phase: 'qa_verification',
              result: 'qa_failed',
              retryCount: 1,
            }),
          ],
          mutations: [],
          addedLabels,
        }),
        payload: {
          event_version: 1,
          event_type: 'issue_comment.created',
          repo: 'ThienNg65/ferry',
          issue_number: 42,
          pr_number: 388,
          head_sha: HEAD_SHA,
          entity_id: 'c2',
          actor: 'ThienNg65',
          occurred_at: '2026-12-22T00:01:00.000Z',
        },
      });
      assert.equal(blockedRes.to_status, 'Blocked');
      assert.ok(addedLabels.includes('team-sync'));

      const syncRes = handleScrumEvent({
        rootDir: tmp,
        runner: makeMockRunner({
          items: [{ id: 'item-42', status: 'Blocked', number: 42 }],
          comments: [
            makeCheckpointBody({
              role: 'po',
              phase: 'team_sync',
              result: 'sync_resolved',
              headSha: null,
              resumeStatus: 'In Progress',
            }),
          ],
          mutations: [],
          removedLabels,
        }),
        payload: {
          event_version: 1,
          event_type: 'issue_comment.created',
          repo: 'ThienNg65/ferry',
          issue_number: 42,
          pr_number: null,
          head_sha: null,
          entity_id: 'c3',
          actor: 'ThienNg65',
          occurred_at: '2026-12-22T00:02:00.000Z',
        },
      });
      assert.equal(syncRes.to_status, 'In Progress');
      assert.ok(removedLabels.includes('team-sync'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reaps expired leases and enforces WIP=2 during reconcileProject', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thienlabs-wd-rec-'));
    try {
      const t0 = Date.parse('2026-12-22T10:00:00.000Z');
      acquireIssueLease(tmp, {
        issue_number: 10,
        role: 'po',
        run_id: 'stale-1',
        pid: 12345,
        acquired_at: new Date(t0 - 60 * 60_000).toISOString(),
        lease_expires_at: new Date(t0 - 10 * 60_000).toISOString(),
        head_sha: null,
      });

      const runner = makeMockRunner({
        items: [
          { id: 'i1', status: 'In Progress', number: 1 },
          { id: 'i2', status: 'Ready to Implement', number: 2 },
          { id: 'i3', status: 'Ready to Implement', number: 3 },
        ],
        mutations: [],
      });

      const res = reconcileProject({ rootDir: tmp, runner, nowMs: t0 });
      assert.equal(res.reapedLeases.length, 1);
      assert.equal(res.activeWip, 2);
      assert.equal(res.actions.find((a) => a.issue_number === 2)?.action, 'start_implementation');
      assert.equal(res.actions.find((a) => a.issue_number === 3)?.action, 'wip_queued');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('validates DoR and DoD via GitHub wrapper', () => {
    const planText = '- **Files:** src/main/fs/RemoteFsService.ts';
    const planHash = computePlanHash(planText);
    const body = `<!-- thienlabs-section:story:start -->
- **Target Repo:** \`ThienNg65/ferry\`
- **User Value:** Safe symlink handling
- **Out of Scope:** FTP
<!-- thienlabs-section:story:end -->
<!-- thienlabs-section:ac:start -->
- [x] **AC-1:** Given symlink loop, when browsing, then show error.
<!-- thienlabs-section:ac:end -->
<!-- thienlabs-section:plan:start -->
${planText}
<!-- thienlabs-section:plan:end -->
<!-- thienlabs-section:qa:start -->
| TC ID | Category | Scenario | Preconditions | Steps | Expected Result | Status |
|---|---|---|---|---|---|---|
| TC-01 | Main Success | Loop | Docker up | Open | Error | PASS |
<!-- thienlabs-section:qa:end -->`;

    const runner = makeMockRunner({
      items: [{ id: 'i42', status: 'Ready to Merge', iteration: '26.12.C', number: 42 }],
      issueBody: body,
      issueLabels: ['bug'],
      comments: [
        makeCheckpointBody({ role: 'dev-reviewer', phase: 'plan_review', result: 'plan_approved', planHash, headSha: null }),
        makeCheckpointBody({ role: 'dev-reviewer', phase: 'code_review', result: 'code_approved', planHash, headSha: HEAD_SHA }),
        makeCheckpointBody({ role: 'qa-engineer', phase: 'qa_verification', result: 'qa_passed', planHash, headSha: HEAD_SHA }),
      ],
    });

    assert.deepEqual(validateIssueDoRFromGitHub({ repo: 'ThienNg65/ferry', issueNumber: 42, runner }), []);
    assert.deepEqual(validateIssueDoDFromGitHub({ repo: 'ThienNg65/ferry', issueNumber: 42, runner }), []);
  });

  it('computes dynamic Sprint IDs across month boundaries and Monday indices A..E', () => {
    assert.equal(computeCurrentSprintId(Date.parse('2026-12-26T03:00:00.000Z')), '26.12.C');
    assert.equal(computeCurrentSprintId(Date.parse('2026-12-28T03:00:00.000Z')), '26.12.D');
    assert.equal(computeCurrentSprintId(Date.parse('2026-11-30T03:00:00.000Z')), '26.11.E');
    assert.equal(computeCurrentSprintId(Date.parse('2026-12-07T03:00:00.000Z')), '26.12.A');
  });

  it('parses real Antigravity PLANNER_RESPONSE transcript tokens and tool calls', () => {
    const brainTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thienlabs-brain-real-'));
    const prevBrain = process.env.THIENLABS_BRAIN_ROOT;
    try {
      process.env.THIENLABS_BRAIN_ROOT = brainTmp;
      const convId = 'conv-real-1';
      const logsDir = path.join(brainTmp, convId, '.system_generated', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });
      fs.writeFileSync(
        path.join(logsDir, 'transcript.jsonl'),
        [
          JSON.stringify({ type: 'USER_INPUT', content: 'hi' }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            input_tokens: 1000,
            output_tokens: 250,
            tool_calls: [{ name: 'read_file' }, { name: 'run_command' }],
          }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            input_tokens: 500,
            output_tokens: 150,
            tool_calls: [{ name: 'edit_file' }],
          }),
        ].join('\n'),
        'utf8',
      );
      const metrics = collectLocalTranscriptMetrics(convId);
      assert.equal(metrics.toolCalls, 3);
      assert.equal(metrics.estTokens, 1900);
    } finally {
      if (prevBrain === undefined) delete process.env.THIENLABS_BRAIN_ROOT;
      else process.env.THIENLABS_BRAIN_ROOT = prevBrain;
      fs.rmSync(brainTmp, { recursive: true, force: true });
    }
  });

  it('reaps idle conversations via liveConversations after grace period while preserving running ones', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thienlabs-live-reap-'));
    try {
      const now = Date.parse('2026-12-26T04:00:00.000Z');
      acquireIssueLease(tmp, {
        issue_number: 11,
        role: 'dev-implementer',
        run_id: 'r-idle',
        pid: process.pid,
        conversation_id: 'conv-idle',
        acquired_at: new Date(now - 120_000).toISOString(),
        lease_expires_at: new Date(now + 1_800_000).toISOString(),
        head_sha: null,
      });
      acquireIssueLease(tmp, {
        issue_number: 12,
        role: 'dev-implementer',
        run_id: 'r-run',
        pid: process.pid,
        conversation_id: 'conv-run',
        acquired_at: new Date(now - 120_000).toISOString(),
        lease_expires_at: new Date(now + 1_800_000).toISOString(),
        head_sha: null,
      });

      const reaped = reapStaleLeases(tmp, {
        nowMs: now,
        liveConversations: {
          'conv-idle': { runState: 'RUN_STATE_IDLE', exists: true },
          'conv-run': { runState: 'RUN_STATE_RUNNING', exists: true },
        },
      });
      assert.equal(reaped.length, 1);
      assert.equal(reaped[0]?.issue_number, 11);
      assert.equal(readIssueLease(tmp, 11), null);
      assert.ok(readIssueLease(tmp, 12));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces deterministic retry cap even when LLM self-reports retry_count 0 and runs Team Sync', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thienlabs-sync-'));
    try {
      const addedLabels: string[] = [];
      const removedLabels: string[] = [];
      const mutations: string[] = [];

      const capRunner = makeMockRunner({
        items: [{ id: 'item-42', status: 'Code Review', number: 42 }],
        comments: [
          makeCheckpointBody({ role: 'dev-reviewer', phase: 'code_review', result: 'code_changes_requested', retryCount: 0 }),
          makeCheckpointBody({ role: 'dev-reviewer', phase: 'code_review', result: 'code_changes_requested', retryCount: 0 }),
        ],
        mutations,
        addedLabels,
      });

      const blockedRes = handleScrumEvent({
        rootDir: tmp,
        runner: capRunner,
        payload: {
          event_version: 1,
          event_type: 'issue_comment.created',
          repo: 'ThienNg65/ferry',
          issue_number: 42,
          pr_number: 388,
          head_sha: HEAD_SHA,
          entity_id: 'c-cap',
          actor: 'ThienNg65',
          occurred_at: '2026-12-26T00:00:00.000Z',
        },
      });
      assert.equal(blockedRes.to_status, 'Blocked');
      assert.ok(addedLabels.includes('team-sync'));

      const sync1 = handleScrumEvent({
        rootDir: tmp,
        runner: makeMockRunner({
          items: [{ id: 'item-42', status: 'Blocked', number: 42 }],
          comments: [
            makeCheckpointBody({ role: 'dev-implementer', phase: 'implementation', result: 'blocked', syncTarget: 'po', headSha: null }),
            makeCheckpointBody({ role: 'po', phase: 'team_sync', result: 'sync_response', headSha: null }),
          ],
          mutations,
        }),
        payload: {
          event_version: 1,
          event_type: 'issue_comment.created',
          repo: 'ThienNg65/ferry',
          issue_number: 42,
          pr_number: null,
          head_sha: null,
          entity_id: 'c-sync-1',
          actor: 'ThienNg65',
          occurred_at: '2026-12-26T00:01:00.000Z',
        },
      });
      assert.equal(sync1.to_status, 'Blocked');
      assert.equal(sync1.dispatched_role, 'dev-implementer');

      const sync2 = handleScrumEvent({
        rootDir: tmp,
        runner: makeMockRunner({
          items: [{ id: 'item-42', status: 'Blocked', number: 42 }],
          comments: [
            makeCheckpointBody({ role: 'dev-implementer', phase: 'implementation', result: 'blocked', syncTarget: 'po', headSha: null }),
            makeCheckpointBody({ role: 'po', phase: 'team_sync', result: 'sync_response', headSha: null }),
            makeCheckpointBody({ role: 'dev-implementer', phase: 'team_sync', result: 'sync_response', headSha: null }),
          ],
          mutations,
          addedLabels,
          removedLabels,
        }),
        payload: {
          event_version: 1,
          event_type: 'issue_comment.created',
          repo: 'ThienNg65/ferry',
          issue_number: 42,
          pr_number: null,
          head_sha: null,
          entity_id: 'c-sync-2',
          actor: 'ThienNg65',
          occurred_at: '2026-12-26T00:02:00.000Z',
        },
      });
      assert.equal(sync2.to_status, 'Backlog');
      assert.ok(removedLabels.includes('team-sync'));
      assert.ok(addedLabels.includes('sprint-carryover'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
