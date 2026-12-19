import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore, LimitError } from '../src/store.js';
import { freshBoard } from './helpers.js';

test('claim only hands out cards of the requested repositories and counts attempts', async () => {
  const board = await freshBoard();
  try {
    await board.call('POST', '/tasks', { title: 'other', repository: 'o/other', priority: 'critical' });
    const mine = (await board.call('POST', '/tasks', { title: 'mine', repository: 'o/mine' })).body;
    assert.equal(mine.attemptCount, 0);
    const got = await board.call('POST', '/tasks/claim', { agentId: 'a', repositories: ['o/mine'] });
    assert.equal(got.body.id, mine.id);
    assert.equal(got.body.attemptCount, 1);
    assert.equal((await board.call('POST', '/tasks/claim', { agentId: 'a', repositories: ['o/mine'] })).status, 204);
    assert.equal((await board.call('POST', '/tasks/claim', { agentId: 'a', repositories: 'o/mine' })).status, 400);
  } finally {
    board.close();
  }
});

test('claim by id takes that card, 404 unknown, 409 when it is not todo or the state is full', async () => {
  const board = await freshBoard();
  try {
    const a = (await board.call('POST', '/tasks', { title: 'a', priority: 'critical' })).body;
    const b = (await board.call('POST', '/tasks', { title: 'b', priority: 'low' })).body;
    const got = await board.call('POST', `/tasks/${b.id}/claim`, { agentId: 'x' });
    assert.equal(got.status, 200);
    assert.equal(got.body.status, 'explore');
    assert.equal(got.body.claimedBy, 'x');
    assert.equal((await board.call('POST', `/tasks/${b.id}/claim`, { agentId: 'y' })).status, 409);
    assert.equal((await board.call('POST', '/tasks/nope/claim', { agentId: 'x' })).status, 404);
    await board.call('PATCH', '/settings', { limits: { coding: 1 } });
    const full = await board.call('POST', `/tasks/${a.id}/claim`, { agentId: 'x' });
    assert.equal(full.status, 409);
    assert.match(full.body.error, /coding is full/);
  } finally {
    board.close();
  }
});

test('advance moves the claimed card to the next state for its holder only; a full state queues it', async () => {
  const board = await freshBoard();
  try {
    const t = (await board.call('POST', '/tasks', { title: 't' })).body;
    await board.call('POST', `/tasks/${t.id}/claim`, { agentId: 'x' });
    assert.equal((await board.call('POST', `/tasks/${t.id}/advance`, { agentId: 'other' })).status, 409);
    assert.equal((await board.call('POST', `/tasks/${t.id}/advance`, {})).status, 400);
    const plan = await board.call('POST', `/tasks/${t.id}/advance`, { agentId: 'x' });
    assert.equal(plan.body.status, 'plan');
    assert.equal(plan.body.statusHistory.at(-1).status, 'plan');
    assert.equal(plan.body.queuedAt, null);
    assert.equal((await board.call('POST', `/tasks/${t.id}/advance`, { agentId: 'x' })).body.status, 'implement');
    await board.call('PATCH', '/settings', { limits: { verify: 1 } });
    const blocker = (await board.call('POST', '/tasks', { title: 'blocker', status: 'verify' })).body;
    const full = await board.call('POST', `/tasks/${t.id}/advance`, { agentId: 'x' });
    assert.equal(full.status, 200);
    assert.equal(full.body.status, 'verify');
    assert.ok(full.body.queuedAt);
    await board.call('PATCH', `/tasks/${blocker.id}`, { status: 'done' });
    assert.equal((await board.call('GET', `/tasks/${t.id}`)).body.queuedAt, null);
    assert.equal((await board.call('POST', `/tasks/${t.id}/advance`, { agentId: 'x' })).body.status, 'pr');
    assert.equal((await board.call('POST', `/tasks/${t.id}/advance`, { agentId: 'x' })).status, 409);
    assert.equal((await board.call('POST', '/tasks/nope/advance', { agentId: 'x' })).status, 404);
  } finally {
    board.close();
  }
});

test('a queued card holds no slot; the oldest queued, critical first, takes the first free one', () => {
  const store = openStore(':memory:');
  store.updateSettings({ limits: { pr: 1 } });
  const t = (title, priority = 'normal') => store.claimById(store.create({ title, priority }).id, { agentId: 'a' });
  const [active, older, newer, urgent] = [t('active'), t('older'), t('newer'), t('urgent', 'critical')];
  const toPr = (task, now) => { for (let i = 0; i < 4; i += 1) store.advance(task.id, { agentId: 'a' }, now); };
  toPr(active, Date.now());
  toPr(older, Date.now() + 1000);
  toPr(newer, Date.now() + 2000);
  toPr(urgent, Date.now() + 3000);
  const queued = () => store.list().filter((x) => x.queuedAt).map((x) => x.title).sort();
  assert.equal(store.get(active.id).queuedAt, null);
  assert.deepEqual(queued(), ['newer', 'older', 'urgent']);
  // Queued cards are not counted: a PATCH into the full state is still refused with the active count.
  assert.throws(() => store.create({ title: 'x', status: 'pr' }), (err) => err instanceof LimitError && err.message === 'pr is full (1/1)');

  store.update(active.id, { status: 'done' });
  assert.deepEqual(queued(), ['newer', 'older']);
  store.delete(urgent.id);
  assert.deepEqual(queued(), ['newer']);
  store.update(older.id, { status: 'todo' });
  assert.deepEqual(queued(), []);
  assert.equal(store.get(older.id).queuedAt, null);

  // A raised limit frees a slot too; a card advancing on from its queue leaves queuedAt behind.
  const more = t('more');
  for (let i = 0; i < 4; i += 1) store.advance(more.id, { agentId: 'a' });
  assert.deepEqual(queued(), ['more']);
  // pr's second slot also needs the two PRs to share no file (see the overlap test); here they do not.
  store.update(newer.id, { prFiles: ['lib/a.ts'] });
  store.update(more.id, { prFiles: ['lib/b.ts'] });
  store.updateSettings({ limits: { pr: 2 } });
  assert.deepEqual(queued(), []);
});

// Moves a fresh claimed card to pr at `now` (ms), with its PR's files reported first, as board.py does at `complete`.
function prCard(store, title, prFiles, now, priority = 'normal') {
  const t = store.claimById(store.create({ title, priority }).id, { agentId: 'a' }, now);
  if (prFiles !== undefined) store.update(t.id, { prFiles });
  for (let i = 0; i < 4; i += 1) store.advance(t.id, { agentId: 'a' }, now);
  return store.get(t.id);
}
const queueOfPr = (store) => store.list().filter((x) => x.status === 'pr' && x.queuedAt)
  .sort((a, b) => a.queuePosition - b.queuePosition).map((x) => [x.queuePosition, x.title]);

test('pr queue order: critical first, then docs-only PRs, then the longest queued; queuePosition says it', () => {
  const store = openStore(':memory:');
  store.updateSettings({ limits: { pr: 1 } });
  const t0 = Date.now();
  prCard(store, 'active', ['lib/a.ts'], t0);
  prCard(store, 'old code', ['lib/b.ts'], t0 + 1000);
  prCard(store, 'docs', ['docs/x.md', 'wiki/log.md', 'README.md', 'skills/y/SKILL.md'], t0 + 2000);
  prCard(store, 'mixed', ['wiki/a.md', 'lib/c.ts'], t0 + 3000);
  prCard(store, 'urgent', ['lib/d.ts'], t0 + 4000, 'critical');
  prCard(store, 'later docs', ['wiki/b.md'], t0 + 5000);
  assert.deepEqual(queueOfPr(store), [[1, 'urgent'], [2, 'docs'], [3, 'later docs'], [4, 'old code'], [5, 'mixed']]);
  assert.equal(store.list().find((x) => x.title === 'active').queuePosition, null);
  // Promotion takes them in that order: a docs-only PR never goes before a critical one.
  const take = () => {
    store.update(store.list().find((x) => x.status === 'pr' && !x.queuedAt).id, { status: 'done' });
    return store.list().find((x) => x.status === 'pr' && !x.queuedAt).title;
  };
  assert.deepEqual([take(), take(), take(), take(), take()], ['urgent', 'docs', 'later docs', 'old code', 'mixed']);
});

test('docs-only counts only in pr and needs a known, non-empty file list', () => {
  const store = openStore(':memory:');
  store.updateSettings({ limits: { pr: 1 } });
  const t0 = Date.now();
  prCard(store, 'active', ['lib/a.ts'], t0);
  prCard(store, 'unknown', null, t0 + 1000);
  prCard(store, 'empty', [], t0 + 2000);
  prCard(store, 'docs', ['docs/z.txt'], t0 + 3000);
  assert.deepEqual(queueOfPr(store), [[1, 'docs'], [2, 'unknown'], [3, 'empty']]);
});

test('wiki/<dir>/log.md is exempt like wiki/log.md; look-alikes and other wiki files still block', () => {
  const store = openStore(':memory:');
  store.updateSettings({ limits: { pr: 20 } });
  const t0 = Date.now();
  const status = (t) => (store.get(t.id).queuedAt ? 'queued' : 'reviewing');
  let n = 0;
  // The limit is never reached, so only a shared path can queue the second card of a pair.
  const pair = (path) => [prCard(store, `p${n}`, [path], t0 + 1000 * n++), prCard(store, `p${n}`, [path], t0 + 1000 * n++)].map(status);
  for (const exempt of ['wiki/log.md', 'wiki/demo/log.md', 'wiki/x/y/log.md']) {
    assert.deepEqual(pair(exempt), ['reviewing', 'reviewing'], exempt);
  }
  for (const blocked of ['wiki/demo/index.md', 'wiki/demo/xlog.md', 'wiki/log.mdx', 'lib/log.md', 'notwiki/log.md']) {
    assert.deepEqual(pair(blocked), ['reviewing', 'queued'], blocked);
  }
});

test('a second review runs only when the PRs share no file; wiki/log.md is exempt, a missing file list is not', () => {
  const store = openStore(':memory:');
  store.updateSettings({ limits: { pr: 2 } });
  const t0 = Date.now();
  const status = (t) => (store.get(t.id).queuedAt ? 'queued' : 'reviewing');
  const a = prCard(store, 'a', ['lib/x.ts', 'wiki/log.md', 'tests/unit/arch/doc-source-references.test.ts'], t0);
  // A slot is free, but b shares lib/x.ts: it waits; so does one that shares only the pinned-count test file.
  const b = prCard(store, 'b', ['lib/x.ts'], t0 + 1000);
  const pinned = prCard(store, 'pinned', ['tests/unit/arch/doc-source-references.test.ts'], t0 + 1500);
  const unknown = prCard(store, 'unknown', undefined, t0 + 1800);
  assert.deepEqual([status(a), status(b), status(pinned), status(unknown)], ['reviewing', 'queued', 'queued', 'queued']);
  // c shares only wiki/log.md with a: it takes the second slot.
  const c = prCard(store, 'c', ['wiki/log.md', 'lib/c.ts'], t0 + 2000);
  assert.equal(status(c), 'reviewing');
  const d = prCard(store, 'd', ['lib/d.ts'], t0 + 3000);
  assert.equal(status(d), 'queued');
  // c leaves: b, pinned and unknown still overlap a and are passed over; d, queued later, goes first.
  store.update(c.id, { status: 'done' });
  assert.deepEqual([status(b), status(pinned), status(unknown), status(d)], ['queued', 'queued', 'queued', 'reviewing']);
  // a leaves: b is first in line and shares nothing with d; pinned overlaps nothing left but the slots are full.
  store.update(a.id, { status: 'done' });
  assert.deepEqual([status(b), status(pinned), status(unknown)], ['reviewing', 'queued', 'queued']);
  // With nothing else in review, a card with no file list may enter.
  store.update(b.id, { status: 'done' });
  store.update(d.id, { status: 'done' });
  assert.deepEqual([status(pinned), status(unknown)], ['reviewing', 'queued']);
  store.update(pinned.id, { status: 'done' });
  assert.equal(status(unknown), 'reviewing');
  // A file list reported later that ends the overlap promotes at once; no move is needed.
  const late = prCard(store, 'late', ['lib/z.ts'], t0 + 4000);
  assert.equal(status(late), 'queued');
  store.update(unknown.id, { prFiles: ['lib/y.ts'] });
  assert.equal(status(late), 'reviewing');
});

test('bypassOverlap lets a card into review past an overlap; an unflagged card is still blocked and the limit still caps', () => {
  const store = openStore(':memory:');
  store.updateSettings({ limits: { pr: 3 } });
  const t0 = Date.now();
  const status = (t) => (store.get(t.id).queuedAt ? 'queued' : 'reviewing');
  const a = prCard(store, 'a', ['lib/x.ts'], t0);
  const plain = prCard(store, 'plain', ['lib/x.ts'], t0 + 1000, 'critical');
  const unknown = prCard(store, 'unknown', undefined, t0 + 2000, 'critical');
  assert.deepEqual([status(plain), status(unknown)], ['queued', 'queued']);
  // Flagging a queued card promotes it at once, also with no file list; the unflagged card still waits.
  store.update(unknown.id, { bypassOverlap: true });
  assert.deepEqual([status(plain), status(unknown)], ['queued', 'reviewing']);
  // A card entering after a flagged one still overlaps it (unknown has no file list), and the flag never lifts the limit.
  store.update(a.id, { status: 'done' });
  assert.equal(status(plain), 'queued');
  const fix = prCard(store, 'fix', ['lib/x.ts'], t0 + 3000, 'critical');
  store.update(fix.id, { bypassOverlap: true });
  const fix2 = prCard(store, 'fix2', ['lib/x.ts'], t0 + 4000, 'critical');
  store.update(fix2.id, { bypassOverlap: true });
  store.update(plain.id, { bypassOverlap: true });
  assert.deepEqual([status(fix), status(fix2), status(plain)], ['reviewing', 'reviewing', 'queued']);
  assert.throws(() => store.update(a.id, { bypassOverlap: 'yes' }), /bypassOverlap must be true, false or null/);
});

test('a card advanced on while still queued closes its wait on the state it leaves', () => {
  const store = openStore(':memory:');
  store.updateSettings({ limits: { verify: 1 } });
  const t0 = Date.now() - 60_000;
  const t = (title) => store.claimById(store.create({ title }).id, { agentId: 'a' }, t0);
  const first = t('first');
  for (let i = 0; i < 3; i += 1) store.advance(first.id, { agentId: 'a' }, t0);
  const second = t('second');
  for (let i = 0; i < 2; i += 1) store.advance(second.id, { agentId: 'a' }, t0);
  assert.ok(store.advance(second.id, { agentId: 'a' }, t0 + 1000).queuedAt);
  const moved = store.advance(second.id, { agentId: 'a' }, t0 + 5000);
  assert.equal(moved.status, 'pr');
  assert.equal(moved.queuedAt, null);
  assert.equal(moved.statusHistory.at(-2).queuedUntil, new Date(t0 + 5000).toISOString());
});

test('prFiles validates, defaults to null and is cleared by the next claim', async () => {
  const board = await freshBoard();
  try {
    const t = (await board.call('POST', '/tasks', { title: 't' })).body;
    assert.equal(t.prFiles, null);
    assert.equal((await board.call('PATCH', `/tasks/${t.id}`, { prFiles: 'lib/a.ts' })).status, 400);
    assert.equal((await board.call('PATCH', `/tasks/${t.id}`, { prFiles: [1] })).status, 400);
    assert.deepEqual((await board.call('PATCH', `/tasks/${t.id}`, { prFiles: ['lib/a.ts'] })).body.prFiles, ['lib/a.ts']);
    assert.equal((await board.call('POST', `/tasks/${t.id}/claim`, { agentId: 'x' })).body.prFiles, null);
  } finally {
    board.close();
  }
});

test('leaving the queue stamps queuedUntil on the history entry, so the wait is not the state time', () => {
  const store = openStore(':memory:');
  store.updateSettings({ limits: { pr: 1 } });
  const t0 = Date.now() - 60_000;
  const active = prCard(store, 'active', ['lib/a.ts'], t0);
  const waiting = prCard(store, 'waiting', ['lib/b.ts'], t0 + 1000);
  assert.equal(waiting.statusHistory.at(-1).queuedUntil, undefined);
  store.update(active.id, { status: 'done' });
  const entry = store.get(waiting.id).statusHistory.at(-1);
  assert.equal(entry.status, 'pr');
  assert.ok(Date.parse(entry.queuedUntil) >= t0 + 1000);
  // A card moved out while still queued closes its wait too.
  const other = prCard(store, 'other', ['lib/c.ts'], t0 + 2000);
  store.update(other.id, { status: 'todo' });
  const history = store.get(other.id).statusHistory;
  assert.ok(history.at(-2).queuedUntil);
  assert.equal(history.at(-1).queuedUntil, undefined);
});

test('an active card whose lease runs out frees its slot for the queued one', () => {
  const store = openStore(':memory:');
  store.updateSettings({ limits: { verify: 1 } });
  const past = Date.now() - 120_000;
  const lapsing = store.claimById(store.create({ title: 'lapsing' }).id, { agentId: 'a', leaseSeconds: 60 }, past);
  const waiting = store.claimById(store.create({ title: 'waiting' }).id, { agentId: 'a' }, past);
  for (let i = 0; i < 3; i += 1) store.advance(lapsing.id, { agentId: 'a' }, past);
  for (let i = 0; i < 2; i += 1) store.advance(waiting.id, { agentId: 'a' }, past);
  assert.ok(store.advance(waiting.id, { agentId: 'a' }, past).queuedAt);
  const status = Object.fromEntries(store.list().map((x) => [x.title, [x.status, x.queuedAt]]));
  assert.deepEqual(status, { lapsing: ['todo', null], waiting: ['verify', null] });
});

test('a card waiting in pr keeps its place when its lease has run out, one still being worked does not', () => {
  const store = openStore(':memory:');
  const past = Date.now() - 120_000;
  const ids = ['waiting', 'working'].map((title) => store.create({ title }).id);
  for (const id of ids) store.claimById(id, { agentId: 'a', leaseSeconds: 60 }, past);
  for (let i = 0; i < 4; i += 1) store.advance(ids[0], { agentId: 'a' }, past);
  const status = Object.fromEntries(store.list().map((t) => [t.title, t.status]));
  assert.deepEqual(status, { waiting: 'pr', working: 'todo' });
});

test('PATCH and heartbeat store the run details a skill reports', async () => {
  const board = await freshBoard();
  try {
    const t = (await board.call('POST', '/tasks', { title: 't' })).body;
    await board.call('POST', `/tasks/${t.id}/claim`, { agentId: 'x' });
    const steps = [{ step: 1, model: 'opus', effort: 'high', inputTokens: 5, startedAt: '2026-10-30T01:00:00.000Z' }];
    const hb = await board.call('POST', `/tasks/${t.id}/heartbeat`, { agentId: 'x', usedTokens: 42, workflowSteps: steps });
    assert.equal(hb.body.usedTokens, 42);
    assert.equal(hb.body.workflowSteps.length, 1);
    assert.equal(hb.body.workflowSteps[0].inputTokens, 5);
    const done = await board.call('PATCH', `/tasks/${t.id}`, { result: 'PR #1', lastError: 'boom', reviewScore: 9.5 });
    assert.equal(done.body.result, 'PR #1');
    assert.equal(done.body.lastError, 'boom');
    assert.equal(done.body.reviewScore, 9.5);
    assert.equal((await board.call('PATCH', `/tasks/${t.id}`, { reviewScore: 11 })).status, 400);
    assert.equal(done.body.reviewerDefects, null);
    assert.equal((await board.call('PATCH', `/tasks/${t.id}`, { reviewerDefects: 2 })).body.reviewerDefects, 2);
    for (const bad of [-1, 1.5, '1', true]) {
      const res = await board.call('PATCH', `/tasks/${t.id}`, { reviewerDefects: bad });
      assert.equal(res.status, 400);
      assert.equal(res.body.error, 'reviewerDefects must be a non-negative integer or null');
    }
    assert.equal((await board.call('GET', `/tasks/${t.id}`)).body.reviewerDefects, 2);
    assert.equal((await board.call('PATCH', `/tasks/${t.id}`, { reviewerDefects: 0 })).body.reviewerDefects, 0);
    assert.equal((await board.call('PATCH', `/tasks/${t.id}`, { reviewerDefects: null })).body.reviewerDefects, null);
    assert.equal((await board.call('POST', `/tasks/${t.id}/heartbeat`, { agentId: 'x', workflowSteps: [{ step: 9 }] })).status, 400);
    assert.equal((await board.call('PATCH', `/tasks/${t.id}`, { attemptCount: 7 })).body.attemptCount, 1);
  } finally {
    board.close();
  }
});
