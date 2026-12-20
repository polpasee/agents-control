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
