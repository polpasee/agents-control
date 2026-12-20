// What the Control Room shows, worked out from the board's tasks and the Token Checkup:
// a node per active task, the workers behind them, the next in the queue, a log of moves.
import { stateTimes, WORK_STATES } from './journey.js';
import { onHold } from './board.js';

const PRIORITIES = ['critical', 'high', 'normal', 'low'];
const QUEUE_SHOWN = 5;
const LOG_SHOWN = 12;

const byPriorityThenAge = (a, b) => PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority) || a.createdAt.localeCompare(b.createdAt);

// A question often carries a HOLD line and a failed run too. Show the most useful reason once.
export function attentionTasks(tasks, latest, alerts = []) {
  const rows = [];
  for (const task of tasks) {
    const run = latest.get(task.id);
    const alert = alerts.find(a => a.taskId === task.id);
    const add = (rank, label, detail) => rows.push({ task, rank, label, detail });
    if (task.status === 'done') {
      if (task.lastError?.startsWith('cleanup ')) add(2, 'Cleanup failed', task.lastError);
    } else if (task.needsInput) add(0, 'Needs input', task.needsInput.question);
    else if (alert) add(1, alert.kind, alert.message);
    else if (run?.status === 'failed') add(2, 'Run failed', run.error || 'Review the latest run');
    else if (run?.status === 'paused') add(3, 'Paused', 'Open the log to review or resume');
    else if (onHold(task)) add(4, 'On hold', 'Review the HOLD line in the description');
    else if (task.status === 'todo' && run?.status === 'stopped') add(4, 'Stopped', 'Review the last run before retrying');
  }
  return rows.sort((a, b) => a.rank - b.rank || byPriorityThenAge(a.task, b.task));
}

export function quotaWarnings(quota, { quotaDrainPercent: drain, quotaMaxPercent: skip, quotaStopPercent: stop }) {
  const warnings = [];
  for (const { family, percent, state, authMode } of quota) {
    if (authMode === 'api-key') continue;
    if (state === 'unknown' || state === 'stale') {
      if (drain != null || skip != null) warnings.push(`${family} ${state}`);
    } else if (percent != null && ((drain != null && percent > drain) || (skip != null && percent >= skip) || (stop != null && percent >= stop))) {
      warnings.push(`${family} ${Math.round(percent)}%`);
    }
  }
  return warnings;
}

// The Token Checkup card a model draws its quota from.
export function quotaId(model) {
  if (/codex|gpt/.test(model)) return 'codex';
  if (/gemini|agy/.test(model)) return 'agy-gemini';
  if (/claude|opus|sonnet|haiku/.test(model)) return 'claude';
  return null;
}

// The current step's model:effort, else the role model the card asks for in that state.
function workerOf(task, stepNo) {
  const reported = task.metrics.groups.filter((g) => g.step === stepNo).flatMap((g) => g.models)[0];
  if (reported) return reported;
  const role = { implement: ['codingModel', 'codingEffort'], verify: ['verificationModel', 'verificationEffort'], pr: ['prModel', 'prEffort'] }[task.status];
  return role && task[role[0]] ? `${task[role[0]]}${task[role[1]] ? `:${task[role[1]]}` : ''}` : null;
}

export function controlModel(tasks, usage, now) {
  const quota = (model, window) => usage.cards.find((c) => c.id === quotaId(model))?.[window]?.percent ?? null;

  const node = (task) => {
    const stepNo = WORK_STATES.indexOf(task.status) + 1;
    return {
      id: task.id, title: task.title, status: task.status, priority: task.priority, stepNo,
      elapsedMs: stateTimes(task, now).find((t) => t.current)?.ms ?? 0,
      worker: workerOf(task, stepNo),
      tokens: task.metrics.tokens.total,
    };
  };
  // Only active cards: a queued card waits for a slot, so no worker is on it yet.
  const active = tasks.filter((t) => WORK_STATES.includes(t.status));
  const nodes = active.filter((t) => !t.queuedAt).sort(byPriorityThenAge).map(node);

  const workers = [];
  for (const n of nodes.filter((x) => x.worker)) {
    let w = workers.find((x) => x.label === n.worker);
    if (!w) {
      w = { label: n.worker, fiveHour: quota(n.worker, 'fiveHour'), sevenDay: quota(n.worker, 'sevenDay'), nodeIds: [] };
      workers.push(w);
    }
    w.nodeIds.push(n.id);
  }

  const todo = tasks.filter((t) => t.status === 'todo').sort(byPriorityThenAge);
  const log = tasks.flatMap((t) => t.statusHistory.slice(1).map((entry, i) => ({
    at: entry.at, title: t.title, from: t.statusHistory[i].status, to: entry.status,
  }))).sort((a, b) => b.at.localeCompare(a.at)).slice(0, LOG_SHOWN);

  return {
    nodes,
    workers,
    queue: { total: todo.length, next: todo.slice(0, QUEUE_SHOWN).map((t) => ({ id: t.id, title: t.title, priority: t.priority })) },
    log,
    totals: {
      tasks: tasks.length,
      todo: todo.length,
      queued: active.length - nodes.length,
      inProgress: nodes.length,
      done: tasks.filter((t) => t.status === 'done').length,
      tokens: tasks.reduce((sum, t) => sum + t.metrics.tokens.total, 0),
      cost: tasks.reduce((sum, t) => sum + (t.metrics.cost ?? 0), 0),
    },
  };
}

// Time in this visit to the stage, excluding any wait before the slot opened.
export function workRows(tasks, latest, now, sort) {
  return tasks.filter(t => WORK_STATES.includes(t.status)).map(task => {
    const entry = task.statusHistory.at(-1);
    const since = task.queuedAt || entry.queuedUntil || entry.at;
    const run = latest.get(task.id);
    return { task, elapsed: Math.max(0, now - Date.parse(since)), run, cost: task.metrics.cost };
  }).sort((a, b) => (sort === 'cost' && (b.cost ?? -1) - (a.cost ?? -1)) || b.elapsed - a.elapsed);
}

// ---------- The graph: the board in the centre, its cards around it, each card's agents around the card ----------
const GRAPH_STATES = ['todo', 'explore', 'plan', 'implement', 'verify', 'pr'];
export const GRAPH_MAX_TASKS = 12;

export function topologyTasks(tasks, callFilter) {
  return callFilter === 'active' ? tasks.filter((t) => t.status !== 'todo') : tasks;
}

// Cards still in the workflow (not done), those with an agent on them first, then by state (furthest first) and priority.
// Each card carries its active agents (running or paused runs, newest first) and its angle around the centre.
export function graphModel(tasks, runs) {
  const activeRuns = runs.filter((r) => r.status === 'running' || r.status === 'paused');
  const agentsOf = (id) => activeRuns.filter((r) => r.taskId === id).map((r) => ({
    runId: r.id, kind: !r.kind || r.kind === 'orchestrator' ? 'coder' : r.kind, status: r.status, model: r.model, effort: r.effort, round: r.round ?? 1, startedAt: r.startedAt,
  }));
  const shown = tasks.filter((t) => GRAPH_STATES.includes(t.status))
    .map((t) => ({ t, agents: agentsOf(t.id) }))
    .sort((a, b) => (b.agents.length > 0) - (a.agents.length > 0)
      || GRAPH_STATES.indexOf(b.t.status) - GRAPH_STATES.indexOf(a.t.status)
      || byPriorityThenAge(a.t, b.t));
  const kept = shown.slice(0, GRAPH_MAX_TASKS);
  return {
    hub: { tasks: shown.length, agents: activeRuns.length, running: activeRuns.filter((r) => r.status === 'running').length },
    hidden: shown.length - kept.length,
    tasks: kept.map(({ t, agents }, i) => ({
      id: t.id, title: t.title, status: t.status, priority: t.priority, queued: Boolean(t.queuedAt),
      stepNo: WORK_STATES.indexOf(t.status) + 1, hold: Boolean(t.needsInput),
      angle: -Math.PI / 2 + (2 * Math.PI * i) / Math.max(kept.length, 1),
      agents,
    })),
  };
}
