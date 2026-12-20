import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attentionTasks, controlModel, quotaId, quotaWarnings, graphModel, GRAPH_MAX_TASKS, topologyTasks, workRows } from '../public/control.js';

const MIN = 60_000;
const t0 = Date.parse('2026-10-30T03:00:00Z');
const iso = (min) => new Date(t0 + min * MIN).toISOString();

let n = 0;
function task(title, status, history, extra = {}) {
  n += 1;
  return {
    id: `t${n}`, title, status, priority: 'normal', createdAt: iso(-1000 + n), updatedAt: iso(history.at(-1)[1]),
    codingModel: '', codingEffort: '', verificationModel: '', verificationEffort: '', prModel: '', prEffort: '',
    statusHistory: history.map(([s, min]) => ({ status: s, at: iso(min) })),
    metrics: { groups: [], tokens: { total: 0 }, cost: null },
    ...extra,
  };
}
const usage = { cards: [
  { id: 'claude', fiveHour: { percent: 1 }, sevenDay: { percent: 87 } },
  { id: 'codex', fiveHour: null, sevenDay: { percent: 95 } },
] };

test('nodes are the active tasks only: not todo, not done, not queued for a slot', () => {
  const tasks = [
    task('waiting', 'todo', [['todo', -5]]),
    task('on plan', 'plan', [['todo', -30], ['explore', -20], ['plan', -8]]),
    task('finished', 'done', [['todo', -100], ['implement', -90], ['done', -50]]),
    task('queued', 'verify', [['implement', -30], ['verify', -12]], { queuedAt: iso(-12) }),
    task('on implement', 'implement', [['todo', -40], ['implement', -25]]),
  ];
  const { nodes } = controlModel(tasks, usage, t0);
  assert.deepEqual(nodes.map((x) => x.title), ['on plan', 'on implement']);

  const plan = nodes[0];
  assert.equal(plan.stepNo, 2);
  assert.equal(plan.elapsedMs, 8 * MIN);
});

test('who works a node comes from the current step, else the role model for that state', () => {
  const withSteps = task('with steps', 'implement', [['implement', -10]], {
    metrics: { groups: [{ step: 3, models: ['claude-sonnet-5-5:low'], tokens: { total: 5 } }], tokens: { total: 5 }, cost: 1 },
  });
  const byRole = task('by role', 'verify', [['verify', -3]], { verificationModel: 'claude-opus-5-5', verificationEffort: 'medium' });
  const reviewing = task('reviewing', 'pr', [['pr', -2]], { prModel: 'claude-opus-5-5', prEffort: 'high' });
  assert.equal(controlModel([reviewing], usage, t0).nodes[0].worker, 'claude-opus-5-5:high');
  const nobody = task('nobody', 'explore', [['explore', -1]]);
  const { nodes, workers } = controlModel([withSteps, byRole, nobody], usage, t0);
  const who = Object.fromEntries(nodes.map((x) => [x.title, x.worker]));
  assert.deepEqual(who, { 'with steps': 'claude-sonnet-5-5:low', 'by role': 'claude-opus-5-5:medium', nobody: null });

  const sonnet = workers.find((w) => w.label === 'claude-sonnet-5-5:low');
  assert.deepEqual(sonnet.nodeIds, [withSteps.id]);
  assert.deepEqual([sonnet.fiveHour, sonnet.sevenDay], [1, 87]);
  assert.equal(workers.length, 2);
});

test('quota family of a model name', () => {
  assert.equal(quotaId('claude-opus-5-5:medium'), 'claude');
  assert.equal(quotaId('codex-sol:high'), 'codex');
  assert.equal(quotaId('gpt-6.1-sol'), 'codex');
  assert.equal(quotaId('agy-gemini'), 'agy-gemini');
  assert.equal(quotaId('mystery'), null);
});

test('the queue is the todo cards by priority then age, with the full count', () => {
  const tasks = [
    task('low', 'todo', [['todo', -9]], { priority: 'low' }),
    task('normal old', 'todo', [['todo', -9]]),
    task('critical', 'todo', [['todo', -9]], { priority: 'critical' }),
    ...Array.from({ length: 5 }, (_, i) => task(`normal ${i}`, 'todo', [['todo', -9]])),
  ];
  const { queue } = controlModel(tasks, usage, t0);
  assert.equal(queue.total, 8);
  assert.deepEqual(queue.next.map((x) => x.title), ['critical', 'normal old', 'normal 0', 'normal 1', 'normal 2']);
});

test('the log lists moves between states, newest first, and not the creation of a card', () => {
  const tasks = [
    task('a', 'plan', [['todo', -30], ['explore', -20], ['plan', -8]]),
    task('b', 'explore', [['todo', -10], ['explore', -2]]),
  ];
  const { log } = controlModel(tasks, usage, t0);
  assert.deepEqual(log.map((e) => [e.title, e.from, e.to]), [['b', 'todo', 'explore'], ['a', 'explore', 'plan'], ['a', 'todo', 'explore']]);
  const many = controlModel(Array.from({ length: 20 }, (_, i) => task(`x${i}`, 'explore', [['todo', -50], ['explore', -i]])), usage, t0);
  assert.equal(many.log.length, 12);
});

test('totals count tasks by state and add up tokens and cost', () => {
  const tasks = [
    task('q', 'todo', [['todo', -1]]),
    task('w', 'implement', [['implement', -1]], { metrics: { groups: [], tokens: { total: 1000 }, cost: 0.5 } }),
    task('d', 'done', [['implement', -9], ['done', -2]], { metrics: { groups: [], tokens: { total: 500 }, cost: null } }),
  ];
  assert.deepEqual(controlModel(tasks, usage, t0).totals, { tasks: 3, todo: 1, queued: 0, inProgress: 1, done: 1, tokens: 1500, cost: 0.5 });
});

test('work rows separate current stage time from slot waits and sort known costs first', () => {
  const queued = task('waiting', 'pr', [['pr', -9]], { queuedAt: iso(-9) });
  const active = task('busy', 'verify', [['verify', -45]]);
  active.statusHistory[0].queuedUntil = iso(-3);
  active.metrics.cost = 2;
  const cards = [active, queued, task('finished', 'done', [['done', -1]])];
  const runs = new Map([[active.id, { status: 'paused' }]]);
  const rows = workRows(cards, runs, t0, 'time');
  assert.deepEqual(rows.map(r => r.elapsed), [9 * MIN, 3 * MIN]);
  assert.equal(rows[1].run.status, 'paused');
  assert.equal(workRows(cards, runs, t0, 'cost')[0].task.id, active.id);
});

test('a queued card holds no slot, so its role model is not a worker', () => {
  const queued = task('queued', 'verify', [['implement', -30], ['verify', -12]], {
    queuedAt: iso(-12), verificationModel: 'claude-opus-5-5', verificationEffort: 'high',
  });
  const active = task('active', 'verify', [['verify', -5]], { verificationModel: 'claude-opus-5-5', verificationEffort: 'high' });
  assert.deepEqual(controlModel([queued, active], usage, t0).workers.map((w) => w.nodeIds), [[active.id]]);
  const { totals } = controlModel([queued, active], usage, t0);
  assert.deepEqual([totals.queued, totals.inProgress], [1, 1]);
  const { hub } = graphModel([queued, active], [{ taskId: active.id, status: 'paused' }]);
  assert.deepEqual([hub.running, hub.agents - hub.running], [0, 1]);
});

test('graphModel: the cards around the centre, the ones with agents first, each with its active agents only', () => {
  const tasks = [
    task('waiting', 'todo', [['todo', -5]]),
    task('verifying', 'verify', [['todo', -30], ['verify', -2]]),
    task('finished', 'done', [['todo', -100], ['done', -50]]),
    task('coding', 'implement', [['todo', -40], ['implement', -25]]),
  ];
  const [waiting, verifying, , coding] = tasks;
  const runs = [
    { id: 'r3', taskId: coding.id, kind: 'coder', status: 'running', model: 'claude-sonnet-5-5', effort: 'low', round: 2 },
    { id: 'r2', taskId: verifying.id, kind: 'coder', status: 'exited' },
    { id: 'r1', taskId: coding.id, status: 'failed' },
  ];
  const g = graphModel(tasks, runs);
  assert.deepEqual(g.tasks.map((x) => x.title), ['coding', 'verifying', 'waiting']); // done is not shown
  assert.deepEqual(g.hub, { tasks: 3, agents: 1, running: 1 });
  assert.deepEqual(g.tasks[0].agents.map((a) => [a.runId, a.kind, a.round]), [['r3', 'coder', 2]]);
  assert.deepEqual(g.tasks[1].agents, []);
  assert.equal(g.tasks[0].angle, -Math.PI / 2); // the first card sits at the top
  assert.ok(Math.abs(g.tasks[1].angle - (-Math.PI / 2 + (2 * Math.PI) / 3)) < 1e-9);
  assert.equal(waiting.status, 'todo');
});

test('3D Active hides TODO cards and keeps queued cards without agents', () => {
  const tasks = [
    task('todo', 'todo', [['todo', -10]]),
    task('queued', 'verify', [['verify', -5]], { queuedAt: iso(-5) }),
    task('coding', 'implement', [['implement', -2]]),
  ];
  const graph = graphModel(tasks, [{ id: 'run', taskId: tasks[2].id, status: 'running' }]);
  assert.deepEqual(topologyTasks(graph.tasks, 'active').map((t) => t.title), ['coding', 'queued']);
  assert.deepEqual(topologyTasks(graph.tasks, 'all').map((t) => t.title), ['coding', 'queued', 'todo']);
  assert.deepEqual(graph.hub, { tasks: 3, agents: 1, running: 1 });
});

test('graphModel keeps at most GRAPH_MAX_TASKS cards and says how many are hidden', () => {
  const many = Array.from({ length: GRAPH_MAX_TASKS + 3 }, (_, i) => task(`t${i}`, 'todo', [['todo', -i]]));
  const g = graphModel(many, []);
  assert.equal(g.tasks.length, GRAPH_MAX_TASKS);
  assert.equal(g.hidden, 3);
});

test('attention shows one reason per task, with owner questions first and only the latest run', () => {
  const cards = [
    task('Held', 'todo', [['todo', 0]], { description: 'HOLD' }),
    task('Completed', 'done', [['done', 1]]),
    task('Retrying', 'implement', [['implement', 0]]),
    task('Question', 'todo', [['todo', 1]], { description: 'HOLD', needsInput: { question: 'Which style?' } }),
    task('Review', 'pr', [['pr', 1]]),
    task('Failed', 'verify', [['verify', 0]]),
    task('Cleanup', 'done', [['done', 2]], { lastError: 'cleanup failed' }),
  ];
  const latest = new Map(cards.map(c => [c.id, { status: 'failed' }]));
  latest.set(cards[2].id, { status: 'running' });
  latest.delete(cards[0].id);
  const alerts = [{ taskId: cards[4].id, kind: 'PR-STALE', message: 'No reviewer' }];
  const rows = attentionTasks(cards, latest, alerts);
  assert.deepEqual(rows.map(r => r.task.title), ['Question', 'Review', 'Failed', 'Cleanup', 'Held']);
  assert.equal(rows[0].detail, 'Which style?');
  assert.equal(rows[1].detail, 'No reviewer');
  assert.deepEqual(attentionTasks([], latest, alerts), []);
});

test('attention follows the configured quota thresholds, excluding API keys and disabled limits', () => {
  const quota = [
    { family: 'codex', percent: 80, state: 'ok' },
    { family: 'claude', percent: 90, state: 'ok' },
    { family: 'agy-gemini', percent: 99, authMode: 'api-key' },
  ];
  assert.deepEqual(quotaWarnings(quota, { quotaDrainPercent: 80 }), ['claude 90%']);
  assert.deepEqual(quotaWarnings(quota, { quotaMaxPercent: 80 }), ['codex 80%', 'claude 90%']);
  assert.deepEqual(quotaWarnings(quota, { quotaStopPercent: 90 }), ['claude 90%']);
  assert.deepEqual(quotaWarnings(quota, {}), []);
  assert.deepEqual(quotaWarnings([{ family: 'codex', state: 'stale', percent: 96 }], { quotaMaxPercent: 90 }), ['codex stale']);
});
