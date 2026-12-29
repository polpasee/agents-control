// How the Kanban board groups the workflow states into columns. The states themselves (and their
// limits) are unchanged; a column is only a place to show them.
export const BOARD_COLUMNS = [
  { key: 'todo', states: ['todo'] },
  { key: 'coding', title: 'In Coding Progress', steps: 'Steps 1-3', states: ['explore', 'plan', 'implement'] },
  { key: 'verify', states: ['verify'] },
  { key: 'pr', states: ['pr'] },
  { key: 'done', states: ['done'] },
];

const PRIORITY_ORDER = { critical: 0, high: 1, normal: 2, low: 3 };

export function filterTasks(tasks, { query = '', repository, priority, model }) {
  const term = query.trim().toLowerCase();
  return tasks.filter(t => (!repository || t.repository === repository)
    && (!priority || t.priority === priority)
    && (!model || [t.codingModel, t.verificationModel, t.prModel].includes(model))
    && (!term || [t.id, t.title, t.description, t.repository].some(value => value?.toLowerCase().includes(term))));
}

// Active cards first: priority, then workflow state (so a merged column groups its cards by state), then age.
// Queued cards after them, by state and then in the board's promotion order (queuePosition, from the server).
export function cardsOfColumn(tasks, column) {
  return tasks
    .filter((t) => column.states.includes(t.status))
    .sort((a, b) => Boolean(a.queuedAt) - Boolean(b.queuedAt)
      || (a.queuedAt
        ? column.states.indexOf(a.status) - column.states.indexOf(b.status) || (a.queuePosition ?? Infinity) - (b.queuePosition ?? Infinity)
        : PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority]
          || column.states.indexOf(a.status) - column.states.indexOf(b.status)
          || a.createdAt.localeCompare(b.createdAt)));
}

// "12m" since a card was queued: seconds under a minute, then minutes, then hours and minutes.
export function waitText(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

// A stage or a reserved slot does not prove an agent is running.
export function activityLabel(task, run, enabled = true) {
  if (task.queuedAt) return `Waiting for slot #${task.queuePosition ?? '–'}`;
  if (run?.pendingMerge && task.status === 'pr') return 'Check merge status';
  if (run?.status === 'running' || run?.status === 'paused') {
    const role = { coder: 'Coder', reviewer: 'Reviewer', verifier: 'Verifier' }[run.kind] ?? 'Agent';
    return `${role} ${run.status}`;
  }
  if (run?.status === 'failed') return 'Run failed';
  if (run?.status === 'stopped') return 'Stopped';
  if (!enabled) return 'Manual';
  return `Waiting for ${task.status === 'verify' ? 'verification' : task.status === 'pr' ? 'review' : 'coding'}`;
}

export function queueBadge(task, tasks, now, run, enabled) {
  if (task.queuedAt) return `Queue${task.queuePosition ? ` #${task.queuePosition}` : ''} · ${waitText(now - Date.parse(task.queuedAt))}`;
  if (task.status === 'verify' || task.status === 'pr') return activityLabel(task, run, enabled);
  return null;
}

// A task's review score on the card: its lowest scored round, or null when no round has a score.
export function lowestScore(reviewRounds) {
  const scores = reviewRounds.map((r) => r.score).filter((x) => x !== null);
  return scores.length ? Math.min(...scores) : null;
}

// A formatted score with the reviewer's fixes after it: "8.5 · reviewer fixed 1". Null adds nothing.
export function withReviewerFixes(score, reviewerDefects) {
  return reviewerDefects == null ? score : `${score} · reviewer fixed ${reviewerDefects}`;
}

// The owner's "do not claim": a description line starting HOLD, Markdown around it allowed (`**HOLD**`, `- HOLD`,
// `[HOLD]` ...), HOLDING not.
export function onHold(task) {
  return /^[\s*>_#[-]*HOLD(?![A-Za-z0-9]|_[A-Za-z0-9])/m.test(task.description || '');
}

// The status a drop on a column asks for: its first state, or nothing when the card is already there.
export function dropStatus(task, column) {
  return column.states.includes(task.status) ? null : column.states[0];
}

// Keep the title on its own line. Hover the short id for the full value.
export function cardTitleHtml(t, esc) {
  return `<div class="card-title">${esc(t.title)}</div>
    <div class="card-repo"><span>${esc(t.repository || 'no repository')}</span><span class="pill card-id" title="${esc(t.id)}">${esc(t.id.slice(0, 8))}</span></div>`;
}

// The task dialog's heading: "Edit Task" followed by the 8-char id pill when editing a task with an id, else "New Task".
export function dialogTitleHtml(task, esc) {
  if (!task) return 'New Task';
  const id = task.id ? String(task.id) : '';
  return id
    ? `Edit Task <span class="pill card-id" title="${esc(id)}">${esc(id.slice(0, 8))}</span>`
    : 'Edit Task';
}

// Highest Implement (step 3) round on a card once it has entered rework (round >= 2), or null.
export function reworkRound(task) {
  let max = 0;
  for (const g of task?.metrics?.groups ?? []) {
    if (g.step === 3 && Number.isInteger(g.round) && g.round > max) max = g.round;
  }
  return max >= 2 ? max : null;
}

// Orange "R{round}" pill placed right after the priority pill when a card has entered rework.
export function reworkBadgeHtml(task) {
  const round = reworkRound(task);
  return round ? `<span class="pill rework" title="Rework round ${round}: an earlier verification scored under 8">R${round}</span>` : '';
}

// True when a Start 409 failed solely because of QUEUE-HOLD (no other blocker and this card itself was not skipped).
export function isQueueHoldOnly(data, taskId) {
  const blockers = data?.blockers ?? [];
  const skipped = (data?.skipped ?? []).filter((s) => s.id === taskId);
  return blockers.length > 0 && blockers.every((b) => b.reason === 'QUEUE-HOLD') && skipped.length === 0;
}

const FORCE_PRIORITIES = new Set(['critical', 'high']);
const CODING_STATES = new Set(['explore', 'plan', 'implement']);
const OVERLAP_EXEMPT = /^wiki\/(.+\/)?log\.md$/;
const NON_FORCE_SKIP = new Set(['HOLD', 'AGENT-ACTIVE', 'NO-REPO-PROFILE', 'UNSUPPORTED-MODEL', 'AUTHMODE-NOENV']);
const DRAIN_ONLY_BLOCKERS = new Set(['NO-NEW-CLAIMS', 'CLAIM-BUDGET']);

function prOverlaps(a, b) {
  if (a.bypassOverlap === true) return false;
  if (!Array.isArray(a.prFiles) || !Array.isArray(b.prFiles)) return true;
  const files = new Set(a.prFiles);
  return b.prFiles.some((p) => files.has(p) && !OVERLAP_EXEMPT.test(p));
}

export function formatForceTooltip(reasons) {
  const unique = [...new Set(reasons.filter(Boolean))];
  const list = unique.length ? unique.join(', ') : 'queue/slot limits';
  return `Force start — bypasses ${list} (all queue, slot, host, quota, cap & overlap limits for this step; exempt from quota stop)`;
}

// True when a Start 409 on a High/Critical card was caused only by bypassable limits.
export function isForceableStartError(data, task) {
  if (!task || !FORCE_PRIORITIES.has(task.priority) || onHold(task) || task.needsInput) return false;
  const blockers = (data?.blockers ?? []).filter((b) => !DRAIN_ONLY_BLOCKERS.has(b.reason));
  const skipped = (data?.skipped ?? []).filter((s) => s.id === task.id);
  if (skipped.some((s) => NON_FORCE_SKIP.has(s.reason))) return false;
  return blockers.length > 0 || skipped.length > 0;
}

// The rule of evaluateClaim's LAST-RUN-FAILED (src/conditions.js, mayRetry in src/recovery.js), which the browser cannot load.
function lastRunFailed(last, attempts, max) {
  if (!['failed', 'stopped'].includes(last?.status)) return false;
  const retryable = last.status === 'failed' || last.stopReason === 'quota';
  return !((last.round ?? 1) === 1 && max != null && attempts < max && retryable);
}

// lastCoder = the card's newest Coder run; run = its newest run of any kind.
// Returns { reasons, title } when the owner should see a Force start button for this card, else null.
// Shown only for high/critical cards with no active agent, passing non-bypassable checks, when either:
// (a) the card is queued (queuedAt), or (b) it is a todo or rework/resume coding card blocked by a limit.
export function forceStartInfo(task, { run = null, lastCoder = null, tasks = [], settings = {}, runner = null, conditions = null, familyOf = () => 'claude' } = {}) {
  if (!task || !FORCE_PRIORITIES.has(task.priority) || task.status === 'done') return null;
  if (run && (run.status === 'running' || run.status === 'paused')) return null;
  if (onHold(task) || task.needsInput) return null;
  if (!task.repository || !settings?.repositories?.[task.repository]) return null;
  if (task.status === 'pr' && (!task.pullRequestNumber || run?.pendingMerge)) return null;
  if (task.status === 'todo' && task.heldFrom === 'pr' && run?.pendingMerge) return null;
  const agentId = task.id ? `ct:${task.id.slice(0, 8)}` : null;
  if (task.status !== 'todo' && task.status !== 'pr' && task.claimedBy && task.claimedBy !== agentId) return null;

  const heldStep = task.status === 'todo' && (task.heldFrom === 'verify' || (task.heldFrom === 'pr' && task.pullRequestNumber)) ? task.heldFrom : null;
  const targetState = heldStep ?? task.status;
  const targetKind = targetState === 'verify' ? 'verifier' : targetState === 'pr' ? 'reviewer' : 'coder';
  const model = targetKind === 'verifier' ? (task.verificationModel || '') : targetKind === 'reviewer' ? '' : (task.codingModel || '');
  const family = targetKind === 'reviewer' ? 'claude' : familyOf(model);
  const supported = runner?.supported ?? ['claude'];
  if (!supported.includes(family)) return null;

  const reasons = [];
  const add = (r) => { if (r && !reasons.includes(r)) reasons.push(r); };
  const limits = settings?.limits ?? {};
  const activeInSlot = (slot) => tasks.filter((t) => !t.queuedAt && (slot === 'coding' ? CODING_STATES.has(t.status) : t.status === slot)).length;
  const totalQueued = tasks.filter((t) => Boolean(t.queuedAt)).length;
  const c = conditions ?? {};

  // The limits that also refuse POST /run on a rework or resumed card; the family limits do not.
  const addHost = () => {
    if (!runner) return;
    if (c.maxLoad != null && runner.load > c.maxLoad) add('LOAD-HIGH');
    if (c.minFreeDiskGb != null && runner.freeDiskGb < c.minFreeDiskGb) add('DISK-LOW');
    const isCoder = targetKind === 'coder';
    const parallelCount = isCoder ? (runner.codingRunning ?? 0) : ((runner.running ?? 0) + (runner.paused ?? 0) - (runner.codingRunning ?? 0));
    if (c.maxParallel != null && parallelCount >= c.maxParallel) add('MAX-PARALLEL');
  };
  const addFamily = () => {
    if (!runner) return;
    if (c.familyCaps?.[family] != null && (runner.runningByFamily?.[family] ?? 0) >= c.familyCaps[family]) add('FAMILY-CAP');
    if (task.priority !== 'critical') {
      const quotaOn = c.quotaMaxPercent != null || c.quotaDrainPercent != null;
      const q = runner.quota?.find((x) => x.family === family);
      const apiKey = q?.authMode === 'api-key' || settings?.authModes?.[family] === 'api-key';
      if (quotaOn && !apiKey && (!q || q.state === 'unknown' || q.state === 'stale')) {
        add(q?.state === 'stale' ? 'QUOTA-STALE' : 'QUOTA-UNKNOWN');
      } else if (q && !apiKey && q.percent != null) {
        if (c.quotaMaxPercent != null && q.percent >= c.quotaMaxPercent) add('QUOTA');
        else if (c.quotaDrainPercent != null && q.percent > c.quotaDrainPercent) add('QUOTA-DRAIN');
      }
    }
  };

  if (task.queuedAt) {
    const slot = CODING_STATES.has(task.status) ? 'coding' : task.status;
    if (limits[slot] && activeInSlot(slot) >= limits[slot]) add(slot === 'coding' ? 'CODING-FULL' : `${slot.toUpperCase()}-FULL`);
    if (task.status === 'pr' && tasks.some((o) => o.id !== task.id && o.status === 'pr' && !o.queuedAt && prOverlaps(task, o))) add('PR-OVERLAP');
    addHost();
    addFamily();
    if (!reasons.length) add('QUEUED');
    return { reasons, title: formatForceTooltip(reasons) };
  }

  if (task.status === 'todo') {
    for (const b of runner?.claim?.blockers ?? []) {
      if (DRAIN_ONLY_BLOCKERS.has(b.reason)) continue;
      if (heldStep && (b.reason === 'MAX-PARALLEL' || b.reason === 'CODING-FULL')) continue;
      add(b.reason);
    }
    if (!heldStep && limits.coding && activeInSlot('coding') >= limits.coding) add('CODING-FULL');
    if (heldStep && limits[heldStep] && activeInSlot(heldStep) >= limits[heldStep]) add(`${heldStep.toUpperCase()}-FULL`);
    if (heldStep === 'pr' && tasks.some((o) => o.id !== task.id && o.status === 'pr' && !o.queuedAt && prOverlaps(task, o))) add('PR-OVERLAP');
    if (settings?.queueLimit && totalQueued >= settings.queueLimit) add('QUEUE-FULL');
    if (c.queueHold != null) {
      for (const s of ['explore', 'plan', 'implement', 'verify', 'pr']) {
        if (tasks.filter((t) => t.status === s && t.queuedAt).length > c.queueHold) add('QUEUE-HOLD');
      }
    }
    if (runner?.alerts?.some((a) => a.kind === 'MAIN-RED' && a.repository === task.repository && a.taskId !== task.id)) add('MAIN-RED');
    if (c.repositories && !c.repositories.includes(task.repository)) add('REPO-NOT-ALLOWED');
    if (c.minPriority && PRIORITY_ORDER[task.priority] > PRIORITY_ORDER[c.minPriority]) add('BELOW-MIN-PRIORITY');
    if (lastRunFailed(lastCoder, task.attemptCount ?? 0, c.maxAttempts)) add('LAST-RUN-FAILED');
    addHost();
    addFamily();
    return reasons.length ? { reasons, title: formatForceTooltip(reasons) } : null;
  }

  if (CODING_STATES.has(task.status)) {
    const ours = task.claimedBy === agentId;
    const isRework = task.status === 'implement' && ours && ['verifier', 'reviewer'].includes(run?.kind) && run?.status === 'exited' && run?.verdict?.result === 'REWORK';
    const isResume = ours && run && (!run.kind || run.kind === 'coder') && ['failed', 'stopped'].includes(run.status);
    const isHeld = ours && task.heldFrom === task.status;
    if (!isRework && !isResume && !isHeld) return null;
    addHost();
    return reasons.length ? { reasons, title: formatForceTooltip(reasons) } : null;
  }

  return null;
}
