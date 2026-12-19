import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stateTimes, shortModel, advanceLate } from '../public/journey.js';

const task = (statusHistory, status, groups = [], queuedAt = null) => ({ status, statusHistory, queuedAt, metrics: { groups } });
const MIN = 60_000;
const t0 = Date.parse('2026-10-30T03:00:00Z');
const iso = (min) => new Date(t0 + min * MIN).toISOString();

test('time in each working state comes from the status history; todo and done do not count', () => {
  const t = task([
    { status: 'todo', at: iso(-30) },
    { status: 'explore', at: iso(0) },
    { status: 'plan', at: iso(12) },
    { status: 'implement', at: iso(20) },
    { status: 'done', at: iso(61) },
  ], 'done');
  const got = stateTimes(t, t0 + 90 * MIN);
  assert.deepEqual(got.map((s) => [s.state, s.ms / MIN]), [['explore', 12], ['plan', 8], ['implement', 41]]);
  assert.equal(got.some((s) => s.current), false);
});

test('the state a task is in keeps running up to now', () => {
  const t = task([{ status: 'todo', at: iso(0) }, { status: 'explore', at: iso(5) }], 'explore');
  assert.deepEqual(stateTimes(t, t0 + 9 * MIN).map((s) => [s.state, s.ms / MIN, s.current]), [['explore', 4, true]]);
  // Just claimed: shown with no time yet.
  assert.deepEqual(stateTimes(t, t0 + 5 * MIN).map((s) => [s.state, s.ms]), [['explore', 0]]);
});

test('a state entered twice adds up, and a card still in todo has no journey', () => {
  const t = task([
    { status: 'explore', at: iso(0) },
    { status: 'todo', at: iso(3) },
    { status: 'explore', at: iso(10) },
    { status: 'plan', at: iso(14) },
  ], 'plan');
  assert.deepEqual(stateTimes(t, t0 + 15 * MIN).map((s) => [s.state, s.ms / MIN]), [['explore', 7], ['plan', 1]]);
  assert.deepEqual(stateTimes(task([{ status: 'todo', at: iso(0) }], 'todo'), t0 + MIN), []);
});

test('who worked a state comes from the steps of the same number', () => {
  const t = task([{ status: 'implement', at: iso(0) }], 'implement', [
    { step: 3, models: ['claude-sonnet-5-5:low'], tokens: { total: 1000 } },
    { step: 3, models: ['claude-sonnet-5-5:low', 'codex-sol:high'], tokens: { total: 500 } },
    { step: 4, models: ['claude-opus-5-5:medium'], tokens: { total: 9 } },
  ]);
  const [s] = stateTimes(t, t0 + MIN);
  assert.deepEqual(s.models, ['claude-sonnet-5-5:low', 'codex-sol:high']);
  assert.equal(s.tokens, 1500);
});

test('model names are shortened for the card', () => {
  assert.equal(shortModel(['claude-sonnet-5-5:low']), 'sonnet:low');
  assert.equal(shortModel(['claude-opus-5-5:medium', 'codex-sol:high']), 'opus:medium, sol:high');
  assert.equal(shortModel(['gpt-6.2-sol:low']), 'sol:low');
  assert.equal(shortModel(['gemini-4-neon:medium']), 'neon:medium');
  assert.equal(shortModel(['gemini-3.8-flash']), 'flash');
  assert.equal(shortModel(['gpt-oss-120b']), 'oss-120b');
  assert.equal(shortModel(['?:-']), '?:-');
  assert.equal(shortModel([]), '');
});

test('time spent queued is a Queue wait row of its own, not the state time', () => {
  // Queued in pr for 20 min, then 10 min of review so far.
  const t = task([
    { status: 'verify', at: iso(0) },
    { status: 'pr', at: iso(5), queuedUntil: iso(25) },
  ], 'pr');
  assert.deepEqual(stateTimes(t, t0 + 35 * MIN).map((s) => [s.state, s.ms / MIN, s.current]),
    [['verify', 5, false], ['pr', 10, true], ['queue', 20, false]]);
  // Still queued: the wait runs up to now and is the live row; pr has no time of its own yet.
  const q = task([{ status: 'verify', at: iso(0) }, { status: 'pr', at: iso(5) }], 'pr', [], iso(5));
  assert.deepEqual(stateTimes(q, t0 + 17 * MIN).map((s) => [s.state, s.ms / MIN, s.current]),
    [['verify', 5, false], ['queue', 12, true]]);
  // Moved out while queued: the wait ends where the next entry begins.
  const out = task([{ status: 'pr', at: iso(0), queuedUntil: iso(9) }, { status: 'todo', at: iso(4) }], 'todo');
  assert.deepEqual(stateTimes(out, t0 + 20 * MIN).map((s) => [s.state, s.ms / MIN]), [['queue', 4]]);
});

test('advance late?: a long state, then one that ended in under a minute', () => {
  // 2026-11-04: Plan 1h51m, Implement 1s, Verify 1s.
  const sec = (s) => new Date(t0 + s * 1000).toISOString();
  const late = task([
    { status: 'explore', at: sec(0) },
    { status: 'plan', at: sec(60) },
    { status: 'implement', at: sec(60 + 111 * 60) },
    { status: 'verify', at: sec(61 + 111 * 60) },
    { status: 'pr', at: sec(62 + 111 * 60) },
  ], 'pr');
  assert.deepEqual(advanceLate(late, t0 + 200 * MIN), { long: 'plan', longMs: 111 * MIN, short: 'implement', shortMs: 1000 });
  // The short state still running is just fresh, not late.
  assert.equal(advanceLate(task(late.statusHistory.slice(0, 3), 'implement'), t0 + 112 * MIN), null);
  // Under 30 min before it, or 60 s and more after it: no badge.
  assert.equal(advanceLate(task([{ status: 'plan', at: iso(0) }, { status: 'implement', at: iso(29) }, { status: 'verify', at: sec(29 * 60 + 30) }], 'verify'), t0 + 40 * MIN), null);
  assert.equal(advanceLate(task([{ status: 'plan', at: iso(0) }, { status: 'implement', at: iso(40) }, { status: 'verify', at: iso(41) }], 'verify'), t0 + 50 * MIN), null);
  // A long Queue wait is not a long state.
  assert.equal(advanceLate(task([{ status: 'pr', at: iso(0), queuedUntil: iso(50) }, { status: 'done', at: sec(50 * 60 + 5) }, { status: 'explore', at: iso(60) }, { status: 'plan', at: sec(60 * 60 + 5) }], 'plan'), t0 + 70 * MIN), null);
});
