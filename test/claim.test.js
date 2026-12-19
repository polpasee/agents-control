import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore, LimitError } from '../src/store.js';
import { freshBoard } from './helpers.js';

test('claim hands out the next todo by priority then age, and moves it to explore', () => {
  const store = openStore(':memory:');
  const add = (title, priority) => store.create({ title, priority });
  const low = add('low', 'low');
  const first = add('normal first', 'normal');
  const second = add('normal second', 'normal');
  const critical = add('critical', 'critical');
  const t0 = Date.parse('2026-10-30T03:00:00Z');
  const got = [1, 2, 3, 4].map((n) => store.claim({ agentId: `a${n}` }, t0).id);
  assert.deepEqual(got, [critical.id, first.id, second.id, low.id]);
  assert.equal(store.claim({ agentId: 'a5' }, t0), null);

  const task = store.get(critical.id);
  assert.equal(task.status, 'explore');
  assert.equal(task.claimedBy, 'a1');
  assert.equal(task.leaseUntil, new Date(t0 + 3600_000).toISOString());
  assert.deepEqual(task.statusHistory.map((h) => h.status), ['todo', 'explore']);
});

test('heartbeat extends the lease for its owner only, and not once the task is done', () => {
  const store = openStore(':memory:');
  const { id } = store.create({ title: 'leased' });
  const t0 = Date.parse('2026-10-30T03:00:00Z');
  store.claim({ agentId: 'a1', leaseSeconds: 60 }, t0);
  assert.equal(store.heartbeat(id, { agentId: 'a2' }, t0 + 1000), false);
  assert.equal(store.heartbeat('missing', { agentId: 'a1' }, t0), null);
  const extended = store.heartbeat(id, { agentId: 'a1', leaseSeconds: 120 }, t0 + 30_000);
  assert.equal(extended.leaseUntil, new Date(t0 + 150_000).toISOString());
  assert.equal(store.heartbeat(id, { agentId: 'a1' }, t0 + 151_000), false);

  // The expired lease above sent the task back to todo; claim it again, then finish it by hand.
  store.claim({ agentId: 'a1' }, t0 + 151_000);
  store.update(id, { status: 'done' });
  assert.equal(store.heartbeat(id, { agentId: 'a1' }, t0 + 152_000), false);
});

test('an expired lease returns the task to todo for the next claim', () => {
  const store = openStore(':memory:');
  const { id } = store.create({ title: 'abandoned' });
  const t0 = Date.parse('2026-10-30T03:00:00Z');
  store.claim({ agentId: 'dead', leaseSeconds: 60 }, t0);
  assert.equal(store.get(id).claimedBy, 'dead');
  const again = store.claim({ agentId: 'alive' }, t0 + 61_000);
  assert.equal(again.id, id);
  assert.equal(again.claimedBy, 'alive');
  assert.deepEqual(again.statusHistory.map((h) => h.status), ['todo', 'explore', 'todo', 'explore']);
});

test('claim and heartbeat over HTTP: 200, 204, 409, 404, 400 and no double hand-out', async () => {
  const board = await freshBoard();
  try {
    assert.equal((await board.call('POST', '/tasks/claim', { agentId: 'a1' })).status, 204);
    for (const n of [1, 2, 3]) await board.call('POST', '/tasks', { title: `t${n}` });

    const claims = await Promise.all(['a1', 'a2', 'a3', 'a4'].map((agentId) => board.call('POST', '/tasks/claim', { agentId })));
    assert.deepEqual(claims.map((c) => c.status).sort(), [200, 200, 200, 204]);
    const ids = claims.filter((c) => c.status === 200).map((c) => c.body.id);
    assert.equal(new Set(ids).size, 3);

    const { id, claimedBy } = claims.find((c) => c.status === 200).body;
    assert.equal((await board.call('POST', `/tasks/${id}/heartbeat`, { agentId: claimedBy })).status, 200);
    const stolen = await board.call('POST', `/tasks/${id}/heartbeat`, { agentId: 'someone-else' });
    assert.equal(stolen.status, 409);
    assert.equal(stolen.body.error, 'Task claim is not active');
    assert.equal((await board.call('POST', '/tasks/nope/heartbeat', { agentId: 'a1' })).status, 404);

    assert.equal((await board.call('POST', '/tasks/claim', {})).status, 400);
    assert.equal((await board.call('POST', '/tasks/claim', { agentId: 'a1', leaseSeconds: 0 })).status, 400);
    assert.equal((await board.call('POST', `/tasks/${id}/heartbeat`, { agentId: claimedBy, leaseSeconds: 1.5 })).status, 400);
  } finally {
    board.close();
  }
});

test('the task list releases a lease that ran out', async () => {
  const board = await freshBoard();
  try {
    await board.call('POST', '/tasks', { title: 'short lease' });
    await board.call('POST', '/tasks/claim', { agentId: 'a1', leaseSeconds: 1 });
    assert.equal((await board.call('GET', '/tasks')).body[0].status, 'explore');
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal((await board.call('GET', '/tasks')).body[0].status, 'todo');
  } finally {
    board.close();
  }
});

test('a re-claim clears the previous attempt\'s reviewScore and reviewerDefects but keeps its scored steps', async () => {
  const board = await freshBoard();
  try {
    const { body: { id } } = await board.call('POST', '/tasks', { title: 'retried' });
    await board.call('POST', '/tasks/claim', { agentId: 'a1' });
    await board.call('POST', `/tasks/${id}/steps`, { step: 4, round: 1, score: 6, endedAt: '2026-10-30T04:00:00Z' });
    assert.equal((await board.call('PATCH', `/tasks/${id}`, { reviewScore: 6 })).body.reviewScore, 6);
    assert.equal((await board.call('PATCH', `/tasks/${id}`, { reviewerDefects: 1 })).body.reviewerDefects, 1);
    const parked = await board.call('PATCH', `/tasks/${id}`, { status: 'todo' });
    assert.equal(parked.body.reviewScore, 6);
    assert.equal(parked.body.reviewerDefects, 1);

    const again = await board.call('POST', `/tasks/${id}/claim`, { agentId: 'a2' });
    assert.equal(again.status, 200);
    assert.equal(again.body.reviewScore, null);
    assert.equal(again.body.reviewerDefects, null);
    assert.equal(again.body.attemptCount, 2);
    assert.equal(again.body.workflowSteps[0].score, 6);
  } finally {
    board.close();
  }
});

test('claiming the next todo clears reviewerDefects too', async () => {
  const board = await freshBoard();
  try {
    await board.call('POST', '/tasks', { title: 'retried', reviewerDefects: 3 });
    const again = await board.call('POST', '/tasks/claim', { agentId: 'a1' });
    assert.equal(again.status, 200);
    assert.equal(again.body.reviewerDefects, null);
  } finally {
    board.close();
  }
});

test('claiming refreshes the Token Checkup but a heartbeat does not', async () => {
  const board = await freshBoard();
  try {
    await board.call('POST', '/tasks', { title: 'refresh' });
    const before = board.usage.refreshes;
    const { body } = await board.call('POST', '/tasks/claim', { agentId: 'a1' });
    await board.call('POST', `/tasks/${body.id}/heartbeat`, { agentId: 'a1' });
    assert.equal(board.usage.refreshes - before, 1);
  } finally {
    board.close();
  }
});

test('claim and claimById are refused at queued == queueLimit, allowed at n-1 and with no limit', () => {
  const store = openStore(':memory:');
  store.updateSettings({ limits: { verify: 1 } });
  for (const agentId of ['a1', 'a2']) {
    const { id } = store.claimById(store.create({ title: agentId }).id, { agentId });
    for (let i = 0; i < 3; i++) store.advance(id, { agentId });
  }
  assert.equal(store.list().filter((t) => t.queuedAt).length, 1);
  const [one, two] = [store.create({ title: 'one' }), store.create({ title: 'two' })];

  store.updateSettings({ queueLimit: 2 });
  assert.equal(store.claim({ agentId: 'b1' }).id, one.id);
  store.updateSettings({ queueLimit: 1 });
  assert.throws(() => store.claim({ agentId: 'b2' }), (err) => err instanceof LimitError && err.message === 'queue is full (1/1)');
  assert.throws(() => store.claimById(two.id, { agentId: 'b2' }), LimitError);
  assert.equal(store.get(two.id).status, 'todo');
  store.updateSettings({ queueLimit: null });
  assert.equal(store.claimById(two.id, { agentId: 'b2' }).status, 'explore');
});
