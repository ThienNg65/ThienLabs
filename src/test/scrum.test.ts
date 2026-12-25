import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  acquireIssueLease,
  acquireQaDockerMutex,
  assertValidScrumTransition,
  canStartImplementation,
  countActiveWip,
  hasProcessedEvent,
  readIssueLease,
  reapExpiredLeases,
  recordProcessedEvent,
  releaseIssueLease,
  releaseQaDockerMutex,
} from '../ledger.js';
import {
  computePlanHash,
  parseCheckpointComment,
  parseIssueSections,
  parseProjectRegistry,
  parseQaTestTable,
} from '../parser.js';
import { validateIssueDoD, validateIssueDoR } from '../validate.js';

const HEAD_SHA = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b';

function makeIssueBody(options?: { planText?: string; qaStatus?: 'PASS' | 'FAIL' | 'PENDING'; checkedAc?: boolean }): string {
  const planText = options?.planText ?? '- **Files to Modify:** src/main/fs/RemoteFsService.ts';
  const qaStatus = options?.qaStatus ?? 'PASS';
  const acBox = options?.checkedAc ? 'x' : ' ';
  return `<!-- thienlabs-section:story:start -->
## Story & Context
- **Sprint:** \`26.12.C\`
- **Target Repo:** \`ThienNg65/ferry\`
- **User Value:** As a Windows SFTP user, I want safe symlink handling so that transfers do not loop.
- **Out of Scope:** FTP/FTPS protocols.
<!-- thienlabs-section:story:end -->

<!-- thienlabs-section:ac:start -->
## Acceptance Criteria
- [${acBox}] **AC-1:** Given a symlink loop, when browsing, then Ferry displays an explicit error.
<!-- thienlabs-section:ac:end -->

<!-- thienlabs-section:plan:start -->
## Technical Plan
${planText}
<!-- thienlabs-section:plan:end -->

<!-- thienlabs-section:qa:start -->
## QA Test Cases
| TC ID | Category | Scenario | Preconditions | Steps | Expected Result | Status |
|---|---|---|---|---|---|---|
| TC-01 | Main Success | Symlink loop handled | SFTP container running | Open symlink folder | Error shown without crash | ${qaStatus} |
<!-- thienlabs-section:qa:end -->
`;
}

describe('Scrum issue ledger parsing & plan_hash', () => {
  it('extracts HTML-delimited sections and normalizes CRLF in plan_hash', () => {
    const lfBody = makeIssueBody({ planText: 'Line A\nLine B' });
    const crlfBody = lfBody.replace(/\n/g, '\r\n');
    const secLf = parseIssueSections(lfBody);
    const secCrlf = parseIssueSections(crlfBody);

    assert.ok(secLf.story?.includes('ThienNg65/ferry'));
    assert.ok(secLf.ac?.includes('AC-1'));
    assert.ok(secLf.plan?.includes('Line A'));
    assert.ok(secLf.plan_hash?.startsWith('sha256:'));
    assert.equal(secLf.plan_hash, secCrlf.plan_hash);

    const editedBody = makeIssueBody({ planText: 'Line A\nLine B\nLine C' });
    const secEdited = parseIssueSections(editedBody);
    assert.notEqual(secLf.plan_hash, secEdited.plan_hash);
  });

  it('parses QA test table rows and category counts', () => {
    const sections = parseIssueSections(makeIssueBody({ qaStatus: 'PASS' }));
    const summary = parseQaTestTable(sections.qa ?? '');
    assert.equal(summary.total, 1);
    assert.equal(summary.passed, 1);
    assert.equal(summary.failed, 0);
    assert.equal(summary.pending, 0);
    assert.deepEqual(summary.categories, ['Main Success']);
  });
});

describe('Scrum checkpoint comment parsing', () => {
  it('returns null for normal comments and validates structured thienlabs-checkpoint:v1 comments', () => {
    assert.equal(parseCheckpointComment('Looks good to me!'), null);

    const valid = parseCheckpointComment(`<!-- thienlabs-checkpoint:v1 -->
\`\`\`yaml
schema_version: 1
event_id: "20261221T161500Z-dev-reviewer-42"
issue_number: 42
sprint: "26.12.C"
role: "dev-reviewer"
phase: "code_review"
result: "code_approved"
pr_number: 388
head_sha: "${HEAD_SHA}"
plan_hash: "sha256:4e07408562bedb8b"
retry_count: 0
sync_target_role: null
resume_status: null
evidence:
  - "Reviewed PR #388 @ ${HEAD_SHA}"
next_action: "Advance to Ready to Test"
\`\`\`
`);
    assert.ok(valid);
    assert.equal(valid.role, 'dev-reviewer');
    assert.equal(valid.head_sha, HEAD_SHA);
  });

  it('rejects invalid role/result pairs and empty evidence on approvals', () => {
    assert.throws(() =>
      parseCheckpointComment(`<!-- thienlabs-checkpoint:v1 -->
\`\`\`yaml
schema_version: 1
event_id: "e1"
issue_number: 42
sprint: "26.12.C"
role: "po"
phase: "grooming"
result: "code_approved"
pr_number: null
head_sha: "${HEAD_SHA}"
plan_hash: null
retry_count: 0
sync_target_role: null
resume_status: null
evidence:
  - "invalid"
next_action: "none"
\`\`\`
`),
    );

    assert.throws(() =>
      parseCheckpointComment(`<!-- thienlabs-checkpoint:v1 -->
\`\`\`yaml
schema_version: 1
event_id: "e2"
issue_number: 42
sprint: "26.12.C"
role: "dev-reviewer"
phase: "code_review"
result: "code_approved"
pr_number: 10
head_sha: "${HEAD_SHA}"
plan_hash: null
retry_count: 0
sync_target_role: null
resume_status: null
evidence: []
next_action: "advance"
\`\`\`
`),
    );
  });
});

describe('DoR and DoD validators', () => {
  it('validates DOR-1..5 checks', () => {
    const body = makeIssueBody();
    const ok = validateIssueDoR({
      issueNumber: 42,
      body,
      labels: ['bug'],
      hasActiveIteration: true,
    });
    assert.deepEqual(ok, []);

    const bad = validateIssueDoR({
      issueNumber: 42,
      body: '<!-- thienlabs-section:ac:start -->\n- [ ] **AC-1:** TBD\n<!-- thienlabs-section:ac:end -->',
      labels: ['needs-customer'],
      hasActiveIteration: false,
    });
    const codes = bad.map((i) => i.code);
    assert.ok(codes.includes('DOR-1'));
    assert.ok(codes.includes('DOR-2'));
    assert.ok(codes.includes('DOR-3'));
    assert.ok(codes.includes('DOR-4'));
    assert.ok(codes.includes('DOR-5'));
  });

  it('validates DOD-1..7 and catches SHA drift, plan_hash mismatch, AI trailers, and QA failures', () => {
    const body = makeIssueBody({ qaStatus: 'PASS', checkedAc: true });
    const sections = parseIssueSections(body);
    const planHash = sections.plan_hash ?? computePlanHash('');

    const pass = validateIssueDoD({
      issueNumber: 42,
      body,
      labels: ['bug'],
      pr: {
        state: 'OPEN',
        isDraft: false,
        baseRefName: 'main',
        mergeable: 'MERGEABLE',
        headRefOid: HEAD_SHA,
        body: 'Fixes symlink loop. Closes #42',
      },
      latestPlanApproved: {
        schema_version: 1,
        event_id: 'p1',
        issue_number: 42,
        sprint: '26.12.C',
        role: 'dev-reviewer',
        phase: 'plan_review',
        result: 'plan_approved',
        pr_number: null,
        head_sha: null,
        plan_hash: planHash,
        retry_count: 0,
        sync_target_role: null,
        resume_status: null,
        evidence: ['Plan checked'],
        next_action: 'Implement',
      },
      latestCodeApproved: {
        schema_version: 1,
        event_id: 'c1',
        issue_number: 42,
        sprint: '26.12.C',
        role: 'dev-reviewer',
        phase: 'code_review',
        result: 'code_approved',
        pr_number: 388,
        head_sha: HEAD_SHA,
        plan_hash: planHash,
        retry_count: 0,
        sync_target_role: null,
        resume_status: null,
        evidence: ['Diff checked'],
        next_action: 'QA',
      },
      latestQaPassed: {
        schema_version: 1,
        event_id: 'q1',
        issue_number: 42,
        sprint: '26.12.C',
        role: 'qa-engineer',
        phase: 'qa_verification',
        result: 'qa_passed',
        pr_number: 388,
        head_sha: HEAD_SHA,
        plan_hash: planHash,
        retry_count: 0,
        sync_target_role: null,
        resume_status: null,
        evidence: ['Docker QA passed'],
        next_action: 'Merge',
      },
      requiredChecks: [
        { name: 'conventional-title', conclusion: 'SUCCESS' },
        { name: 'checks', conclusion: 'SUCCESS' },
        { name: 'remote-shell-integration', conclusion: 'SUCCESS' },
        { name: 'verify', conclusion: 'SKIPPED' },
        { name: 'CodeRabbit', conclusion: 'SKIPPED' },
      ],
      commitMessages: ['fix: prevent infinite symlink traversal'],
    });
    assert.deepEqual(pass, []);

    const drifted = validateIssueDoD({
      issueNumber: 42,
      body: makeIssueBody({ qaStatus: 'PENDING', checkedAc: false }),
      labels: ['team-sync'],
      pr: {
        state: 'OPEN',
        isDraft: false,
        baseRefName: 'main',
        mergeable: 'MERGEABLE',
        headRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        body: 'Closes #42',
      },
      latestPlanApproved: null,
      latestCodeApproved: null,
      latestQaPassed: null,
      requiredChecks: [{ name: 'checks', conclusion: 'FAILURE' }],
      commitMessages: ['fix: stuff\n\nCo-Authored-By: Bot <bot@example.com>'],
    });
    const codes = drifted.map((i) => i.code);
    assert.ok(codes.includes('DOD-2'));
    assert.ok(codes.includes('DOD-3'));
    assert.ok(codes.includes('DOD-4'));
    assert.ok(codes.includes('DOD-5'));
    assert.ok(codes.includes('DOD-6'));
    assert.ok(codes.includes('DOD-7'));

    const uncheckedWithQaEvidence = validateIssueDoD({
      issueNumber: 42,
      body: makeIssueBody({ qaStatus: 'PASS', checkedAc: false }),
      labels: ['bug'],
      pr: {
        state: 'OPEN',
        isDraft: false,
        baseRefName: 'main',
        mergeable: 'MERGEABLE',
        headRefOid: HEAD_SHA,
        body: 'Closes #42',
      },
      latestPlanApproved: {
        schema_version: 1,
        event_id: 'p1',
        issue_number: 42,
        sprint: '26.12.C',
        role: 'dev-reviewer',
        phase: 'plan_review',
        result: 'plan_approved',
        pr_number: null,
        head_sha: null,
        plan_hash: planHash,
        retry_count: 0,
        sync_target_role: null,
        resume_status: null,
        evidence: ['Plan checked'],
        next_action: 'Implement',
      },
      latestCodeApproved: {
        schema_version: 1,
        event_id: 'c1',
        issue_number: 42,
        sprint: '26.12.C',
        role: 'dev-reviewer',
        phase: 'code_review',
        result: 'code_approved',
        pr_number: 388,
        head_sha: HEAD_SHA,
        plan_hash: planHash,
        retry_count: 0,
        sync_target_role: null,
        resume_status: null,
        evidence: ['Diff checked'],
        next_action: 'QA',
      },
      latestQaPassed: {
        schema_version: 1,
        event_id: 'q1',
        issue_number: 42,
        sprint: '26.12.C',
        role: 'qa-engineer',
        phase: 'qa_verification',
        result: 'qa_passed',
        pr_number: 388,
        head_sha: HEAD_SHA,
        plan_hash: planHash,
        retry_count: 0,
        sync_target_role: null,
        resume_status: null,
        evidence: ['Verified AC-1 cleanly with Docker QA'],
        next_action: 'Merge',
      },
      requiredChecks: [
        { name: 'conventional-title', conclusion: 'SUCCESS' },
        { name: 'checks', conclusion: 'SUCCESS' },
        { name: 'remote-shell-integration', conclusion: 'SUCCESS' },
      ],
      commitMessages: ['fix: prevent infinite symlink traversal'],
    });
    assert.deepEqual(uncheckedWithQaEvidence, []);
  });
});

describe('Scrum leases, qa-docker mutex, idempotency, WIP=2, and workspace override', () => {
  it('enforces atomic issue leases and reaps expired or dead-PID leases', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thienlabs-lease-'));
    try {
      const now = Date.parse('2026-12-21T10:00:00.000Z');
      const acquired = acquireIssueLease(tmp, {
        issue_number: 42,
        role: 'dev-implementer',
        run_id: 'run-1',
        pid: 1234,
        acquired_at: new Date(now).toISOString(),
        lease_expires_at: new Date(now + 45 * 60_000).toISOString(),
        head_sha: null,
      });
      assert.equal(acquired, true);
      assert.equal(
        acquireIssueLease(tmp, {
          issue_number: 42,
          role: 'dev-implementer',
          run_id: 'run-2',
          pid: 5678,
          acquired_at: new Date(now).toISOString(),
          lease_expires_at: new Date(now + 45 * 60_000).toISOString(),
          head_sha: null,
        }),
        false,
      );

      assert.equal(releaseIssueLease(tmp, 42, 'wrong-run'), false);
      assert.equal(releaseIssueLease(tmp, 42, 'run-1'), true);
      assert.equal(readIssueLease(tmp, 42), null);

      acquireIssueLease(tmp, {
        issue_number: 43,
        role: 'po',
        run_id: 'run-dead',
        pid: 99999,
        acquired_at: new Date(now).toISOString(),
        lease_expires_at: new Date(now + 15 * 60_000).toISOString(),
        head_sha: null,
      });
      const reaped = reapExpiredLeases(tmp, now + 60_000, (pid) => pid !== 99999);
      assert.equal(reaped.length, 1);
      assert.equal(reaped[0]?.issue_number, 43);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces singleton qa-docker mutex and reclaims expired lock', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thienlabs-docker-'));
    try {
      const t0 = Date.parse('2026-12-21T10:00:00.000Z');
      assert.equal(acquireQaDockerMutex(tmp, 'qa-1', 100, 25, t0), true);
      assert.equal(acquireQaDockerMutex(tmp, 'qa-2', 200, 25, t0 + 60_000), false);
      assert.equal(releaseQaDockerMutex(tmp, 'qa-2'), false);
      assert.equal(acquireQaDockerMutex(tmp, 'qa-2', 200, 25, t0 + 26 * 60_000), true);
      assert.equal(releaseQaDockerMutex(tmp, 'qa-2'), true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('deduplicates processed events with 7-day rolling retention', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thienlabs-idem-'));
    try {
      const t0 = Date.parse('2026-12-21T10:00:00.000Z');
      assert.equal(hasProcessedEvent(tmp, 'ferry#42:issues.opened:1', t0), false);
      assert.equal(recordProcessedEvent(tmp, 'ferry#42:issues.opened:1', t0), true);
      assert.equal(recordProcessedEvent(tmp, 'ferry#42:issues.opened:1', t0 + 1000), false);
      assert.equal(hasProcessedEvent(tmp, 'ferry#42:issues.opened:1', t0 + 1000), true);
      assert.equal(hasProcessedEvent(tmp, 'ferry#42:issues.opened:1', t0 + 8 * 86_400_000), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces Scrum transitions and WIP=2 limit', () => {
    assertValidScrumTransition('Backlog', 'Sprint Ready', 42);
    assert.throws(() => assertValidScrumTransition('Backlog', 'Done', 42));
    assert.equal(countActiveWip(['Backlog', 'Planning', 'In Progress', 'Ready to Test']), 2);
    assert.equal(canStartImplementation(['In Progress', 'Code Review']), false);
    assert.equal(canStartImplementation(['In Progress', 'Ready to Implement']), true);
  });

  it('honors THIENLABS_WORKSPACE_ROOT override in parseProjectRegistry', () => {
    const prev = process.env.THIENLABS_WORKSPACE_ROOT;
    process.env.THIENLABS_WORKSPACE_ROOT = path.join(os.tmpdir(), 'custom-ws');
    try {
      const entries = parseProjectRegistry(process.cwd());
      const ferry = entries.find((e) => e.project_id === 'ferry');
      assert.ok(ferry);
      assert.ok(
        ferry.external_repos.some((r) =>
          r.localPath.toLowerCase().endsWith(path.join('custom-ws', 'ferry').toLowerCase()),
        ),
      );
    } finally {
      if (prev === undefined) {
        delete process.env.THIENLABS_WORKSPACE_ROOT;
      } else {
        process.env.THIENLABS_WORKSPACE_ROOT = prev;
      }
    }
  });
});
