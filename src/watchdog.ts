import fs from 'node:fs';
import path from 'node:path';
import {
  type IssueCheckpoint,
  type IssueLease,
  type ProjectStatus,
  type ScrumRole,
  type ValidationIssue,
} from './contracts.js';
import {
  FERRY_PROJECT_CONFIG,
  type GhRunner,
  type GitHubComment,
  type ProjectItemSummary,
  type ProjectV2Config,
  addIssueLabels,
  defaultGhRunner,
  findLinkedPr,
  getIssue,
  getPrChecks,
  getPrCommitMessages,
  listIssueComments,
  listProjectItems,
  removeIssueLabel,
  resolveProjectStatusOptions,
  updateProjectItemStatus,
} from './github.js';
import {
  assertValidScrumTransition,
  countActiveWip,
  reapExpiredLeases,
  recordProcessedEvent,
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

export interface CheckpointSummary {
  all: IssueCheckpoint[];
  latest: IssueCheckpoint | null;
  latestPlanApproved: IssueCheckpoint | null;
  latestCodeApproved: IssueCheckpoint | null;
  latestQaPassed: IssueCheckpoint | null;
}

export function computeIdempotencyKey(payload: ScrumEventPayload): string {
  if (payload.idempotency_key && payload.idempotency_key.trim()) {
    return payload.idempotency_key.trim();
  }
  return `${payload.repo}#${payload.issue_number}:${payload.event_type}:${payload.entity_id}:${payload.head_sha ?? 'none'}`;
}

export function parseLatestCheckpoints(comments: GitHubComment[]): CheckpointSummary {
  const all: IssueCheckpoint[] = [];
  for (const comment of comments) {
    try {
      const parsed = parseCheckpointComment(comment.body);
      if (parsed) all.push(parsed);
    } catch {
      continue;
    }
  }

  let latestPlanApproved: IssueCheckpoint | null = null;
  let latestCodeApproved: IssueCheckpoint | null = null;
  let latestQaPassed: IssueCheckpoint | null = null;

  for (let i = all.length - 1; i >= 0; i--) {
    const cp = all[i];
    if (!cp) continue;
    if (!latestPlanApproved && cp.result === 'plan_approved') latestPlanApproved = cp;
    if (!latestCodeApproved && cp.result === 'code_approved') latestCodeApproved = cp;
    if (!latestQaPassed && cp.result === 'qa_passed') latestQaPassed = cp;
  }

  return {
    all,
    latest: all.length > 0 ? (all[all.length - 1] ?? null) : null,
    latestPlanApproved,
    latestCodeApproved,
    latestQaPassed,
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

function resolveCheckpointTransition(cp: IssueCheckpoint): {
  toStatus: ProjectStatus;
  dispatchedRole?: ScrumRole;
  addTeamSync?: boolean;
  removeTeamSync?: boolean;
  reason: string;
} | null {
  switch (cp.result) {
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
    case 'plan_changes_requested':
      if (cp.retry_count + 1 >= 2) {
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
    case 'code_changes_requested':
      if (cp.retry_count + 1 >= 2) {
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
    case 'qa_passed':
      return {
        toStatus: 'Ready to Merge',
        dispatchedRole: 'watchdog',
        reason: 'QA passed on exact head_sha; ready for DoD merge gate',
      };
    case 'qa_failed':
      if (cp.retry_count + 1 >= 2) {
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
    case 'blocked':
      return {
        toStatus: 'Blocked',
        addTeamSync: true,
        dispatchedRole: cp.sync_target_role ?? 'po',
        reason: `Role '${cp.role}' reported blocker; entering Team Sync with '${cp.sync_target_role ?? 'po'}'`,
      };
    case 'sync_resolved': {
      const target = cp.resume_status ?? 'Planning';
      return {
        toStatus: target,
        removeTeamSync: true,
        reason: `Team Sync resolved; resuming '${target}'`,
      };
    }
    default:
      return null;
  }
}

export function handleScrumEvent(options: {
  rootDir: string;
  payload: ScrumEventPayload;
  config?: ProjectV2Config;
  runner?: GhRunner;
  dryRun?: boolean;
  nowMs?: number;
}): WatchdogActionResult {
  const {
    rootDir,
    payload,
    config = FERRY_PROJECT_CONFIG,
    runner = defaultGhRunner,
    dryRun = false,
    nowMs = Date.now(),
  } = options;

  const key = computeIdempotencyKey(payload);
  const isNew = recordProcessedEvent(rootDir, key, nowMs);
  if (!isNew) {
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
      return {
        action: 'sha_pin_invalidated',
        issue_number: payload.issue_number,
        from_status: currentStatus,
        to_status: toStatus,
        dispatched_role: 'dev-reviewer',
        reason: `New PR commit '${payload.head_sha ?? 'unknown'}' invalidated prior approval/QA; reverted to Code Review`,
      };
    }
    return {
      action: 'noop_pr_sync',
      issue_number: payload.issue_number,
      from_status: currentStatus,
      reason: `PR synchronize in status '${currentStatus}' requires no status rollback`,
    };
  }

  if (payload.event_type === 'issue_comment.created') {
    const comments = listIssueComments(payload.repo, payload.issue_number, runner);
    const { latest } = parseLatestCheckpoints(comments);
    if (!latest) {
      return {
        action: 'ignored_non_checkpoint',
        issue_number: payload.issue_number,
        from_status: currentStatus,
        reason: 'No valid thienlabs-checkpoint:v1 comment found',
      };
    }

    const plan = resolveCheckpointTransition(latest);
    if (!plan) {
      return {
        action: 'noop_checkpoint',
        issue_number: payload.issue_number,
        from_status: currentStatus,
        reason: `Checkpoint result '${latest.result}' requires no status transition`,
      };
    }

    transitionProjectItem({
      config,
      item,
      fromStatus: currentStatus,
      toStatus: plan.toStatus,
      issueNumber: payload.issue_number,
      runner,
      dryRun,
    });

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

  return {
    action: 'recorded_event',
    issue_number: payload.issue_number,
    from_status: currentStatus,
    reason: `Recorded '${payload.event_type}' for issue #${payload.issue_number}`,
  };
}

export function reconcileProject(options: {
  rootDir: string;
  config?: ProjectV2Config;
  runner?: GhRunner;
  dryRun?: boolean;
  nowMs?: number;
  isPidAlive?: (pid: number) => boolean;
}): {
  reapedLeases: IssueLease[];
  activeWip: number;
  actions: WatchdogActionResult[];
} {
  const {
    rootDir,
    config = FERRY_PROJECT_CONFIG,
    runner = defaultGhRunner,
    dryRun = false,
    nowMs = Date.now(),
    isPidAlive,
  } = options;

  const reapedLeases = reapExpiredLeases(rootDir, nowMs, isPidAlive);
  const items = listProjectItems(config, runner);
  let activeWip = countActiveWip(
    items.map((i) => i.status).filter((s): s is ProjectStatus => s !== null),
  );
  const actions: WatchdogActionResult[] = [];

  for (const item of items) {
    if (item.status === 'Sprint Ready') {
      transitionProjectItem({
        config,
        item,
        fromStatus: 'Sprint Ready',
        toStatus: 'Planning',
        issueNumber: item.issueNumber,
        runner,
        dryRun,
      });
      actions.push({
        action: 'dispatch_planning',
        issue_number: item.issueNumber,
        from_status: 'Sprint Ready',
        to_status: 'Planning',
        dispatched_role: 'dev-planner',
        reason: 'Reconciler promoted Sprint Ready story to Planning',
      });
    } else if (item.status === 'Ready to Implement') {
      if (activeWip < 2) {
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
  const locksDir = path.join(rootDir, 'runtime', 'locks');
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
    processed_events_file_exists: fs.existsSync(path.join(rootDir, 'runtime', 'processed-events.jsonl')),
  };
}
