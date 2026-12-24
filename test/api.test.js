import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, usageFor } from '../server.js';
import { openStore } from '../src/store.js';
import { priceFor, family } from '../src/metrics.js';
import { createUsage, codexRate, parseClaudeUsage, parseAgyUsage } from '../src/usage.js';

let server;
let base;
// Stands in for the real Token Checkup so tests never run the CLIs.
const usage = { refreshes: 0, get: () => ({ checkedAt: null, cards: [] }), refresh() { this.refreshes += 1; } };

before(async () => {
  server = createServer(openStore(':memory:'), usage);
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://localhost:${server.address().port}/api`;
});

after(() => server.close());

async function call(method, path, body, headers = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
}

test('a retried create returns one card, even after edits, and cannot resurrect a deleted card', async () => {
  const post = (title, key = 'create-1') => call('POST', '/tasks', { title }, { 'Idempotency-Key': key });
  assert.equal((await post('')).status, 400);
  const [first, retry] = await Promise.all([post('Sample'), post('Sample')]);
  assert.equal(first.status, 201);
  const { id } = first.body;
  assert.equal(retry.body.id, id);
  await call('PATCH', `/tasks/${id}`, { title: 'Edited' });
  assert.equal((await post('Sample')).body.title, 'Edited');
  assert.equal((await post('Different')).status, 409);
  await call('DELETE', `/tasks/${id}`);
  assert.equal((await post('Sample')).status, 409);
  const next = await post('Sample', 'create-2');
  assert.notEqual(next.body.id, id);
  await call('DELETE', `/tasks/${next.body.id}`);
});

test('a stale editor cannot delete a changed task and undo applies once to that deletion', async () => {
  const { body: task } = await call('POST', '/tasks', { title: 'Sample' });
  const path = '/tasks/' + task.id;
  const { body: changed } = await call('PATCH', path, { title: 'Updated' });
  const remove = version => fetch(base + path + '?updatedAt=' + encodeURIComponent(version), { method: 'DELETE' });
  assert.equal((await remove(task.updatedAt)).status, 409);
  const response = await remove(changed.updatedAt);
  assert.equal(response.status, 204);
  const deletedAt = response.headers.get('x-deleted-at');
  assert.ok(deletedAt);
  const undo = stamp => call('POST', path + '/restore', { deletedAt: stamp });
  assert.equal((await undo('previous')).status, 409);
  assert.equal((await undo(deletedAt)).body.title, 'Updated');
  assert.equal((await undo(deletedAt)).status, 409);
  await call('DELETE', path);
});

test('create, move, and delete a task', async () => {
  const created = await call('POST', '/tasks', {
    title: 'Add login', repository: 'org/app', priority: 'high',
    codingModel: 'claude-sonnet-5-5', codingEffort: 'medium',
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.status, 'todo');
  assert.equal(created.body.codingEffort, 'medium');
  const { id } = created.body;

  const moved = await call('PATCH', `/tasks/${id}`, { status: 'implement' });
  assert.equal(moved.status, 200);
  assert.deepEqual(moved.body.statusHistory.map((h) => h.status), ['todo', 'implement']);

  // Same status again does not add a history entry.
  const same = await call('PATCH', `/tasks/${id}`, { status: 'implement', title: 'Add login page' });
  assert.equal(same.body.statusHistory.length, 2);
  assert.equal(same.body.title, 'Add login page');

  const list = await call('GET', '/tasks');
  assert.ok(list.body.some((t) => t.id === id));

  assert.equal((await call('DELETE', `/tasks/${id}`)).status, 204);
  assert.equal((await call('GET', `/tasks/${id}`)).status, 404);
  assert.equal((await call('DELETE', `/tasks/${id}`)).status, 404);
});

test('stores prModel/prEffort, patches partially, defaults empty, rejects bad prEffort', async () => {
  const { body: plain } = await call('POST', '/tasks', { title: 'old card' });
  assert.deepEqual([plain.prModel, plain.prEffort], ['', '']);
  const { body } = await call('POST', '/tasks', { title: 'pr', prModel: 'claude-opus-5-5', prEffort: 'high' });
  assert.deepEqual([body.prModel, body.prEffort], ['claude-opus-5-5', 'high']);
  const patched = await call('PATCH', `/tasks/${body.id}`, { prEffort: 'low' });
  assert.deepEqual([patched.body.prModel, patched.body.prEffort], ['claude-opus-5-5', 'low']);
  assert.equal((await call('PATCH', `/tasks/${body.id}`, { prEffort: 'huge' })).status, 400);
  assert.equal((await call('POST', '/tasks', { title: 'x', prEffort: 'huge' })).status, 400);
});

test('rejects invalid input', async () => {
  assert.equal((await call('POST', '/tasks', { title: '  ' })).status, 400);
  assert.equal((await call('POST', '/tasks', { title: 'x', status: 'nope' })).status, 400);
  assert.equal((await call('POST', '/tasks', { title: 'x', codingEffort: 'huge' })).status, 400);
  const { body } = await call('POST', '/tasks', { title: 'x' });
  assert.equal((await call('POST', `/tasks/${body.id}/steps`, { step: 9 })).status, 400);
  assert.equal((await call('POST', `/tasks/${body.id}/steps`, { step: 3, inputTokens: -1 })).status, 400);
  assert.equal((await call('PATCH', `/tasks/${body.id}/steps/5`, { score: 3 })).status, 404);
});

test('parallel sub-agents share one wall time; rounds and bottleneck are derived', async () => {
  const { body: task } = await call('POST', '/tasks', { title: 'Parallel work' });
  const path = `/tasks/${task.id}/steps`;
  const step = (s) => call('POST', path, { model: 'claude-opus-5-5', effort: 'low', ...s });

  await step({ step: 1, startedAt: '2026-10-24T10:00:00Z', endedAt: '2026-10-24T10:02:00Z', inputTokens: 1000 });
  // Step 3.1 runs 10:05-10:20 and 3.2 runs 10:06-10:30: wall time 25 min, agent time 39 min.
  await step({ step: 3, sub: 1, startedAt: '2026-10-24T10:05:00Z', endedAt: '2026-10-24T10:20:00Z',
    inputTokens: 100, cacheWriteTokens: 1_000_000, cacheReadTokens: 3_000_000, outputTokens: 50_000 });
  await step({ step: 3, sub: 2, startedAt: '2026-10-24T10:06:00Z', endedAt: '2026-10-24T10:30:00Z',
    inputTokens: 200, cacheReadTokens: 1_000_000, outputTokens: 10_000 });
  await step({ step: 4, startedAt: '2026-10-24T10:31:00Z', endedAt: '2026-10-24T10:35:00Z', score: 6 });
  const added = await step({ step: 4, round: 2, startedAt: '2026-10-24T10:40:00Z' });
  assert.equal(added.status, 201);

  // The second review round finishes later: patch it by index.
  const { body } = await call('PATCH', `${path}/4`, { endedAt: '2026-10-24T10:43:00Z', score: 9 });
  const m = body.metrics;

  const impl = m.groups.find((g) => g.step === 3);
  assert.deepEqual(impl.agents.map((a) => a.label), ['3.1', '3.2']);
  assert.equal(impl.wallMs, 25 * 60_000);
  assert.equal(impl.agentMs, 39 * 60_000);
  assert.equal(impl.tokens.total, 100 + 1_000_000 + 3_000_000 + 50_000 + 200 + 1_000_000 + 10_000);
  // Opus 5.5: $4 in, $5 cache write, $0.20 cache read, $20 out per MTok.
  const expected = (300 * 4 + 1_000_000 * 5 + 4_000_000 * 0.2 + 60_000 * 20) / 1e6;
  assert.ok(Math.abs(impl.cost - expected) < 1e-9);
  assert.equal(impl.cacheHit, 4_000_000 / (300 + 1_000_000 + 4_000_000));

  assert.equal(m.groups.length, 4);
  assert.equal(m.wallMs, 43 * 60_000);
  assert.deepEqual(m.reviewRounds, [{ round: 1, score: 6 }, { round: 2, score: 9 }]);
  assert.equal(m.bottleneck.time, '3:1');
  assert.equal(m.bottleneck.cost, '3:1');
});

test('rejects non-JSON and oversized bodies', async () => {
  const form = await fetch(`${base}/tasks`, { method: 'POST', body: 'title=x', headers: { 'content-type': 'text/plain' } });
  assert.equal(form.status, 415);
  const big = await call('POST', '/tasks', { title: 'x', description: 'a'.repeat(1_100_000) });
  assert.equal(big.status, 413);
});

test('rejects non-loopback or malformed Host headers', async () => {
  const get = (host, path = '/api/tasks') => new Promise((resolve, reject) => {
    http.get({ port: server.address().port, path, headers: { host } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
  assert.equal(await get('evil.example'), 403);
  assert.equal(await get([192, 168, 0, 1].join('.') + ':6001'), 200);
  assert.equal(await get([10, 0, 0, 1].join('.')), 200);
  assert.equal(await get([172, 16, 0, 1].join('.')), 200);
  assert.equal(await get('172.32.1.1'), 403);
  assert.equal(await get('8.8.8.8'), 403);
  assert.equal(await get([192, 168, 0, 1].join('.') + '.evil.example'), 403);
  assert.equal(await get('bad host'), 403);
  assert.equal(await get('localhost@example.org'), 403);
  // An absolute-form target naming localhost must not bypass the Host check.
  assert.equal(await get('evil.example', 'http://localhost/api/tasks'), 403);
  assert.equal(await get('localhost', 'http://localhost/api/tasks'), 400);
  assert.equal((await call('GET', '/tasks')).status, 200);
});

test('unknown models have no cost', async () => {
  const { body: task } = await call('POST', '/tasks', { title: 'Mystery model task' });
  const { body } = await call('POST', `/tasks/${task.id}/steps`, {
    step: 3, model: 'mystery-model-1', inputTokens: 500, endedAt: new Date().toISOString(),
  });
  assert.equal(body.metrics.groups[0].cost, null);
  assert.equal(body.metrics.cost, null);
  assert.equal(body.metrics.bottleneck.time, null);
});

test('page files are revalidated so an open browser picks up updates', async () => {
  for (const path of ['/', '/style.css', '/app.js']) {
    const res = await fetch(base.replace('/api', path));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-cache');
  }
});

test('prices board ids, provider prefixes and effort suffixes', () => {
  assert.deepEqual(priceFor('codex:gpt-6.1-sol'), { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 });
  assert.equal(priceFor('codex-sol'), priceFor('gpt-6.1-sol'));
  assert.equal(priceFor('claude-opus-5-5-high'), priceFor('claude-opus-5-5'));
  assert.equal(priceFor('mystery-model-1'), null);
  assert.equal(family('claude-sonnet-5-5'), 'sonnet');
  assert.equal(family('codex:gpt-6.1-sol'), 'codex-sol');
});

test('PR fields validate and default to null', async () => {
  const { body } = await call('POST', '/tasks', { title: 'PR fields', pullRequestNumber: 12, hasMigration: false, workType: 'ui-text' });
  assert.equal(body.pullRequestNumber, 12);
  assert.equal(body.hasMigration, false);
  assert.equal(body.filesChanged, null);
  assert.equal((await call('PATCH', `/tasks/${body.id}`, { filesChanged: -1 })).status, 400);
  assert.equal((await call('PATCH', `/tasks/${body.id}`, { hasNewDependency: 'yes' })).status, 400);
});

test('performance groups scored tasks by coder and keeps deleted cards', async () => {
  // gpt-6.1-sol output is $10 per million tokens, so 100k output tokens cost $1.
  const scored = async (title, model, implement, scores, extra = {}) => {
    const { body: task } = await call('POST', '/tasks', { title, codingModel: model, codingEffort: 'low', ...extra });
    for (const [i, outputTokens] of implement.entries()) {
      const hour = String(i + 1).padStart(2, '0');
      await call('POST', `/tasks/${task.id}/steps`, { step: 3, round: i + 1, model, outputTokens,
        startedAt: `2026-10-25T${hour}:00:00Z`, endedAt: `2026-10-25T${hour}:10:00Z` });
      await call('POST', `/tasks/${task.id}/steps`, { step: 4, round: i + 1, model: 'claude-opus-5-5',
        outputTokens: 10_000, startedAt: `2026-10-25T${hour}:11:00Z`, endedAt: `2026-10-25T${hour}:12:00Z`, score: scores[i] });
    }
    return task;
  };
  const a = await scored('Perf A', 'codex-sol', [100_000], [8], { pullRequestNumber: 7, reviewerDefects: 1 });
  await scored('Perf B', 'codex-sol', [300_000], [10]);
  const c = await scored('Perf C', 'codex-sol', [100_000, 100_000], [6, 9]);
  // Add a priced Step 1 ($1.00 = 500k input on claude-sonnet-5-5) so allStepsCost > cost + verifyCost.
  await call('POST', `/tasks/${c.id}/steps`, { step: 1, model: 'claude-sonnet-5-5', inputTokens: 500_000,
    startedAt: '2026-10-25T00:50:00Z', endedAt: '2026-10-25T00:55:00Z' });
  const d = await scored('Perf D', 'mystery-model-1', [100_000], [7]);

  assert.equal((await call('DELETE', `/tasks/${a.id}`)).status, 204);
  assert.equal((await call('GET', `/tasks/${a.id}`)).status, 404);
  assert.ok(!(await call('GET', '/tasks')).body.some((t) => t.id === a.id));

  const { body } = await call('GET', '/performance');
  const row = (task) => body.rows.find((r) => r.taskId === task.id);
  assert.equal(row(a).pullRequestNumber, 7);
  assert.equal(row(a).attempts, 1);
  assert.equal(row(a).reviewerDefects, 1);
  assert.equal(row(c).reviewerDefects, null);
  assert.equal(row(c).score, 6);
  assert.equal(row(c).cost, 2);
  assert.equal(row(c).attempts, 2);
  assert.equal(row(d).cost, null);
  assert.deepEqual(Object.keys(row(a).stateMinutes),
    ['todo', 'explore', 'plan', 'implement', 'implementQueued', 'verify', 'verifyQueued', 'pr', 'prQueued']);
  // The verifier rounds are priced too, so rework shows in the total: C had two rounds, B one.
  assert.equal(row(c).rounds, 2);
  assert.ok(row(c).verifyCost > 0);
  const b = body.rows.find((r) => r.title === 'Perf B');
  assert.equal(row(c).verifyCost, 2 * b.verifyCost);
  assert.ok(row(c).allStepsCost > row(c).cost + row(c).verifyCost);
  assert.ok(Math.abs(row(c).allStepsCost - (row(c).cost + row(c).verifyCost + 1)) < 1e-9);

  // Every round counts: costs $1, $3, $1, $1 and scores 8, 10, 6, 9 average to one point; D has no price.
  const codex = body.series.find((s) => s.name === 'sol-6.1');
  assert.equal(row(a).family, "codex-sol");
  assert.equal(row(a).series, "sol-6.1");
  assert.deepEqual(codex.points, [{ effort: 'low', cost: 1.5, score: 8.25, n: 4 }]);
  assert.ok(!body.series.some((s) => s.name === 'mystery'));
});

test('a task stored before reviewerDefects existed reads as null', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-'));
  const path = join(dir, 'board.db');
  const store = openStore(path);
  const { id, reviewerDefects } = store.create({ title: 'old card' });
  assert.equal(reviewerDefects, null);
  store.addStep(id, { step: 4, score: 8, endedAt: '2026-10-25T01:00:00Z' });
  const raw = new DatabaseSync(path);
  raw.exec("UPDATE tasks SET data = json_remove(data, '$.reviewerDefects')");
  raw.close();

  const old = createServer(store, usage);
  await new Promise((resolve) => old.listen(0, resolve));
  try {
    assert.equal(store.get(id).reviewerDefects, undefined);
    const url = `http://localhost:${old.address().port}/api`;
    const task = await (await fetch(`${url}/tasks/${id}`)).json();
    assert.equal(task.reviewerDefects, null);
    const { rows } = await (await fetch(`${url}/performance`)).json();
    assert.equal(rows[0].reviewerDefects, null);
  } finally {
    old.close();
    rmSync(dir, { recursive: true });
  }
});

test('a task stored before the flag fields existed reads them as null; a set flag keeps its value', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-'));
  const path = join(dir, 'board.db');
  const store = openStore(path);
  const old = store.create({ title: 'old card' });
  const flagged = store.create({ title: 'flagged card', hasMigration: true, bypassOverlap: false });
  const raw = new DatabaseSync(path);
  raw.exec("UPDATE tasks SET data = json_remove(data, '$.hasMigration', '$.hasNewDependency', '$.bypassOverlap') WHERE id = '" + old.id + "'");
  raw.close();

  const server = createServer(store, usage);
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    assert.equal('hasMigration' in store.get(old.id), false);
    const url = `http://localhost:${server.address().port}/api`;
    const task = await (await fetch(`${url}/tasks/${old.id}`)).json();
    assert.equal(task.hasMigration, null);
    assert.equal(task.hasNewDependency, null);
    assert.equal(task.bypassOverlap, null);
    const set = await (await fetch(`${url}/tasks/${flagged.id}`)).json();
    assert.equal(set.hasMigration, true);
    assert.equal(set.bypassOverlap, false);
    const listed = (await (await fetch(`${url}/tasks`)).json()).find((x) => x.id === old.id);
    assert.equal(listed.bypassOverlap, null);
  } finally {
    server.close();
    rmSync(dir, { recursive: true });
  }
});

test('a task stored before the count fields existed reads them as null; a set count keeps its value', async () => {
  const counts = ['usedTokens', 'pullRequestNumber', 'filesChanged', 'additions', 'deletions', 'testFilesChanged'];
  const dir = mkdtempSync(join(tmpdir(), 'board-'));
  const path = join(dir, 'board.db');
  const store = openStore(path);
  const old = store.create({ title: 'old card' });
  const counted = store.create({ title: 'counted card', pullRequestNumber: 7, filesChanged: 0 });
  const raw = new DatabaseSync(path);
  raw.exec("UPDATE tasks SET data = json_remove(data, " + counts.map((f) => `'$.${f}'`).join(', ') + ") WHERE id = '" + old.id + "'");
  raw.close();

  const server = createServer(store, usage);
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    assert.equal('usedTokens' in store.get(old.id), false);
    const url = `http://localhost:${server.address().port}/api`;
    const task = await (await fetch(`${url}/tasks/${old.id}`)).json();
    for (const f of counts) assert.equal(task[f], null, f);
    const set = await (await fetch(`${url}/tasks/${counted.id}`)).json();
    assert.equal(set.pullRequestNumber, 7);
    assert.equal(set.filesChanged, 0);
  } finally {
    server.close();
    rmSync(dir, { recursive: true });
  }
});

test('a task scores its first scored round, whatever the later ones, and is skipped only when no round is scored', async () => {
  const scored = async (title, scores) => {
    const { body: task } = await call('POST', '/tasks', { title, codingModel: 'mystery-model-2', codingEffort: 'low' });
    for (const [i, score] of scores.entries()) {
      const hour = String(i + 1).padStart(2, '0');
      await call('POST', `/tasks/${task.id}/steps`, { step: 4, round: i + 1, model: 'claude-opus-5-5',
        outputTokens: 10_000, startedAt: `2026-10-26T${hour}:00:00Z`, endedAt: `2026-10-26T${hour}:10:00Z`, score });
    }
    return task;
  };
  const falling = await scored('Min falling', [9, 6]);
  const gapFirst = await scored('Min gap first', [null, 6, 9]);
  const gapLast = await scored('Min gap last', [6, null]);
  const unscored = await scored('Min unscored', [null, null]);

  const { body } = await call('GET', '/performance');
  const row = (task) => body.rows.find((r) => r.taskId === task.id);
  assert.equal(row(falling).score, 9);
  assert.equal(row(gapFirst).score, 6);
  assert.equal(row(gapLast).score, 6);
  assert.equal(row(unscored), undefined);
});

test('task writes start a Token Checkup; reads and rejected writes do not', async () => {
  const start = usage.refreshes;
  const { body } = await call('POST', '/tasks', { title: 'Checkup' });
  await call('GET', '/tasks');
  await call('POST', '/tasks', { title: ' ' });
  await call('PATCH', `/tasks/${body.id}`, { status: 'plan' });
  await call('POST', `/tasks/${body.id}/steps`, { step: 2 });
  const got = await call('GET', '/usage');
  assert.deepEqual(got.body, usage.get());
  assert.equal(usage.refreshes - start, 3);
});

test('Token Checkup runs once more for changes during a check and keeps the last good reading', async () => {
  let calls = 0;
  let mode = 'ok';
  const checkup = createUsage({ claude: async () => {
    calls += 1;
    if (mode === 'fail') throw new Error('cli unavailable');
    return { claude: { fiveHour: { percent: mode === 'ok' ? 7 : null, resetsAt: null }, sevenDay: { percent: 13, resetsAt: null } } };
  } });
  const first = checkup.refresh();
  checkup.refresh();
  checkup.refresh();
  await first;
  assert.equal(calls, 2);
  const claude = () => checkup.get().cards.find((c) => c.id === 'claude');
  mode = 'fail';
  await checkup.refresh();
  assert.equal(claude().fiveHour.percent, 7);
  mode = 'no 5h figure';
  await checkup.refresh();
  assert.equal(claude().fiveHour.percent, 7);
  assert.equal(claude().sevenDay.percent, 13);
  assert.deepEqual(checkup.get().cards.map((c) => c.label), ['Codex', 'Claude', 'AGY Gemini']);
});

test('Token Checkup neither reads nor reports a model that is switched off', async () => {
  const asked = [];
  const on = { codex: true, claude: false, 'agy-gemini': true };
  const reading = { fiveHour: { percent: 1, resetsAt: null }, sevenDay: { percent: 2, resetsAt: null } };
  const checkup = createUsage({
    codex: async () => (asked.push('codex'), { codex: reading }),
    claude: async () => (asked.push('claude'), { claude: reading }),
  }, (id) => on[id]);
  await checkup.refresh();
  assert.deepEqual(asked, ['codex']);
  assert.deepEqual(checkup.get().cards.map((c) => c.id), ['codex', 'agy-gemini']);
  on.claude = true;
  await checkup.refresh();
  assert.deepEqual(checkup.get().cards.map((c) => c.id), ['codex', 'claude', 'agy-gemini']);
});

test('Token Checkup skips reading an api-key family but still reports its card with authMode api-key', async () => {
  const asked = [];
  const reading = { fiveHour: { percent: 12, resetsAt: null }, sevenDay: { percent: 34, resetsAt: null } };
  const checkup = createUsage({
    codex: async () => (asked.push('codex'), { codex: reading }),
    claude: async () => (asked.push('claude'), { claude: reading }),
    'agy-gemini': async () => (asked.push('agy-gemini'), { 'agy-gemini': reading }),
  }, () => true, (id) => id === 'claude');
  await checkup.refresh();
  assert.deepEqual(asked, ['codex', 'agy-gemini']);
  assert.deepEqual(
    checkup.get().cards.map((c) => ({ id: c.id, authMode: c.authMode, fiveHour: c.fiveHour?.percent ?? null })),
    [
      { id: 'codex', authMode: 'subscription', fiveHour: 12 },
      { id: 'claude', authMode: 'api-key', fiveHour: null },
      { id: 'agy-gemini', authMode: 'subscription', fiveHour: 12 },
    ],
  );
});

test('Token Checkup stamps a card with when a figure was last read; a failing reader keeps the figure and the old stamp', async () => {
  let fail = false;
  const checkup = createUsage({ claude: async () => { if (fail) throw new Error('down'); return { claude: { fiveHour: { percent: 7, resetsAt: null }, sevenDay: null } }; } });
  assert.equal(checkup.get().cards.find((c) => c.id === 'claude').readAt, null, 'nothing read yet');
  assert.equal(checkup.pending(), null);
  const pending = checkup.refresh();
  assert.equal(checkup.pending(), pending, 'a caller that needs fresh figures can wait for the checkup in flight');
  await pending;
  const first = checkup.get();
  const read = first.cards.find((c) => c.id === 'claude').readAt;
  assert.ok(Date.parse(read) > 0);
  assert.equal(first.cards.find((c) => c.id === 'codex').readAt, null, 'a family no reader answered for stays unread');
  await new Promise((r) => setTimeout(r, 5));
  fail = true;
  await checkup.refresh();
  const after = checkup.get();
  assert.equal(after.cards.find((c) => c.id === 'claude').fiveHour.percent, 7, 'the last good figure is kept');
  assert.equal(after.cards.find((c) => c.id === 'claude').readAt, read, 'but it is not stamped as read again');
  assert.ok(Date.parse(after.checkedAt) > Date.parse(read), 'checkedAt moves even though nothing was read');
});

test('Token Checkup clears reported windows when a family flips to api-key without discarding the stored snapshot', async () => {
  let claudeCalls = 0;
  let claudeApiKey = false;
  const reading = { fiveHour: { percent: 18, resetsAt: null }, sevenDay: { percent: 62, resetsAt: null } };
  const checkup = createUsage({
    claude: async () => {
      claudeCalls += 1;
      return { claude: reading };
    },
  }, () => true, (id) => id === 'claude' && claudeApiKey);

  await checkup.refresh();
  assert.equal(claudeCalls, 1);
  const claude = () => checkup.get().cards.find((c) => c.id === 'claude');
  const readAt = claude().readAt;
  assert.ok(Date.parse(readAt) > 0, 'a reading stamps the card with when it was read');
  assert.deepEqual(claude(), { id: 'claude', label: 'Claude', fiveHour: reading.fiveHour, sevenDay: reading.sevenDay, readAt, authMode: 'subscription' });

  claudeApiKey = true;
  await checkup.refresh();
  assert.equal(claudeCalls, 1);
  assert.deepEqual(claude(), { id: 'claude', label: 'Claude', fiveHour: null, sevenDay: null, readAt, authMode: 'api-key' });

  // Switching back to subscription still surfaces the stored reading until the next refresh.
  claudeApiKey = false;
  assert.deepEqual(claude(), { id: 'claude', label: 'Claude', fiveHour: reading.fiveHour, sevenDay: reading.sevenDay, readAt, authMode: 'subscription' });
});

test('Token Checkup reads the Claude subscription even when the server inherited ANTHROPIC_API_KEY', async () => {
  // Like the real CLI: with ANTHROPIC_API_KEY set, `claude -p /usage` prints only an API cost summary.
  const dir = mkdtempSync(join(tmpdir(), 'usage-test-'));
  const bin = join(dir, 'claude');
  writeFileSync(bin, '#!/bin/sh\nif [ -n "$ANTHROPIC_API_KEY" ]; then echo "Estimated cost: $0.0000"; exit 0; fi\necho "Current session: 2% used"\necho "Current week (all models): 5% used"\n');
  chmodSync(bin, 0o755);
  const saved = { bin: process.env.CLAUDE_BIN, key: process.env.ANTHROPIC_API_KEY };
  process.env.CLAUDE_BIN = bin;
  process.env.ANTHROPIC_API_KEY = 'demo';
  try {
    const checkup = createUsage(undefined, (id) => id === 'claude');
    await checkup.refresh();
    const claude = checkup.get().cards.find((c) => c.id === 'claude');
    assert.equal(claude.fiveHour.percent, 2);
    assert.equal(claude.sevenDay.percent, 5);
    assert.equal(process.env.ANTHROPIC_API_KEY, 'demo');
  } finally {
    for (const [name, value] of [['CLAUDE_BIN', saved.bin], ['ANTHROPIC_API_KEY', saved.key]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Token Checkup asks Claude for its usage with hooks off and no saved session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-test-'));
  const bin = join(dir, 'claude');
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > '${join(dir, 'args')}'\necho "Current session: 2% used"\n`);
  chmodSync(bin, 0o755);
  const saved = process.env.CLAUDE_BIN;
  process.env.CLAUDE_BIN = bin;
  try {
    await createUsage(undefined, (id) => id === 'claude').refresh();
    const args = readFileSync(join(dir, 'args'), 'utf8').trim().split('\n');
    assert.deepEqual(args.slice(0, 2), ['-p', '/usage']);
    assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]), { disableAllHooks: true });
    assert.ok(args.includes('--no-session-persistence'));
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_BIN;
    else process.env.CLAUDE_BIN = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('usageFor wires Settings models and authModes into Token Checkup', async () => {
  const store = openStore(':memory:');
  store.updateSettings({ models: { codex: false }, authModes: { claude: 'api-key' } });
  const asked = [];
  const reading = { fiveHour: { percent: 5, resetsAt: null }, sevenDay: null };
  const read = (id) => async () => (asked.push(id), { [id]: reading });
  const checkup = usageFor(store, { codex: read('codex'), claude: read('claude'), 'agy-gemini': read('agy-gemini') });
  await checkup.refresh();
  assert.deepEqual(asked, ['agy-gemini']);
  assert.deepEqual(checkup.get().cards.map((c) => [c.id, c.authMode]), [['claude', 'api-key'], ['agy-gemini', 'subscription']]);
});

test('parses Codex rate limits, Claude /usage and AGY /usage output', () => {
  // A plan with only a weekly window reports it as the primary one.
  assert.deepEqual(codexRate({ primary: { usedPercent: 94, windowDurationMins: 10080, resetsAt: 1793000000 }, secondary: null }),
    { fiveHour: null, sevenDay: { percent: 94, resetsAt: new Date(1793000000 * 1000).toISOString() } });
  assert.deepEqual(codexRate({ primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: 1793000000 }, secondary: null }).fiveHour.percent, 5);
  assert.deepEqual(codexRate(null), { fiveHour: null, sevenDay: null });

  const now = Date.parse('2026-10-30T03:00:00Z');
  const claude = parseClaudeUsage('You are using a subscription\n\nCurrent session: 1% used · resets Oct 30 at 2:30pm (Asia/Bangkok)\n'
    + 'Current week (all models): 87% used · resets Nov 1 at 5am (Asia/Bangkok)\nCurrent week (Fable): 0% used · resets Nov 1 at 5am (Asia/Bangkok)', now);
  assert.deepEqual(claude, {
    fiveHour: { percent: 1, resetsAt: '2026-10-30T07:30:00.000Z' },
    sevenDay: { percent: 87, resetsAt: '2026-10-31T22:00:00.000Z' },
  });
  assert.equal(parseClaudeUsage('Current session: 40% used · resets 11pm (Asia/Bangkok)', now).fiveHour.resetsAt, '2026-10-30T16:00:00.000Z');
  const v2 = parseClaudeUsage('Current session: 6% used · 44m of 5h · resets 11pm (Asia/Bangkok)\nCurrent week (all models): 25% used · day 2 of 7 · resets 11pm (Asia/Bangkok)', now);
  assert.equal(v2.fiveHour.percent, 6);
  assert.equal(v2.fiveHour.resetsAt, '2026-10-30T16:00:00.000Z');
  assert.equal(v2.sevenDay.percent, 25);
  assert.deepEqual(parseClaudeUsage('login required', now), { fiveHour: null, sevenDay: null });

  const out = 'Gemini Models\tFive Hour Limit Remaining\t80%\t2026-10-25T10:00:00Z\n'
    + 'Claude and GPT models\tWeekly Limit Remaining\t100%\t2026-10-30T00:00:00Z\nnoise';
  assert.deepEqual(parseAgyUsage(out), {
    'agy-gemini': { fiveHour: { percent: 20, resetsAt: '2026-10-25T10:00:00.000Z' }, sevenDay: null },
  });
});

test('GET /api/meta suggests only the eight current models, in order', async () => {
  const { body } = await call('GET', '/meta');
  assert.deepEqual(body.models, [
    'claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'gpt-6.3-astra', 'gpt-6.2-sol',
    'gemini-4-neon', 'gemini-4-hydrogen',
  ]);
});

test('new model ids are priced and older priced ids keep their rows', () => {
  assert.deepEqual(priceFor('claude-opus-5-6'), { input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20 });
  assert.deepEqual(priceFor('claude-sonnet-5-6'), { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 });
  assert.deepEqual(priceFor('gpt-6.3-astra'), { input: 8, cacheWrite: 10, cacheRead: 0.4, output: 40 });
  assert.deepEqual(priceFor('claude-fable-5-2'), { input: 10, cacheWrite: 12.5, cacheRead: 0.25, output: 50 });
  assert.deepEqual(priceFor('gpt-6.2-astra'), { input: 10, cacheWrite: 12.5, cacheRead: 1, output: 50 });
  assert.deepEqual(priceFor('gpt-6.2-sol'), { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 });
  assert.deepEqual(priceFor('claude-fable-5-1'), { input: 10, cacheWrite: 12.5, cacheRead: 0.25, output: 50 });
  assert.equal(priceFor('claude-fable'), priceFor('claude-fable-5-1'));
  assert.deepEqual(priceFor('gpt-6.1-sol'), { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 });
  assert.deepEqual(priceFor('claude-opus-4-6'), { input: 5, cacheWrite: 6.25, cacheRead: 0.5, output: 25 });
  assert.deepEqual(priceFor('gemini-3.8-flash'), { input: 0.75, cacheWrite: 0.75, cacheRead: 0.075, output: 3.75 });
  assert.deepEqual(priceFor('gemini-4-neon'), { input: 3, cacheWrite: 3, cacheRead: 0.15, output: 15 });
  assert.deepEqual(priceFor('gemini-4-hydrogen'), { input: 1.5, cacheWrite: 1.5, cacheRead: 0.075, output: 7.5 });
  assert.deepEqual(priceFor('gemini-4-argon'), { input: 2, cacheWrite: 2, cacheRead: 0.1, output: 10 });
  assert.equal(family('gpt-6.2-sol'), 'codex-sol');
  assert.equal(family('gpt-6.2-astra'), 'codex-astra');
  assert.equal(family('claude-fable-5-2'), 'fable');
  for (const g of ['gemini-3.8-flash', 'gemini-4-neon', 'gemini-4-argon', 'gemini-4-hydrogen']) assert.equal(family(g), g);
  assert.equal(family('agy-gemini'), 'gemini-3.8-flash');
  assert.equal(family('gemini-3.8-flash-low'), 'gemini-3.8-flash');
});

test('GET /api/performance supports range query param and rejects invalid values', async () => {
  const dayNoon = (daysAgo) => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysAgo, 12).toISOString();
  };
  const makeScored = async (title, at) => {
    const { body: task } = await call('POST', '/tasks', { title, codingModel: 'claude-sonnet-5-5', codingEffort: 'low' });
    await call('POST', `/tasks/${task.id}/steps`, {
      step: 3, model: 'claude-sonnet-5-5', effort: 'low', inputTokens: 500_000, startedAt: at, endedAt: at,
    });
    await call('POST', `/tasks/${task.id}/steps`, {
      step: 4, model: 'claude-opus-5-5', effort: 'medium', startedAt: at, endedAt: at, score: 9,
    });
    return task.id;
  };
  const idToday = await makeScored('Range today', dayNoon(0));
  const idWeek = await makeScored('Range week', dayNoon(5));
  const idMonth = await makeScored('Range month', dayNoon(20));
  const idOld = await makeScored('Range old', dayNoon(40));
  const ours = new Set([idToday, idWeek, idMonth, idOld]);
  const pickOurs = (res) => res.body.rows.map((r) => r.taskId).filter((id) => ours.has(id));

  const today = await call('GET', '/performance?range=today');
  assert.equal(today.status, 200);
  assert.deepEqual(pickOurs(today), [idToday]);

  const week = await call('GET', '/performance?range=week');
  assert.equal(week.status, 200);
  assert.deepEqual(pickOurs(week), [idToday, idWeek]);

  const month = await call('GET', '/performance?range=month');
  assert.equal(month.status, 200);
  assert.deepEqual(pickOurs(month), [idToday, idWeek, idMonth]);

  const all = await call('GET', '/performance?range=all');
  const omitted = await call('GET', '/performance');
  assert.equal(all.status, 200);
  assert.equal(omitted.status, 200);
  assert.deepEqual(pickOurs(all), [idToday, idWeek, idMonth, idOld]);
  assert.deepEqual(omitted.body, all.body);

  for (const bad of ['?range=bogus', '?range=']) {
    const res = await call('GET', `/performance${bad}`);
    assert.equal(res.status, 400);
    assert.match(res.body.error, /today, week, month, quarter, all/);
  }
});
