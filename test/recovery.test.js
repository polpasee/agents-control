import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../server.js';
import { openStore } from '../src/store.js';
import { createRunner } from '../src/runner.js';
import { evaluateClaim, CLAIM_DEFAULTS } from '../src/conditions.js';
import { etimeMs, groupBusy, groupBusyNow, mainRedAfter, mayRetry, quotaRefusal, prStale, retryable, reused, stallVerdict, stalledStop, startOf } from '../src/recovery.js';
import { stubUsage, freshCards } from './helpers.js';

// Recovery (Runner parity D): stalled agents, auto-retry then HOLD, PR-STALE, main red and pid reuse, with a fake clock
// (tick(now)) and fake probes, so nothing waits for real minutes. The fake agent's task title says what it does.
const FAKE = `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const brief = readFileSync(args[args.indexOf('-p') + 1].split(' ')[1], 'utf8');
console.log(JSON.stringify({ type: 'system', brief }));
if (brief.includes('**Task:** sleep')) setInterval(() => {}, 1000);
else process.exit(3);
`;

const dirs = [];
const servers = [];
after(() => {
  for (const s of servers) s.close();
  try { execFileSync('pkill', ['-f', 'fake-recovery.mjs']); } catch { /* none left */ }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const MIN = 60_000;
const cardAgent = (id) => `ct:${id.slice(0, 8)}`;

// A board with its own git repository (org/app) and probes the test can steer: busy = does the agent have a process of its own.
async function board({ startOf, usage = stubUsage(), heavyLockAlert = () => null } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'recovery-')));
  dirs.push(dir);
  const bin = join(dir, 'fake-recovery.mjs');
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
  const repo = join(dir, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo });
  const store = openStore(':memory:');
  store.updateSettings({ repositories: { 'org/app': { path: repo } } });
  process.env.CT_BIN = join(import.meta.dirname, '..', 'bin', 'ct');
  const busy = { v: false };
  const probes = { prHead: () => 'a'.repeat(40), prDiff: () => '', load: () => 1, freeDiskGb: () => 500, groupBusy: () => busy.v, ...(startOf && { startOf }), ...(heavyLockAlert && { heavyLockAlert }) };
  let port;
  const runner = createRunner(store, { claudeBin: bin, codexBin: bin, agyBin: bin, runsDir: join(dir, 'runs'), killGraceMs: 100, usage, probes, boardUrl: () => `http://localhost:${port}` });
  const server = createServer(store, stubUsage(), { get: () => ({}) }, runner);
  servers.push(server);
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  const base = `http://localhost:${port}/api`;
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: res.status === 204 ? null : await res.json() };
  };
  const card = (title, extra = {}) => store.create({ title, repository: 'org/app', ...extra });
  const stopAll = () => store.listRuns().filter((r) => ['running', 'paused'].includes(r.status)).forEach((r) => runner.stop(r.taskId, { force: true }));
  return { store, runner, call, card, busy, stopAll, dir, probes };
}

async function waitFor(fn, what) {
  for (let i = 0; i < 100; i++) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`timed out waiting for ${what}`);
}
const ended = (store, id) => waitFor(() => !['running', 'paused'].includes(store.getRun(id).status), `run ${id.slice(0, 8)} to end`).then(() => store.getRun(id));

// ---------- the pure rules ----------

test('etimeMs reads ps elapsed times; groupBusy counts a live process of the agent younger than 3 h', () => {
  assert.equal(etimeMs('05:07'), 307_000);
  assert.equal(etimeMs('01:00:00'), 3600_000);
  assert.equal(etimeMs('2-03:00:00'), (51 * 3600) * 1000);
  assert.equal(etimeMs('garbage'), null);
  const ps = (rows) => rows.join('\n');
  // 100 = the agent (10 min old); 200 is its child (a gate), 300 sits in its group, 400 is a stranger.
  const rows = ['100 1 100 10:00', '200 100 100 02:00', '300 1 100 01:00', '400 1 400 01:00'];
  assert.equal(groupBusy(ps(rows), 100), true);
  assert.equal(groupBusy(ps(['100 1 100 10:00', '400 1 400 01:00']), 100), false, 'the agent alone, and a stranger, explain nothing');
  assert.equal(groupBusy(ps(['100 1 100 10:00', '200 100 100 03:30:00']), 100), false, 'a leftover older than 3 h explains nothing');
  assert.equal(groupBusy(ps(['100 1 100 10:00', '200 100 999 01:00', '201 200 999 00:30']), 100), true, 'a grandchild in its own group is still the agent\'s');
  // An MCP server and its npx wrapper start with the agent and sit idle for hours: not a sign of work. A gate started later is.
  const mcp = ['100 1 100 05:00:00', '200 100 100 04:59:50', '201 200 100 04:59:45'];
  assert.equal(groupBusy(ps(mcp), 100), false);
  assert.equal(groupBusy(ps([...mcp, '300 100 100 31:00']), 100), true);
  assert.equal(groupBusy(ps(['200 100 100 02:00']), 100), true, 'no row for the agent: unknown is busy');
});

test('the real probes: startOf is stable and null for a dead pid; groupBusyNow sees a child and ignores a lone agent', async () => {
  const first = startOf(process.pid);
  assert.ok(first && first === startOf(process.pid), `startOf gave ${first}`);
  const gone = spawn(process.execPath, ['-e', '']);
  await new Promise((r) => gone.on('exit', r));
  assert.equal(startOf(gone.pid), null);
  const withChild = spawn('sh', ['-c', 'sleep 20 & wait'], { detached: true, stdio: 'ignore' });
  const alone = spawn('sleep', ['20'], { detached: true, stdio: 'ignore' });
  try {
    await waitFor(() => groupBusyNow(withChild.pid, 0), 'the shell\'s child to show');
    assert.equal(groupBusyNow(alone.pid, 0), false, 'a lone process has no member of its own');
    assert.equal(groupBusyNow(withChild.pid), false, 'a helper that started with the agent explains nothing');
  } finally {
    for (const c of [withChild, alone]) try { process.kill(-c.pid, 'SIGKILL'); } catch { /* gone */ }
  }
});

test('stallVerdict: ok, stalled, keep, hard and clear', () => {
  const base = { now: 100 * MIN, lastSign: 0, stall: null, busy: false, stallMs: 30 * MIN, hardMs: 30 * MIN };
  assert.equal(stallVerdict({ ...base, now: 29 * MIN }), 'ok');
  assert.equal(stallVerdict({ ...base, now: 30 * MIN }), 'stalled');
  assert.equal(stallVerdict({ ...base, now: 30 * MIN, busy: true }), 'ok', 'a process explains the silence');
  const stall = { at: 40 * MIN, lastSign: 0 };
  assert.equal(stallVerdict({ ...base, now: 69 * MIN, stall }), 'keep');
  assert.equal(stallVerdict({ ...base, now: 70 * MIN, stall }), 'hard');
  assert.equal(stallVerdict({ ...base, now: 70 * MIN, stall, lastSign: 41 * MIN }), 'clear', 'the log moved');
  assert.equal(stallVerdict({ ...base, now: 70 * MIN, stall, busy: true }), 'clear');
  assert.equal(stallVerdict({ ...base, now: 500 * MIN, stall, hardMs: null }), 'keep', 'no hard limit: never stopped');
  assert.equal(stallVerdict({ ...base, stallMs: null }), 'ok');
  assert.equal(stallVerdict({ ...base, stallMs: null, stall }), 'clear');
});

test('retry rules: a failed run, or one stopped by quota, goes again while attempts < max; an owner stop never; a stall stop is a respawn, not a retry', () => {
  assert.equal(retryable({ status: 'failed' }), true);
  assert.equal(retryable({ status: 'stopped', stopReason: 'stalled' }), false, 'a stall stop burns no attempt: it is stalledStop, resumed in place');
  assert.equal(stalledStop({ status: 'stopped', stopReason: 'stalled' }), true);
  assert.equal(stalledStop({ status: 'stopped', stopReason: 'quota' }), false);
  assert.equal(stalledStop({ status: 'failed', stopReason: 'stalled' }), false);
  assert.equal(retryable({ status: 'stopped', stopReason: 'quota' }), true);
  assert.equal(retryable({ status: 'stopped', stopReason: 'owner' }), false);
  assert.equal(retryable({ status: 'stopped' }), false, 'a stop with no reason (a run saved before reasons) is the owner\'s');
  assert.equal(retryable({ status: 'exited' }), false);
  assert.equal(mayRetry({ status: 'failed' }, 1, 2), true);
  assert.equal(mayRetry({ status: 'failed' }, 2, 2), false);
  assert.equal(mayRetry({ status: 'failed' }, 0, null), false, 'maxAttempts off: the owner retries');
});

test('evaluateClaim retries a retryable last run under maxAttempts, and says LAST-RUN-FAILED otherwise', () => {
  const t = (over = {}) => ({ id: 'a', title: 'a', status: 'todo', priority: 'normal', repository: 'org/app', createdAt: '2026-11-24T00:00:00Z', attemptCount: 1, ...over });
  const ev = (task, last, conditions = {}) => evaluateClaim({ tasks: [task], repositories: { 'org/app': {} }, conditions: { ...CLAIM_DEFAULTS, ...conditions },
    activeRuns: [], usage: { cards: freshCards() }, load: 1, freeDiskGb: 500, supported: ['claude'], lastRunOf: () => last });
  assert.equal(ev(t(), { status: 'failed' }).candidate.id, 'a');
  assert.equal(ev(t(), { status: 'stopped', stopReason: 'quota' }).candidate.id, 'a');
  assert.equal(ev(t(), { status: 'stopped', stopReason: 'owner' }).skipped[0].reason, 'LAST-RUN-FAILED');
  assert.equal(ev(t({ attemptCount: 2 }), { status: 'failed' }).skipped[0].reason, 'LAST-RUN-FAILED');
  assert.equal(ev(t(), { status: 'failed' }, { maxAttempts: null }).skipped[0].reason, 'LAST-RUN-FAILED');
  assert.equal(ev(t(), { status: 'failed', round: 2 }).skipped[0].reason, 'LAST-RUN-FAILED', 'a rework-round failure is never retried through todo');
});

test('prStale: in the slot too long, or its reviewer ended without merging; never a queued or non-pr card', () => {
  const task = { id: 'x', status: 'pr', pullRequestNumber: 7, queuedAt: null };
  const at = (now, extra = {}) => prStale({ task, now: now * MIN, since: 0, afterMs: 120 * MIN, reviewer: null, agentActive: false, ...extra });
  assert.equal(at(119), null);
  assert.match(at(121).message, /PR #7: in PR \/ Merge 121m \(limit 120m\), no reviewer running/);
  assert.match(at(121, { agentActive: true }).message, /reviewer still running/);
  assert.equal(at(500, { afterMs: null }), null, 'off');
  assert.match(at(1, { reviewer: { status: 'failed', error: 'agent exited with code 3' } }).message, /reviewer failed \(agent exited with code 3\)/);
  assert.equal(at(1, { reviewer: { status: 'failed' }, agentActive: true }), null, 'an agent is on it again');
  assert.equal(prStale({ task: { ...task, queuedAt: 'x' }, now: 500 * MIN, since: 0, afterMs: 1 }), null);
  assert.equal(prStale({ task: { ...task, status: 'verify' }, now: 500 * MIN, since: 0, afterMs: 1 }), null);
});

test('mainRedAfter: red on one report alone, or on two different agents for one test; the same agent twice is one report', () => {
  const r = (agentId, test, alone = false) => ({ agentId, test, alone, at: 't' });
  let e = mainRedAfter(undefined, r('a', 'x.test'));
  assert.equal(e.red, false);
  e = mainRedAfter(e, r('a', 'x.test'));
  assert.deepEqual([e.red, e.reports.length], [false, 1]);
  e = mainRedAfter(e, r('b', 'y.test'));
  assert.equal(e.red, false, 'two agents, two different tests');
  e = mainRedAfter(e, r('b', 'x.test'));
  assert.equal(e.red, true);
  assert.equal(mainRedAfter(undefined, r('a', 'z', true)).red, true);
  assert.equal(mainRedAfter({ red: true, since: 'first', reports: [] }, r('c', 'w')).since, 'first');
});

test('reused: only a different start of a process that exists counts', () => {
  assert.equal(reused('Mon Dec  1 20:00:00 2026', 'Mon Dec  1 20:00:00 2026'), false);
  assert.equal(reused('Mon Dec  1 20:00:00 2026', 'Tue Dec  2 08:00:00 2026'), true);
  assert.equal(reused('Mon Dec  1 20:00:00 2026', null), false, 'nobody at the pid');
  assert.equal(reused(null, 'Tue Dec  2 08:00:00 2026'), false, 'a run saved before start times');
});

// ---------- stalled agents ----------

test('a quiet agent is STALLED, then STALLED-HARD stops it and Drain respawns it in place: same card state, no new claim, no attempt used', async () => {
  const { store, runner, call, card, stopAll } = await board();
  const task = card('sleep one');
  const run = runner.run(task.id);
  await waitFor(() => readFileSync(run.logPath, 'utf8').includes('"system"'), 'the agent to write');
  const now = Date.now();
  assert.deepEqual(runner.tick(now + 29 * MIN).stalled, []);
  const first = runner.tick(now + 31 * MIN);
  assert.deepEqual(first.stalled.map((s) => [s.kind, s.taskId, s.runId]), [['STALLED', task.id, run.id]]);
  assert.deepEqual(first.alerts.map((a) => [a.kind, a.taskId]), [['STALLED', task.id]]);
  assert.equal((await call('GET', '/runner')).body.alerts[0].kind, 'STALLED', 'the Control Room reads it from GET /api/runner');
  assert.equal(runner.tick(now + 45 * MIN).stalled.length, 0, 'once per episode, and not hard yet');
  assert.equal(store.getRun(run.id).status, 'running');

  const hard = runner.tick(now + 62 * MIN);
  assert.deepEqual(hard.stalled.map((s) => s.kind), ['STALLED-HARD']);
  const stopped = await ended(store, run.id);
  assert.deepEqual([stopped.status, stopped.stopReason], ['stopped', 'stalled']);
  assert.match(stopped.error, /^stalled: no log output for 62 min \(STALLED-HARD\)/);
  const held = store.get(task.id);
  assert.deepEqual([held.status, held.claimedBy, held.attemptCount], ['explore', cardAgent(task.id), 1], 'the card stays claimed in its state');
  assert.equal(runner.status().alerts.length, 0, 'the run is over: its alert is gone');

  const drained = runner.drain();
  assert.deepEqual(drained.reworks, [task.id], 'a stall stop is the board\'s own: Drain starts a new agent in place');
  assert.deepEqual(drained.started, []);
  const again = store.listRuns(task.id)[0];
  assert.notEqual(again.id, run.id);
  assert.deepEqual([again.kind, again.round, again.status], ['coder', 1, 'running']);
  const after = store.get(task.id);
  assert.deepEqual([after.status, after.claimedBy, after.attemptCount], ['explore', cardAgent(task.id), 1], 'no claim: attemptCount is unchanged');
  const brief = readFileSync(again.briefPath, 'utf8');
  assert.match(brief, /## Recovery\n\nThis is a respawn in place: your previous run on this card was stopped \(stalled: no log output/);
  assert.match(brief, /still in explore \(Step 1\)/);
  stopAll();
});

test('STALLED-HARD respawns on every stall, at the card\'s current step, and a later failure still gets its attempts', async () => {
  const { store, runner, card, stopAll } = await board();
  const task = card('sleep respawn');
  let run = runner.run(task.id);
  await waitFor(() => readFileSync(run.logPath, 'utf8').includes('"system"'), 'the agent to write');
  store.advance(task.id, { agentId: cardAgent(task.id) }); // the agent entered Step 2
  assert.equal(store.get(task.id).status, 'plan');
  let now = Date.now();
  for (let i = 1; i <= 3; i++) { // three stalls in a row: never an attempt, never a HOLD
    now += 31 * MIN;
    runner.tick(now);
    now += 31 * MIN;
    assert.deepEqual(runner.tick(now).stalled.map((s) => s.kind), ['STALLED-HARD']);
    await ended(store, run.id);
    assert.deepEqual(runner.drain().reworks, [task.id]);
    run = store.listRuns(task.id)[0];
    await waitFor(() => readFileSync(run.logPath, 'utf8').includes('"system"'), 'the agent to write');
    const t = store.get(task.id);
    assert.deepEqual([t.status, t.attemptCount, t.needsInput], ['plan', 1, null]);
    assert.match(readFileSync(run.briefPath, 'utf8'), /still in plan \(Step 2\)/);
    assert.equal(store.listRuns(task.id).length, i + 1);
  }
  stopAll();
});

test('a Verifier a stall stopped is started again in place, however often, and never counts as an attempt', async () => {
  const { store, runner, card, stopAll } = await board();
  const task = card('sleep verify');
  store.claimById(task.id, { agentId: cardAgent(task.id) });
  store.update(task.id, { status: 'verify' });
  let run = runner.verify(task.id);
  await waitFor(() => readFileSync(run.logPath, 'utf8').includes('"system"'), 'the agent to write');
  let now = Date.now();
  for (let i = 0; i < 3; i++) {
    now += 31 * MIN;
    runner.tick(now);
    now += 31 * MIN;
    assert.deepEqual(runner.tick(now).stalled.map((s) => s.kind), ['STALLED-HARD']);
    await ended(store, run.id);
    assert.equal(store.get(task.id).needsInput, null, 'a stall stop never holds the card');
    assert.deepEqual(runner.drain().verifies, [task.id]);
    run = store.listRuns(task.id)[0];
    await waitFor(() => readFileSync(run.logPath, 'utf8').includes('"system"'), 'the agent to write');
  }
  assert.equal(store.get(task.id).status, 'verify');
  stopAll();
});

test('a process of the agent\'s own explains a quiet log; the episode ends when it does, or when the log moves', async () => {
  const { store, runner, card, busy, stopAll } = await board();
  const task = card('sleep two');
  const run = runner.run(task.id);
  await waitFor(() => readFileSync(run.logPath, 'utf8').includes('"system"'), 'the agent to write');
  const now = Date.now();
  busy.v = true;
  assert.deepEqual(runner.tick(now + 90 * MIN).stalled, [], 'a gate is running: not stalled however quiet');
  busy.v = false;
  assert.equal(runner.tick(now + 91 * MIN).stalled[0].kind, 'STALLED');
  busy.v = true;
  runner.tick(now + 100 * MIN);
  assert.equal(store.getRun(run.id).stall, null, 'a process appeared: the episode is over');
  busy.v = false;
  assert.equal(runner.tick(now + 101 * MIN).stalled[0].kind, 'STALLED', 'a new episode starts its own clocks');
  const later = new Date(now + 110 * MIN);
  utimesSync(run.logPath, later, later);
  runner.tick(now + 111 * MIN);
  assert.equal(store.getRun(run.id).stall, null, 'the log moved');
  stopAll();
});

test('a paused agent and a run with stall detection off are never stalled', async () => {
  const { store, runner, card, call, stopAll } = await board();
  const task = card('sleep three');
  const run = runner.run(task.id);
  await waitFor(() => readFileSync(run.logPath, 'utf8').includes('"system"'), 'the agent to write');
  const now = Date.now();
  await call('POST', `/tasks/${task.id}/pause`, { runId: run.id });
  assert.deepEqual(runner.tick(now + 200 * MIN).stalled, []);
  await call('POST', `/tasks/${task.id}/resume`, { runId: run.id });
  assert.ok(store.getRun(run.id).resumedAt, 'a resume is a sign of life');
  await call('PATCH', '/claim-conditions', { stallMinutes: null });
  assert.deepEqual(runner.tick(now + 200 * MIN).stalled, []);
  assert.equal((await call('PATCH', '/claim-conditions', { stallMinutes: 0 })).status, 400);
  assert.equal((await call('PATCH', '/claim-conditions', { maxAttempts: 1.5 })).status, 400);
  assert.equal((await call('PATCH', '/claim-conditions', { stallHardMinutes: null, maxAttempts: null, prStaleMinutes: 90 })).status, 200);
  stopAll();
  await ended(store, run.id);
});

// ---------- retry, then HOLD ----------

test('a failed card is retried once by Drain, then goes on HOLD once; clearing the HOLD does not hold it again', async () => {
  const { store, runner, card, call } = await board();
  const task = card('fail one');
  assert.deepEqual(runner.drain().started, [task.id]);
  const first = store.listRuns(task.id)[0];
  assert.equal((await ended(store, first.id)).status, 'failed');
  assert.equal(store.get(task.id).status, 'todo');

  assert.deepEqual(runner.drain().started, [task.id], 'attemptCount 1 < 2: retried');
  const second = store.listRuns(task.id)[0];
  assert.notEqual(second.id, first.id);
  assert.match(readFileSync(second.briefPath, 'utf8'), /This is attempt 2: your previous run on this card failed \(agent exited with code 3\)/);
  await ended(store, second.id);
  await waitFor(() => store.get(task.id).needsInput, 'the HOLD');
  const held = store.get(task.id);
  assert.equal(held.attemptCount, 2);
  assert.match(held.needsInput.question, /^Auto-retry gave up after 2 attempt\(s\): the last coder run failed \(agent exited with code 3\)/);
  assert.match(held.description, /^HOLD — NEED INPUT: Auto-retry gave up/);
  assert.deepEqual(runner.drain().started, []);

  // The owner clears the HOLD line: the card is not held again, and Drain leaves it to them.
  await call('PATCH', `/tasks/${task.id}`, { description: 'fixed the cause' });
  assert.equal(store.get(task.id).needsInput, null);
  const drained = runner.drain();
  assert.deepEqual(drained.started, []);
  assert.deepEqual(drained.skipped.map((s) => [s.id, s.reason]), [[task.id, 'LAST-RUN-FAILED']]);
  assert.equal(store.get(task.id).needsInput, null, 'Drain holds nothing: it was decided once, when the run ended');
});

test('with maxAttempts off a failed card waits for the owner, as before', async () => {
  const { store, runner, card, call } = await board();
  await call('PATCH', '/claim-conditions', { maxAttempts: null });
  const task = card('fail two');
  runner.drain();
  await ended(store, store.listRuns(task.id)[0].id);
  const drained = runner.drain();
  assert.deepEqual(drained.started, []);
  assert.equal(drained.skipped[0].reason, 'LAST-RUN-FAILED');
  assert.equal(store.get(task.id).needsInput, null);
});

test('a run the owner stopped is never retried or held', async () => {
  const { store, runner, card } = await board();
  const task = card('sleep four');
  const run = runner.run(task.id);
  await waitFor(() => readFileSync(run.logPath, 'utf8').includes('"system"'), 'the agent to write');
  runner.stop(task.id);
  const stopped = await ended(store, run.id);
  assert.deepEqual([stopped.status, stopped.stopReason], ['stopped', 'owner']);
  const drained = runner.drain();
  assert.deepEqual(drained.started, []);
  assert.equal(drained.skipped[0].reason, 'LAST-RUN-FAILED');
  assert.equal(store.get(task.id).needsInput, null);
});

test('a stop reason saved on the run survives a restart: the run still ends "stopped"', async () => {
  const { store, runner, card, probes, dir } = await board();
  const task = card('sleep five');
  const run = runner.run(task.id);
  await waitFor(() => readFileSync(run.logPath, 'utf8').includes('"system"'), 'the agent to write');
  runner.stop(task.id, { force: true, reason: 'stalled', note: 'stalled: test' });
  await ended(store, run.id);
  // A run the first server stopped but never saw end (the restart): its saved reason makes the next server finish it as a stop.
  const lost = { ...store.getRun(run.id), id: 'lost-run', status: 'running', pid: 2 ** 22 - 3, pidStart: null, stamperPid: null, error: null, endedAt: null };
  store.saveRun(lost);
  const second = createRunner(store, { claudeBin: 'unused', runsDir: join(dir, 'runs2'), probes });
  const done = store.getRun('lost-run');
  assert.deepEqual([done.status, done.error], ['stopped', 'stalled: test']);
  assert.ok(second);
});

test('a Verifier that fails is started again once, then the verify card goes on HOLD', async () => {
  const { store, runner, card } = await board();
  const task = card('fail verify');
  store.claimById(task.id, { agentId: cardAgent(task.id) });
  store.update(task.id, { status: 'verify' });
  const first = runner.verify(task.id);
  assert.equal((await ended(store, first.id)).status, 'failed');
  assert.equal(store.get(task.id).status, 'verify', 'a Verifier\'s card stays where it is');
  assert.deepEqual(runner.drain().verifies, [task.id]);
  const second = store.listRuns(task.id)[0];
  await ended(store, second.id);
  await waitFor(() => store.get(task.id).needsInput, 'the HOLD');
  const held = store.get(task.id);
  assert.equal(held.status, 'todo');
  assert.match(held.needsInput.question, /^Auto-retry gave up after 2 attempt\(s\): the last verifier run failed/);
  assert.deepEqual(runner.drain().verifies, []);
});

test('a Verifier the quota guard stopped is not started again while its family is still over quotaStopPercent', async () => {
  const percent = { v: 96 };
  const { store, runner, card, stopAll } = await board({ usage: { get: () => ({ cards: freshCards(percent.v) }) } });
  const task = card('sleep over quota');
  store.claimById(task.id, { agentId: cardAgent(task.id) });
  store.update(task.id, { status: 'verify' });
  const first = runner.verify(task.id);
  assert.deepEqual(runner.tick().quotaStops.map((q) => q.taskId), [task.id]);
  const stopped = await ended(store, first.id);
  assert.deepEqual([stopped.status, stopped.stopReason], ['stopped', 'quota']);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(runner.drain().verifies, [], 'still at 96%: a new Verifier would only be stopped again');
    runner.tick();
  }
  assert.equal(store.listRuns(task.id).length, 1);
  assert.equal(store.get(task.id).needsInput, null, 'no attempt was used up');
  percent.v = 10;
  assert.deepEqual(runner.drain().verifies, [task.id], 'under the limit again: retried');
  stopAll();
});

test('an in-flight quota stop newer than the reading waits for a fresh one (asked for) before the retry', async () => {
  let cards = freshCards(96);
  const usage = { refreshes: 0, get: () => ({ cards }), refresh() { this.refreshes += 1; } };
  const { store, runner, card, stopAll } = await board({ usage });
  const task = card('sleep stale read');
  store.claimById(task.id, { agentId: cardAgent(task.id) });
  store.update(task.id, { status: 'verify' });
  const first = runner.verify(task.id);
  runner.tick();
  await ended(store, first.id);
  cards = cards.map((c) => ({ ...c, fiveHour: { percent: 10 }, sevenDay: { percent: 10 } })); // low, but read before the stop
  assert.deepEqual(runner.drain().verifies, [], 'the low reading predates the stop');
  assert.ok(usage.refreshes > 0, 'a fresh reading is asked for');
  cards = freshCards(10);
  assert.deepEqual(runner.drain().verifies, [task.id]);
  stopAll();
});

test('quotaGuard never stops a Critical card\'s Verifier or PR Review Agent at or over quotaStopPercent', async () => {
  const percent = { v: 96 };
  const { store, runner, card, stopAll } = await board({ usage: { get: () => ({ cards: freshCards(percent.v) }) } });
  const vTask = card('sleep critical verifier', { priority: 'critical' });
  store.claimById(vTask.id, { agentId: cardAgent(vTask.id) });
  store.update(vTask.id, { status: 'verify' });
  const rTask = card('sleep critical reviewer', { priority: 'critical' });
  store.update(rTask.id, { status: 'pr', pullRequestNumber: 12 });
  const vRun = runner.verify(vTask.id);
  const rRun = runner.review(rTask.id);
  assert.deepEqual(runner.tick().quotaStops, [], 'Critical Verifier and Reviewer are not stopped at 96%');
  assert.deepEqual(runner.drain().quotaStops, []);
  percent.v = 100;
  assert.deepEqual(runner.tick().quotaStops, [], 'Critical Verifier and Reviewer are not stopped at 100%');
  assert.equal(store.getRun(vRun.id).status, 'running');
  assert.equal(store.getRun(rRun.id).status, 'running');
  stopAll();
});

test('a Critical card with a quota-stopped run resumes without waiting for quota to drop below quotaStopPercent', async () => {
  const { store, runner, card, stopAll } = await board({ usage: { get: () => ({ cards: freshCards(96) }) } });
  // Verifier: quota-stopped while normal, waits while normal, resumes immediately once promoted to critical.
  const vTask = card('sleep promoted verifier');
  store.claimById(vTask.id, { agentId: cardAgent(vTask.id) });
  store.update(vTask.id, { status: 'verify' });
  const vFirst = runner.verify(vTask.id);
  assert.deepEqual(runner.tick().quotaStops.map((q) => q.taskId), [vTask.id]);
  await ended(store, vFirst.id);
  assert.deepEqual(runner.drain().verifies, [], 'normal card waits at 96%');
  store.update(vTask.id, { priority: 'critical' });
  assert.deepEqual(runner.drain().verifies, [vTask.id], 'promoted Critical Verifier resumes at 96%');

  // Rework-round Coder: quota-stopped run resumes immediately when Critical at 96%.
  const cTask = reworkCard(store, card, 'sleep critical rework');
  store.update(cTask.id, { priority: 'critical' });
  const cFirst = runner.run(cTask.id);
  runner.stop(cTask.id, { force: true, reason: 'quota', note: 'quota stop: test' });
  await ended(store, cFirst.id);
  assert.deepEqual(runner.drain().reworks, [cTask.id], 'Critical in-flight Coder resumes at 96%');

  // PR Review Agent: quota-stopped run resumes immediately when Critical at 96%.
  const rTask = card('sleep critical review resume', { priority: 'critical' });
  store.update(rTask.id, { status: 'pr', pullRequestNumber: 19 });
  const rFirst = runner.review(rTask.id);
  runner.stop(rTask.id, { force: true, reason: 'quota', note: 'quota stop: test' });
  await ended(store, rFirst.id);
  assert.deepEqual(runner.drain().reviews, [rTask.id], 'Critical PR Review Agent resumes at 96%');

  stopAll();
});

// A card in its rework round 2: claimed, in implement, the round-1 Verifier gave REWORK (its run is saved as the board would).
function reworkCard(store, card, title) {
  const task = card(title);
  store.claimById(task.id, { agentId: cardAgent(task.id) });
  store.update(task.id, { status: 'implement' });
  store.saveRun({ id: `verifier-${task.id}`, taskId: task.id, kind: 'verifier', agentId: cardAgent(task.id), round: 1, status: 'exited', startedAt: '2026-12-01T00:00:00Z',
    endedAt: '2026-12-01T00:10:00Z', verdict: { score: 5, findings: 'FINDING-ONE', result: 'REWORK', at: '2026-12-01T00:10:00Z' } });
  return task;
}

test('a rework-round Coder that fails is retried in the same round and step, then HOLDs; the round counter and Verifier attempts do not reset', async () => {
  const { store, runner, card, call } = await board();
  const task = reworkCard(store, card, 'fail round two');
  assert.deepEqual(runner.drain().reworks, [task.id]);
  const first = store.listRuns(task.id)[0];
  assert.equal(first.round, 2);
  assert.equal((await ended(store, first.id)).status, 'failed');
  const kept = store.get(task.id);
  assert.deepEqual([kept.status, kept.claimedBy, kept.attemptCount], ['implement', cardAgent(task.id), 1], 'a failed rework round stays in flight: no release to todo');

  const drained = runner.drain();
  assert.deepEqual([drained.reworks, drained.started], [[task.id], []], 'retried through the rework path, not claimed again');
  const second = store.listRuns(task.id)[0];
  assert.notEqual(second.id, first.id);
  assert.equal(second.round, 2, 'the retry continues at round 2, not round 1');
  assert.equal(store.get(task.id).attemptCount, 1, 'no claim, so attemptCount stays');
  const brief = readFileSync(second.briefPath, 'utf8');
  assert.match(brief, /## Rework round 2/);
  assert.match(brief, /FINDING-ONE/);
  assert.match(brief, /## Recovery\n\nThis is a respawn in place: your previous run on this card failed \(agent exited with code 3\)/);
  assert.match(brief, /still in implement \(Step 3\)/);
  assert.deepEqual(store.get(task.id).workflowSteps.map((s) => [s.step, s.round]), [[3, 2], [3, 2]], 'only Step 3 records, none of Step 1-2');

  await ended(store, second.id);
  await waitFor(() => store.get(task.id).needsInput, 'the HOLD');
  const held = store.get(task.id);
  assert.equal(held.status, 'todo');
  assert.match(held.needsInput.question, /^Auto-retry gave up after 2 attempt\(s\): the last coder run failed/);
  assert.deepEqual(runner.drain().reworks, []);

  // The owner clears the HOLD: the card is in todo with attemptCount 1, but a rework-round failure is never retried through todo
  // (that would restart it at round 1, Step 1): it waits for the Run button.
  await call('PATCH', `/tasks/${task.id}`, { description: 'fixed the cause' });
  assert.equal(store.get(task.id).needsInput, null);
  const after = runner.drain();
  assert.deepEqual([after.started, after.reworks], [[], []]);
  assert.deepEqual(after.skipped.map((s) => [s.id, s.reason]), [[task.id, 'LAST-RUN-FAILED']]);
});

test('a failed Coder round sent back by the PR Review Agent (ct rework) respawns with the reviewer\'s findings', async () => {
  const { store, runner, card } = await board();
  const task = card('fail reviewer round');
  store.claimById(task.id, { agentId: cardAgent(task.id) });
  store.update(task.id, { status: 'implement', pullRequestNumber: 7 });
  store.saveRun({ id: `reviewer-${task.id}`, taskId: task.id, kind: 'reviewer', agentId: 'reviewer:abc', round: 1, status: 'exited', startedAt: '2026-12-01T00:00:00Z',
    endedAt: '2026-12-01T00:10:00Z', verdict: { findings: 'REVIEWER-FINDING', result: 'REWORK', at: '2026-12-01T00:10:00Z' } });
  assert.deepEqual(runner.drain().reworks, [task.id]);
  const first = store.listRuns(task.id)[0];
  assert.equal((await ended(store, first.id)).status, 'failed');
  assert.deepEqual(runner.drain().reworks, [task.id]);
  const brief = readFileSync(store.listRuns(task.id)[0].briefPath, 'utf8');
  assert.match(brief, /## Rework round 2\n\nThe PR Review Agent \(Step 5\) sent PR #7 back from round 1/);
  assert.match(brief, /REVIEWER-FINDING/);
  assert.match(brief, /## Recovery\n\nThis is a respawn in place/);
  await ended(store, store.listRuns(task.id)[0].id);
});

test('attempts count from the current claim: a run from before a HOLD and re-claim does not use one up', async () => {
  const { store, runner, card } = await board();
  const task = card('fail verify after reclaim');
  // An old round-1 Verifier gave its verdict, then the card was released and claimed again.
  store.saveRun({ id: `verifier-old-${task.id}`, taskId: task.id, kind: 'verifier', agentId: cardAgent(task.id), round: 1, status: 'exited',
    startedAt: '2020-01-01T00:00:00Z', endedAt: '2020-01-01T00:10:00Z', verdict: { score: 5, findings: 'OLD', result: 'REWORK', at: '2020-01-01T00:10:00Z' } });
  store.claimById(task.id, { agentId: cardAgent(task.id) });
  store.update(task.id, { status: 'verify' });
  const first = runner.verify(task.id);
  assert.equal((await ended(store, first.id)).status, 'failed');
  assert.equal(store.get(task.id).needsInput, null, 'the first failure of the new claim is retried, not held');
  assert.deepEqual(runner.drain().verifies, [task.id]);
});

test('a rework-round Coder stopped by the quota guard is retried at round 2; when its retry hands over, the Verifier starts at round 2', async () => {
  const { store, runner, card } = await board();
  const task = reworkCard(store, card, 'sleep round two b');
  runner.drain();
  const first = store.listRuns(task.id)[0];
  await waitFor(() => readFileSync(first.logPath, 'utf8').includes('"system"'), 'the agent to write');
  runner.stop(task.id, { force: true, reason: 'quota', note: 'quota stop: test' });
  await ended(store, first.id);
  assert.deepEqual(runner.drain().reworks, [task.id], 'a quota stop is an attempt (1 < 2), retried in flight');
  const second = store.listRuns(task.id)[0];
  assert.equal(second.round, 2);
  await waitFor(() => readFileSync(second.logPath, 'utf8').includes('"system"'), 'the agent to write');
  // The retried Coder ends the way `ct verify` leaves it: the card is in verify and its process exits cleanly.
  store.advance(task.id, { agentId: cardAgent(task.id) });
  process.kill(-second.pid, 'SIGKILL');
  assert.equal((await ended(store, second.id)).status, 'exited');
  assert.deepEqual(runner.drain().verifies, [task.id]);
  const verifier = store.listRuns(task.id)[0];
  assert.deepEqual([verifier.kind, verifier.round], ['verifier', 2], 'the Verifier counts its attempts in round 2, not round 1');
  runner.stop(task.id, { force: true });
});

test('a rework-round Coder the owner stopped is not retried by Drain; the Run button resumes it at the same round', async () => {
  const { store, runner, card, call } = await board();
  const task = reworkCard(store, card, 'sleep round two');
  runner.drain();
  const run = store.listRuns(task.id)[0];
  await waitFor(() => readFileSync(run.logPath, 'utf8').includes('"system"'), 'the agent to write');
  runner.stop(task.id);
  assert.equal((await ended(store, run.id)).stopReason, 'owner');
  assert.equal(store.get(task.id).status, 'implement');
  assert.deepEqual(runner.drain().reworks, []);
  const res = await call('POST', `/tasks/${task.id}/run`, {});
  assert.equal(res.status, 201);
  assert.equal(res.body.round, 2);
  runner.stop(task.id, { force: true });
});

test('a PR Review Agent that fails is started again once; PR-STALE names the card while nothing is on it', async () => {
  const { store, runner, card } = await board();
  const task = card('fail review', { pullRequestNumber: 9 });
  store.update(task.id, { status: 'pr' });
  assert.deepEqual(runner.drain().reviews, [task.id]);
  await ended(store, store.listRuns(task.id)[0].id);
  assert.deepEqual(runner.tick().alerts.map((a) => [a.kind, a.taskId]), [['PR-STALE', task.id]]);
  assert.match(runner.tick().alerts[0].message, /PR #9: the reviewer failed \(agent exited with code 3\)/);
  assert.deepEqual(runner.drain().reviews, [task.id], 'retried once');
  await ended(store, store.listRuns(task.id)[0].id);
  assert.deepEqual(runner.drain().reviews, [], 'out of attempts: the owner decides');
  assert.equal(store.get(task.id).status, 'pr', 'a pr card is not put on HOLD');
  assert.equal(runner.tick().alerts[0].kind, 'PR-STALE');
});

// ---------- PR-STALE ----------

test('a card in PR / Merge for prStaleMinutes gets a PR-STALE alert until it leaves pr', async () => {
  const { store, runner, card, call } = await board();
  const task = card('pr waiting', { pullRequestNumber: 5 });
  const other = card('pr new', { pullRequestNumber: 6 });
  store.update(task.id, { status: 'pr' });
  const since = Date.parse(store.get(task.id).statusHistory.at(-1).at);
  assert.deepEqual(runner.tick(since + 119 * MIN).alerts, []);
  const stale = runner.tick(since + 121 * MIN).alerts;
  assert.deepEqual(stale.map((a) => [a.kind, a.taskId]), [['PR-STALE', task.id]]);
  assert.match(stale[0].message, /PR #5: in PR \/ Merge 121m \(limit 120m\), no reviewer running/);
  assert.equal(store.get(other.id).status, 'todo');
  await call('PATCH', '/claim-conditions', { prStaleMinutes: null });
  assert.deepEqual(runner.tick(since + 500 * MIN).alerts, [], 'off');
  await call('PATCH', '/claim-conditions', { prStaleMinutes: 120 });
  store.update(task.id, { status: 'done' });
  assert.deepEqual(runner.tick(since + 500 * MIN).alerts, [], 'it left pr');
});

// ---------- main red ----------

test('main red: two agents on one test, or one alone, stop other claims in that repository and open one critical fix card', async () => {
  const { store, runner, card, call } = await board();
  const feature = card('feature work');
  const report = (agentId, test, alone) => call('POST', '/main-red', { agentId, repository: 'org/app', test, ...(alone !== undefined && { alone }) });

  let r = (await report('ct:aaaa', 'api.test › lists')).body;
  assert.deepEqual([r.red, r.opened, r.reports], [false, null, 1]);
  r = (await report('ct:aaaa', 'api.test › lists')).body;
  assert.deepEqual([r.red, r.reports], [false, 1], 'the same agent twice is one report');
  r = (await report('ct:bbbb', 'api.test › lists')).body;
  assert.equal(r.red, true);
  assert.ok(r.opened);
  const fix = store.get(r.opened);
  assert.deepEqual([fix.priority, fix.bypassOverlap, fix.repository, fix.status], ['critical', true, 'org/app', 'todo']);
  assert.match(fix.title, /^Main is red: api\.test › lists/);

  r = (await report('ct:cccc', 'api.test › lists')).body;
  assert.deepEqual([r.red, r.opened, r.fixTaskId], [true, null, fix.id], 'one fix card, whatever the number of reports');
  assert.equal(store.list().filter((t) => t.bypassOverlap).length, 1);

  const ev = (await call('POST', '/claim/dry-run', {})).body;
  assert.equal(ev.candidate.id, fix.id, 'only the fix card is claimed');
  assert.deepEqual(ev.skipped.filter((s) => s.id === feature.id).map((s) => [s.reason, s.fixTaskId]), [['MAIN-RED', fix.id]]);
  assert.equal((await call('GET', '/main-red')).body['org/app'].red, true);
  assert.deepEqual(runner.status().alerts.map((a) => [a.kind, a.repository, a.taskId]), [['MAIN-RED', 'org/app', fix.id]]);

  // The check-up clears it once the fix card is done; the feature card is claimable again.
  store.update(fix.id, { status: 'done' });
  assert.deepEqual(runner.tick().mainRedCleared, ['org/app']);
  assert.deepEqual((await call('GET', '/main-red')).body, {});
  assert.equal((await call('POST', '/claim/dry-run', {})).body.candidate.id, feature.id);

  // One agent reporting a test that fails alone on main is enough; the owner can clear it by hand.
  r = (await report('ct:dddd', 'lint', true)).body;
  assert.equal(r.red, true);
  assert.equal((await call('POST', '/main-red/clear', { repository: 'org/app' })).status, 200);
  assert.equal((await call('POST', '/main-red/clear', { repository: 'org/app' })).status, 404);
});

test('ct main-red reports from an agent: the first noted, the second agent opens the fix card', async () => {
  const { store, call, card } = await board();
  const task = card('reporter');
  const ct = promisify(execFile);
  const url = `http://localhost:${servers.at(-1).address().port}`; // this board's server: the last one board() started
  const run = (agent, ...args) => ct(process.execPath, [process.env.CT_BIN, 'main-red', ...args], { env: { ...process.env, CT_URL: url, CT_TASK_ID: task.id, CT_AGENT_ID: agent }, encoding: 'utf8' });
  assert.match((await run('ct:aaaa1111', 'api.test lists')).stdout, /MAIN-RED org\/app: noted \(1 report\(s\)\)/);
  const red = (await run('ct:bbbb2222', 'api.test', 'lists')).stdout;
  assert.match(red, /MAIN-RED org\/app: red, fix card [0-9a-f]{8} opened/);
  assert.equal(store.list().filter((t) => t.bypassOverlap && t.priority === 'critical').length, 1);
  assert.match((await run('ct:cccc3333', 'x', '--alone').catch((e) => e)).stdout, /already open/);
  await assert.rejects(run('ct:dddd4444'), /main-red needs the failing test/);
});

test('main red is kept in the board, validated, and refused without a Runner', async () => {
  const { store, runner, call, probes, dir } = await board();
  assert.equal((await call('POST', '/main-red', { agentId: 'a', repository: 'nobody/none', test: 'x' })).status, 400);
  assert.equal((await call('POST', '/main-red', { agentId: 'a', repository: 'org/app', test: '  ' })).status, 400);
  assert.equal((await call('POST', '/main-red', { repository: 'org/app', test: 'x' })).status, 400);
  assert.equal((await call('POST', '/main-red', { agentId: 'a', repository: 'org/app', test: 'x', alone: 'yes' })).status, 400);
  await call('POST', '/main-red', { agentId: 'a', repository: 'org/app', test: 'x', alone: true });
  const restarted = createRunner(store, { claudeBin: 'unused', runsDir: join(dir, 'runs3'), probes });
  assert.equal(restarted.mainRed()['org/app'].red, true, 'survives a restart');
  assert.equal(runner.mainRed()['org/app'].red, true);
  const noRunner = createServer(store, stubUsage(), { get: () => ({}) });
  servers.push(noRunner);
  await new Promise((resolve) => noRunner.listen(0, resolve));
  const res = await fetch(`http://localhost:${noRunner.address().port}/api/main-red`);
  assert.equal(res.status, 501);
});

// ---------- pid reuse ----------

test('a pid another process now holds is not the agent: tick finishes the run, and nothing signals that group', async () => {
  const START = 'Mon Dec  1 20:00:00 2026';
  const seen = { [process.pid]: 'Tue Dec  2 09:00:00 2026' };
  const { store, runner, card, probes, dir } = await board({ startOf: (pid) => seen[pid] ?? null });
  const task = card('sleep six');
  store.claimById(task.id, { agentId: cardAgent(task.id) });
  // The test process stands in for "some other process that got the agent's old pid": alive, but it started later.
  const logPath = join(dir, 'stale.jsonl');
  writeFileSync(logPath, '');
  store.saveRun({ id: 'stale-run', taskId: task.id, kind: 'coder', agentId: cardAgent(task.id), pid: process.pid, pidStart: START,
    stamperPid: null, status: 'running', startedAt: new Date().toISOString(), logPath });
  const res = runner.tick();
  assert.equal(res.finished, 1, 'the pid is alive, but not the agent\'s');
  assert.equal(store.getRun('stale-run').status, 'failed');

  // The same pid with the start time the agent had is still the agent.
  seen[process.pid] = START;
  store.saveRun({ ...store.getRun('stale-run'), id: 'live-run', status: 'running', error: null, endedAt: null });
  assert.equal(runner.tick().finished, 0);
  assert.equal(store.getRun('live-run').status, 'running');
  store.saveRun({ ...store.getRun('live-run'), status: 'failed' });

  // stop() does not signal a group a reused pid leads.
  const stranger = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  try {
    seen[stranger.pid] = 'Tue Dec  2 10:00:00 2026';
    store.saveRun({ id: 'reuse-run', taskId: task.id, kind: 'coder', agentId: cardAgent(task.id), pid: stranger.pid, pidStart: START,
      stamperPid: null, status: 'running', startedAt: new Date().toISOString(), logPath });
    runner.stop(task.id, { force: true });
    await new Promise((r) => setTimeout(r, 300));
    assert.doesNotThrow(() => process.kill(stranger.pid, 0), 'the stranger lives');
    // Control: the agent's own start time lets the signal through.
    seen[stranger.pid] = START;
    store.saveRun({ ...store.getRun('reuse-run'), status: 'running' });
    runner.stop(task.id, { force: true });
    await waitFor(() => { try { process.kill(stranger.pid, 0); return false; } catch { return true; } }, 'the real agent to be signalled');
  } finally {
    try { process.kill(-stranger.pid, 'SIGKILL'); } catch { /* gone */ }
  }
  assert.ok(probes);
});

test('HEAVY-LOCK-OLD alert appears in tick() and GET /api/runner when heavy lock is >= 75 min old', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ct-lock-runner-'));
  const lockDir = join(root, 'lock');
  const prev = process.env.CT_HEAVY_LOCK;
  process.env.CT_HEAVY_LOCK = lockDir;
  try {
    const { store, runner, card, call } = await board({ heavyLockAlert: null });
    assert.deepEqual(runner.status().alerts.filter((a) => a.kind === 'HEAVY-LOCK-OLD'), []);
    mkdirSync(lockDir);
    // A fresh lock (< 75 min) does not emit HEAVY-LOCK-OLD and leaves other alerts unaffected.
    writeFileSync(join(lockDir, 'holder.json'), JSON.stringify({
      pid: process.pid, what: 'gate full', where: '/repo/wt',
      at: new Date().toISOString(),
    }));
    const task = card('pr fresh lock', { pullRequestNumber: 9 });
    store.update(task.id, { status: 'pr' });
    assert.deepEqual(runner.tick().alerts, [], 'fresh lock does not alert');
    store.update(task.id, { status: 'done' });

    writeFileSync(join(lockDir, 'holder.json'), JSON.stringify({
      pid: process.pid, what: 'push tp/abc12345', where: '/repo/wt',
      at: new Date(Date.now() - 80 * 60_000).toISOString(),
    }));
    const ticked = runner.tick();
    const lockAlerts = ticked.alerts.filter((a) => a.kind === 'HEAVY-LOCK-OLD');
    assert.equal(lockAlerts.length, 1);
    assert.equal(lockAlerts[0].holder, 'push tp/abc12345');
    assert.ok(lockAlerts[0].ageMinutes >= 80);
    const apiAlerts = (await call('GET', '/runner')).body.alerts.filter((a) => a.kind === 'HEAVY-LOCK-OLD');
    assert.equal(apiAlerts.length, 1);
    assert.equal(existsSync(lockDir), true, 'Check-up never removes the lock');
  } finally {
    if (prev === undefined) delete process.env.CT_HEAVY_LOCK;
    else process.env.CT_HEAVY_LOCK = prev;
    rmSync(root, { recursive: true, force: true });
  }
});

// The Settings hints live in public/app.js, which no other test loads: a quote in one broke the whole page once.
test('the browser scripts parse, with the recovery settings in the Claim conditions form', async () => {
  const pub = join(import.meta.dirname, '..', 'public');
  for (const f of ['app.js', 'board.js', 'control.js']) await promisify(execFile)(process.execPath, ['--check', join(pub, f)]);
  const app = readFileSync(join(pub, 'app.js'), 'utf8');
  for (const key of ['stallMinutes', 'stallHardMinutes', 'maxAttempts', 'prStaleMinutes']) assert.match(app, new RegExp(`\\['${key}', `));
});

test('quotaRefusal reads only the provider\'s error events', () => {
  assert.equal(quotaRefusal('{"type":"error","message":"You’ve hit your usage limit. Try later."}'), 'You’ve hit your usage limit. Try later.');
  assert.equal(quotaRefusal('{"type":"turn.failed","error":{"message":"You’ve hit your usage limit. Upgrade to Pro"}}'), 'You’ve hit your usage limit. Upgrade to Pro');
  assert.equal(quotaRefusal('{"type":"user","is_error":true,"content":"test: usage limit reached"}'), null, 'a tool result is not a refusal');
  assert.equal(quotaRefusal('{"type":"assistant","text":"raise the usage limit setting"}\n{"type":"error","message":"network down"}'), null);
});
