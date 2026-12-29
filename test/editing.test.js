import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { changes } from '../public/edits.js';
import { createServer } from '../server.js';
import { openStore } from '../src/store.js';
import { createScheduler } from '../src/scheduler.js';
import { readConditions } from '../src/conditions.js';
import { stubUsage } from './helpers.js';

test('drafts recover only edited fields, keep the original conflict check and clear on discard', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const tab = new Map();
  const context = {
    editingId: 'one', changes, initialValues: { title: 'First', description: 'Old' },
    originalTask: { title: 'First', description: 'Old' }, taskValues: () => ({ title: 'First', description: 'Draft' }),
    form: { elements: { title: { value: 'New title' }, description: {} } }, $: () => ({}), createKey: null,
    sessionStorage: { getItem: k => tab.get(k) ?? null, setItem: (k, v) => tab.set(k, v), removeItem: k => tab.delete(k) },
  };
  const draft = runInNewContext(app.slice(app.indexOf('const draftKey ='), app.indexOf('function requestClose')) +
    '\n({storeDraft, restoreDraft, clearDraft})', context);
  assert.ok(draft.storeDraft());
  context.editingId = 'other';
  draft.restoreDraft();
  assert.equal(context.form.elements.description.value, undefined);
  context.editingId = 'one';
  context.originalTask = { title: 'New title', description: 'Concurrent' };
  draft.restoreDraft();
  assert.equal(context.form.elements.description.value, 'Draft');
  assert.equal(context.form.elements.title.value, 'New title');
  assert.equal(context.originalTask.description, 'Old');
  draft.clearDraft();
  assert.equal(tab.size, 0);
});

test('manual performance shows a setup link instead of a pending GitHub request', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const chart = {}, label = {};
  const render = runInNewContext(app.match(/function renderPrsChart\(data\) \{[\s\S]*?\n\}/)[0] + '\nrenderPrsChart',
    { $: key => key === '#prs-chart' ? chart : { closest: () => label } });
  render(null);
  assert.match(chart.innerHTML, /manual mode/);
  assert.match(chart.innerHTML, /href="#setting"/);
  assert.equal(label.hidden, true);
  render({ errors: [], checkedAt: null });
  assert.match(chart.innerHTML, /Reading/);
  assert.equal(label.hidden, false);
});

test('stop confirmation is bound to the action, task, run and four-second window', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const buttons = {};
  const runsByTask = new Map([['a', { id: 'one', status: 'running' }], ['b', { id: 'two', status: 'paused' }]]);
  let now = 10000;
  const context = {
    editingId: 'a', runsByTask, ACTIVE_RUN: ['running', 'paused'], deleteBtn: { classList: { toggle() {} } },
    $: key => buttons[key] ??= {}, Date: { now: () => now }, setTimeout() {}, clearTimeout() {},
  };
  const confirm = runInNewContext(app.slice(app.indexOf('// A Stop'), app.indexOf('// ---------- The agent log')) + '\nconfirmAction', context);
  assert.equal(confirm('stop'), false);
  assert.match(buttons['#log-stop'].textContent, /Confirm Stop/);
  context.editingId = 'b';
  assert.equal(confirm('stop'), false);
  runsByTask.set('b', { id: 'three', status: 'running' });
  assert.equal(confirm('stop'), false);
  now += 4001;
  assert.equal(confirm('stop'), false);
  assert.equal(confirm('delete'), false);
  assert.equal(confirm('stop'), false);
  assert.equal(confirm('stop'), true);
  assert.equal(confirm('stop'), false);
});

test('the dialog saves before Start, stops on failed save and keeps the saved version for a retry', async () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const calls = [];
  const original = { title: 'Task', description: 'Before' };
  const edited = { ...original, description: 'After' };
  const context = {
    form: { reportValidity: () => true, elements: { status: { value: 'todo' } } }, dialog: { open: true }, editingId: 'demo',
    originalTask: original, initialValues: original, taskValues: () => edited, changes,
    $: () => ({}), updateStartLabel() {}, clearDraft() {}, showToast() {}, isQueueHoldOnly: () => true,
    tasks: [], isForceableStartError: () => false, formatForceTooltip: () => '',
    api: async (method, path, body) => {
      calls.push([method, path, structuredClone(body)]);
      if (calls.length === 1 || method === 'POST') throw new Error('Blocked');
      return { ...edited, updatedAt: 'v2' };
    },
  };
  const start = runInNewContext(
    app.slice(app.indexOf('async function agentAction'), app.indexOf('// A Stop')) +
    app.slice(app.indexOf('async function saveEdits'), app.indexOf('function openDialog')) +
    "\nopts => agentAction('start', editingId, opts)", context);
  await start();
  assert.deepEqual(calls, [['PATCH', '/tasks/demo', { description: 'After', expected: { ...original, status: 'todo' } }]]);
  await start();
  await start({ overrideHold: true });
  const expected = { ...edited, status: 'todo' };
  assert.deepEqual(calls.slice(1), [
    calls[0],
    ['POST', '/tasks/demo/start', { expected }],
    ['POST', '/tasks/demo/start', { expected, overrideHold: true }],
  ]);
});

test('settings edits keep untouched caps, timers and profiles out of the request', () => {
  const before = {
    queueLimit: null, scheduler: { drain: { enabled: false, intervalSec: 60 } },
    claimConditions: { repositories: ['demo/app'], familyCaps: { codex: 2, claude: null } },
    repositories: { 'demo/app': { path: '/work/demo', gates: { fast: 'npm test' } } },
  };
  const after = structuredClone(before);
  after.queueLimit = 9;
  assert.deepEqual(changes(before, after), { queueLimit: 9 });
  after.claimConditions.familyCaps.claude = 0;
  after.scheduler.drain.enabled = true;
  after.repositories['demo/app'].gates = {};
  assert.deepEqual(changes(before, after), {
    queueLimit: 9, scheduler: { drain: { enabled: true } }, claimConditions: { familyCaps: { claude: 0 } },
    repositories: { 'demo/app': { path: '/work/demo', gates: {} } },
  });
});

async function setup(t) {
  const store = openStore(':memory:');
  const usage = stubUsage();
  const awake = [];
  const scheduler = createScheduler(store, {}, { onDrain: on => awake.push(on) });
  const starts = [];
  const runner = {
    refreshIfStale() {},
    start(id, options) {
      starts.push([store.get(id).description, options.overrideHold]);
      return { run: { taskId: id } };
    },
  };
  const server = createServer(store, usage, null, runner, scheduler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { scheduler.close(); server.close(); });
  const call = async (method, path, body) => {
    const res = await fetch(`http://localhost:${server.address().port}/api${path}`, {
      method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    await res.json();
    return res.status;
  };
  return { store, call, scheduler, awake, starts, runner, usage };
}

test('two editors can save different fields, but a stale edit cannot overwrite the same field', async t => {
  const { store, call } = await setup(t);
  const { id } = store.create({ title: 'Original' });
  const patch = body => call('PATCH', `/tasks/${id}`, body);
  assert.equal(await patch({ title: 'Desktop', expected: { title: 'Original' } }), 200);
  assert.equal(await patch({ description: 'Mobile', expected: { description: '' } }), 200);
  assert.equal(await patch({ title: 'Stale', expected: { title: 'Original' } }), 409);
  assert.deepEqual([store.get(id).title, store.get(id).description], ['Desktop', 'Mobile']);
});

test('Move to saves a specific coding step and rejects a stale move without changing other edits', async t => {
  const { store, call } = await setup(t);
  const { id } = store.create({ title: 'Draft' });
  const patch = body => call('PATCH', `/tasks/${id}`, body);
  assert.equal(await patch({ status: 'plan', expected: { status: 'todo' } }), 200);
  assert.equal(await patch({ status: 'done', title: 'Changed', expected: { status: 'todo', title: 'Draft' } }), 409);
  assert.deepEqual([store.get(id).status, store.get(id).title], ['plan', 'Draft']);
});

test('Start rechecks the saved instructions after quota refresh, including the override path', async t => {
  const { store, call, runner, starts } = await setup(t);
  const { id } = store.create({ title: 'Demo', description: 'Saved' });
  const start = body => call('POST', `/tasks/${id}/start`, body);
  runner.refreshIfStale = () => store.update(id, { description: 'Modified' });
  assert.equal(await start({ expected: { description: 'Saved' }, overrideHold: true }), 409);
  assert.deepEqual(starts, []);
  assert.equal(await start({ expected: { description: 'Modified' }, overrideHold: true }), 201);
  assert.deepEqual(starts, [['Modified', true]]);
});

test('Settings checks the original profile, including on removal, before applying any changes', async t => {
  const { store, call } = await setup(t);
  const patch = body => call('PATCH', '/settings', body);
  const profile = { path: '/work/demo', gates: { fast: 'demo', full: 'all' } };
  const repositories = { 'demo/app': profile };
  assert.equal(await patch({ repositories, expected: { repositories: { 'demo/app': null } } }), 200);
  const expected = { repositories: store.getSettings().repositories };
  const change = gates => ({ 'demo/app': { ...profile, gates: { ...profile.gates, ...gates } } });
  assert.equal(await patch({ repositories: change({ fast: 'quick' }), expected }), 200);
  assert.equal(await patch({ repositories: change({ full: 'suite' }), queueLimit: 3, expected: { ...expected, queueLimit: null } }), 409);
  assert.equal(await patch({ repositories: { 'demo/app': null }, expected }), 409);
  assert.equal(store.getSettings().repositories['demo/app'].gates.fast, 'quick');
  assert.equal(store.getSettings().queueLimit, null);
  assert.equal(await patch({ queueLimit: 4, expected: { queueLimit: null } }), 200);
  assert.equal(await patch({ queueLimit: 5, expected: { queueLimit: null } }), 409);
});

test('Settings checks only edited scheduler and claim fields', async t => {
  const { call } = await setup(t);
  const patch = body => call('PATCH', '/settings', body);
  const expected = { scheduler: { drain: { enabled: false } }, claimConditions: { familyCaps: { claude: null } } };
  const edit = { scheduler: { drain: { enabled: true } }, claimConditions: { familyCaps: { claude: 2 } }, expected };
  assert.equal(await patch({ claimConditions: { claimBudget: 2 } }), 200);
  assert.equal(await patch(edit), 200);
  assert.equal(await patch(edit), 409);
});

test('Settings rolls back all groups and scheduler side effects when any group fails', async t => {
  const { store, call, scheduler, awake, usage } = await setup(t);
  const patch = body => call('PATCH', '/settings', body);
  const schedulerChange = { drain: { enabled: true } };
  const before = readConditions(store);
  assert.equal(await patch({ queueLimit: 9, scheduler: schedulerChange, claimConditions: { maxParallel: 0 } }), 400);
  assert.equal(await patch({ queueLimit: 9, scheduler: { drain: { intervalSec: 1 } }, claimConditions: { maxParallel: 4 } }), 400);
  assert.equal(store.getSettings().queueLimit, null);
  assert.deepEqual(readConditions(store), before);
  assert.equal(scheduler.status().jobs.drain.nextRunAt, null);
  assert.deepEqual(awake, [false]);
  assert.equal(usage.refreshes, 0);
  assert.equal(await patch({ queueLimit: 9, scheduler: schedulerChange, claimConditions: { familyCaps: { claude: 0 } } }), 200);
  assert.equal(store.getSettings().queueLimit, 9);
  assert.deepEqual(readConditions(store).familyCaps, { codex: 2, claude: 0 });
  assert.ok(scheduler.status().jobs.drain.nextRunAt);
  assert.deepEqual(awake, [false, true]);
  assert.equal(await patch({ claimConditions: { familyCaps: { codex: null } } }), 200);
  assert.deepEqual(readConditions(store).familyCaps, { claude: 0 });
  assert.equal(await patch({ queueLimit: 10 }), 200);
  assert.deepEqual(awake, [false, true]);
});
