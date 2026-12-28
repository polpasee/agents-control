import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from '../server.js';
import { openStore } from '../src/store.js';
import { freshBoard, stubUsage } from './helpers.js';

test('needs-input from explore returns the card to todo on HOLD with needsInput set', async () => {
  const board = await freshBoard();
  try {
    const { body: created } = await board.call('POST', '/tasks', { title: 'Auth flow', description: 'Original details' });
    const { body: list } = await board.call('GET', '/tasks');
    assert.equal(list[0].needsInput, null);

    await board.call('POST', `/tasks/${created.id}/claim`, { agentId: 'a1' });
    const res = await board.call('POST', `/tasks/${created.id}/needs-input`, { agentId: 'a1', question: 'OAuth or magic link?' });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'todo');
    assert.equal(res.body.claimedBy, null);
    assert.equal(res.body.claimedAt, null);
    assert.equal(res.body.leaseUntil, null);
    assert.equal(res.body.queuedAt, null);
    assert.equal(res.body.statusHistory.at(-1).status, 'todo');
    assert.deepEqual(res.body.needsInput, {
      question: 'OAuth or magic link?',
      at: res.body.statusHistory.at(-1).at,
      by: 'a1',
    });
    assert.equal(res.body.description, 'HOLD — NEED INPUT: OAuth or magic link?\nOriginal details');
  } finally {
    board.close();
  }
});

test('needs-input frees the slot and promotes the next queued card', async () => {
  const board = await freshBoard();
  try {
    await board.call('PATCH', '/settings', { limits: { verify: 1 } });
    const { body: a } = await board.call('POST', '/tasks', { title: 'Card A' });
    const { body: b } = await board.call('POST', '/tasks', { title: 'Card B' });
    await board.call('POST', `/tasks/${a.id}/claim`, { agentId: 'a1' });
    for (let i = 0; i < 3; i++) await board.call('POST', `/tasks/${a.id}/advance`, { agentId: 'a1' });
    await board.call('POST', `/tasks/${b.id}/claim`, { agentId: 'a2' });
    let queued;
    for (let i = 0; i < 3; i++) queued = (await board.call('POST', `/tasks/${b.id}/advance`, { agentId: 'a2' })).body;
    assert.equal(queued.status, 'verify');
    assert.ok(queued.queuedAt);

    const res = await board.call('POST', `/tasks/${a.id}/needs-input`, { agentId: 'a1', question: 'Expected timeout?' });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'todo');

    const { body: promoted } = await board.call('GET', `/tasks/${b.id}`);
    assert.equal(promoted.status, 'verify');
    assert.equal(promoted.queuedAt, null);
    assert.equal(promoted.statusHistory.at(-1).status, 'verify');
    assert.ok(promoted.statusHistory.at(-1).queuedUntil);
  } finally {
    board.close();
  }
});

test('a queued card calling needs-input closes its queuedUntil and returns to todo', async () => {
  const board = await freshBoard();
  try {
    await board.call('PATCH', '/settings', { limits: { verify: 1 } });
    const { body: a } = await board.call('POST', '/tasks', { title: 'Active' });
    const { body: b } = await board.call('POST', '/tasks', { title: 'Queued' });
    await board.call('POST', `/tasks/${a.id}/claim`, { agentId: 'a1' });
    for (let i = 0; i < 3; i++) await board.call('POST', `/tasks/${a.id}/advance`, { agentId: 'a1' });
    await board.call('POST', `/tasks/${b.id}/claim`, { agentId: 'a2' });
    for (let i = 0; i < 3; i++) await board.call('POST', `/tasks/${b.id}/advance`, { agentId: 'a2' });

    const res = await board.call('POST', `/tasks/${b.id}/needs-input`, { agentId: 'a2', question: 'Need test creds' });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'todo');
    assert.equal(res.body.queuedAt, null);
    assert.equal(res.body.statusHistory.at(-2).status, 'verify');
    assert.equal(res.body.statusHistory.at(-2).queuedUntil, res.body.statusHistory.at(-1).at);
    assert.equal(res.body.statusHistory.at(-1).status, 'todo');
  } finally {
    board.close();
  }
});

test('needs-input rejects wrong agent, wrong status, bad question, and unknown id', async () => {
  const board = await freshBoard();
  try {
    const { body: todo } = await board.call('POST', '/tasks', { title: 'Todo card' });
    const { body: active } = await board.call('POST', '/tasks', { title: 'Active card' });
    await board.call('POST', `/tasks/${active.id}/claim`, { agentId: 'a1' });

    const wrongAgent = await board.call('POST', `/tasks/${active.id}/needs-input`, { agentId: 'a2', question: 'Q?' });
    assert.equal(wrongAgent.status, 409);
    assert.equal(wrongAgent.body.error, 'Task claim is not active or not in explore, plan, implement or verify');

    assert.equal((await board.call('POST', `/tasks/${todo.id}/needs-input`, { agentId: 'a1', question: 'Q?' })).status, 409);

    const { body: prCard } = await board.call('POST', '/tasks', { title: 'PR card' });
    await board.call('POST', `/tasks/${prCard.id}/claim`, { agentId: 'a3' });
    for (let i = 0; i < 4; i++) await board.call('POST', `/tasks/${prCard.id}/advance`, { agentId: 'a3' });
    assert.equal((await board.call('GET', `/tasks/${prCard.id}`)).body.status, 'pr');
    assert.equal((await board.call('POST', `/tasks/${prCard.id}/needs-input`, { agentId: 'a3', question: 'Q?' })).status, 409);

    const { body: doneCard } = await board.call('POST', '/tasks', { title: 'Done card' });
    await board.call('POST', `/tasks/${doneCard.id}/claim`, { agentId: 'a4' });
    await board.call('PATCH', `/tasks/${doneCard.id}`, { status: 'done' });
    assert.equal((await board.call('POST', `/tasks/${doneCard.id}/needs-input`, { agentId: 'a4', question: 'Q?' })).status, 409);

    for (const body of [{ agentId: 'a1', question: '' }, { agentId: 'a1', question: '  \n\t ' }, { agentId: 'a1' }, null]) {
      assert.equal((await board.call('POST', `/tasks/${active.id}/needs-input`, body)).status, 400);
    }
    for (const path of ['/tasks/claim', `/tasks/${todo.id}/claim`, `/tasks/${active.id}/advance`, `/tasks/${active.id}/heartbeat`]) {
      assert.equal((await board.call('POST', path, null)).status, 400, path);
    }

    assert.equal((await board.call('POST', '/tasks/missing/needs-input', { agentId: 'a1', question: 'Q?' })).status, 404);
    assert.equal((await board.call('POST', '/tasks/missing/needs-input', { agentId: 'a1', question: '' })).status, 404);
  } finally {
    board.close();
  }
});

test('needs-input collapses whitespace and newlines in question onto one line', async () => {
  const board = await freshBoard();
  try {
    const { body: card } = await board.call('POST', '/tasks', { title: 'Multiline' });
    await board.call('POST', `/tasks/${card.id}/claim`, { agentId: 'a1' });
    const res = await board.call('POST', `/tasks/${card.id}/needs-input`, {
      agentId: 'a1',
      question: '  Should we use\n  Postgres\t\tor   SQLite?\n',
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.needsInput.question, 'Should we use Postgres or SQLite?');
    assert.equal(res.body.description, 'HOLD — NEED INPUT: Should we use Postgres or SQLite?');
  } finally {
    board.close();
  }
});

test('PATCH description clears needsInput only when HOLD is removed; PATCH cannot set or clear needsInput directly', async () => {
  const board = await freshBoard();
  try {
    const { body: card } = await board.call('POST', '/tasks', { title: 'Waiting', description: 'Spec' });
    await board.call('POST', `/tasks/${card.id}/claim`, { agentId: 'a1' });
    const held = (await board.call('POST', `/tasks/${card.id}/needs-input`, { agentId: 'a1', question: 'Port number?' })).body;

    const keptHold = await board.call('PATCH', `/tasks/${card.id}`, {
      description: 'HOLD — NEED INPUT: Port number?\nSpec updated',
    });
    assert.deepEqual(keptHold.body.needsInput, held.needsInput);

    const triedClear = await board.call('PATCH', `/tasks/${card.id}`, { needsInput: null });
    assert.deepEqual(triedClear.body.needsInput, held.needsInput);

    const cleared = await board.call('PATCH', `/tasks/${card.id}`, { description: 'Use port 8080.\nSpec updated' });
    assert.equal(cleared.body.needsInput, null);

    const triedSet = await board.call('PATCH', `/tasks/${card.id}`, {
      needsInput: { question: 'Spoofed', at: '2026-01-01T00:00:00.000Z', by: 'x' },
    });
    assert.equal(triedSet.body.needsInput, null);
  } finally {
    board.close();
  }
});

test('claim skips and claimById refuses a card with needsInput until HOLD is removed', async () => {
  const board = await freshBoard();
  try {
    const { body: blocked } = await board.call('POST', '/tasks', { title: 'Blocked', priority: 'critical' });
    await board.call('POST', `/tasks/${blocked.id}/claim`, { agentId: 'a1' });
    await board.call('POST', `/tasks/${blocked.id}/needs-input`, { agentId: 'a1', question: 'Which region?' });

    assert.equal((await board.call('POST', '/tasks/claim', { agentId: 'a2' })).status, 204);

    const refused = await board.call('POST', `/tasks/${blocked.id}/claim`, { agentId: 'a2' });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, 'Task is not todo or needs input');

    const { body: other } = await board.call('POST', '/tasks', { title: 'Other', priority: 'low' });
    const pickedOther = await board.call('POST', '/tasks/claim', { agentId: 'a2' });
    assert.equal(pickedOther.status, 200);
    assert.equal(pickedOther.body.id, other.id);

    await board.call('PATCH', `/tasks/${blocked.id}`, { description: 'Use ap-southeast-1.' });
    const pickedAgain = await board.call('POST', '/tasks/claim', { agentId: 'a3' });
    assert.equal(pickedAgain.status, 200);
    assert.equal(pickedAgain.body.id, blocked.id);
    assert.equal(pickedAgain.body.status, 'explore');
    assert.equal(pickedAgain.body.needsInput, null);
  } finally {
    board.close();
  }
});

test('needs-input rejects an expired lease and releases the card without HOLD or needsInput', async () => {
  const { store, close } = await freshBoard();
  try {
    const { id } = store.create({ title: 'Expiring', description: 'Original' });
    const t0 = Date.now();
    store.claimById(id, { agentId: 'a1', leaseSeconds: 1 }, t0);
    assert.equal(store.needsInput(id, { agentId: 'a1', question: 'q' }, t0 + 5000), false);
    const task = store.get(id);
    assert.equal(task.status, 'todo');
    assert.equal(task.description, 'Original');
    assert.equal(task.needsInput, null);
  } finally {
    close();
  }
});

test('an answered verify HOLD keeps its place in the workflow after its queued lease expires', async () => {
  const { store, close } = await freshBoard();
  try {
    store.updateSettings({ limits: { verify: 1 } });
    const { id } = store.create({ title: 'Resume verification' });
    const claim = { agentId: 'a1', leaseSeconds: 1 };
    const now = Date.now();
    store.claimById(id, claim, now);
    for (let i = 0; i < 3; i++) store.advance(id, claim, now);
    const before = store.update(id, { reviewScore: 7, pullRequestNumber: 12 });
    store.needsInput(id, { agentId: claim.agentId, question: 'Which option?' }, now);
    const blocker = store.create({ title: 'Occupied slot', status: 'verify' });
    store.update(id, { description: 'Use the first option.' });
    const queued = store.resumeHeld(id, claim, now);
    assert.ok(queued.queuedAt);

    // Free the slot after the queued claim expires.
    const later = now + 1000;
    assert.equal(store.heartbeat(id, claim, later), false);
    store.update(blocker.id, { status: 'done' });
    const resumed = store.resumeHeld(id, claim, later);
    assert.ok(resumed);
    assert.deepEqual([resumed.status, resumed.heldFrom, resumed.queuedAt], ['verify', 'verify', null]);
    assert.deepEqual([resumed.attemptCount, resumed.reviewScore, resumed.pullRequestNumber],
      [before.attemptCount, before.reviewScore, before.pullRequestNumber]);
  } finally {
    close();
  }
});

test('a task stored before needsInput existed reads as null from GET /tasks/:id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-'));
  const path = join(dir, 'board.db');
  const store = openStore(path);
  const { id } = store.create({ title: 'legacy card' });
  const raw = new DatabaseSync(path);
  raw.exec("UPDATE tasks SET data = json_remove(data, '$.needsInput')");
  raw.close();

  const server = createServer(store, stubUsage());
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    assert.equal('needsInput' in store.get(id), false);
    const res = await fetch(`http://localhost:${server.address().port}/api/tasks/${id}`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).needsInput, null);
  } finally {
    server.close();
    rmSync(dir, { recursive: true });
  }
});
