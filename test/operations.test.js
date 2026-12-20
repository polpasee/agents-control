import test from 'node:test';
import assert from 'node:assert/strict';
import { freshBoard } from './helpers.js';

test('history is newest first, excludes content and credentials, and rolls back with a task', async t => {
  const { store, call, close } = await freshBoard();
  t.after(close);
  const privateText = 'example sensitive field';
  const { body } = await call('POST', '/tasks', { title: privateText });
  const path = '/tasks/' + body.id;
  await call('PATCH', path, { status: 'explore', description: privateText });
  assert.throws(() => store.transaction(() => {
    store.update(body.id, { title: 'Transient edit' });
    throw new Error('rollback');
  }));
  store.setConfig('tokens', { read: privateText });
  await call('DELETE', path);
  const history = (await call('GET', '/audit')).body;
  assert.deepEqual(history.map(e => e.action), ['deleted', 'moved', 'created']);
  assert.ok(history.every(e => e.actor === 'local' && e.taskId === body.id && Date.parse(e.at)));
  assert.ok(history[1].fields.includes('description'));
  assert.equal(history[1].to, 'explore');
  assert.ok(!JSON.stringify(history).includes(privateText));
  assert.equal((await call('GET', '/audit?before=' + history[1].seq)).body.length, 1);
});

test('history captures run transitions, settings sections and undo, without agent output', async t => {
  const { store, call, close } = await freshBoard();
  t.after(close);
  const task = store.create({ title: 'Demo' });
  const run = { id: 'sample', taskId: task.id, kind: 'coder', status: 'running', startedAt: task.updatedAt };
  store.saveRun(run);
  store.saveRun({ ...run, status: 'failed', error: 'hidden output' });
  store.restore(task.id, store.delete(task.id));
  await call('PATCH', '/settings', { queueLimit: 5 });
  const history = (await call('GET', '/audit')).body;
  assert.deepEqual(history.slice(0, 5).map(e => e.action), ['settings', 'restored', 'deleted', 'run', 'run']);
  assert.equal(history[3].to, 'failed');
  assert.equal(history[3].runId, run.id);
  assert.ok(!JSON.stringify(history).includes('hidden output'));
});

test('health exposes aggregate samples without task content', async t => {
  const { call, close } = await freshBoard();
  t.after(close);
  await call('GET', '/meta');
  const { status, body } = await call('GET', '/health');
  assert.equal(status, 200);
  assert.ok(body.requests >= 1 && body.uptimeSec >= 0 && body.rssMb > 0);
  assert.equal(body.errors, 0);
  assert.ok(Array.isArray(body.hours));
});

test('idle responses are conditional, and editing a card invalidates the old tag', async t => {
  const { store, url, close } = await freshBoard();
  t.after(close);
  const task = store.create({ title: 'Demo' });
  for (const route of ['/tasks', '/runs', '/settings']) {
    const response = await fetch(url + route);
    await response.json();
    const tag = response.headers.get('etag');
    assert.ok(tag);
    const read = () => fetch(url + route, { headers: { 'if-none-match': tag } });
    assert.equal((await read()).status, 304);
    store.update(task.id, { title: 'Changed ' + route });
    const changed = await read();
    assert.equal(changed.status, 200);
    await changed.json();
  }
  store.update(task.id, { status: 'explore' });
  const active = await fetch(url + '/tasks');
  assert.equal(active.headers.get('etag'), null);
  await active.json();
});

test('hourly monitoring rolls up peaks and drops samples older than 30 days', async t => {
  const { store, close } = await freshBoard();
  t.after(close);
  for (let hour = 1; hour <= 744; hour++) store.saveHealth(hour, 10, 0, 45, 120);
  store.saveHealth(744, 2, 1, 65, 30);
  const hours = store.hours();
  assert.equal(hours.length, 720);
  assert.equal(hours.at(-1).hour, 25);
  assert.deepEqual({ ...hours[0] }, { hour: 744, requests: 12, errors: 1, peakMb: 65, lagMs: 120 });
});

test('active refreshes transfer only live or changed cards, including deletion, across monitoring samples', async t => {
  const { store, url, close } = await freshBoard();
  t.after(close);
  const active = store.create({ title: 'Working', status: 'implement' });
  const other = store.create({ title: 'Idle' });
  store.create({ title: 'Unchanged' });
  let tag = '';
  const read = async () => {
    const r = await fetch(url + '/tasks', { headers: { 'x-board-delta': '1', 'if-none-match': tag } });
    tag = r.headers.get('etag');
    assert.ok(tag);
    return r.json();
  };
  assert.equal((await read()).length, 3);
  store.saveHealth(1, 10, 0, 50, 0);
  assert.deepEqual((await read()).changed.map(t => t.id), [active.id]);
  store.update(other.id, { title: 'Edited' });
  assert.equal((await read()).changed.length, 2);
  store.delete(other.id);
  assert.deepEqual((await read()).removed, [other.id]);
});

test('audit filters apply before pagination and expose only allowed numeric settings', async t => {
  const { store, call, close } = await freshBoard();
  t.after(close);
  const task = store.create({ title: 'Demo' });
  store.update(task.id, { priority: 'critical' });
  for (let i = 0; i < 55; i++) store.create({ title: 'Other' });
  const page = (await call('GET', '/audit?task=' + task.id.slice(0, 8) + '&action=edited')).body;
  assert.deepEqual(page.map(e => e.taskId), [task.id]);
  store.setConfig('claim', { maxParallel: 2, repositories: ['sensitive'] });
  store.setConfig('claim', { maxParallel: 3, repositories: ['private'] });
  const recent = (await call('GET', '/audit?action=settings')).body;
  assert.deepEqual(recent[0].changes.maxParallel, [2, 3]);
  assert.doesNotMatch(JSON.stringify(recent), /sensitive|private/);
});

test('health distinguishes rising peaks, missing samples, errors and overdue scheduler work', async () => {
  const { healthAlerts } = await import('../src/operations.js');
  const input = { hours: [150, 120, 100].map((peakMb, i) => ({ hour: 3 - i, peakMb })), errors: 1, elapsed: 130000 };
  const jobs = { drain: { lastError: 'private' }, checkup: { enabled: true, nextRunAt: new Date(0).toISOString() } };
  const alerts = healthAlerts(input, jobs);
  assert.equal(alerts.length, 5);
  assert.doesNotMatch(alerts.join(' '), /private/);
  assert.deepEqual(healthAlerts({ hours: [], elapsed: 1000, errors: 0 }), []);
});

test('the independent health command reports an unreachable service', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const b = await freshBoard();
  const exec = () => promisify(execFile)(process.execPath, ['scripts/check-health.mjs'],
    { env: { ...process.env, PORT: new URL(b.url).port } });
  try { assert.match((await exec()).stdout, /Healthy/); } finally { b.close(); }
  await assert.rejects(exec(), e => e.code === 1 && /unavailable/.test(e.stdout));
});
