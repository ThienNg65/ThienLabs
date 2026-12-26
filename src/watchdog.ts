import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type ConversationLiveness,
  type IssueCheckpoint,
  type IssueLease,
  type ProjectStatus,
  ROLE_LEASE_TTL_MINUTES,
  type ScrumRole,
  type ValidationIssue,
  computeCurrentSprintId,
  resolveRoleModel,
} from './contracts.js';
import {
  type ScrumDispatchEnvelope,
  type SessionLaunchResult,
  type SessionLauncher,
  createDefaultSessionLauncher,
  prepareScrumDispatch,
} from './dispatch.js';
import {
  FERRY_PROJECT_CONFIG,
  type GhRunner,
  type GitHubComment,
  type GitHubIssue,
  type ProjectItemSummary,
  type ProjectV2Config,
  addIssueLabels,
  addIssueToProject,
  classifyPrChecks,
  defaultGhRunner,
  findLinkedPr,
  getIssue,
  getPrChecks,
  getPrCommitMessages,
  listIssueComments,
  listOpenIssues,
  listProjectItems,
  postIssueComment,
  removeIssueLabel,
  resolveActiveIteration,
  resolveProjectStatusOptions,
  squashMergePr,
  updateProjectItemIteration,
  updateProjectItemStatus,
} from './github.js';
import {
  type GateFailureRecord,
  type PhaseMetricRecord,
  acquireIssueLease,
  assertValidScrumTransition,
  collectLocalTranscriptMetrics,
  countActiveWip,
  hasProcessedEvent,
  isQaDockerMutexBusy,
  readGateFailures,
  readIssueLease,
  readPhaseMetrics,
  reapStaleLeases,
  recordGateFailure,
  recordPhaseMetric,
  recordProcessedEvent,
  releaseIssueLease,
  resolveRuntimeDir,
} from './ledger.js';
import { parseCheckpointComment } from './parser.js';
import { validateIssueDoD, validateIssueDoR } from './validate.js';

export interface ScrumEventPayload {
  event_version: 1;
  event_type: string;
  repo: string;
  issue_number: number;
  pr_number: number | null;
  head_sha: string | null;
  entity_id: string;
  actor: string;
  idempotency_key?: string;
  occurred_at: string;
}

export interface WatchdogActionResult {
  action: string;
  issue_number: number;
  from_status?: ProjectStatus;
  to_status?: ProjectStatus;
  dispatched_role?: ScrumRole;
  reason: string;
  deduplicated?: boolean;
  validation_issues?: ValidationIssue[];
}

export interface CheckpointCounts {
  planRejections: number;
  codeRejections: number;
  qaFailures: number;
  syncResponsesSinceBlock: number;
  blockingRole: ScrumRole | null;
}

export interface CheckpointSummary {
  all: IssueCheckpoint[];
  latest: IssueCheckpoint | null;
  latestMeta: { commentId: number; createdAt: string } | null;
  malformedLatest: { commentId: number; createdAt: string; error: string } | null;
  latestPlanApproved: IssueCheckpoint | null;
  latestCodeApproved: IssueCheckpoint | null;
  latestQaPassed: IssueCheckpoint | null;
  counts: CheckpointCounts;
}

export function computeIdempotencyKey(payload: ScrumEventPayload): string {
  if (payload.idempotency_key && payload.idempotency_key.trim()) {
    return payload.idempotency_key.trim();
  }
  return `${payload.repo}#${payload.issue_number}:${payload.event_type}:${payload.entity_id}:${payload.head_sha ?? 'none'}`;
}

export function parseLatestCheckpoints(comments: GitHubComment[]): CheckpointSummary {
  const all: IssueCheckpoint[] = [];
  let latestMeta: { commentId: number; createdAt: string } | null = null;
  let malformedAfterLatest: { commentId: number; createdAt: string; error: string } | null = null;

  for (const comment of comments) {
    try {
      const parsed = parseCheckpointComment(comment.body);
      if (parsed) {
        all.push(parsed);
        latestMeta = { commentId: comment.id, createdAt: comment.createdAt };
        malformedAfterLatest = null;
      }
    } catch (err) {
      if (/<!--\s*thienlabs-checkpoint:v1\s*-->/.test(comment.body)) {
        malformedAfterLatest = {
          commentId: comment.id,
          createdAt: comment.createdAt,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      continue;
    }
  }

  let latestPlanApproved: IssueCheckpoint | null = null;
  let latestCodeApproved: IssueCheckpoint | null = null;
  let latestQaPassed: IssueCheckpoint | null = null;
  let planRejections = 0;
  let codeRejections = 0;
  let qaFailures = 0;

  for (let i = all.length - 1; i >= 0; i--) {
    const cp = all[i];
    if (!cp) continue;
    if (!latestPlanApproved && cp.result === 'plan_approved') latestPlanApproved = cp;
    if (!latestCodeApproved && cp.result === 'code_approved') latestCodeApproved = cp;
    if (!latestQaPassed && cp.result === 'qa_passed') latestQaPassed = cp;
  }

  for (const cp of all) {
    if (cp.result === 'plan_changes_requested') planRejections += 1;
    else if (cp.result === 'code_changes_requested') codeRejections += 1;
    else if (cp.result === 'qa_failed') qaFailures += 1;
  }

  let syncResponsesSinceBlock = 0;
  let blockingRole: ScrumRole | null = null;
  for (let i = all.length - 1; i >= 0; i--) {
    const cp = all[i];
    if (!cp) continue;
    if (cp.result === 'sync_resolved' || cp.result === 'sync_unresolved') break;
    if (cp.result === 'sync_response') {
      syncResponsesSinceBlock += 1;
      continue;
    }
    if (
      cp.result === 'blocked' ||
      cp.result === 'plan_changes_requested' ||
      cp.result === 'code_changes_requested' ||
      cp.result === 'qa_failed'
    ) {
      blockingRole = cp.role;
      break;
    }
  }

  return {
    all,
    latest: all.length > 0 ? (all[all.length - 1] ?? null) : null,
    latestMeta,
    malformedLatest: malformedAfterLatest,
    latestPlanApproved,
    latestCodeApproved,
    latestQaPassed,
    counts: {
      planRejections,
      codeRejections,
      qaFailures,
      syncResponsesSinceBlock,
      blockingRole,
    },
  };
}

function transitionProjectItem(options: {
  config: ProjectV2Config;
  item: ProjectItemSummary | undefined;
  fromStatus: ProjectStatus;
  toStatus: ProjectStatus;
  issueNumber: number;
  runner: GhRunner;
  dryRun: boolean;
}): void {
  const { config, item, fromStatus, toStatus, issueNumber, runner, dryRun } = options;
  assertValidScrumTransition(fromStatus, toStatus, issueNumber);
  if (dryRun || !item) return;
  const statusOptions = resolveProjectStatusOptions(config, runner);
  const optionId = statusOptions[toStatus];
  if (!optionId) {
    throw new Error(`Project #${config.projectNumber} Status field missing option '${toStatus}'`);
  }
  updateProjectItemStatus(config, item.itemId, optionId, runner);
}

function roleForResumeStatus(status: ProjectStatus): ScrumRole | undefined {
  switch (status) {
    case 'Planning':
      return 'dev-planner';
    case 'Plan Review':
    case 'Code Review':
      return 'dev-reviewer';
    case 'In Progress':
      return 'dev-implementer';
    case 'Ready to Test':
      return 'qa-engineer';
    case 'Ready to Merge':
      return 'watchdog';
    default:
      return undefined;
  }
}

function resolveCheckpointTransition(
  cp: IssueCheckpoint,
  summary?: CheckpointSummary,
): {
  toStatus: ProjectStatus;
  dispatchedRole?: ScrumRole;
  addTeamSync?: boolean;
  removeTeamSync?: boolean;
  addCarryover?: boolean;
  reason: string;
} | null {
  switch (cp.result) {
    case 'po_groomed':
      return {
        toStatus: 'Sprint Ready',
        dispatchedRole: 'dev-planner',
        reason: 'PO groomed story; advancing to Sprint Ready',
      };
    case 'plan_submitted':
      return {
        toStatus: 'Plan Review',
        dispatchedRole: 'dev-reviewer',
        reason: 'Planner submitted Technical Plan for Plan Review',
      };
    case 'plan_approved':
      return {
        toStatus: 'Ready to Implement',
        reason: 'Reviewer approved Technical Plan with pinned plan_hash',
      };
    case 'plan_changes_requested': {
      const effectivePlanRejections = Math.max(
        cp.retry_count + 1,
        summary?.counts.planRejections ?? 0,
      );
      if (effectivePlanRejections >= 2) {
        return {
          toStatus: 'Blocked',
          addTeamSync: true,
          dispatchedRole: 'po',
          reason: 'Plan review reached retry cap (2); entering Team Sync',
        };
      }
      return {
        toStatus: 'Planning',
        dispatchedRole: 'dev-planner',
        reason: 'Plan changes requested; returning to Dev Planner',
      };
    }
    case 'pr_ready':
      return {
        toStatus: 'Code Review',
        dispatchedRole: 'dev-reviewer',
        reason: 'Implementer opened/updated PR for Code Review',
      };
    case 'code_approved':
      return {
        toStatus: 'Ready to Test',
        dispatchedRole: 'qa-engineer',
        reason: 'Reviewer approved PR diff; advancing to QA Engineer',
      };
    case 'code_changes_requested': {
      const effectiveCodeRejections = Math.max(
        cp.retry_count + 1,
        summary?.counts.codeRejections ?? 0,
      );
      if (effectiveCodeRejections >= 2) {
        return {
          toStatus: 'Blocked',
          addTeamSync: true,
          dispatchedRole: 'dev-planner',
          reason: 'Code review reached retry cap (2); entering Team Sync',
        };
      }
      return {
        toStatus: 'In Progress',
        dispatchedRole: 'dev-implementer',
        reason: 'Code changes requested; returning to Dev Implementer',
      };
    }
    case 'qa_passed':
      return {
        toStatus: 'Ready to Merge',
        dispatchedRole: 'watchdog',
        reason: 'QA passed on exact head_sha; ready for DoD merge gate',
      };
    case 'qa_failed': {
      const effectiveQaFailures = Math.max(
        cp.retry_count + 1,
        summary?.counts.qaFailures ?? 0,
      );
      if (effectiveQaFailures >= 2) {
        return {
          toStatus: 'Blocked',
          addTeamSync: true,
          dispatchedRole: 'dev-implementer',
          reason: 'QA failed twice (retry cap 2); entering Team Sync',
        };
      }
      return {
        toStatus: 'In Progress',
        dispatchedRole: 'dev-implementer',
        reason: 'QA failed with reproduction; returning to Dev Implementer',
      };
    }
    case 'blocked':
      return {
        toStatus: 'Blocked',
        addTeamSync: true,
        dispatchedRole: cp.sync_target_role ?? 'po',
        reason: `Role '${cp.role}' reported blocker; entering Team Sync with '${cp.sync_target_role ?? 'po'}'`,
      };
    case 'sync_response': {
      const exchanges = summary?.counts.syncResponsesSinceBlock ?? 1;
      if (exchanges >= 2) {
        return {
          toStatus: 'Backlog',
          removeTeamSync: true,
          addCarryover: true,
          reason: 'Team Sync reached max 2 exchanges; deferring to Backlog with sprint-carryover',
        };
      }
      return {
        toStatus: 'Blocked',
        dispatchedRole: summary?.counts.blockingRole ?? 'po',
        reason: `Team Sync exchange ${exchanges}/2 received; dispatching '${summary?.counts.blockingRole ?? 'po'}' for confirmation`,
      };
    }
    case 'sync_unresolved':
      return {
        toStatus: 'Backlog',
        removeTeamSync: true,
        addCarryover: true,
        reason: 'Team Sync unresolved; deferring to Backlog with sprint-carryover',
      };
    case 'sync_resolved': {
      const target = cp.resume_status ?? 'Planning';
      return {
        toStatus: target,
        removeTeamSync: true,
        dispatchedRole: roleForResumeStatus(target),
        reason: `Team Sync resolved; resuming '${target}'`,
      };
    }
    default:
      return null;
  }
}

function syncLocalMain(repoDir: string, git: GitRunner): void {
  try {
    git.exec(['-C', repoDir, 'fetch', 'origin', 'main']);
    const branch = git.exec(['-C', repoDir, 'rev-parse', '--abbrev-ref', 'HEAD']).trim();
    const porcelain = git.exec(['-C', repoDir, 'status', '--porcelain']).trim();
    if (branch === 'main' && porcelain === '') {
      git.exec(['-C', repoDir, 'merge', '--ff-only', 'origin/main']);
    }
  } catch {
    return;
  }
}

function recordTransitionMetricOnce(options: {
  rootDir: string;
  repo: string;
  issueNumber: number;
  cp: IssueCheckpoint;
  fromStatus: ProjectStatus;
  toStatus: ProjectStatus;
  activeLease: IssueLease | null;
  nowMs: number;
}): void {
  const { rootDir, repo, issueNumber, cp, fromStatus, toStatus, activeLease, nowMs } = options;
  const metricKey = `metric:${repo}#${issueNumber}:${cp.event_id}`;
  if (!recordProcessedEvent(rootDir, metricKey, nowMs)) return;

  const acquiredMs = activeLease?.acquired_at ? Date.parse(activeLease.acquired_at) : Number.NaN;
  const durationSec = Number.isFinite(acquiredMs)
    ? Math.max(0, Math.round((nowMs - acquiredMs) / 1000))
    : 0;
  const conversationId =
    activeLease?.conversation_id ??
    (activeLease?.run_id && activeLease.run_id !== 'manual' ? activeLease.run_id : undefined);
  const transcriptMetrics = collectLocalTranscriptMetrics(conversationId ?? '');
  const isReworkOrBlock =
    cp.result === 'plan_changes_requested' ||
    cp.result === 'code_changes_requested' ||
    cp.result === 'qa_failed' ||
    cp.result === 'blocked';
  const lessonDetail =
    cp.evidence.length > 0 ? `${cp.next_action}: ${cp.evidence.join('; ')}` : cp.next_action;

  recordPhaseMetric(rootDir, {
    timestamp: new Date(nowMs).toISOString(),
    issue_number: issueNumber,
    sprint: cp.sprint,
    role: cp.role,
    status_from: fromStatus,
    status_to: toStatus,
    outcome: cp.result,
    rework_round: cp.retry_count,
    duration_sec: durationSec,
    tool_calls: transcriptMetrics.toolCalls,
    est_tokens: transcriptMetrics.estTokens,
    model: resolveRoleModel(cp.role),
    conversation_id: conversationId,
    lesson: isReworkOrBlock ? lessonDetail.trim() : undefined,
  });
}

function dispatchRoleWithPreconditions(options: {
  rootDir: string;
  repo: string;
  role: ScrumRole;
  issueNumber: number;
  sprint: string;
  headSha?: string | null;
  retryCount?: number;
  repoDir?: string;
  workspaceRoot?: string;
  runner?: GhRunner;
  git?: GitRunner;
  launcher?: SessionLauncher;
  nowMs?: number;
}): {
  dispatched: boolean;
  reason: string;
  run_id?: string;
  envelope?: ScrumDispatchEnvelope;
  launch_result?: SessionLaunchResult;
} {
  const {
    rootDir,
    repo,
    role,
    issueNumber,
    sprint,
    headSha = null,
    retryCount = 0,
    repoDir = 'C:\\projects\\ferry',
    workspaceRoot = 'C:\\projects',
    runner = defaultGhRunner,
    git = defaultGitRunner,
    launcher,
    nowMs = Date.now(),
  } = options;

  let resolvedWorktree: string | null = null;
  let resolvedHeadSha: string | null = headSha;
  let prSummary: string | null = null;

  if (role === 'dev-implementer') {
    resolvedWorktree = ensureIssueWorktree({
      repoDir,
      workspaceRoot,
      issueNumber,
      slug: `issue-${issueNumber}`,
      kind: 'impl',
      git,
    });
    try {
      const existingPr = findLinkedPr(repo, issueNumber, runner);
      if (existingPr) {
        resolvedHeadSha = existingPr.headRefOid;
        prSummary = `Existing PR #${existingPr.number} (branch ${existingPr.headRefName ?? 'unknown'}, head ${existingPr.headRefOid}): push updates to this existing PR/branch; do NOT create a duplicate PR.`;
      }
    } catch {
      prSummary = null;
    }
  } else if (role === 'qa-engineer') {
    if (isQaDockerMutexBusy(rootDir, nowMs)) {
      return {
        dispatched: false,
        reason: 'qa_docker_busy',
      };
    }
    if (!resolvedHeadSha) {
      try {
        const linkedPr = findLinkedPr(repo, issueNumber, runner);
        if (linkedPr) resolvedHeadSha = linkedPr.headRefOid;
      } catch {
        resolvedHeadSha = null;
      }
    }
    resolvedWorktree = ensureIssueWorktree({
      repoDir,
      workspaceRoot,
      issueNumber,
      slug: 'qa',
      kind: 'qa',
      headSha: resolvedHeadSha,
      git,
    });
  }

  return dispatchScrumRoleSession({
    rootDir,
    repo,
    role,
    issueNumber,
    sprint,
    headSha: resolvedHeadSha,
    worktreePath: resolvedWorktree,
    prSummary,
    retryCount,
    runner,
    launcher,
    nowMs,
  });
}

export function handleScrumEvent(options: {
  rootDir: string;
  payload: ScrumEventPayload;
  config?: ProjectV2Config;
  runner?: GhRunner;
  git?: GitRunner;
  launcher?: SessionLauncher;
  dryRun?: boolean;
  autoDispatch?: boolean;
  nowMs?: number;
  repoDir?: string;
  workspaceRoot?: string;
}): WatchdogActionResult {
  const {
    rootDir,
    payload,
    config = FERRY_PROJECT_CONFIG,
    runner = defaultGhRunner,
    git = defaultGitRunner,
    launcher,
    dryRun = false,
    autoDispatch = false,
    nowMs = Date.now(),
    repoDir = 'C:\\projects\\ferry',
    workspaceRoot = 'C:\\projects',
  } = options;

  const key = computeIdempotencyKey(payload);
  if (hasProcessedEvent(rootDir, key, nowMs)) {
    return {
      action: 'ignored_duplicate',
      issue_number: payload.issue_number,
      reason: `Duplicate event '${key}' ignored`,
      deduplicated: true,
    };
  }

  const items = listProjectItems(config, runner);
  const item = items.find((i) => i.issueNumber === payload.issue_number);
  const currentStatus: ProjectStatus = item?.status ?? 'Backlog';

  if (payload.event_type === 'pull_request.synchronize') {
    if (currentStatus === 'Ready to Test' || currentStatus === 'Ready to Merge') {
      const toStatus: ProjectStatus = 'Code Review';
      transitionProjectItem({
        config,
        item,
        fromStatus: currentStatus,
        toStatus,
        issueNumber: payload.issue_number,
        runner,
        dryRun,
      });
      if (autoDispatch && !dryRun) {
        const activeIter = item?.iteration ?? computeCurrentSprintId(nowMs);
        dispatchRoleWithPreconditions({
          rootDir,
          repo: payload.repo,
          role: 'dev-reviewer',
          issueNumber: payload.issue_number,
          sprint: activeIter,
          headSha: payload.head_sha,
          repoDir,
          workspaceRoot,
          runner,
          git,
          launcher,
          nowMs,
        });
      }
      if (!dryRun) recordProcessedEvent(rootDir, key, nowMs);
      return {
        action: 'sha_pin_invalidated',
        issue_number: payload.issue_number,
        from_status: currentStatus,
        to_status: toStatus,
        dispatched_role: 'dev-reviewer',
        reason: `New PR commit '${payload.head_sha ?? 'unknown'}' invalidated prior approval/QA; reverted to Code Review`,
      };
    }
    if (!dryRun) recordProcessedEvent(rootDir, key, nowMs);
    return {
      action: 'noop_pr_sync',
      issue_number: payload.issue_number,
      from_status: currentStatus,
      reason: `PR synchronize in status '${currentStatus}' requires no status rollback`,
    };
  }

  if (payload.event_type === 'issues.opened') {
    if (!dryRun && !item) {
      const itemId = addIssueToProject(config, payload.repo, payload.issue_number, runner);
      const statusOptions = resolveProjectStatusOptions(config, runner);
      const backlogOpt = statusOptions['Backlog'];
      if (backlogOpt) {
        updateProjectItemStatus(config, itemId, backlogOpt, runner);
      }
      const activeIter = resolveActiveIteration(config, nowMs, runner);
      if (activeIter) {
        updateProjectItemIteration(config, itemId, activeIter.id, runner);
      }
    }
    if (!dryRun) recordProcessedEvent(rootDir, key, nowMs);
    return {
      action: 'intake_backlog',
      issue_number: payload.issue_number,
      to_status: 'Backlog',
      reason: `Added issue #${payload.issue_number} to Project #${config.projectNumber} Backlog`,
    };
  }

  if (payload.event_type === 'issue_comment.created') {
    const comments = listIssueComments(payload.repo, payload.issue_number, runner);
    const summary = parseLatestCheckpoints(comments);
    const { latest } = summary;
    if (!latest) {
      if (!dryRun) recordProcessedEvent(rootDir, key, nowMs);
      return {
        action: 'ignored_non_checkpoint',
        issue_number: payload.issue_number,
        from_status: currentStatus,
        reason: 'No valid thienlabs-checkpoint:v1 comment found',
      };
    }

    const plan = resolveCheckpointTransition(latest, summary);
    if (!plan) {
      if (!dryRun) recordProcessedEvent(rootDir, key, nowMs);
      return {
        action: 'noop_checkpoint',
        issue_number: payload.issue_number,
        from_status: currentStatus,
        reason: `Checkpoint result '${latest.result}' requires no status transition`,
      };
    }

    if (latest.result === 'po_groomed' && !dryRun) {
      const dorIssues = validateIssueDoRFromGitHub({
        repo: payload.repo,
        issueNumber: payload.issue_number,
        config,
        runner,
      });
      if (dorIssues.length > 0) {
        const failedCodes = dorIssues.map((v) => v.code);
        const dorSummary = `DoR failed (${failedCodes.join(', ')})`;
        recordGateFailure(rootDir, {
          timestamp: new Date(nowMs).toISOString(),
          issue_number: payload.issue_number,
          phase: 'po_grooming',
          failed_codes: failedCodes,
          responsible_role: 'po',
          summary: dorSummary,
        });
        const lastComment = comments[comments.length - 1]?.body ?? '';
        const alreadyPosted =
          lastComment.includes('Watchdog Gate Hold: `Backlog` -> `Sprint Ready`') &&
          failedCodes.every((c) => lastComment.includes(c));
        if (!alreadyPosted) {
          const lines = dorIssues.map((v) => `- **${v.code}:** ${v.message} (Fix: ${v.fixHint})`);
          postIssueComment(
            payload.repo,
            payload.issue_number,
            `## Watchdog Gate Hold: \`Backlog\` -> \`Sprint Ready\`\n\nAutonomous grooming for Issue #${payload.issue_number} is paused because the following Definition of Ready checks failed:\n${lines.join('\n')}\n\n**Autonomous Recovery:** Re-dispatching \`po\` to resolve and re-submit.`,
            runner,
          );
        }
        const activeLease = readIssueLease(rootDir, payload.issue_number);
        if (activeLease) {
          releaseIssueLease(rootDir, payload.issue_number, activeLease.run_id);
        }
        if (autoDispatch && latest.retry_count < 2) {
          dispatchRoleWithPreconditions({
            rootDir,
            repo: payload.repo,
            role: 'po',
            issueNumber: payload.issue_number,
            sprint: latest.sprint,
            retryCount: latest.retry_count + 1,
            repoDir,
            workspaceRoot,
            runner,
            git,
            launcher,
            nowMs,
          });
        }
        recordProcessedEvent(rootDir, key, nowMs);
        return {
          action: 'dor_blocked_diagnosed',
          issue_number: payload.issue_number,
          from_status: currentStatus,
          validation_issues: dorIssues,
          reason: dorSummary,
        };
      }
    }

    if (latest.result === 'pr_ready' && autoDispatch && !dryRun) {
      const pr = findLinkedPr(payload.repo, payload.issue_number, runner);
      if (pr) {
        const checks = getPrChecks(payload.repo, pr.number, runner);
        const checkSummary = classifyPrChecks(checks);
        if (checkSummary.status === 'pending' || checkSummary.status === 'none') {
          const activeLease = readIssueLease(rootDir, payload.issue_number);
          if (activeLease) releaseIssueLease(rootDir, payload.issue_number, activeLease.run_id);
          recordProcessedEvent(rootDir, key, nowMs);
          return {
            action: 'waiting_for_ci',
            issue_number: payload.issue_number,
            from_status: currentStatus,
            to_status: currentStatus,
            reason: `PR #${pr.number} CI checks pending (${checkSummary.pendingNames.join(', ') || 'queued'}); waiting before Code Review`,
          };
        }
        if (checkSummary.status === 'failed') {
          const activeLease = readIssueLease(rootDir, payload.issue_number);
          if (activeLease) releaseIssueLease(rootDir, payload.issue_number, activeLease.run_id);
          const ciKey = `ci-fail:${payload.repo}#${payload.issue_number}:${pr.headRefOid}`;
          if (recordProcessedEvent(rootDir, ciKey, nowMs)) {
            postIssueComment(
              payload.repo,
              payload.issue_number,
              `## Watchdog CI Gate Hold: \`In Progress\` -> \`Code Review\`\n\nPR #${pr.number} (\`${pr.headRefOid}\`) has failing CI checks: ${checkSummary.failedNames.join(', ')}.\n\n**Autonomous Recovery:** Re-dispatching \`dev-implementer\` to fix CI before Code Review.`,
              runner,
            );
          }
          dispatchRoleWithPreconditions({
            rootDir,
            repo: payload.repo,
            role: 'dev-implementer',
            issueNumber: payload.issue_number,
            sprint: latest.sprint,
            headSha: pr.headRefOid,
            retryCount: latest.retry_count + 1,
            repoDir,
            workspaceRoot,
            runner,
            git,
            launcher,
            nowMs,
          });
          recordProcessedEvent(rootDir, key, nowMs);
          return {
            action: 'ci_failed_rework',
            issue_number: payload.issue_number,
            from_status: currentStatus,
            to_status: currentStatus,
            dispatched_role: 'dev-implementer',
            reason: `PR #${pr.number} CI failed (${checkSummary.failedNames.join(', ')}); returned to Implementer`,
          };
        }
      }
    }

    if (currentStatus !== plan.toStatus) {
      transitionProjectItem({
        config,
        item,
        fromStatus: currentStatus,
        toStatus: plan.toStatus,
        issueNumber: payload.issue_number,
        runner,
        dryRun,
      });
    }

    if (!dryRun) {
      if (plan.addTeamSync) {
        addIssueLabels(payload.repo, payload.issue_number, ['team-sync'], runner);
      }
      if (plan.removeTeamSync) {
        try {
          removeIssueLabel(payload.repo, payload.issue_number, 'team-sync', runner);
        } catch {
          // ignore missing label
        }
      }
      if (plan.addCarryover) {
        addIssueLabels(payload.repo, payload.issue_number, ['sprint-carryover'], runner);
        removeIssueWorktree({ repoDir, workspaceRoot, issueNumber: payload.issue_number, kind: 'impl', git });
        removeIssueWorktree({ repoDir, workspaceRoot, issueNumber: payload.issue_number, kind: 'qa', git });
      }
      const activeLease = readIssueLease(rootDir, payload.issue_number);
      recordTransitionMetricOnce({
        rootDir,
        repo: payload.repo,
        issueNumber: payload.issue_number,
        cp: latest,
        fromStatus: currentStatus,
        toStatus: plan.toStatus,
        activeLease,
        nowMs,
      });

      if (autoDispatch) {
        if (activeLease) {
          releaseIssueLease(rootDir, payload.issue_number, activeLease.run_id);
        }
        if (plan.dispatchedRole === 'watchdog' && plan.toStatus === 'Ready to Merge') {
          executeReadyToMerge({
            rootDir,
            repo: payload.repo,
            issueNumber: payload.issue_number,
            sprint: latest.sprint,
            repoDir,
            workspaceRoot,
            config,
            runner,
            git,
            launcher,
            autoRecover: true,
          });
        } else if (latest.result === 'po_groomed') {
          transitionProjectItem({
            config,
            item,
            fromStatus: 'Sprint Ready',
            toStatus: 'Planning',
            issueNumber: payload.issue_number,
            runner,
            dryRun: false,
          });
          dispatchRoleWithPreconditions({
            rootDir,
            repo: payload.repo,
            role: 'dev-planner',
            issueNumber: payload.issue_number,
            sprint: latest.sprint,
            repoDir,
            workspaceRoot,
            runner,
            git,
            launcher,
            nowMs,
          });
        } else if (latest.result === 'plan_approved') {
          const activeWip = countActiveWip(
            items
              .filter((i) => !i.repo || i.repo === payload.repo)
              .map((i) => i.status)
              .filter((s): s is ProjectStatus => s !== null),
          );
          if (activeWip < 2) {
            const launch = dispatchRoleWithPreconditions({
              rootDir,
              repo: payload.repo,
              role: 'dev-implementer',
              issueNumber: payload.issue_number,
              sprint: latest.sprint,
              repoDir,
              workspaceRoot,
              runner,
              git,
              launcher,
              nowMs,
            });
            if (launch.dispatched) {
              try {
                transitionProjectItem({
                  config,
                  item,
                  fromStatus: 'Ready to Implement',
                  toStatus: 'In Progress',
                  issueNumber: payload.issue_number,
                  runner,
                  dryRun: false,
                });
              } catch (err) {
                if (launch.run_id) releaseIssueLease(rootDir, payload.issue_number, launch.run_id);
                throw err;
              }
            }
          }
        } else if (plan.dispatchedRole && plan.dispatchedRole !== 'watchdog') {
          const nextRetryCount =
            latest.result === 'plan_changes_requested' ||
            latest.result === 'code_changes_requested' ||
            latest.result === 'qa_failed'
              ? latest.retry_count + 1
              : latest.retry_count;
          dispatchRoleWithPreconditions({
            rootDir,
            repo: payload.repo,
            role: plan.dispatchedRole,
            issueNumber: payload.issue_number,
            sprint: latest.sprint,
            headSha: latest.head_sha,
            retryCount: nextRetryCount,
            repoDir,
            workspaceRoot,
            runner,
            git,
            launcher,
            nowMs,
          });
        }
      }
      recordProcessedEvent(rootDir, key, nowMs);
    }

    return {
      action: 'transitioned',
      issue_number: payload.issue_number,
      from_status: currentStatus,
      to_status: plan.toStatus,
      dispatched_role: plan.dispatchedRole,
      reason: plan.reason,
    };
  }

  if (!dryRun) recordProcessedEvent(rootDir, key, nowMs);
  return {
    action: 'recorded_event',
    issue_number: payload.issue_number,
    from_status: currentStatus,
    reason: `Recorded '${payload.event_type}' for issue #${payload.issue_number}`,
  };
}

function maybeReleaseCompletedLease(options: {
  rootDir: string;
  repo: string;
  issueNumber: number;
  runner: GhRunner;
}): IssueLease | null {
  const { rootDir, repo, issueNumber, runner } = options;
  const activeLease = readIssueLease(rootDir, issueNumber);
  if (!activeLease) return null;
  const acquiredMs = Date.parse(activeLease.acquired_at);
  const comments = listIssueComments(repo, issueNumber, runner);
  const hasNewerCheckpoint = comments.some((comment) => {
    const commentMs = Date.parse(comment.createdAt);
    if (!Number.isFinite(commentMs) || (Number.isFinite(acquiredMs) && commentMs < acquiredMs)) {
      return false;
    }
    try {
      const parsed = parseCheckpointComment(comment.body);
      if (parsed !== null && parsed.role === activeLease.role) return true;
    } catch {
      if (/<!--\s*thienlabs-checkpoint:v1\s*-->/.test(comment.body)) return true;
    }
    return false;
  });
  if (hasNewerCheckpoint) {
    releaseIssueLease(rootDir, issueNumber, activeLease.run_id);
    return null;
  }
  return activeLease;
}

function handleMalformedCheckpointIfPresent(options: {
  rootDir: string;
  repo: string;
  issueNumber: number;
  role: ScrumRole;
  sprint: string;
  summary: CheckpointSummary;
  status: ProjectStatus;
  repoDir: string;
  workspaceRoot: string;
  runner: GhRunner;
  git: GitRunner;
  launcher?: SessionLauncher;
  nowMs: number;
}): WatchdogActionResult | null {
  const {
    rootDir,
    repo,
    issueNumber,
    role,
    sprint,
    summary,
    status,
    repoDir,
    workspaceRoot,
    runner,
    git,
    launcher,
    nowMs,
  } = options;
  if (!summary.malformedLatest) return null;
  const diagKey = `malformed-cp:${repo}#${issueNumber}:${summary.malformedLatest.commentId}`;
  if (recordProcessedEvent(rootDir, diagKey, nowMs)) {
    postIssueComment(
      repo,
      issueNumber,
      `## Watchdog Checkpoint Parse Error\n\nLatest \`thienlabs-checkpoint:v1\` comment (#${summary.malformedLatest.commentId}) could not be parsed: \`${summary.malformedLatest.error}\`.\n\n**Autonomous Recovery:** Re-dispatching \`${role}\` to post a valid YAML checkpoint block.`,
      runner,
    );
  }
  const launch = dispatchRoleWithPreconditions({
    rootDir,
    repo,
    role,
    issueNumber,
    sprint,
    repoDir,
    workspaceRoot,
    runner,
    git,
    launcher,
    nowMs,
  });
  return {
    action: 'recovered_malformed_checkpoint',
    issue_number: issueNumber,
    from_status: status,
    to_status: status,
    dispatched_role: launch.dispatched ? role : undefined,
    reason: `Malformed checkpoint #${summary.malformedLatest.commentId}; re-dispatched ${role}`,
  };
}

export function reconcileProject(options: {
  rootDir: string;
  config?: ProjectV2Config;
  runner?: GhRunner;
  git?: GitRunner;
  launcher?: SessionLauncher;
  dryRun?: boolean;
  autoDispatch?: boolean;
  defaultSprint?: string;
  targetRepo?: string;
  poReplenishTarget?: number;
  nowMs?: number;
  isPidAlive?: (pid: number) => boolean;
  liveConversations?: Record<string, ConversationLiveness>;
  repoDir?: string;
  workspaceRoot?: string;
}): {
  reapedLeases: IssueLease[];
  activeWip: number;
  actions: WatchdogActionResult[];
} {
  const {
    rootDir,
    config = FERRY_PROJECT_CONFIG,
    runner = defaultGhRunner,
    git = defaultGitRunner,
    launcher,
    dryRun = false,
    autoDispatch = false,
    nowMs = Date.now(),
    defaultSprint = computeCurrentSprintId(nowMs),
    targetRepo = 'ThienNg65/ferry',
    poReplenishTarget = 5,
    isPidAlive,
    liveConversations,
    repoDir = 'C:\\projects\\ferry',
    workspaceRoot = 'C:\\projects',
  } = options;

  const reapedLeases = reapStaleLeases(rootDir, {
    nowMs,
    isPidAlive,
    liveConversations,
  });
  if (autoDispatch && !dryRun) {
    syncLocalMain(repoDir, git);
  }

  const items = listProjectItems(config, runner);
  const targetItems = items.filter((i) => !i.repo || i.repo === targetRepo);
  let activeWip = countActiveWip(
    targetItems.map((i) => i.status).filter((s): s is ProjectStatus => s !== null),
  );
  const actions: WatchdogActionResult[] = [];
  const inFlightStatuses: readonly ProjectStatus[] = [
    'Sprint Ready',
    'Planning',
    'Plan Review',
    'Ready to Implement',
    'In Progress',
    'Code Review',
    'Ready to Test',
    'Ready to Merge',
    'Blocked',
  ];
  const inFlightIssues = new Set<number>();
  const doneIssues = new Set<number>();
  for (const item of targetItems) {
    if (!item.status) continue;
    if (item.status === 'Done') doneIssues.add(item.issueNumber);
    else if (inFlightStatuses.includes(item.status)) inFlightIssues.add(item.issueNumber);
  }

  for (const item of targetItems) {
    const sprint = item.iteration ?? defaultSprint;
    if (item.status === 'Sprint Ready') {
      if (autoDispatch && !dryRun && item.repo) {
        if (maybeReleaseCompletedLease({ rootDir, repo: item.repo, issueNumber: item.issueNumber, runner })) {
          continue;
        }
        const launch = dispatchRoleWithPreconditions({
          rootDir,
          repo: item.repo,
          role: 'dev-planner',
          issueNumber: item.issueNumber,
          sprint,
          repoDir,
          workspaceRoot,
          runner,
          git,
          launcher,
          nowMs,
        });
        if (launch.dispatched) {
          try {
            transitionProjectItem({
              config,
              item,
              fromStatus: 'Sprint Ready',
              toStatus: 'Planning',
              issueNumber: item.issueNumber,
              runner,
              dryRun: false,
            });
          } catch (err) {
            if (launch.run_id) releaseIssueLease(rootDir, item.issueNumber, launch.run_id);
            throw err;
          }
        }
      } else {
        transitionProjectItem({
          config,
          item,
          fromStatus: 'Sprint Ready',
          toStatus: 'Planning',
          issueNumber: item.issueNumber,
          runner,
          dryRun,
        });
      }
      actions.push({
        action: 'dispatch_planning',
        issue_number: item.issueNumber,
        from_status: 'Sprint Ready',
        to_status: 'Planning',
        dispatched_role: 'dev-planner',
        reason: 'Reconciler promoted Sprint Ready story to Planning',
      });
      continue;
    }

    if (item.status === 'Ready to Implement') {
      if (activeWip < 2) {
        if (autoDispatch && !dryRun && item.repo) {
          if (maybeReleaseCompletedLease({ rootDir, repo: item.repo, issueNumber: item.issueNumber, runner })) {
            continue;
          }
          const launch = dispatchRoleWithPreconditions({
            rootDir,
            repo: item.repo,
            role: 'dev-implementer',
            issueNumber: item.issueNumber,
            sprint,
            repoDir,
            workspaceRoot,
            runner,
            git,
            launcher,
            nowMs,
          });
          if (launch.dispatched) {
            try {
              transitionProjectItem({
                config,
                item,
                fromStatus: 'Ready to Implement',
                toStatus: 'In Progress',
                issueNumber: item.issueNumber,
                runner,
                dryRun: false,
              });
              activeWip += 1;
            } catch (err) {
              if (launch.run_id) releaseIssueLease(rootDir, item.issueNumber, launch.run_id);
              throw err;
            }
          }
        } else {
          transitionProjectItem({
            config,
            item,
            fromStatus: 'Ready to Implement',
            toStatus: 'In Progress',
            issueNumber: item.issueNumber,
            runner,
            dryRun,
          });
          activeWip += 1;
        }
        actions.push({
          action: 'start_implementation',
          issue_number: item.issueNumber,
          from_status: 'Ready to Implement',
          to_status: 'In Progress',
          dispatched_role: 'dev-implementer',
          reason: `WIP slot available (${activeWip}/2); started In Progress`,
        });
      } else {
        actions.push({
          action: 'wip_queued',
          issue_number: item.issueNumber,
          from_status: 'Ready to Implement',
          reason: `WIP limit reached (${activeWip}/2); story remains queued in Ready to Implement`,
        });
      }
      continue;
    }

    if (!autoDispatch || dryRun || !item.repo || !item.status) continue;
    if (item.status === 'Done') continue;

    const activeLease = maybeReleaseCompletedLease({
      rootDir,
      repo: item.repo,
      issueNumber: item.issueNumber,
      runner,
    });
    if (activeLease) continue;

    const repo = item.repo;
    const comments = listIssueComments(repo, item.issueNumber, runner);
    const summary = parseLatestCheckpoints(comments);
    const { latest } = summary;

    if (item.status === 'Backlog') {
      if (latest?.result === 'po_groomed') {
        const dorIssues = validateIssueDoRFromGitHub({ repo, issueNumber: item.issueNumber, config, runner });
        if (dorIssues.length === 0) {
          recordTransitionMetricOnce({
            rootDir,
            repo,
            issueNumber: item.issueNumber,
            cp: latest,
            fromStatus: 'Backlog',
            toStatus: 'Sprint Ready',
            activeLease: null,
            nowMs,
          });
          transitionProjectItem({
            config,
            item,
            fromStatus: 'Backlog',
            toStatus: 'Sprint Ready',
            issueNumber: item.issueNumber,
            runner,
            dryRun: false,
          });
          const launch = dispatchRoleWithPreconditions({
            rootDir,
            repo,
            role: 'dev-planner',
            issueNumber: item.issueNumber,
            sprint: latest.sprint,
            repoDir,
            workspaceRoot,
            runner,
            git,
            launcher,
            nowMs,
          });
          if (launch.dispatched) {
            transitionProjectItem({
              config,
              item,
              fromStatus: 'Sprint Ready',
              toStatus: 'Planning',
              issueNumber: item.issueNumber,
              runner,
              dryRun: false,
            });
          }
          actions.push({
            action: 'recovered_stuck_phase',
            issue_number: item.issueNumber,
            from_status: 'Backlog',
            to_status: 'Planning',
            dispatched_role: 'dev-planner',
            reason: 'Reconciler promoted groomed Backlog story to Planning',
          });
        } else {
          const failedCodes = dorIssues.map((v) => v.code);
          const dorKey = `dor-hold:${repo}#${item.issueNumber}:${failedCodes.join(',')}:${latest.event_id}`;
          if (recordProcessedEvent(rootDir, dorKey, nowMs)) {
            const lines = dorIssues.map((v) => `- **${v.code}:** ${v.message} (Fix: ${v.fixHint})`);
            postIssueComment(
              repo,
              item.issueNumber,
              `## Watchdog Gate Hold: \`Backlog\` -> \`Sprint Ready\`\n\nAutonomous grooming for Issue #${item.issueNumber} is paused because the following Definition of Ready checks failed:\n${lines.join('\n')}\n\n**Autonomous Recovery:** Re-dispatching \`po\` to resolve and re-submit.`,
              runner,
            );
          }
          dispatchRoleWithPreconditions({
            rootDir,
            repo,
            role: 'po',
            issueNumber: item.issueNumber,
            sprint: latest.sprint,
            retryCount: latest.retry_count + 1,
            repoDir,
            workspaceRoot,
            runner,
            git,
            launcher,
            nowMs,
          });
          actions.push({
            action: 'dor_blocked_diagnosed',
            issue_number: item.issueNumber,
            from_status: 'Backlog',
            dispatched_role: 'po',
            validation_issues: dorIssues,
            reason: `DoR failed (${failedCodes.join(', ')})`,
          });
        }
      }
      continue;
    }

    if (item.status === 'Planning') {
      const malformedAction = handleMalformedCheckpointIfPresent({
        rootDir,
        repo,
        issueNumber: item.issueNumber,
        role: 'dev-planner',
        sprint,
        summary,
        status: item.status,
        repoDir,
        workspaceRoot,
        runner,
        git,
        launcher,
        nowMs,
      });
      if (malformedAction) {
        actions.push(malformedAction);
        continue;
      }
      if (latest?.result === 'plan_submitted' || latest?.result === 'blocked') {
        const plan = resolveCheckpointTransition(latest, summary);
        if (plan) {
          recordTransitionMetricOnce({
            rootDir,
            repo,
            issueNumber: item.issueNumber,
            cp: latest,
            fromStatus: 'Planning',
            toStatus: plan.toStatus,
            activeLease: null,
            nowMs,
          });
          transitionProjectItem({
            config,
            item,
            fromStatus: 'Planning',
            toStatus: plan.toStatus,
            issueNumber: item.issueNumber,
            runner,
            dryRun: false,
          });
          if (plan.addTeamSync) addIssueLabels(repo, item.issueNumber, ['team-sync'], runner);
          if (plan.dispatchedRole && plan.dispatchedRole !== 'watchdog') {
            dispatchRoleWithPreconditions({
              rootDir,
              repo,
              role: plan.dispatchedRole,
              issueNumber: item.issueNumber,
              sprint: latest.sprint,
              repoDir,
              workspaceRoot,
              runner,
              git,
              launcher,
              nowMs,
            });
          }
          actions.push({
            action: 'recovered_stuck_phase',
            issue_number: item.issueNumber,
            from_status: 'Planning',
            to_status: plan.toStatus,
            dispatched_role: plan.dispatchedRole,
            reason: plan.reason,
          });
          continue;
        }
      }
      dispatchRoleWithPreconditions({
        rootDir,
        repo,
        role: 'dev-planner',
        issueNumber: item.issueNumber,
        sprint,
        retryCount: summary.counts.planRejections,
        repoDir,
        workspaceRoot,
        runner,
        git,
        launcher,
        nowMs,
      });
      actions.push({
        action: 'recovered_zombie_phase',
        issue_number: item.issueNumber,
        from_status: 'Planning',
        to_status: 'Planning',
        dispatched_role: 'dev-planner',
        reason: 'Reconciler re-dispatched Dev Planner for lease-free Planning story',
      });
      continue;
    }

    if (item.status === 'Plan Review') {
      const malformedAction = handleMalformedCheckpointIfPresent({
        rootDir,
        repo,
        issueNumber: item.issueNumber,
        role: 'dev-reviewer',
        sprint,
        summary,
        status: item.status,
        repoDir,
        workspaceRoot,
        runner,
        git,
        launcher,
        nowMs,
      });
      if (malformedAction) {
        actions.push(malformedAction);
        continue;
      }
      if (
        latest &&
        (latest.result === 'plan_approved' ||
          latest.result === 'plan_changes_requested' ||
          latest.result === 'blocked')
      ) {
        const plan = resolveCheckpointTransition(latest, summary);
        if (plan) {
          recordTransitionMetricOnce({
            rootDir,
            repo,
            issueNumber: item.issueNumber,
            cp: latest,
            fromStatus: 'Plan Review',
            toStatus: plan.toStatus,
            activeLease: null,
            nowMs,
          });
          transitionProjectItem({
            config,
            item,
            fromStatus: 'Plan Review',
            toStatus: plan.toStatus,
            issueNumber: item.issueNumber,
            runner,
            dryRun: false,
          });
          if (plan.addTeamSync) addIssueLabels(repo, item.issueNumber, ['team-sync'], runner);
          if (plan.toStatus === 'Ready to Implement' && activeWip < 2) {
            const launch = dispatchRoleWithPreconditions({
              rootDir,
              repo,
              role: 'dev-implementer',
              issueNumber: item.issueNumber,
              sprint: latest.sprint,
              repoDir,
              workspaceRoot,
              runner,
              git,
              launcher,
              nowMs,
            });
            if (launch.dispatched) {
              transitionProjectItem({
                config,
                item,
                fromStatus: 'Ready to Implement',
                toStatus: 'In Progress',
                issueNumber: item.issueNumber,
                runner,
                dryRun: false,
              });
              activeWip += 1;
            }
          } else if (plan.dispatchedRole && plan.dispatchedRole !== 'watchdog') {
            dispatchRoleWithPreconditions({
              rootDir,
              repo,
              role: plan.dispatchedRole,
              issueNumber: item.issueNumber,
              sprint: latest.sprint,
              retryCount: summary.counts.planRejections,
              repoDir,
              workspaceRoot,
              runner,
              git,
              launcher,
              nowMs,
            });
          }
          actions.push({
            action: 'recovered_stuck_phase',
            issue_number: item.issueNumber,
            from_status: 'Plan Review',
            to_status: plan.toStatus,
            dispatched_role: plan.dispatchedRole,
            reason: `Reconciler recovered '${latest.result}' transition`,
          });
          continue;
        }
      }
      dispatchRoleWithPreconditions({
        rootDir,
        repo,
        role: 'dev-reviewer',
        issueNumber: item.issueNumber,
        sprint,
        repoDir,
        workspaceRoot,
        runner,
        git,
        launcher,
        nowMs,
      });
      actions.push({
        action: 'recovered_zombie_phase',
        issue_number: item.issueNumber,
        from_status: 'Plan Review',
        to_status: 'Plan Review',
        dispatched_role: 'dev-reviewer',
        reason: 'Reconciler re-dispatched Dev Reviewer for lease-free Plan Review story',
      });
      continue;
    }

    if (item.status === 'In Progress') {
      const malformedAction = handleMalformedCheckpointIfPresent({
        rootDir,
        repo,
        issueNumber: item.issueNumber,
        role: 'dev-implementer',
        sprint,
        summary,
        status: item.status,
        repoDir,
        workspaceRoot,
        runner,
        git,
        launcher,
        nowMs,
      });
      if (malformedAction) {
        actions.push(malformedAction);
        continue;
      }
      if (latest?.result === 'blocked') {
        const plan = resolveCheckpointTransition(latest, summary);
        if (plan) {
          recordTransitionMetricOnce({
            rootDir,
            repo,
            issueNumber: item.issueNumber,
            cp: latest,
            fromStatus: 'In Progress',
            toStatus: 'Blocked',
            activeLease: null,
            nowMs,
          });
          transitionProjectItem({
            config,
            item,
            fromStatus: 'In Progress',
            toStatus: 'Blocked',
            issueNumber: item.issueNumber,
            runner,
            dryRun: false,
          });
          addIssueLabels(repo, item.issueNumber, ['team-sync'], runner);
          if (plan.dispatchedRole && plan.dispatchedRole !== 'watchdog') {
            dispatchRoleWithPreconditions({
              rootDir,
              repo,
              role: plan.dispatchedRole,
              issueNumber: item.issueNumber,
              sprint: latest.sprint,
              repoDir,
              workspaceRoot,
              runner,
              git,
              launcher,
              nowMs,
            });
          }
          actions.push({
            action: 'recovered_stuck_phase',
            issue_number: item.issueNumber,
            from_status: 'In Progress',
            to_status: 'Blocked',
            dispatched_role: plan.dispatchedRole,
            reason: plan.reason,
          });
          continue;
        }
      }
      if (latest?.result === 'pr_ready') {
        const pr = findLinkedPr(repo, item.issueNumber, runner);
        if (pr) {
          const checkSummary = classifyPrChecks(getPrChecks(repo, pr.number, runner));
          if (checkSummary.status === 'pending' || checkSummary.status === 'none') {
            actions.push({
              action: 'waiting_for_ci',
              issue_number: item.issueNumber,
              from_status: 'In Progress',
              to_status: 'In Progress',
              reason: `PR #${pr.number} CI checks pending; waiting before Code Review`,
            });
            continue;
          }
          if (checkSummary.status === 'failed') {
            const ciKey = `ci-fail:${repo}#${item.issueNumber}:${pr.headRefOid}`;
            if (recordProcessedEvent(rootDir, ciKey, nowMs)) {
              postIssueComment(
                repo,
                item.issueNumber,
                `## Watchdog CI Gate Hold: \`In Progress\` -> \`Code Review\`\n\nPR #${pr.number} (\`${pr.headRefOid}\`) has failing CI checks: ${checkSummary.failedNames.join(', ')}.\n\n**Autonomous Recovery:** Re-dispatching \`dev-implementer\` to fix CI before Code Review.`,
                runner,
              );
            }
            dispatchRoleWithPreconditions({
              rootDir,
              repo,
              role: 'dev-implementer',
              issueNumber: item.issueNumber,
              sprint: latest.sprint,
              headSha: pr.headRefOid,
              retryCount: latest.retry_count + 1,
              repoDir,
              workspaceRoot,
              runner,
              git,
              launcher,
              nowMs,
            });
            actions.push({
              action: 'ci_failed_rework',
              issue_number: item.issueNumber,
              from_status: 'In Progress',
              to_status: 'In Progress',
              dispatched_role: 'dev-implementer',
              reason: `PR #${pr.number} CI failed (${checkSummary.failedNames.join(', ')})`,
            });
            continue;
          }
          recordTransitionMetricOnce({
            rootDir,
            repo,
            issueNumber: item.issueNumber,
            cp: latest,
            fromStatus: 'In Progress',
            toStatus: 'Code Review',
            activeLease: null,
            nowMs,
          });
          transitionProjectItem({
            config,
            item,
            fromStatus: 'In Progress',
            toStatus: 'Code Review',
            issueNumber: item.issueNumber,
            runner,
            dryRun: false,
          });
          dispatchRoleWithPreconditions({
            rootDir,
            repo,
            role: 'dev-reviewer',
            issueNumber: item.issueNumber,
            sprint: latest.sprint,
            headSha: pr.headRefOid,
            repoDir,
            workspaceRoot,
            runner,
            git,
            launcher,
            nowMs,
          });
          actions.push({
            action: 'recovered_stuck_phase',
            issue_number: item.issueNumber,
            from_status: 'In Progress',
            to_status: 'Code Review',
            dispatched_role: 'dev-reviewer',
            reason: `PR #${pr.number} CI green; advanced to Code Review`,
          });
          continue;
        }
      }
      dispatchRoleWithPreconditions({
        rootDir,
        repo,
        role: 'dev-implementer',
        issueNumber: item.issueNumber,
        sprint,
        retryCount: summary.counts.codeRejections + summary.counts.qaFailures,
        repoDir,
        workspaceRoot,
        runner,
        git,
        launcher,
        nowMs,
      });
      actions.push({
        action: 'recovered_zombie_phase',
        issue_number: item.issueNumber,
        from_status: 'In Progress',
        to_status: 'In Progress',
        dispatched_role: 'dev-implementer',
        reason: 'Reconciler ensured worktree and dispatched Dev Implementer for lease-free In Progress story',
      });
      continue;
    }

    if (item.status === 'Code Review') {
      const malformedAction = handleMalformedCheckpointIfPresent({
        rootDir,
        repo,
        issueNumber: item.issueNumber,
        role: 'dev-reviewer',
        sprint,
        summary,
        status: item.status,
        repoDir,
        workspaceRoot,
        runner,
        git,
        launcher,
        nowMs,
      });
      if (malformedAction) {
        actions.push(malformedAction);
        continue;
      }
      const pr = findLinkedPr(repo, item.issueNumber, runner);
      if (
        latest &&
        (latest.result === 'code_approved' ||
          latest.result === 'code_changes_requested' ||
          latest.result === 'blocked')
      ) {
        const isStaleApproval =
          latest.result === 'code_approved' && pr !== null && latest.head_sha !== pr.headRefOid;
        if (!isStaleApproval) {
          const plan = resolveCheckpointTransition(latest, summary);
          if (plan) {
            recordTransitionMetricOnce({
              rootDir,
              repo,
              issueNumber: item.issueNumber,
              cp: latest,
              fromStatus: 'Code Review',
              toStatus: plan.toStatus,
              activeLease: null,
              nowMs,
            });
            transitionProjectItem({
              config,
              item,
              fromStatus: 'Code Review',
              toStatus: plan.toStatus,
              issueNumber: item.issueNumber,
              runner,
              dryRun: false,
            });
            if (plan.addTeamSync) addIssueLabels(repo, item.issueNumber, ['team-sync'], runner);
            if (plan.dispatchedRole && plan.dispatchedRole !== 'watchdog') {
              dispatchRoleWithPreconditions({
                rootDir,
                repo,
                role: plan.dispatchedRole,
                issueNumber: item.issueNumber,
                sprint: latest.sprint,
                headSha: pr?.headRefOid ?? latest.head_sha,
                retryCount: summary.counts.codeRejections,
                repoDir,
                workspaceRoot,
                runner,
                git,
                launcher,
                nowMs,
              });
            }
            actions.push({
              action: 'recovered_stuck_phase',
              issue_number: item.issueNumber,
              from_status: 'Code Review',
              to_status: plan.toStatus,
              dispatched_role: plan.dispatchedRole,
              reason: `Reconciler recovered '${latest.result}' transition`,
            });
            continue;
          }
        }
      }
      dispatchRoleWithPreconditions({
        rootDir,
        repo,
        role: 'dev-reviewer',
        issueNumber: item.issueNumber,
        sprint,
        headSha: pr?.headRefOid ?? null,
        repoDir,
        workspaceRoot,
        runner,
        git,
        launcher,
        nowMs,
      });
      actions.push({
        action: 'recovered_zombie_phase',
        issue_number: item.issueNumber,
        from_status: 'Code Review',
        to_status: 'Code Review',
        dispatched_role: 'dev-reviewer',
        reason: 'Reconciler re-dispatched Dev Reviewer for lease-free Code Review story',
      });
      continue;
    }

    if (item.status === 'Ready to Test') {
      const malformedAction = handleMalformedCheckpointIfPresent({
        rootDir,
        repo,
        issueNumber: item.issueNumber,
        role: 'qa-engineer',
        sprint,
        summary,
        status: item.status,
        repoDir,
        workspaceRoot,
        runner,
        git,
        launcher,
        nowMs,
      });
      if (malformedAction) {
        actions.push(malformedAction);
        continue;
      }
      const pr = findLinkedPr(repo, item.issueNumber, runner);
      if (
        pr &&
        summary.latestCodeApproved?.head_sha &&
        pr.headRefOid !== summary.latestCodeApproved.head_sha
      ) {
        transitionProjectItem({
          config,
          item,
          fromStatus: 'Ready to Test',
          toStatus: 'Code Review',
          issueNumber: item.issueNumber,
          runner,
          dryRun: false,
        });
        dispatchRoleWithPreconditions({
          rootDir,
          repo,
          role: 'dev-reviewer',
          issueNumber: item.issueNumber,
          sprint,
          headSha: pr.headRefOid,
          repoDir,
          workspaceRoot,
          runner,
          git,
          launcher,
          nowMs,
        });
        actions.push({
          action: 'sha_pin_invalidated',
          issue_number: item.issueNumber,
          from_status: 'Ready to Test',
          to_status: 'Code Review',
          dispatched_role: 'dev-reviewer',
          reason: `PR head ${pr.headRefOid} drifted from code_approved SHA; reverted to Code Review`,
        });
        continue;
      }
      if (
        latest &&
        (latest.result === 'qa_passed' ||
          latest.result === 'qa_failed' ||
          latest.result === 'blocked')
      ) {
        const isStaleQa =
          latest.result === 'qa_passed' && pr !== null && latest.head_sha !== pr.headRefOid;
        if (!isStaleQa) {
          const plan = resolveCheckpointTransition(latest, summary);
          if (plan) {
            recordTransitionMetricOnce({
              rootDir,
              repo,
              issueNumber: item.issueNumber,
              cp: latest,
              fromStatus: 'Ready to Test',
              toStatus: plan.toStatus,
              activeLease: null,
              nowMs,
            });
            transitionProjectItem({
              config,
              item,
              fromStatus: 'Ready to Test',
              toStatus: plan.toStatus,
              issueNumber: item.issueNumber,
              runner,
              dryRun: false,
            });
            if (plan.addTeamSync) addIssueLabels(repo, item.issueNumber, ['team-sync'], runner);
            if (plan.dispatchedRole === 'watchdog' && plan.toStatus === 'Ready to Merge') {
              executeReadyToMerge({
                rootDir,
                repo,
                issueNumber: item.issueNumber,
                sprint: latest.sprint,
                repoDir,
                workspaceRoot,
                config,
                runner,
                git,
                launcher,
                autoRecover: true,
              });
            } else if (plan.dispatchedRole && plan.dispatchedRole !== 'watchdog') {
              dispatchRoleWithPreconditions({
                rootDir,
                repo,
                role: plan.dispatchedRole,
                issueNumber: item.issueNumber,
                sprint: latest.sprint,
                headSha: pr?.headRefOid ?? latest.head_sha,
                retryCount: summary.counts.qaFailures,
                repoDir,
                workspaceRoot,
                runner,
                git,
                launcher,
                nowMs,
              });
            }
            actions.push({
              action: 'recovered_stuck_phase',
              issue_number: item.issueNumber,
              from_status: 'Ready to Test',
              to_status: plan.toStatus,
              dispatched_role: plan.dispatchedRole,
              reason: `Reconciler recovered '${latest.result}' transition`,
            });
            continue;
          }
        }
      }
      const qaLaunch = dispatchRoleWithPreconditions({
        rootDir,
        repo,
        role: 'qa-engineer',
        issueNumber: item.issueNumber,
        sprint,
        headSha: pr?.headRefOid ?? null,
        repoDir,
        workspaceRoot,
        runner,
        git,
        launcher,
        nowMs,
      });
      actions.push({
        action: qaLaunch.dispatched ? 'recovered_zombie_phase' : 'qa_docker_queued',
        issue_number: item.issueNumber,
        from_status: 'Ready to Test',
        to_status: 'Ready to Test',
        dispatched_role: qaLaunch.dispatched ? 'qa-engineer' : undefined,
        reason: qaLaunch.dispatched
          ? 'Reconciler created QA worktree and dispatched QA Engineer'
          : qaLaunch.reason,
      });
      continue;
    }

    if (item.status === 'Ready to Merge') {
      const pr = findLinkedPr(repo, item.issueNumber, runner);
      if (
        pr &&
        ((summary.latestQaPassed?.head_sha && pr.headRefOid !== summary.latestQaPassed.head_sha) ||
          (summary.latestCodeApproved?.head_sha && pr.headRefOid !== summary.latestCodeApproved.head_sha))
      ) {
        transitionProjectItem({
          config,
          item,
          fromStatus: 'Ready to Merge',
          toStatus: 'Code Review',
          issueNumber: item.issueNumber,
          runner,
          dryRun: false,
        });
        dispatchRoleWithPreconditions({
          rootDir,
          repo,
          role: 'dev-reviewer',
          issueNumber: item.issueNumber,
          sprint,
          headSha: pr.headRefOid,
          repoDir,
          workspaceRoot,
          runner,
          git,
          launcher,
          nowMs,
        });
        actions.push({
          action: 'sha_pin_invalidated',
          issue_number: item.issueNumber,
          from_status: 'Ready to Merge',
          to_status: 'Code Review',
          dispatched_role: 'dev-reviewer',
          reason: `PR head ${pr.headRefOid} drifted from verified SHA; reverted to Code Review`,
        });
        continue;
      }
      const mergeRes = executeReadyToMerge({
        rootDir,
        repo,
        issueNumber: item.issueNumber,
        sprint,
        repoDir,
        workspaceRoot,
        config,
        runner,
        git,
        launcher,
        autoRecover: true,
      });
      actions.push({
        action: mergeRes.merged ? 'auto_merged' : 'dod_blocked_diagnosed',
        issue_number: item.issueNumber,
        from_status: 'Ready to Merge',
        to_status: mergeRes.merged ? 'Done' : undefined,
        reason: mergeRes.reason,
        validation_issues: mergeRes.validation_issues,
      });
      if (mergeRes.merged) {
        doneIssues.add(item.issueNumber);
        inFlightIssues.delete(item.issueNumber);
      }
      continue;
    }

    if (item.status === 'Blocked') {
      const issue = getIssue(repo, item.issueNumber, runner);
      if (issue.labels.includes('needs-customer') && !issue.labels.includes('team-sync')) {
        inFlightIssues.delete(item.issueNumber);
        continue;
      }
      if (
        latest &&
        (latest.result === 'sync_resolved' ||
          latest.result === 'sync_response' ||
          latest.result === 'sync_unresolved')
      ) {
        const plan = resolveCheckpointTransition(latest, summary);
        if (plan) {
          recordTransitionMetricOnce({
            rootDir,
            repo,
            issueNumber: item.issueNumber,
            cp: latest,
            fromStatus: 'Blocked',
            toStatus: plan.toStatus,
            activeLease: null,
            nowMs,
          });
          if (plan.toStatus !== 'Blocked') {
            transitionProjectItem({
              config,
              item,
              fromStatus: 'Blocked',
              toStatus: plan.toStatus,
              issueNumber: item.issueNumber,
              runner,
              dryRun: false,
            });
          }
          if (plan.removeTeamSync) {
            try {
              removeIssueLabel(repo, item.issueNumber, 'team-sync', runner);
            } catch {
              // ignore missing label
            }
          }
          if (plan.addCarryover) {
            addIssueLabels(repo, item.issueNumber, ['sprint-carryover'], runner);
            removeIssueWorktree({ repoDir, workspaceRoot, issueNumber: item.issueNumber, kind: 'impl', git });
            removeIssueWorktree({ repoDir, workspaceRoot, issueNumber: item.issueNumber, kind: 'qa', git });
            inFlightIssues.delete(item.issueNumber);
          }
          if (plan.dispatchedRole && plan.dispatchedRole !== 'watchdog') {
            dispatchRoleWithPreconditions({
              rootDir,
              repo,
              role: plan.dispatchedRole,
              issueNumber: item.issueNumber,
              sprint: latest.sprint,
              repoDir,
              workspaceRoot,
              runner,
              git,
              launcher,
              nowMs,
            });
          }
          actions.push({
            action: 'team_sync_progressed',
            issue_number: item.issueNumber,
            from_status: 'Blocked',
            to_status: plan.toStatus,
            dispatched_role: plan.dispatchedRole,
            reason: plan.reason,
          });
          continue;
        }
      }
      const targetRole = latest?.sync_target_role ?? 'po';
      dispatchRoleWithPreconditions({
        rootDir,
        repo,
        role: targetRole,
        issueNumber: item.issueNumber,
        sprint,
        repoDir,
        workspaceRoot,
        runner,
        git,
        launcher,
        nowMs,
      });
      actions.push({
        action: 'team_sync_dispatched',
        issue_number: item.issueNumber,
        from_status: 'Blocked',
        to_status: 'Blocked',
        dispatched_role: targetRole,
        reason: `Dispatched '${targetRole}' for Team Sync on Blocked issue`,
      });
    }
  }

  if (autoDispatch && !dryRun && poReplenishTarget > 0) {
    for (const lease of getWatchdogStatus(rootDir).active_leases) {
      if (lease.role === 'po') {
        inFlightIssues.add(lease.issue_number);
      }
    }
    const needed = poReplenishTarget - inFlightIssues.size;
    if (needed > 0) {
      let openIssues: GitHubIssue[] = [];
      try {
        openIssues = listOpenIssues(targetRepo, 100, runner);
      } catch {
        openIssues = [];
      }
      const candidates = openIssues
        .filter(
          (iss) =>
            !doneIssues.has(iss.number) &&
            !inFlightIssues.has(iss.number) &&
            !iss.labels.includes('needs-customer') &&
            !readIssueLease(rootDir, iss.number),
        )
        .sort((a, b) => {
          const tier = (labels: string[]): number =>
            labels.includes('sprint-carryover') ? 0 : labels.includes('bug') ? 1 : 2;
          const ta = tier(a.labels);
          const tb = tier(b.labels);
          if (ta !== tb) return ta - tb;
          return b.number - a.number;
        })
        .slice(0, needed);

      if (candidates.length > 0) {
        const statusOptions = resolveProjectStatusOptions(config, runner);
        let activeIter: { id: string; title: string } | null = null;
        try {
          activeIter = resolveActiveIteration(config, nowMs, runner);
        } catch {
          activeIter = null;
        }
        for (const candidate of candidates) {
          const existing = items.find(
            (i) => i.repo === targetRepo && i.issueNumber === candidate.number,
          );
          const itemId =
            existing?.itemId || addIssueToProject(config, targetRepo, candidate.number, runner);
          if (!existing?.status && statusOptions['Backlog']) {
            updateProjectItemStatus(config, itemId, statusOptions['Backlog'], runner);
          }
          if (!existing?.iteration && activeIter) {
            updateProjectItemIteration(config, itemId, activeIter.id, runner);
          }
          const sprintName = existing?.iteration ?? activeIter?.title ?? defaultSprint;
          dispatchRoleWithPreconditions({
            rootDir,
            repo: targetRepo,
            role: 'po',
            issueNumber: candidate.number,
            sprint: sprintName,
            repoDir,
            workspaceRoot,
            runner,
            git,
            launcher,
            nowMs,
          });
          actions.push({
            action: 'dispatch_po_replenish',
            issue_number: candidate.number,
            from_status: 'Backlog',
            to_status: 'Backlog',
            dispatched_role: 'po',
            reason: `Sprint below ${poReplenishTarget} in-flight stories; dispatched PO to groom #${candidate.number}`,
          });
        }
      }
    }
  }

  return { reapedLeases, activeWip, actions };
}

export function validateIssueDoRFromGitHub(options: {
  repo: string;
  issueNumber: number;
  config?: ProjectV2Config;
  runner?: GhRunner;
}): ValidationIssue[] {
  const { repo, issueNumber, config = FERRY_PROJECT_CONFIG, runner = defaultGhRunner } = options;
  const issue = getIssue(repo, issueNumber, runner);
  const items = listProjectItems(config, runner);
  const item = items.find((i) => i.issueNumber === issueNumber);
  return validateIssueDoR({
    issueNumber,
    body: issue.body,
    labels: issue.labels,
    hasActiveIteration: Boolean(item?.iteration),
  });
}

export function validateIssueDoDFromGitHub(options: {
  repo: string;
  issueNumber: number;
  runner?: GhRunner;
}): ValidationIssue[] {
  const { repo, issueNumber, runner = defaultGhRunner } = options;
  const issue = getIssue(repo, issueNumber, runner);
  const comments = listIssueComments(repo, issueNumber, runner);
  const checkpoints = parseLatestCheckpoints(comments);
  const pr = findLinkedPr(repo, issueNumber, runner);
  const requiredChecks = pr ? getPrChecks(repo, pr.number, runner) : [];
  const commitMessages = pr ? getPrCommitMessages(repo, pr.number, runner) : [];

  return validateIssueDoD({
    issueNumber,
    body: issue.body,
    labels: issue.labels,
    pr: pr
      ? {
          state: pr.state,
          isDraft: pr.isDraft,
          baseRefName: pr.baseRefName,
          mergeable: pr.mergeable,
          headRefOid: pr.headRefOid,
          body: pr.body,
        }
      : null,
    latestPlanApproved: checkpoints.latestPlanApproved,
    latestCodeApproved: checkpoints.latestCodeApproved,
    latestQaPassed: checkpoints.latestQaPassed,
    requiredChecks,
    commitMessages,
  });
}

export function getWatchdogStatus(rootDir: string): {
  active_leases: IssueLease[];
  qa_docker_locked: boolean;
  processed_events_file_exists: boolean;
} {
  const runtimeDir = resolveRuntimeDir(rootDir);
  const locksDir = path.join(runtimeDir, 'locks');
  const activeLeases: IssueLease[] = [];
  if (fs.existsSync(locksDir)) {
    for (const entry of fs.readdirSync(locksDir, { withFileTypes: true })) {
      if (!entry.isFile() || !/^issue-\d+\.lock\.json$/.test(entry.name)) continue;
      try {
        const lease = JSON.parse(fs.readFileSync(path.join(locksDir, entry.name), 'utf8')) as IssueLease;
        activeLeases.push(lease);
      } catch {
        continue;
      }
    }
  }
  return {
    active_leases: activeLeases,
    qa_docker_locked: fs.existsSync(path.join(locksDir, 'qa-docker.lock.json')),
    processed_events_file_exists: fs.existsSync(path.join(runtimeDir, 'processed-events.jsonl')),
  };
}

export interface GitRunner {
  exec(args: string[]): string;
}

export const defaultGitRunner: GitRunner = {
  exec(args: string[]): string {
    return execFileSync('git', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  },
};

export function getWorktreePath(workspaceRoot: string, issueNumber: number, kind: 'impl' | 'qa'): string {
  const folder = kind === 'qa' ? `qa-issue-${issueNumber}` : `issue-${issueNumber}`;
  return path.join(workspaceRoot, 'ferry-worktrees', folder);
}

export function ensureIssueWorktree(options: {
  repoDir: string;
  workspaceRoot: string;
  issueNumber: number;
  slug: string;
  kind: 'impl' | 'qa';
  headSha?: string | null;
  git?: GitRunner;
}): string {
  const {
    repoDir,
    workspaceRoot,
    issueNumber,
    slug,
    kind,
    headSha = null,
    git = defaultGitRunner,
  } = options;
  const worktreePath = getWorktreePath(workspaceRoot, issueNumber, kind);
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

  if (kind === 'qa') {
    if (fs.existsSync(worktreePath)) {
      git.exec(['-C', repoDir, 'worktree', 'remove', '--force', worktreePath]);
    }
    const targetRef = headSha ?? 'origin/main';
    git.exec(['-C', repoDir, 'fetch', 'origin']);
    git.exec(['-C', repoDir, 'worktree', 'add', '--detach', worktreePath, targetRef]);
    return worktreePath;
  }

  const safeSlug = slug
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'story';
  const branchName = `scrum/issue-${issueNumber}-${safeSlug}`;
  git.exec(['-C', repoDir, 'fetch', 'origin', 'main']);
  if (!fs.existsSync(worktreePath)) {
    git.exec(['-C', repoDir, 'worktree', 'add', '-B', branchName, worktreePath, 'origin/main']);
  }
  return worktreePath;
}

export function removeIssueWorktree(options: {
  repoDir: string;
  workspaceRoot: string;
  issueNumber: number;
  kind: 'impl' | 'qa';
  git?: GitRunner;
}): void {
  const { repoDir, workspaceRoot, issueNumber, kind, git = defaultGitRunner } = options;
  const worktreePath = getWorktreePath(workspaceRoot, issueNumber, kind);
  if (fs.existsSync(worktreePath)) {
    git.exec(['-C', repoDir, 'worktree', 'remove', '--force', worktreePath]);
  }
  git.exec(['-C', repoDir, 'worktree', 'prune']);
}

export function dispatchScrumRoleSession(options: {
  rootDir: string;
  repo: string;
  role: ScrumRole;
  issueNumber: number;
  sprint: string;
  headSha?: string | null;
  worktreePath?: string | null;
  prSummary?: string | null;
  retryCount?: number;
  runner?: GhRunner;
  launcher?: SessionLauncher;
  dryRun?: boolean;
  nowMs?: number;
}): {
  dispatched: boolean;
  reason: string;
  run_id?: string;
  envelope?: ScrumDispatchEnvelope;
  launch_result?: SessionLaunchResult;
} {
  const {
    rootDir,
    repo,
    role,
    issueNumber,
    sprint,
    headSha = null,
    worktreePath = null,
    prSummary = null,
    retryCount = 0,
    runner = defaultGhRunner,
    launcher = createDefaultSessionLauncher(rootDir),
    dryRun = false,
    nowMs = Date.now(),
  } = options;

  const runId = `${new Date(nowMs).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
  const ttlMinutes = ROLE_LEASE_TTL_MINUTES[role];

  if (!dryRun) {
    const acquired = acquireIssueLease(rootDir, {
      issue_number: issueNumber,
      role,
      run_id: runId,
      pid: process.pid,
      acquired_at: new Date(nowMs).toISOString(),
      lease_expires_at: new Date(nowMs + ttlMinutes * 60_000).toISOString(),
      head_sha: headSha,
    });
    if (!acquired) {
      return {
        dispatched: false,
        reason: `lease_busy: issue #${issueNumber} already has an active lease`,
      };
    }
  }

  try {
    const issue = getIssue(repo, issueNumber, runner);
    const comments = listIssueComments(repo, issueNumber, runner).map((c) => c.body);
    const envelope = prepareScrumDispatch({
      rootDir,
      projectId: 'ferry',
      role,
      issueNumber,
      issueTitle: issue.title,
      issueBody: issue.body,
      comments,
      sprint,
      headSha,
      worktreePath,
      prSummary,
      retryCount,
      runId,
    });
    const launchResult = launcher.launch(envelope);
    return {
      dispatched: launchResult.accepted,
      reason: launchResult.accepted ? `Launched ${role} (${launchResult.transport})` : 'Launcher rejected session',
      run_id: runId,
      envelope,
      launch_result: launchResult,
    };
  } catch (err) {
    if (!dryRun) {
      releaseIssueLease(rootDir, issueNumber, runId);
    }
    throw err;
  }
}

function pickRecoveryRoleForDod(issues: ValidationIssue[]): ScrumRole {
  if (issues.some((i) => i.code === 'DOD-4' || i.code === 'DOD-7')) {
    return 'qa-engineer';
  }
  if (issues.some((i) => i.code === 'DOD-2' || i.code === 'DOD-3')) {
    return 'dev-reviewer';
  }
  return 'dev-implementer';
}

export function executeReadyToMerge(options: {
  rootDir: string;
  repo: string;
  issueNumber: number;
  sprint?: string;
  repoDir?: string;
  workspaceRoot?: string;
  config?: ProjectV2Config;
  runner?: GhRunner;
  git?: GitRunner;
  launcher?: SessionLauncher;
  autoRecover?: boolean;
  dryRun?: boolean;
}): {
  merged: boolean;
  pr_number?: number;
  validation_issues: ValidationIssue[];
  recovery_role?: ScrumRole;
  reason: string;
} {
  const {
    rootDir,
    repo,
    issueNumber,
    sprint = computeCurrentSprintId(),
    repoDir = 'C:\\projects\\ferry',
    workspaceRoot = 'C:\\projects',
    config = FERRY_PROJECT_CONFIG,
    runner = defaultGhRunner,
    git = defaultGitRunner,
    launcher,
    autoRecover = false,
    dryRun = false,
  } = options;

  const validationIssues = validateIssueDoDFromGitHub({ repo, issueNumber, runner });
  if (validationIssues.length > 0) {
    const pr = findLinkedPr(repo, issueNumber, runner);
    if (
      validationIssues.length === 1 &&
      validationIssues[0]?.code === 'DOD-5' &&
      pr
    ) {
      const checkSummary = classifyPrChecks(getPrChecks(repo, pr.number, runner));
      if (checkSummary.status === 'pending' || checkSummary.status === 'none') {
        return {
          merged: false,
          pr_number: pr.number,
          validation_issues: validationIssues,
          reason: `Waiting for in-progress CI checks on PR #${pr.number}`,
        };
      }
    }

    const failedCodes = validationIssues.map((i) => i.code);
    const recoveryRole = pickRecoveryRoleForDod(validationIssues);
    const summary = `DoD failed (${failedCodes.join(', ')})`;

    if (!dryRun) {
      recordGateFailure(rootDir, {
        timestamp: new Date().toISOString(),
        issue_number: issueNumber,
        phase: 'ready_to_merge',
        failed_codes: failedCodes,
        responsible_role: recoveryRole,
        summary,
      });

      const diagKey = `gate-diag:${repo}#${issueNumber}:ReadyToMerge:${failedCodes.join(',')}:${pr?.headRefOid ?? 'none'}`;
      if (recordProcessedEvent(rootDir, diagKey)) {
        const lines = validationIssues.map((v) => `- **${v.code}:** ${v.message} (Fix: ${v.fixHint})`);
        const body = [
          `## Watchdog Gate Hold: \`Ready to Merge\` -> \`Done\``,
          '',
          `Autonomous merge for Issue #${issueNumber} is paused because the following Definition of Done checks failed:`,
          ...lines,
          '',
          `**Autonomous Recovery:** ${autoRecover ? `Dispatching \`${recoveryRole}\` to resolve and re-submit.` : `Assigning recovery to \`${recoveryRole}\`.`}`,
        ].join('\n');
        postIssueComment(repo, issueNumber, body, runner);
      }

      if (autoRecover) {
        dispatchRoleWithPreconditions({
          rootDir,
          repo,
          role: recoveryRole,
          issueNumber,
          sprint,
          headSha: pr?.headRefOid ?? null,
          repoDir,
          workspaceRoot,
          runner,
          git,
          launcher,
        });
      }
    }

    return {
      merged: false,
      validation_issues: validationIssues,
      recovery_role: recoveryRole,
      reason: summary,
    };
  }

  const pr = findLinkedPr(repo, issueNumber, runner);
  if (!pr) {
    return {
      merged: false,
      validation_issues: [],
      reason: `No linked open PR found for issue #${issueNumber}`,
    };
  }

  if (!dryRun) {
    squashMergePr(repo, pr.number, runner);
    const items = listProjectItems(config, runner);
    const item = items.find((i) => i.issueNumber === issueNumber);
    if (item) {
      transitionProjectItem({
        config,
        item,
        fromStatus: item.status ?? 'Ready to Merge',
        toStatus: 'Done',
        issueNumber,
        runner,
        dryRun: false,
      });
    }
    const storyMetrics = readPhaseMetrics(rootDir, { issueNumber });
    const issueGateFailures = readGateFailures(rootDir).filter((g) => g.issue_number === issueNumber);
    postIssueComment(
      repo,
      issueNumber,
      formatStoryMetricsReport({
        issueNumber,
        prNumber: pr.number,
        headSha: pr.headRefOid,
        metrics: storyMetrics,
        gateFailures: issueGateFailures,
      }),
      runner,
    );
    removeIssueWorktree({ repoDir, workspaceRoot, issueNumber, kind: 'impl', git });
    removeIssueWorktree({ repoDir, workspaceRoot, issueNumber, kind: 'qa', git });
    const doneDir = path.join(resolveRuntimeDir(rootDir), 'done-issues');
    fs.mkdirSync(doneDir, { recursive: true });
    fs.writeFileSync(
      path.join(doneDir, `issue-${issueNumber}.json`),
      JSON.stringify(
        {
          issue_number: issueNumber,
          pr_number: pr.number,
          completed_at: new Date().toISOString(),
        },
        null,
        2,
      ),
      'utf8',
    );
  }

  return {
    merged: true,
    pr_number: pr.number,
    validation_issues: [],
    reason: dryRun ? `Dry-run DoD passed for PR #${pr.number}` : `Squash-merged PR #${pr.number} and moved issue #${issueNumber} to Done`,
  };
}

export function generateSprintWikiArtifacts(options: {
  rootDir: string;
  sprint: string;
  dates: string;
  shipped: Array<{ issue: number; title: string; pr: number }>;
  carriedOver: Array<{ issue: number; title: string; reason: string }>;
  needsCustomer: Array<{ issue: number; title: string }>;
  ledgerStats: { totalEvents: number; retries: number; blocked: number; timeouts: number };
  retroHighlights: string[];
  dryRun?: boolean;
}): {
  summaryPath: string;
  retroPath: string;
  teamLogPath: string;
  sprintsIndexPath: string;
} {
  const {
    rootDir,
    sprint,
    dates,
    shipped,
    carriedOver,
    needsCustomer,
    ledgerStats,
    retroHighlights,
    dryRun = false,
  } = options;
  const today = new Date().toISOString().slice(0, 10);
  const wikiRoot = path.join(rootDir, 'projects', 'ferry', 'wiki');
  const sprintDir = path.join(wikiRoot, 'sprints', sprint);
  const summaryPath = path.join(sprintDir, `${sprint}-summary.md`);
  const retroPath = path.join(sprintDir, `${sprint}-retro.md`);
  const teamLogPath = path.join(wikiRoot, 'team-log.md');
  const sprintsIndexPath = path.join(wikiRoot, 'sprints', 'README.md');

  const safeId = sprint.replace(/\./g, '-');
  const shippedLines =
    shipped.length > 0
      ? shipped.map((s) => `- #${s.issue}: ${s.title} (PR #${s.pr})`).join('\n')
      : '- None in this sprint.';
  const carriedLines =
    carriedOver.length > 0
      ? carriedOver.map((c) => `- #${c.issue}: ${c.title} (${c.reason})`).join('\n')
      : '- None.';
  const customerLines =
    needsCustomer.length > 0
      ? needsCustomer.map((n) => `- #${n.issue}: ${n.title}`).join('\n')
      : '- None.';
  const highlightLines =
    retroHighlights.length > 0
      ? retroHighlights.map((h) => `- ${h}`).join('\n')
      : '- No process anomalies recorded.';

  const summaryDoc = `---
doc_id: WIKI-FERRY-SUM-${safeId}
project_id: ferry
department: orchestration
doc_type: sprint-summary
owner: ferry-watchdog
status: active
version: "1.0"
access_classification: internal
created_at: "${today}"
updated_at: "${today}"
---

# Ferry Sprint ${sprint} Delivery Summary (${dates})

Back to [Sprint Index](../README.md) | [Wiki Home](../../README.md).

## Shipped Features & Fixes
${shippedLines}

## Carried Over to Next Sprint
${carriedLines}

## Needs Customer Action
${customerLines}
`;

  const retroDoc = `---
doc_id: WIKI-FERRY-RETRO-${safeId}
project_id: ferry
department: orchestration
doc_type: sprint-retro
owner: ferry-watchdog
status: active
version: "1.0"
access_classification: internal
created_at: "${today}"
updated_at: "${today}"
---

# Ferry Sprint ${sprint} Retrospective (${dates})

Back to [Sprint Index](../README.md) | [Wiki Home](../../README.md).

## Ledger Metrics
- **Total Events:** ${ledgerStats.totalEvents}
- **Phase Retries:** ${ledgerStats.retries}
- **Blocked / Team Sync:** ${ledgerStats.blocked}
- **Timeout Recoveries:** ${ledgerStats.timeouts}

## Observations & Checklist Improvements
${highlightLines}
`;

  if (!dryRun) {
    fs.mkdirSync(sprintDir, { recursive: true });
    fs.writeFileSync(summaryPath, summaryDoc, 'utf8');
    fs.writeFileSync(retroPath, retroDoc, 'utf8');

    if (fs.existsSync(teamLogPath)) {
      const existingLog = fs.readFileSync(teamLogPath, 'utf8');
      const heading = `## ${today}: Sprint ${sprint} Close & Retrospective`;
      if (!existingLog.includes(heading)) {
        const entry = `\n${heading}\n\n- **Shipped:** ${shipped.length} stories | **Carried Over:** ${carriedOver.length} | **Needs Customer:** ${needsCustomer.length}.\n- **Artifacts:** [${sprint}-summary.md](sprints/${sprint}/${sprint}-summary.md), [${sprint}-retro.md](sprints/${sprint}/${sprint}-retro.md).\n`;
        fs.writeFileSync(teamLogPath, existingLog.trimEnd() + '\n' + entry, 'utf8');
      }
    }

    if (fs.existsSync(sprintsIndexPath)) {
      const existingIdx = fs.readFileSync(sprintsIndexPath, 'utf8');
      const row = `| \`${sprint}\` | ${dates} | \`ThienNg65/ferry\` | ${shipped.length} | ${carriedOver.length} | Pending | [Summary](${sprint}/${sprint}-summary.md) | [Retro](${sprint}/${sprint}-retro.md) |`;
      const rowPattern = new RegExp(`^\\|\\s*\\\`${sprint.replace(/\./g, '\\.')}\\\`.*$`, 'm');
      const updatedIdx = rowPattern.test(existingIdx)
        ? existingIdx.replace(rowPattern, row)
        : existingIdx.trimEnd() + '\n' + row + '\n';
      fs.writeFileSync(sprintsIndexPath, updatedIdx, 'utf8');
    }
  }

  return { summaryPath, retroPath, teamLogPath, sprintsIndexPath };
}

function formatDurationSec(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

export function formatStoryMetricsReport(options: {
  issueNumber: number;
  prNumber: number;
  headSha: string;
  metrics: PhaseMetricRecord[];
  gateFailures: GateFailureRecord[];
}): string {
  const header = `## Watchdog Merged: PR #${options.prNumber}\n\nAll DoD checks (\`DOD-1..7\`) passed at \`${options.headSha}\`. Squash-merged to \`main\`, cleaned up local worktrees, and moved Project #3 Status to \`Done\`.`;
  if (options.metrics.length === 0) {
    return `${header}\n\n### Story Delivery & Phase Metrics\n\nNo phase metrics were recorded for #${options.issueNumber}.`;
  }

  let totalDuration = 0;
  let totalTools = 0;
  let totalTokens = 0;
  let reworkEvents = 0;
  const rows: string[] = [];

  for (const m of options.metrics) {
    totalDuration += m.duration_sec;
    totalTools += m.tool_calls;
    totalTokens += m.est_tokens;
    if (
      m.rework_round > 0 ||
      m.outcome === 'plan_changes_requested' ||
      m.outcome === 'code_changes_requested' ||
      m.outcome === 'qa_failed'
    ) {
      reworkEvents += 1;
    }
    rows.push(
      `| ${m.status_from} -> ${m.status_to} | \`${m.role}\` | \`${m.model}\` | ${m.rework_round} | ${formatDurationSec(m.duration_sec)} | ${m.tool_calls} | ${m.est_tokens} | \`${m.outcome}\` |`,
    );
  }

  const table = [
    '### Story Delivery & Phase Metrics',
    '',
    '| Phase | Role | Model | Rework Round | Duration | Tool Calls | Est. Tokens | Outcome |',
    '|---|---|---|---:|---:|---:|---:|---|',
    ...rows,
    `| **Total** | | | **${reworkEvents} rework(s)** | **${formatDurationSec(totalDuration)}** | **${totalTools}** | **${totalTokens}** | |`,
  ].join('\n');

  const lessons = options.metrics
    .filter((m) => typeof m.lesson === 'string' && m.lesson.trim().length > 0)
    .map((m) => `- \`${m.role}\` (${m.outcome}): ${m.lesson!.trim()}`);
  const holds = options.gateFailures.map(
    (g) => `- Gate hold \`${g.failed_codes.join(', ')}\` (${g.responsible_role}): ${g.summary}`,
  );
  const notes = [...lessons, ...holds];
  if (notes.length === 0) {
    return `${header}\n\n${table}`;
  }
  return `${header}\n\n${table}\n\n### Captured Lessons & Gate Holds\n\n${notes.join('\n')}`;
}

export function summarizeSprintRetroMetrics(
  metrics: PhaseMetricRecord[],
  gateFailures: GateFailureRecord[],
): string[] {
  const highlights: string[] = [];
  if (metrics.length > 0) {
    let totalTokens = 0;
    let totalTools = 0;
    let totalDuration = 0;
    const reworkByRole = new Map<string, number>();
    const lessons: string[] = [];

    for (const m of metrics) {
      totalTokens += m.est_tokens;
      totalTools += m.tool_calls;
      totalDuration += m.duration_sec;
      if (
        m.outcome === 'plan_changes_requested' ||
        m.outcome === 'code_changes_requested' ||
        m.outcome === 'qa_failed'
      ) {
        reworkByRole.set(m.role, (reworkByRole.get(m.role) ?? 0) + 1);
      }
      if (m.lesson && m.lesson.trim().length > 0) {
        lessons.push(`#${m.issue_number} (${m.role}, ${m.outcome}): ${m.lesson.trim()}`);
      }
    }

    highlights.push(
      `Phase metrics: ${metrics.length} phases recorded, ${totalTools} tool calls, ${totalTokens} est. tokens, ${formatDurationSec(totalDuration)} total duration.`,
    );
    for (const [role, count] of reworkByRole.entries()) {
      highlights.push(`Rework triggered by ${role} (${count} time(s)); review role checklist for root cause.`);
    }
    for (const lesson of lessons.slice(0, 10)) {
      highlights.push(`Lesson ${lesson}`);
    }
  } else {
    highlights.push('Zero phase metrics recorded in the past 7 days.');
  }

  const failureCounts = new Map<string, number>();
  for (const gf of gateFailures) {
    for (const code of gf.failed_codes) {
      const key = `${gf.responsible_role}:${code}`;
      failureCounts.set(key, (failureCounts.get(key) ?? 0) + 1);
    }
  }
  if (failureCounts.size > 0) {
    for (const [k, count] of failureCounts.entries()) {
      highlights.push(`Gate failure ${k} occurred ${count} time(s); review role checklist for preventive rule.`);
    }
  } else {
    highlights.push('Zero gate failures recorded in the past 7 days.');
  }

  return highlights;
}

export function buildSprintRetroData(options: {
  rootDir: string;
  sprint: string;
  targetRepo?: string;
  config?: ProjectV2Config;
  runner?: GhRunner;
  offline?: boolean;
  sinceMs?: number;
}): {
  shipped: Array<{ issue: number; title: string; pr: number }>;
  carriedOver: Array<{ issue: number; title: string; reason: string }>;
  needsCustomer: Array<{ issue: number; title: string }>;
  ledgerStats: { totalEvents: number; retries: number; blocked: number; timeouts: number };
  retroHighlights: string[];
} {
  const {
    rootDir,
    sprint,
    targetRepo = 'ThienNg65/ferry',
    config = FERRY_PROJECT_CONFIG,
    runner = defaultGhRunner,
    offline = false,
    sinceMs = Date.now() - 7 * 86_400_000,
  } = options;

  const shipped: Array<{ issue: number; title: string; pr: number }> = [];
  const carriedOver: Array<{ issue: number; title: string; reason: string }> = [];
  const needsCustomer: Array<{ issue: number; title: string }> = [];

  if (!offline) {
    try {
      const items = listProjectItems(config, runner).filter(
        (i) => (!i.repo || i.repo === targetRepo) && i.iteration === sprint,
      );
      for (const item of items) {
        const repo = item.repo || targetRepo;
        let title = `Issue #${item.issueNumber}`;
        let labels: string[] = [];
        try {
          const iss = getIssue(repo, item.issueNumber, runner);
          title = iss.title;
          labels = iss.labels;
        } catch {
          // use fallback title
        }
        if (item.status === 'Done') {
          let prNum = 0;
          try {
            const doneFile = path.join(resolveRuntimeDir(rootDir), 'done-issues', `issue-${item.issueNumber}.json`);
            if (fs.existsSync(doneFile)) {
              const parsed = JSON.parse(fs.readFileSync(doneFile, 'utf8')) as { pr_number?: number };
              if (typeof parsed.pr_number === 'number') prNum = parsed.pr_number;
            }
          } catch {
            prNum = 0;
          }
          shipped.push({ issue: item.issueNumber, title, pr: prNum });
        } else if (labels.includes('needs-customer')) {
          needsCustomer.push({ issue: item.issueNumber, title });
        } else if (item.status && item.status !== 'Backlog') {
          carriedOver.push({ issue: item.issueNumber, title, reason: `Incomplete at sprint end (${item.status})` });
        }
      }
    } catch {
      // ignore GitHub read errors during offline/fallback retro
    }
  }

  const phaseMetrics = readPhaseMetrics(rootDir, { sinceMs });
  const gateFailures = readGateFailures(rootDir, sinceMs);
  const retries = phaseMetrics.filter(
    (m) =>
      m.outcome === 'plan_changes_requested' ||
      m.outcome === 'code_changes_requested' ||
      m.outcome === 'qa_failed' ||
      m.rework_round > 0,
  ).length;
  const blocked = phaseMetrics.filter((m) => m.outcome === 'blocked').length;
  const retroHighlights = summarizeSprintRetroMetrics(phaseMetrics, gateFailures);

  return {
    shipped,
    carriedOver,
    needsCustomer,
    ledgerStats: {
      totalEvents: phaseMetrics.length,
      retries,
      blocked,
      timeouts: 0,
    },
    retroHighlights,
  };
}

export function closeSprint(options: {
  rootDir: string;
  sprint?: string;
  dates?: string;
  targetRepo?: string;
  repoDir?: string;
  workspaceRoot?: string;
  config?: ProjectV2Config;
  runner?: GhRunner;
  git?: GitRunner;
  dryRun?: boolean;
}): {
  sprint: string;
  carried_over: number[];
  needs_customer: number[];
  shipped: number[];
  wiki: ReturnType<typeof generateSprintWikiArtifacts>;
} {
  const {
    rootDir,
    sprint = computeCurrentSprintId(),
    dates = 'TBD',
    targetRepo = 'ThienNg65/ferry',
    repoDir = 'C:\\projects\\ferry',
    workspaceRoot = 'C:\\projects',
    config = FERRY_PROJECT_CONFIG,
    runner = defaultGhRunner,
    git = defaultGitRunner,
    dryRun = false,
  } = options;

  const items = listProjectItems(config, runner).filter(
    (i) => (!i.repo || i.repo === targetRepo) && i.iteration === sprint,
  );
  const carriedOverNums: number[] = [];
  const needsCustomerNums: number[] = [];
  const shippedNums: number[] = [];

  for (const item of items) {
    if (!item.status || item.status === 'Backlog') continue;
    if (item.status === 'Done') {
      shippedNums.push(item.issueNumber);
      continue;
    }
    const repo = item.repo || targetRepo;
    const iss = getIssue(repo, item.issueNumber, runner);
    if (iss.labels.includes('needs-customer')) {
      needsCustomerNums.push(item.issueNumber);
      continue;
    }
    carriedOverNums.push(item.issueNumber);
    if (!dryRun) {
      addIssueLabels(repo, item.issueNumber, ['sprint-carryover'], runner);
      transitionProjectItem({
        config,
        item,
        fromStatus: item.status,
        toStatus: 'Backlog',
        issueNumber: item.issueNumber,
        runner,
        dryRun: false,
      });
      removeIssueWorktree({ repoDir, workspaceRoot, issueNumber: item.issueNumber, kind: 'impl', git });
      removeIssueWorktree({ repoDir, workspaceRoot, issueNumber: item.issueNumber, kind: 'qa', git });
      const activeLease = readIssueLease(rootDir, item.issueNumber);
      if (activeLease) releaseIssueLease(rootDir, item.issueNumber, activeLease.run_id);
    }
  }

  const retroData = buildSprintRetroData({
    rootDir,
    sprint,
    targetRepo,
    config,
    runner,
  });
  const wiki = generateSprintWikiArtifacts({
    rootDir,
    sprint,
    dates,
    shipped: retroData.shipped,
    carriedOver: retroData.carriedOver,
    needsCustomer: retroData.needsCustomer,
    ledgerStats: retroData.ledgerStats,
    retroHighlights: retroData.retroHighlights,
    dryRun,
  });

  return {
    sprint,
    carried_over: carriedOverNums,
    needs_customer: needsCustomerNums,
    shipped: shippedNums,
    wiki,
  };
}
