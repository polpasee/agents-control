import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore, LimitError, ValidationError } from '../src/store.js';
import { freshBoard } from './helpers.js';

const ALL_ON = { codex: true, claude: true, 'agy-gemini': true };
const ALL_SUB = { codex: 'subscription', claude: 'subscription', 'agy-gemini': 'subscription' };
const NONE = { coding: null, verify: null, pr: null };

test('settings start unlimited; a limit can be set, changed and cleared one state at a time', () => {
  const store = openStore(':memory:');
  assert.deepEqual(store.getSettings(), { limits: NONE, models: ALL_ON, authModes: ALL_SUB, queueLimit: null, repositories: {} });
  assert.deepEqual(store.updateSettings({ limits: { coding: 2, verify: 3 } }).limits, { ...NONE, coding: 2, verify: 3 });
  assert.deepEqual(store.updateSettings({ limits: { verify: null } }).limits, { ...NONE, coding: 2 });
  assert.deepEqual(store.getSettings().limits, { ...NONE, coding: 2 });
});

test('settings reject unknown states, todo and done, and anything but null or an integer of 1 or more', () => {
  const store = openStore(':memory:');
  for (const limits of [{ todo: 1 }, { done: 1 }, { nope: 1 }, { explore: 1 }, { implement: 1 }, { coding: 0 }, { coding: 1.5 }, { coding: '3' }, { coding: -1 }, 'x', null]) {
    assert.throws(() => store.updateSettings({ limits }), ValidationError, JSON.stringify(limits));
  }
  assert.throws(() => store.updateSettings({}), ValidationError);
  assert.deepEqual(store.getSettings().limits, NONE);
});

test('a full state refuses another card, whether it is moved in or created there', () => {
  const store = openStore(':memory:');
  store.updateSettings({ limits: { coding: 2 } });
  const a = store.create({ title: 'a', status: 'implement' });
  store.create({ title: 'b', status: 'implement' });
  const c = store.create({ title: 'c' });
  assert.throws(() => store.update(c.id, { status: 'implement' }), (err) => err instanceof LimitError && err.message === 'coding is full (2/2)');
  assert.throws(() => store.create({ title: 'd', status: 'implement' }), LimitError);
  assert.equal(store.get(c.id).status, 'todo');

  // Editing a card already there, or moving one out, is not a new entry.
  assert.equal(store.update(a.id, { status: 'implement', title: 'a2' }).title, 'a2');
  store.update(a.id, { status: 'verify' });
  assert.equal(store.update(c.id, { status: 'implement' }).status, 'implement');
});

test('unlimited states, todo and done never refuse; deleted cards do not count', () => {
  const store = openStore(':memory:');
  store.updateSettings({ limits: { coding: 1 } });
  for (let i = 0; i < 4; i++) store.create({ title: `x${i}`, status: 'verify' });
  const first = store.create({ title: 'p1', status: 'plan' });
  assert.throws(() => store.create({ title: 'p2', status: 'plan' }), LimitError);
  store.delete(first.id);
  assert.equal(store.create({ title: 'p2', status: 'plan' }).status, 'plan');
  store.update(store.create({ title: 'to done' }).id, { status: 'done' });
});

test('lowering a limit below the current count blocks new cards but moves none', () => {
  const store = openStore(':memory:');
  for (let i = 0; i < 3; i++) store.create({ title: `i${i}`, status: 'implement' });
  store.updateSettings({ limits: { coding: 1 } });
  assert.equal(store.list().filter((t) => t.status === 'implement').length, 3);
  assert.throws(() => store.create({ title: 'more', status: 'implement' }), LimitError);
});

test('claim answers null when no todo is left, and a limit error when coding is full', () => {
  const store = openStore(':memory:');
  store.updateSettings({ limits: { coding: 1 } });
  assert.equal(store.claim({ agentId: 'a1' }), null);
  store.create({ title: 'one' });
  store.create({ title: 'two' });
  assert.equal(store.claim({ agentId: 'a1' }).status, 'explore');
  assert.throws(() => store.claim({ agentId: 'a2' }), (err) => err instanceof LimitError && err.message === 'coding is full (1/1)');
});

test('a model can be switched off and on; unknown models and non-booleans are rejected', () => {
  const store = openStore(':memory:');
  assert.deepEqual(store.updateSettings({ models: { claude: false } }).models, { ...ALL_ON, claude: false });
  assert.deepEqual(store.getSettings().limits, NONE);
  assert.deepEqual(store.updateSettings({ models: { claude: true } }).models, ALL_ON);
  for (const models of [{ nope: true }, { claude: 'no' }, { claude: null }, 'x', null]) {
    assert.throws(() => store.updateSettings({ models }), ValidationError, JSON.stringify(models));
  }
});

test('settings and limits over HTTP', async () => {
  const board = await freshBoard();
  try {
    assert.deepEqual((await board.call('GET', '/settings')).body, { limits: NONE, models: ALL_ON, authModes: ALL_SUB, queueLimit: null, repositories: {} });
    assert.equal((await board.call('PATCH', '/settings', { limits: { coding: 0 } })).status, 400);
    const set = await board.call('PATCH', '/settings', { limits: { coding: 1 } });
    assert.equal(set.status, 200);
    assert.equal(set.body.limits.coding, 1);
    assert.equal((await board.call('POST', '/settings', {})).status, 405);

    const [a, b] = [(await board.call('POST', '/tasks', { title: 'a' })).body, (await board.call('POST', '/tasks', { title: 'b' })).body];
    assert.equal((await board.call('PATCH', `/tasks/${a.id}`, { status: 'explore' })).status, 200);
    const refused = await board.call('PATCH', `/tasks/${b.id}`, { status: 'explore' });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, 'coding is full (1/1)');
    assert.equal((await board.call('POST', '/tasks', { title: 'c', status: 'explore' })).status, 409);
    assert.equal((await board.call('POST', '/tasks/claim', { agentId: 'a1' })).status, 409);

    await board.call('PATCH', '/settings', { limits: { coding: null } });
    assert.equal((await board.call('POST', '/tasks/claim', { agentId: 'a1' })).status, 200);
  } finally {
    board.close();
  }
});

test('Steps 1-3 share one coding limit; moving between them is never refused or queued', () => {
  const store = openStore(':memory:');
  store.updateSettings({ limits: { coding: 2 } });
  const a = store.claimById(store.create({ title: 'a' }).id, { agentId: 'x' });
  const b = store.create({ title: 'b', status: 'implement' });
  // explore + implement fill the shared limit: neither plan, a claim nor a card from verify gets in.
  assert.throws(() => store.create({ title: 'c', status: 'plan' }), (err) => err instanceof LimitError && err.message === 'coding is full (2/2)');
  store.create({ title: 'd' });
  assert.throws(() => store.claim({ agentId: 'y' }), LimitError);
  const v = store.create({ title: 'v', status: 'verify' });
  assert.throws(() => store.update(v.id, { status: 'implement' }), LimitError);

  // At the limit, a card still moves on within Steps 1-3, by advance or by dragging.
  assert.equal(store.advance(a.id, { agentId: 'x' }).queuedAt, null);
  assert.equal(store.advance(a.id, { agentId: 'x' }).status, 'implement');
  assert.equal(store.update(b.id, { status: 'explore' }).status, 'explore');
  assert.ok(store.list().every((t) => !t.queuedAt));

  // Leaving Steps 1-3 frees the slot.
  store.update(b.id, { status: 'verify' });
  assert.equal(store.update(v.id, { status: 'plan' }).status, 'plan');
});

test('a board saved with per-state limits reads its implement limit as the coding one', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'limits-')), 'board.db');
  const old = new DatabaseSync(path);
  old.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  old.prepare("INSERT INTO settings (key, value) VALUES ('limits', ?)").run(JSON.stringify({ explore: 1, plan: 2, implement: 3, verify: 4, pr: null }));
  old.close();
  const store = openStore(path);
  assert.deepEqual(store.getSettings().limits, { coding: 3, verify: 4, pr: null });
  assert.deepEqual(store.updateSettings({ limits: { coding: 5 } }).limits, { coding: 5, verify: 4, pr: null });
});

// Two cards waiting in verify: the board holds 2 queued cards.
function twoQueued(store) {
  store.updateSettings({ limits: { verify: 1 } });
  const ids = [1, 2, 3].map((n) => {
    const { id } = store.claimById(store.create({ title: `q${n}` }).id, { agentId: `a${n}` });
    for (let i = 0; i < 3; i++) store.advance(id, { agentId: `a${n}` });
    return id;
  });
  assert.deepEqual(ids.map((id) => !!store.get(id).queuedAt), [false, true, true]);
  return ids;
}

test('queueLimit is its own setting: null at first, set, changed and cleared, outside limits', () => {
  const store = openStore(':memory:');
  assert.equal(store.getSettings().queueLimit, null);
  assert.deepEqual(store.updateSettings({ queueLimit: 3 }), { limits: NONE, models: ALL_ON, authModes: ALL_SUB, queueLimit: 3, repositories: {} });
  assert.equal(store.updateSettings({ limits: { pr: 2 } }).queueLimit, 3);
  assert.equal(store.updateSettings({ queueLimit: null }).queueLimit, null);
  assert.deepEqual(store.getSettings().limits, { ...NONE, pr: 2 });
});

test('queueLimit rejects anything but null or an integer of 1 or more', () => {
  const store = openStore(':memory:');
  for (const queueLimit of [0, -1, 1.5, '3', true, [], {}]) {
    assert.throws(() => store.updateSettings({ queueLimit }), ValidationError, JSON.stringify(queueLimit));
  }
  assert.equal(store.getSettings().queueLimit, null);
});

test('a full queue refuses a card entering from todo: claim, create and move; n-1 passes, null is no limit', () => {
  const store = openStore(':memory:');
  twoQueued(store);
  const todo = store.create({ title: 'waiting' });
  store.updateSettings({ queueLimit: 3, limits: { coding: null } });
  assert.equal(store.claimById(store.create({ title: 'fits' }).id, { agentId: 'x' }).status, 'explore');

  store.updateSettings({ queueLimit: 2 });
  const full = (err) => err instanceof LimitError && err.message === 'queue is full (2/2)';
  assert.throws(() => store.claim({ agentId: 'y' }), full);
  assert.throws(() => store.claimById(todo.id, { agentId: 'y' }), full);
  assert.throws(() => store.create({ title: 'c', status: 'plan' }), full);
  assert.throws(() => store.update(todo.id, { status: 'explore' }), full);
  assert.throws(() => store.create({ title: 'crit', status: 'explore', priority: 'critical' }), full);
  assert.equal(store.get(todo.id).status, 'todo');

  // A card created in todo or done is not entering the queue.
  assert.equal(store.create({ title: 'new todo' }).status, 'todo');
  assert.equal(store.create({ title: 'finished', status: 'done' }).status, 'done');
  store.updateSettings({ queueLimit: null, repositories: {} });
  assert.equal(store.claimById(todo.id, { agentId: 'y' }).status, 'explore');
});

test('while the queue is full a card in flight still advances, queues and is moved', () => {
  const store = openStore(':memory:');
  const [, q1] = twoQueued(store);
  const live = store.claimById(store.create({ title: 'live' }).id, { agentId: 'live' });
  store.updateSettings({ queueLimit: 2 });
  for (let i = 0; i < 3; i++) store.advance(live.id, { agentId: 'live' });
  assert.ok(store.get(live.id).queuedAt, 'advance into the full verify slot still queues');
  assert.equal(store.list().filter((t) => t.queuedAt).length, 3);
  assert.equal(store.update(live.id, { status: 'plan' }).status, 'plan');
  assert.equal(store.update(q1, { status: 'pr' }).status, 'pr');
});

test('lowering queueLimit below the queued count moves no card; a deleted queued card is not counted', () => {
  const store = openStore(':memory:');
  const [, q1] = twoQueued(store);
  store.create({ title: 'next' });
  store.updateSettings({ queueLimit: 1, limits: { coding: null } });
  assert.equal(store.list().filter((t) => t.queuedAt).length, 2);
  assert.throws(() => store.claim({ agentId: 'z' }), LimitError);
  store.delete(q1);
  assert.throws(() => store.claim({ agentId: 'z' }), (err) => err.message === 'queue is full (1/1)');
});

test('queueLimit over HTTP: 400 on bad values, 409 for claim, create and drag, advance still 200', async () => {
  const board = await freshBoard();
  try {
    assert.equal((await board.call('GET', '/settings')).body.queueLimit, null);
    for (const queueLimit of [0, 'x', 2.5]) assert.equal((await board.call('PATCH', '/settings', { queueLimit })).status, 400);
    twoQueued(board.store);
    await board.call('POST', '/tasks', { title: 'live' });
    const live = (await board.call('POST', '/tasks/claim', { agentId: 'live' })).body;
    const todo = (await board.call('POST', '/tasks', { title: 'todo' })).body;
    assert.equal((await board.call('PATCH', '/settings', { queueLimit: 2 })).body.queueLimit, 2);

    const refused = await board.call('POST', '/tasks/claim', { agentId: 'b' });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, 'queue is full (2/2)');
    assert.equal((await board.call('POST', `/tasks/${todo.id}/claim`, { agentId: 'b' })).status, 409);
    assert.equal((await board.call('POST', '/tasks', { title: 'c', status: 'implement' })).status, 409);
    assert.equal((await board.call('PATCH', `/tasks/${todo.id}`, { status: 'explore' })).status, 409);
    assert.equal((await board.call('POST', `/tasks/${live.id}/advance`, { agentId: 'live' })).status, 200);

    await board.call('PATCH', '/settings', { queueLimit: null, repositories: {} });
    assert.equal((await board.call('POST', '/tasks/claim', { agentId: 'b' })).status, 200);
  } finally {
    board.close();
  }
});

test('authModes default to subscription, patch partially, reject invalid values, and never store keys', async () => {
  const board = await freshBoard();
  try {
    assert.deepEqual((await board.call('GET', '/settings')).body.authModes, ALL_SUB);

    const first = await board.call('PATCH', '/settings', { authModes: { claude: 'api-key' } });
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.authModes, { codex: 'subscription', claude: 'api-key', 'agy-gemini': 'subscription' });
    assert.deepEqual(first.body.models, ALL_ON);

    const second = await board.call('PATCH', '/settings', { authModes: { codex: 'api-key' } });
    assert.equal(second.status, 200);
    assert.deepEqual(second.body.authModes, { codex: 'api-key', claude: 'api-key', 'agy-gemini': 'subscription' });
    assert.deepEqual(second.body.models, ALL_ON);

    for (const authModes of [{ nope: 'api-key' }, { claude: 'apikey' }, { claude: true }, { claude: null }, 'api-key', null, ['claude']]) {
      assert.equal((await board.call('PATCH', '/settings', { authModes })).status, 400, JSON.stringify(authModes));
    }
    assert.deepEqual((await board.call('GET', '/settings')).body.authModes, { codex: 'api-key', claude: 'api-key', 'agy-gemini': 'subscription' });

    const withKey = await board.call('PATCH', '/settings', { authModes: { claude: 'api-key' }, apiKey: 'sk-x' });
    assert.equal(withKey.status, 200);
    const got = (await board.call('GET', '/settings')).body;
    assert.equal(JSON.stringify(got).includes('sk-x'), false);
    assert.deepEqual(got.authModes, { codex: 'api-key', claude: 'api-key', 'agy-gemini': 'subscription' });
  } finally {
    board.close();
  }
});
