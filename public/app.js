const STAGES = [
  'Backlog',
  'Sprint Ready',
  'Planning',
  'Plan Review',
  'Ready to Implement',
  'In Progress',
  'Code Review',
  'Ready to Test',
  'Ready to Merge',
  'Done',
];

const WIP_STAGES = new Set(['In Progress', 'Code Review', 'Ready to Test']);

const csrfMeta = document.querySelector('meta[name="thienlabs-csrf"]');
const csrfToken = csrfMeta ? csrfMeta.getAttribute('content') || '' : '';

let latestState = null;
let selectedIssue = null;
let activeTab = 'ticks';

const statusBadgeEl = document.getElementById('status-badge');
const sprintBadgeEl = document.getElementById('sprint-badge');
const wipBadgeEl = document.getElementById('wip-badge');
const dockerBadgeEl = document.getElementById('docker-badge');
const countdownEl = document.getElementById('countdown-label');
const intervalSelectEl = document.getElementById('interval-select');
const togglePauseBtn = document.getElementById('btn-toggle-pause');
const runTickBtn = document.getElementById('btn-run-tick');
const refreshBoardBtn = document.getElementById('btn-refresh-board');
const errorBannerEl = document.getElementById('error-banner');
const boardUpdatedEl = document.getElementById('board-updated');
const flowGraphEl = document.getElementById('flow-graph');
const blockedChipsEl = document.getElementById('blocked-chips');
const inspectorTitleEl = document.getElementById('inspector-title');
const inspectorActionsEl = document.getElementById('inspector-actions');
const issueInspectorEl = document.getElementById('issue-inspector');
const logsBodyEl = document.getElementById('logs-body');

function clearNode(node) {
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

async function apiPost(path, payload) {
  const res = await fetch(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-ThienLabs-Token': csrfToken,
    },
    body: JSON.stringify(payload || {}),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function makeIssueChip(item) {
  const chip = el('button', 'issue-chip');
  chip.type = 'button';
  if (selectedIssue === item.issueNumber) {
    chip.classList.add('selected');
  }

  let dotClass = 'dot';
  if (item.conversation && item.conversation.runState === 'RUN_STATE_RUNNING') {
    dotClass += ' dot-running';
  } else if (item.lease) {
    dotClass += ' dot-idle';
  } else if (item.status === 'Blocked') {
    dotClass += ' dot-err';
  }

  chip.appendChild(el('span', dotClass));
  const label = item.lease ? `#${item.issueNumber} (${item.lease.role})` : `#${item.issueNumber}`;
  chip.appendChild(el('span', null, label));
  chip.title = item.title || `Issue #${item.issueNumber}`;
  chip.addEventListener('click', () => {
    selectedIssue = item.issueNumber;
    renderFlow(latestState);
    void loadIssueDetails(item.issueNumber);
  });
  return chip;
}

function renderTopBar(state) {
  const ctrl = state.controller || {};
  const board = state.board || null;

  statusBadgeEl.className = 'badge';
  if (ctrl.ticking) {
    statusBadgeEl.textContent = 'TICKING';
    statusBadgeEl.classList.add('badge-accent');
  } else if (ctrl.paused) {
    statusBadgeEl.textContent = 'PAUSED';
    statusBadgeEl.classList.add('badge-warn');
  } else if (ctrl.lastTickError || (state.lastError && state.lastError.message)) {
    statusBadgeEl.textContent = 'ERROR';
    statusBadgeEl.classList.add('badge-err');
  } else {
    statusBadgeEl.textContent = 'RUNNING';
    statusBadgeEl.classList.add('badge-ok');
  }

  const sprint = (board && board.sprint) || ctrl.sprint || '--';
  sprintBadgeEl.textContent = `Sprint: ${sprint}`;

  const activeWip = board ? board.activeWip : 0;
  wipBadgeEl.textContent = `WIP: ${activeWip}/2`;

  dockerBadgeEl.textContent = state.qaDockerLocked ? 'Docker: Busy' : 'Docker: Free';
  dockerBadgeEl.className = state.qaDockerLocked ? 'badge badge-mono badge-warn' : 'badge badge-mono';

  if (ctrl.intervalMs && String(intervalSelectEl.value) !== String(ctrl.intervalMs)) {
    intervalSelectEl.value = String(ctrl.intervalMs);
  }
  togglePauseBtn.textContent = ctrl.paused ? 'Resume' : 'Pause';

  const errMsg = ctrl.lastTickError || (state.lastError && state.lastError.message) || '';
  if (errMsg) {
    errorBannerEl.textContent = `Last Error: ${errMsg}`;
    errorBannerEl.classList.remove('hidden');
  } else {
    errorBannerEl.classList.add('hidden');
  }

  boardUpdatedEl.textContent = board && board.timestamp ? `Snapshot: ${board.timestamp}` : 'Snapshot: pending first tick';
  updateCountdown();
}

function updateCountdown() {
  const ctrl = latestState && latestState.controller;
  if (!ctrl || ctrl.paused || !ctrl.nextTickAt) {
    countdownEl.textContent = ctrl && ctrl.paused ? 'Next tick: paused' : 'Next tick: --';
    return;
  }
  const diffSec = Math.max(0, Math.round((Date.parse(ctrl.nextTickAt) - Date.now()) / 1000));
  countdownEl.textContent = `Next tick: ${diffSec}s`;
}

function renderFlow(state) {
  if (!state) return;
  clearNode(flowGraphEl);
  clearNode(blockedChipsEl);

  const items = (state.board && state.board.items) || [];
  const byStatus = new Map();
  for (const s of STAGES) byStatus.set(s, []);
  byStatus.set('Blocked', []);

  for (const item of items) {
    const st = item.status || 'Backlog';
    if (!byStatus.has(st)) byStatus.set(st, []);
    byStatus.get(st).push(item);
  }

  STAGES.forEach((stage, idx) => {
    if (idx > 0) {
      flowGraphEl.appendChild(el('div', 'stage-arrow', '->'));
    }
    const stageItems = byStatus.get(stage) || [];
    const card = el('div', WIP_STAGES.has(stage) ? 'stage-card stage-wip' : 'stage-card');
    const head = el('div', 'stage-head');
    head.appendChild(el('span', null, stage));
    head.appendChild(el('span', 'stage-count', String(stageItems.length)));
    card.appendChild(head);

    const chips = el('div', 'chip-row');
    const visibleItems = stage === 'Backlog' || stage === 'Done' ? stageItems.slice(0, 6) : stageItems;
    for (const item of visibleItems) {
      chips.appendChild(makeIssueChip(item));
    }
    if (stageItems.length > visibleItems.length) {
      chips.appendChild(el('span', 'meta-text', `+${stageItems.length - visibleItems.length} more`));
    }
    card.appendChild(chips);
    flowGraphEl.appendChild(card);
  });

  const blockedItems = byStatus.get('Blocked') || [];
  if (blockedItems.length === 0) {
    blockedChipsEl.appendChild(el('span', 'meta-text', '(none)'));
  } else {
    for (const item of blockedItems) {
      blockedChipsEl.appendChild(makeIssueChip(item));
    }
  }
}

function makeExpandableLogItem(summaryText, detailObj, statusClass) {
  const wrap = el('div', 'log-item');
  const sum = el('div', 'log-summary');
  const left = el('span', statusClass || '', summaryText);
  const right = el('span', 'meta-text', 'details');
  sum.appendChild(left);
  sum.appendChild(right);

  const detail = el('pre', 'log-detail hidden', JSON.stringify(detailObj, null, 2));
  sum.addEventListener('click', () => {
    detail.classList.toggle('hidden');
  });

  wrap.appendChild(sum);
  wrap.appendChild(detail);
  return wrap;
}

function renderLogs(state) {
  if (!state) return;
  clearNode(logsBodyEl);

  if (activeTab === 'ticks') {
    const logs = state.recentLogs || [];
    if (logs.length === 0) {
      logsBodyEl.appendChild(el('div', 'empty-state', 'No controller ticks recorded yet.'));
      return;
    }
    for (const entry of logs) {
      const st = entry.status || 'info';
      const summary = `${entry.timestamp || ''} | ${st} | wip=${entry.activeWip ?? '-'} | actions=${entry.actions ?? 0} | drained=${entry.drained ?? 0}`;
      const cls = st === 'error' ? 'badge-err' : st === 'ok' ? 'badge-ok' : '';
      logsBodyEl.appendChild(makeExpandableLogItem(summary, entry, cls));
    }
    return;
  }

  if (activeTab === 'errors') {
    if (state.lastError) {
      logsBodyEl.appendChild(
        makeExpandableLogItem(
          `LAST ERROR | ${state.lastError.timestamp || ''} | ${state.lastError.message || ''}`,
          state.lastError,
          'badge-err',
        ),
      );
    }
    const gates = state.gateFailures || [];
    const failedEnv = state.failedEnvelopes || [];
    if (!state.lastError && gates.length === 0 && failedEnv.length === 0) {
      logsBodyEl.appendChild(el('div', 'empty-state', 'Zero errors, gate holds, or failed envelopes.'));
      return;
    }
    for (const g of gates) {
      const summary = `GATE HOLD | #${g.issue_number} | ${g.phase} | ${(g.failed_codes || []).join(', ')} (${g.responsible_role})`;
      logsBodyEl.appendChild(makeExpandableLogItem(summary, g, 'badge-warn'));
    }
    for (const f of failedEnv) {
      const summary = `FAILED ENVELOPE | #${f.issue_number ?? '?'} | ${f.role ?? '?'} | ${f._last_drain_error || f.file}`;
      logsBodyEl.appendChild(makeExpandableLogItem(summary, f, 'badge-err'));
    }
    return;
  }

  const queue = state.queue || { pending: [], inflight: [], failed: [] };
  const leases = state.leases || [];
  if (leases.length === 0 && queue.pending.length === 0 && queue.inflight.length === 0) {
    logsBodyEl.appendChild(el('div', 'empty-state', 'No active leases or queued envelopes.'));
    return;
  }
  for (const lease of leases) {
    const conv = state.liveConversations && lease.conversation_id
      ? state.liveConversations[lease.conversation_id]
      : null;
    const summary = `LEASE | #${lease.issue_number} | ${lease.role} | conv=${conv ? conv.runState : 'none'} | exp=${lease.lease_expires_at}`;
    logsBodyEl.appendChild(makeExpandableLogItem(summary, { lease, conversation: conv }, 'badge-accent'));
  }
  for (const p of queue.pending) {
    logsBodyEl.appendChild(
      makeExpandableLogItem(`PENDING QUEUE | #${p.issue_number ?? '?'} | ${p.role ?? '?'} | ${p.file}`, p),
    );
  }
  for (const inf of queue.inflight) {
    logsBodyEl.appendChild(
      makeExpandableLogItem(`INFLIGHT QUEUE | #${inf.issue_number ?? '?'} | ${inf.role ?? '?'} | ${inf.file}`, inf, 'badge-warn'),
    );
  }
}

async function loadIssueDetails(issueNumber) {
  try {
    const res = await fetch(`./api/issues/${issueNumber}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Failed (${res.status})`);
    renderIssueInspector(data);
  } catch (err) {
    clearNode(issueInspectorEl);
    issueInspectorEl.appendChild(
      el('div', 'error-banner', err instanceof Error ? err.message : String(err)),
    );
  }
}

function renderIssueInspector(details) {
  inspectorTitleEl.textContent = `Issue #${details.issue_number} Debug Inspector`;
  clearNode(inspectorActionsEl);
  clearNode(issueInspectorEl);

  if (details.lease) {
    const releaseBtn = el('button', 'btn btn-danger', 'Release Stale Lease');
    releaseBtn.type = 'button';
    releaseBtn.addEventListener('click', async () => {
      releaseBtn.disabled = true;
      try {
        await apiPost(`/api/issues/${details.issue_number}/release-lease`, {});
        await fetchState();
        await loadIssueDetails(details.issue_number);
      } catch (err) {
        errorBannerEl.textContent = err instanceof Error ? err.message : String(err);
        errorBannerEl.classList.remove('hidden');
      } finally {
        releaseBtn.disabled = false;
      }
    });
    inspectorActionsEl.appendChild(releaseBtn);
  }

  const kv = el('div', 'kv-grid');
  const addKv = (k, v) => {
    kv.appendChild(el('div', 'kv-key', k));
    kv.appendChild(el('div', 'kv-val', v));
  };

  const item = details.board_item;
  addKv('Title', item ? item.title : '(not in board snapshot)');
  addKv('Status', item && item.status ? item.status : 'unknown');
  addKv('Sprint', item && item.iteration ? item.iteration : '--');
  addKv(
    'Active Lease',
    details.lease
      ? `${details.lease.role} (expires ${details.lease.lease_expires_at})`
      : 'None',
  );
  addKv(
    'Conversation',
    details.lease && details.lease.conversation_id
      ? `${details.lease.conversation_id} (${details.conversation ? details.conversation.runState : 'not listed'})`
      : 'None',
  );
  addKv(
    'Impl Worktree',
    `${details.worktrees.impl_path} [${details.worktrees.impl_exists ? 'EXISTS' : 'missing'}]`,
  );
  addKv(
    'QA Worktree',
    `${details.worktrees.qa_path} [${details.worktrees.qa_exists ? 'EXISTS' : 'missing'}]`,
  );
  addKv('Debug Lock File', details.debug_paths.lock_file);
  if (details.debug_paths.transcript_file) {
    addKv('Transcript File', details.debug_paths.transcript_file);
  }
  issueInspectorEl.appendChild(kv);

  issueInspectorEl.appendChild(el('div', 'sub-heading', 'Phase & Branch History'));
  const metrics = details.phase_metrics || [];
  if (metrics.length === 0) {
    issueInspectorEl.appendChild(el('div', 'meta-text', 'No phase metrics recorded for this issue yet.'));
  } else {
    const table = el('table', 'data-table');
    const thead = el('thead');
    const hr = el('tr');
    for (const h of ['Transition', 'Role', 'Outcome', 'Round', 'Dur', 'Tokens', 'Lesson']) {
      hr.appendChild(el('th', null, h));
    }
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = el('tbody');
    for (const m of metrics) {
      const tr = el('tr');
      tr.appendChild(el('td', null, `${m.status_from} -> ${m.status_to}`));
      tr.appendChild(el('td', null, m.role));
      tr.appendChild(el('td', null, m.outcome));
      tr.appendChild(el('td', null, String(m.rework_round)));
      tr.appendChild(el('td', null, `${m.duration_sec}s`));
      tr.appendChild(el('td', null, String(m.est_tokens)));
      tr.appendChild(el('td', null, m.lesson || '-'));
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    issueInspectorEl.appendChild(table);
  }

  const failures = details.gate_failures || [];
  const failedEnv = (details.envelopes && details.envelopes.failed) || [];
  if (failures.length > 0 || failedEnv.length > 0) {
    issueInspectorEl.appendChild(el('div', 'sub-heading', 'Issue Errors & Gate Holds'));
    for (const g of failures) {
      issueInspectorEl.appendChild(
        makeExpandableLogItem(
          `GATE HOLD | ${g.timestamp} | ${(g.failed_codes || []).join(', ')} | ${g.summary}`,
          g,
          'badge-warn',
        ),
      );
    }
    for (const f of failedEnv) {
      issueInspectorEl.appendChild(
        makeExpandableLogItem(
          `FAILED DISPATCH | ${f.role || '?'} | ${f._last_drain_error || f.file}`,
          f,
          'badge-err',
        ),
      );
    }
  }
}

async function fetchState() {
  const res = await fetch('./api/state');
  const data = await res.json();
  latestState = data;
  renderTopBar(data);
  renderFlow(data);
  renderLogs(data);
  if (selectedIssue !== null) {
    void loadIssueDetails(selectedIssue);
  } else {
    const items = (data.board && data.board.items) || [];
    const active = items.find((i) => i.lease) || items.find((i) => i.status && i.status !== 'Done');
    if (active) {
      selectedIssue = active.issueNumber;
      renderFlow(data);
      void loadIssueDetails(active.issueNumber);
    }
  }
}

togglePauseBtn.addEventListener('click', async () => {
  const paused = !(latestState && latestState.controller && latestState.controller.paused);
  togglePauseBtn.disabled = true;
  try {
    await apiPost('./api/control', { paused });
    await fetchState();
  } finally {
    togglePauseBtn.disabled = false;
  }
});

intervalSelectEl.addEventListener('change', async () => {
  const intervalMs = Number(intervalSelectEl.value);
  await apiPost('./api/control', { intervalMs });
  await fetchState();
});

runTickBtn.addEventListener('click', async () => {
  runTickBtn.disabled = true;
  try {
    await apiPost('./api/tick', {});
    await fetchState();
  } finally {
    runTickBtn.disabled = false;
  }
});

refreshBoardBtn.addEventListener('click', async () => {
  refreshBoardBtn.disabled = true;
  try {
    await apiPost('./api/refresh', {});
    await fetchState();
  } finally {
    refreshBoardBtn.disabled = false;
  }
});

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    activeTab = btn.getAttribute('data-tab') || 'ticks';
    renderLogs(latestState);
  });
});

function connectSse() {
  const source = new EventSource('./api/events');
  const onUpdate = () => {
    void fetchState();
  };
  source.addEventListener('state_update', onUpdate);
  source.addEventListener('tick_start', onUpdate);
  source.addEventListener('tick_end', onUpdate);
  source.addEventListener('error', onUpdate);
  source.onerror = () => {
    source.close();
    setTimeout(connectSse, 3000);
  };
}

setInterval(updateCountdown, 1000);
void fetchState();
connectSse();
