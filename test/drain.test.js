import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from '../server.js';
import { openStore, ValidationError } from '../src/store.js';
import { createRunner, reviewerPlan } from '../src/runner.js';
import { createScheduler, JOB_DEFAULTS } from '../src/scheduler.js';
import { evaluateClaim, CLAIM_DEFAULTS, familyOf, readConditions, updateConditions } from '../src/conditions.js';
import { createAuth } from '../src/auth.js';
import { keepAwake } from '../src/awake.js';
import { ROUTES } from '../src/openapi.js';
import { isQueueHoldOnly } from '../public/board.js';
import { stubUsage, freshCards } from './helpers.js';

// An agent that sleeps until stopped: Drain's tests only need it to be running.
const FAKE = `#!/usr/bin/env node
console.log(JSON.stringify({ type: 'system' }));
setInterval(() => {}, 1000);
`;

const dirs = [];
const servers = [];
after(() => {
  for (const s of servers) s.close();
  try { execFileSync('pkill', ['-f', 'fake-sleeper.mjs']); } catch { /* none left */ }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

// A board of its own with a git repository registered as org/app, a sleeping fake agent and fixed load/disk probes.
// An agent that walks its step: Coder -> ct verify, Verifier -> ct verdict 9 + ct pr, reviewer -> ct merge.
const FLOW = `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const args = process.argv.slice(2);
const brief = readFileSync(args[args.indexOf('-p') + 1].split(' ')[1], 'utf8');
const ct = (...a) => execFileSync(process.execPath, [process.env.CT_BIN, ...a], { encoding: 'utf8' });
if (brief.includes('# PR Review Agent brief')) ct('merge', '0');
else if (brief.includes('# Verifier brief')) { ct('verdict', '9', 'fine'); ct('pr', '12', 'flow'); }
else { ct('advance'); ct('advance'); ct('verify'); }
`;

async function board({ probes = { load: () => 1, freeDiskGb: () => 500, heavyLockAlert: () => null }, usage = stubUsage(), fake = FAKE, env = process.env, storePath = ':memory:' } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'drain-')));
  dirs.push(dir);
  const bin = join(dir, 'fake-sleeper.mjs');
  writeFileSync(bin, fake);
  chmodSync(bin, 0o755);
  const repo = join(dir, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo });
  const store = openStore(storePath);
  store.updateSettings({ repositories: { 'org/app': { path: repo } } });
  process.env.CT_BIN = join(import.meta.dirname, '..', 'bin', 'ct');
  let port;
  const runner = createRunner(store, { claudeBin: bin, codexBin: bin, agyBin: bin, runsDir: join(dir, 'runs'), killGraceMs: 100, usage, probes: { cleanupMerged: () => [], mergeReviewed: async () => {}, prHead: () => 'a'.repeat(40), prDiff: () => '', ...probes }, env, boardUrl: () => `http://localhost:${port}` });
  const scheduler = createScheduler(store, { checkup: () => runner.tick(), drain: () => runner.drain() }, { autoStart: false });
  const server = createServer(store, usage, { get: () => ({}) }, runner, scheduler);
  servers.push(server);
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  const base = `http://localhost:${server.address().port}/api`;
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: res.status === 204 ? null : await res.json() };
  };
  const stopAll = () => store.listRuns().filter((r) => r.status === 'running').forEach((r) => runner.stop(r.taskId, { force: true }));
  return { store, runner, scheduler, call, stopAll, base, bin };
}

// ---------- claim conditions ----------

const todo = (id, extra = {}) => ({ id, title: id, status: 'todo', priority: 'normal', repository: 'org/app', createdAt: `2026-11-24T00:00:0${id.length}Z`, ...extra });
const evalWith = (tasks, over = {}) => evaluateClaim({
  tasks, repositories: { 'org/app': {} }, conditions: { ...CLAIM_DEFAULTS, ...over.conditions }, activeRuns: over.activeRuns ?? [],
  usage: over.usage ?? { cards: freshCards() }, load: over.load ?? 1, freeDiskGb: over.freeDiskGb ?? 500, supported: over.supported ?? ['claude'],
  limits: over.limits, queueLimit: over.queueLimit, authKeyMissing: over.authKeyMissing, now: over.now, drain: over.drain, overrideHold: over.overrideHold, lastRunOf: over.lastRunOf,
});

test('familyOf maps a model to its usage family; an empty model is Claude', () => {
  assert.equal(familyOf(''), 'claude');
  assert.equal(familyOf('claude-sonnet-5-5'), 'claude');
  assert.equal(familyOf('gpt-6.1-sol'), 'codex');
  assert.equal(familyOf('gemini-3.8-flash'), 'agy-gemini');
});

test('the candidate follows the order: priority first by default, oldest first when asked', () => {
  const tasks = [todo('a'), todo('bb', { priority: 'critical' })];
  assert.equal(evalWith(tasks).candidate.id, 'bb');
  assert.equal(evalWith(tasks, { conditions: { order: 'oldest' } }).candidate.id, 'a');
});

test('minimum claim priority filters Todo cards independently of claim order', () => {
  const tasks = ['low', 'normal', 'high', 'critical'].map((priority, i) =>
    todo(priority, { priority, createdAt: `2026-11-24T00:00:0${i}Z` }));
  const options = { conditions: { order: 'oldest', minPriority: 'high' } };
  const result = evalWith(tasks, options);
  assert.equal(result.candidate.id, 'high');
  assert.deepEqual(result.skipped, ['low', 'normal'].map((priority) => ({
    id: priority, title: priority, reason: 'BELOW-MIN-PRIORITY', value: priority, limit: 'high',
  })));
  assert.equal(evalWith(tasks.filter((t) => t.priority !== 'high'), options).candidate.id, 'critical');
  for (const task of tasks) {
    assert.equal(evalWith([task], { conditions: { minPriority: null } }).candidate.id, task.id);
  }
});

test('every skip and blocker says why', () => {
  const tasks = [
    todo('hold', { description: 'HOLD waiting for the owner' }),
    todo('asked', { needsInput: { question: 'q' } }),
    todo('norepo', { repository: 'org/none' }),
    todo('codex', { codingModel: 'gpt-6.1-sol' }),
    todo('ok'),
  ];
  const ev = evalWith(tasks);
  assert.deepEqual(ev.skipped.map((s) => [s.id, s.reason]).sort(), [['asked', 'HOLD'], ['codex', 'UNSUPPORTED-MODEL'], ['hold', 'HOLD'], ['norepo', 'NO-REPO-PROFILE']]);
  assert.equal(ev.candidate.id, 'ok');
  assert.equal(evalWith(tasks, { conditions: { repositories: ['org/other'] } }).skipped.find((s) => s.id === 'ok').reason, 'REPO-NOT-ALLOWED');

  const quota = evalWith([todo('ok')], { usage: { cards: [{ id: 'claude', fiveHour: { percent: 96 }, sevenDay: null, readAt: new Date().toISOString() }] } });
  assert.deepEqual([quota.candidate, quota.skipped[0].reason, quota.skipped[0].value], [null, 'QUOTA', 96]);
  const apiKey = evalWith([todo('ok')], { usage: { cards: [{ id: 'claude', authMode: 'api-key', fiveHour: { percent: 99 } }] } });
  assert.equal(apiKey.candidate.id, 'ok'); // an API-key family has no quota window to respect
  const capped = evalWith([todo('ok')], { conditions: { familyCaps: { claude: 1 } }, activeRuns: [{ family: 'claude' }] });
  assert.equal(capped.skipped[0].reason, 'FAMILY-CAP');

  const blocked = evalWith([todo('ok')], { activeRuns: [{}, {}], load: 30, freeDiskGb: 2 });
  assert.equal(blocked.candidate, null);
  assert.deepEqual(blocked.blockers.map((b) => b.reason), ['MAX-PARALLEL', 'LOAD-HIGH', 'DISK-LOW']);
  assert.deepEqual(evalWith([todo('ok')], { conditions: { maxLoad: null, minFreeDiskGb: null }, load: 99, freeDiskGb: 0 }).blockers, []);
});

test('claim conditions are stored per key and refuse bad values with nothing stored', () => {
  const store = openStore(':memory:');
  assert.deepEqual(readConditions(store), CLAIM_DEFAULTS);
  const got = updateConditions(store, { maxParallel: 4, familyCaps: { claude: 3 } });
  assert.equal(got.maxParallel, 4);
  assert.deepEqual(got.familyCaps, { codex: 2, claude: 3 });
  assert.deepEqual(updateConditions(store, { familyCaps: { codex: null } }).familyCaps, { claude: 3 });
  for (const bad of [{ nope: 1 }, { order: 'random' }, { maxParallel: 0 }, { quotaMaxPercent: 101 }, { familyCaps: { other: 1 } }, { repositories: 'org/app' },
    { testWorkers: 0 }, { mathThreads: 1.5 }, { agentNice: 20 }, { agentNice: -1 }]) {
    assert.throws(() => updateConditions(store, bad), ValidationError, JSON.stringify(bad));
  }
  assert.equal(readConditions(store).maxParallel, 4);
});

test('resource limits default to 6 vitest workers, 4 math threads and nice 10, and each can be switched off', () => {
  const store = openStore(':memory:');
  const { testWorkers, mathThreads, agentNice } = readConditions(store);
  assert.deepEqual({ testWorkers, mathThreads, agentNice }, { testWorkers: 6, mathThreads: 4, agentNice: 10 });
  const got = updateConditions(store, { testWorkers: null, mathThreads: 2, agentNice: 0 });
  assert.deepEqual([got.testWorkers, got.mathThreads, got.agentNice], [null, 2, 0]);
});

// ---------- scheduler ----------

test('scheduler: defaults, update re-arms, stop/start, run now, and the settings survive a restart', () => {
  const store = openStore(':memory:');
  let checkups = 0;
  const s = createScheduler(store, { checkup: () => ({ n: ++checkups }), drain: () => { throw new Error('boom'); } });
  try {
    const st = s.status();
    assert.equal(st.jobs.checkup.intervalSec, 600); // 10 minutes, as in the design
    assert.equal(st.jobs.checkup.enabled, true);
    assert.ok(st.jobs.checkup.nextRunAt);
    assert.equal(st.jobs.drain.enabled, false); // Drain starts agents: off until the owner switches it on
    assert.equal(st.jobs.drain.nextRunAt, null);

    const updated = s.update({ checkup: { intervalSec: 30 } });
    assert.equal(updated.jobs.checkup.intervalSec, 30);
    assert.ok(Date.parse(updated.jobs.checkup.nextRunAt) - Date.now() <= 30_000);

    assert.equal(s.stop('checkup').jobs.checkup.nextRunAt, null);
    assert.ok(s.start('checkup').jobs.checkup.nextRunAt);

    const ran = s.runNow('checkup').jobs.checkup;
    assert.deepEqual([ran.runs, ran.lastResult, ran.lastError], [1, { n: 1 }, null]);
    assert.ok(ran.lastRunAt);
    assert.equal(s.runNow('drain').jobs.drain.lastError, 'boom'); // a failing job is recorded, not thrown

    for (const bad of [{ cron: {} }, { checkup: { intervalSec: 5 } }, { checkup: { enabled: 'yes' } }, { checkup: { every: 1 } }]) {
      assert.throws(() => s.update(bad), ValidationError, JSON.stringify(bad));
    }
    s.update({ drain: { enabled: true, intervalSec: 120 } });
  } finally {
    s.close();
  }
  const again = createScheduler(store, { checkup() {}, drain() {} }, { autoStart: false });
  assert.deepEqual([again.status().jobs.drain.enabled, again.status().jobs.drain.intervalSec, again.status().jobs.checkup.intervalSec], [true, 120, 30]);
  assert.deepEqual(Object.keys(JOB_DEFAULTS), ['checkup', 'drain']);
});

test('scheduler: onDrain hears the Drain switch at start and on each change to drain, not on other jobs', () => {
  const store = openStore(':memory:');
  const heard = [];
  const s = createScheduler(store, { checkup() {}, drain() {} }, { autoStart: false, onDrain: (on) => heard.push(on) });
  s.update({ checkup: { intervalSec: 30 } });
  s.start('drain');
  s.update({ drain: { intervalSec: 90 } });
  s.stop('drain');
  assert.deepEqual(heard, [false, true, true, false]);
  s.start('drain');
  createScheduler(store, { checkup() {}, drain() {} }, { autoStart: false, onDrain: (on) => heard.push(on) });
  assert.deepEqual(heard.slice(-2), [true, true]); // a restart with Drain on keeps the Mac awake again
});

test('scheduler: drain.keepAwake (on by default) switched off lets the Mac sleep while Drain stays on', () => {
  const store = openStore(':memory:');
  const heard = [];
  const s = createScheduler(store, { checkup() {}, drain() {} }, { autoStart: false, onDrain: (on) => heard.push(on) });
  assert.equal(s.status().jobs.drain.keepAwake, true);
  s.start('drain');
  s.update({ drain: { keepAwake: false } });
  assert.deepEqual([s.status().jobs.drain.enabled, s.status().jobs.drain.keepAwake], [true, false]);
  s.update({ drain: { keepAwake: true } });
  assert.deepEqual(heard, [false, true, false, true]);
  assert.throws(() => s.update({ drain: { keepAwake: 'yes' } }), ValidationError);
  assert.throws(() => s.update({ checkup: { keepAwake: true } }), ValidationError); // only Drain has it
});

test('keepAwake: runs exactly the sudoers-allowed pmset command and only warns when sudo refuses', () => {
  const calls = [];
  keepAwake(true, (cmd, args, cb) => { calls.push([cmd, ...args]); cb(null); });
  keepAwake(false, (cmd, args, cb) => { calls.push([cmd, ...args]); cb(new Error('a password is required')); });
  assert.deepEqual(calls, [
    ['sudo', '-n', '/usr/bin/pmset', '-a', 'disablesleep', '1'],
    ['sudo', '-n', '/usr/bin/pmset', '-a', 'disablesleep', '0'],
  ]);
});

test('scheduler API: GET, PATCH, start, stop and run; unknown jobs are 404 and bad values 400', async () => {
  const { call } = await board();
  assert.equal((await call('GET', '/scheduler')).body.jobs.checkup.intervalSec, 600);
  assert.equal((await call('PATCH', '/scheduler', { checkup: { intervalSec: 60 } })).body.jobs.checkup.intervalSec, 60);
  assert.equal((await call('PATCH', '/scheduler', { checkup: { intervalSec: 1 } })).status, 400);
  assert.equal((await call('POST', '/scheduler/drain/start', {})).body.jobs.drain.enabled, true);
  assert.equal((await call('POST', '/scheduler/drain/stop', {})).body.jobs.drain.enabled, false);
  assert.equal((await call('POST', '/scheduler/checkup/run', {})).body.jobs.checkup.runs, 1);
  assert.equal((await call('POST', '/scheduler/cron/run', {})).status, 404);
});

// ---------- drain ----------

test('claim conditions API validates minimum priority and applies it to dry-run', async () => {
  const { call } = await board();
  const low = (await call('POST', '/tasks', { title: 'low', repository: 'org/app', priority: 'low' })).body;
  assert.equal((await call('GET', '/claim-conditions')).body.minPriority, null);
  assert.equal((await call('PATCH', '/claim-conditions', { minPriority: 'high' })).body.minPriority, 'high');
  assert.equal((await call('PATCH', '/claim-conditions', { minPriority: 'urgent' })).status, 400);
  const dry = (await call('POST', '/claim/dry-run', {})).body;
  assert.equal(dry.candidate, null);
  assert.deepEqual(dry.skipped, [{ id: low.id, title: 'low', reason: 'BELOW-MIN-PRIORITY', value: 'low', limit: 'high' }]);
  assert.equal((await call('PATCH', '/claim-conditions', { minPriority: 'low' })).body.minPriority, 'low');
  assert.equal((await call('PATCH', '/claim-conditions', { minPriority: null })).body.minPriority, null);
  assert.equal((await call('POST', '/claim/dry-run', {})).body.candidate?.id, low.id);
});

test('drain starts todo cards up to maxParallel and says what blocks the rest; dry-run changes nothing', async () => {
  const { call, runner, stopAll } = await board();
  await call('PATCH', '/claim-conditions', { maxParallel: 2 });
  const ids = [];
  for (const title of ['one', 'two', 'three']) ids.push((await call('POST', '/tasks', { title, repository: 'org/app' })).body.id);
  await call('POST', '/tasks', { title: 'held', repository: 'org/app', description: 'HOLD: ask me first' });

  const dry = (await call('POST', '/claim/dry-run', {})).body;
  assert.equal(dry.candidate.id, ids[0]);
  assert.deepEqual(dry.skipped.map((s) => s.reason), ['HOLD']);
  assert.equal((await call('GET', `/tasks/${ids[0]}`)).body.status, 'todo'); // dry-run claimed nothing

  const result = runner.drain();
  assert.deepEqual(result.started, ids.slice(0, 2));
  assert.deepEqual(result.blockers.map((b) => b.reason), ['MAX-PARALLEL']);
  assert.equal((await call('GET', `/tasks/${ids[2]}`)).body.status, 'todo');
  assert.equal((await call('GET', '/runner')).body.running, 2);
  stopAll();
});

test('manual retry respects parallel, load, disk, quota and hold checks', async t => {
  const { store, call, runner, stopAll } = await board();
  t.after(stopAll);
  const make = () => store.create({ title: 'Sample', repository: 'org/app' });
  const { id } = make();
  store.saveRun({ id: 'old', taskId: id, kind: 'coder', status: 'stopped', startedAt: new Date().toISOString() });
  const retry = () => call('POST', `/tasks/${id}/run`, {});
  for (const [limits, reason] of [[{ maxLoad: 0.1 }, 'LOAD-HIGH'], [{ maxLoad: null, minFreeDiskGb: 999 }, 'DISK-LOW'],
    [{ minFreeDiskGb: null, familyCaps: { claude: 0 } }, 'FAMILY-CAP']]) {
    await call('PATCH', '/claim-conditions', limits);
    assert.match((await retry()).body.error, new RegExp(reason));
  }
  await call('PATCH', '/claim-conditions', { maxParallel: 1, familyCaps: { claude: null } });
  store.update(id, { description: 'HOLD: waiting' });
  assert.match((await retry()).body.error, /HOLD/);
  store.update(id, { description: '' });
  runner.run(make().id);
  assert.match((await retry()).body.error, /MAX-PARALLEL/);
  assert.equal(store.listActiveRuns().length, 1);
});

test('review binds the displayed repository, PR and open head to the reviewer', async t => {
  let head = 'a'.repeat(40);
  const { store, call, stopAll } = await board({ probes: { cleanupMerged: () => [], mergeReviewed: async () => {}, prHead: () => head } });
  t.after(stopAll);
  const { id } = store.create({ title: 'Sample', status: 'pr', repository: 'org/app', pullRequestNumber: 10 });
  const path = `/tasks/${id}/review`;
  const target = (await call('GET', path + '-target')).body;
  assert.equal(target.head, head);
  for (const body of [{}, { ...target, repository: 'other/app' }, { ...target, pullRequestNumber: 11 }]) {
    assert.equal((await call('POST', path, body)).status, 409);
  }
  head = 'b'.repeat(40);
  assert.equal((await call('POST', path, target)).status, 409);
  head = null;
  assert.equal((await call('POST', path, target)).status, 409);
  assert.equal(store.listRuns(id).length, 0);
  head = target.head;
  const result = await call('POST', path, target);
  assert.equal(result.status, 201);
  const brief = readFileSync(result.body.briefPath, 'utf8');
  assert.match(brief, new RegExp(head));
  assert.match(brief, /ct merge /);
  for (const patch of [{ repository: 'other/app' }, { pullRequestNumber: 11 }, { status: 'todo' }]) {
    assert.equal((await call('PATCH', `/tasks/${id}`, patch)).status, 409);
  }
});

test('a stale stop cannot target another run and stop with delete waits for exit', async t => {
  const { store, runner, call, stopAll } = await board();
  t.after(stopAll);
  const { id } = store.create({ title: 'Sample', repository: 'org/app' });
  const run = runner.run(id);
  for (const action of ['pause', 'resume']) {
    assert.equal((await call('POST', `/tasks/${id}/${action}`, { runId: 'previous' })).status, 409);
  }
  const stop = body => call('POST', `/tasks/${id}/stop`, body);
  assert.equal((await stop({ runId: 'previous' })).status, 409);
  assert.equal((await stop({ deleteAfterStop: true })).status, 400);
  const expected = { updatedAt: store.get(id).updatedAt };
  store.update(id, { title: 'Edited' });
  assert.equal((await stop({ runId: run.id, deleteAfterStop: true, expected })).status, 409);
  assert.equal(store.getRun(run.id).stopReason, undefined);
  assert.equal((await stop({ runId: run.id, deleteAfterStop: true })).status, 204);
  assert.equal(store.getRun(run.id).status, 'stopped');
  assert.equal(store.get(id), null);
});

test('manual completion and deletion reject running and paused agents', async () => {
  const { store, call } = await board();
  const { id } = store.create({ title: 'Sample', status: 'pr' });
  const path = `/tasks/${id}`;
  const run = { id: 'sample-run', taskId: id, agentId: 'review', kind: 'reviewer', startedAt: new Date().toISOString() };
  assert.equal((await call('PATCH', path, { status: 'done', agentId: run.agentId })).status, 409);
  for (const status of ['running', 'paused']) {
    store.saveRun({ ...run, status });
    assert.equal((await call('PATCH', path, { status: 'done' })).status, 409);
    assert.equal((await call('PATCH', path, { status: 'done', agentId: 'other' })).status, 409);
    assert.equal((await call('DELETE', path)).status, 409);
    assert.equal(store.get(id).status, 'pr');
  }
  store.saveRun({ ...run, status: 'running' });
  assert.equal((await call('PATCH', path, { status: 'done', agentId: run.agentId })).status, 409);
  assert.equal(store.get(id).status, 'pr');
  assert.equal((await call('DELETE', path)).status, 409);
  store.saveRun({ ...run, status: 'exited' });
  assert.equal((await call('DELETE', path)).status, 204);
});

test('drain never retries a card whose last run failed or was stopped; the Run button still can', async () => {
  const { call, runner, store, stopAll } = await board();
  const { id } = (await call('POST', '/tasks', { title: 'flaky', repository: 'org/app' })).body;
  assert.deepEqual(runner.drain().started, [id]);
  await call('POST', `/tasks/${id}/stop`, { force: true });
  for (let i = 0; i < 100 && store.listRuns(id)[0].status !== 'stopped'; i++) await new Promise((r) => setTimeout(r, 30));
  assert.equal((await call('GET', `/tasks/${id}`)).body.status, 'todo');
  const again = runner.drain();
  assert.deepEqual(again.started, []);
  assert.deepEqual(again.skipped.map((s) => [s.id, s.reason, s.status]), [[id, 'LAST-RUN-FAILED', 'stopped']]);
  assert.equal((await call('POST', `/tasks/${id}/run`, {})).status, 201); // the owner's retry
  stopAll();
});

test('a card whose agent is still alive is never started twice, even when its lease lapsed back to todo', async () => {
  const { call, runner, store, stopAll } = await board();
  const { id } = (await call('POST', '/tasks', { title: 'lapsed', repository: 'org/app' })).body;
  const run = (await call('POST', `/tasks/${id}/run`, {})).body;
  store.release(id, run.agentId); // what a lapsed lease does while the check-up is off
  assert.equal((await call('GET', `/tasks/${id}`)).body.status, 'todo');
  assert.equal((await call('POST', `/tasks/${id}/run`, {})).status, 409);
  const ev = runner.evaluate();
  assert.equal(ev.candidate, null);
  assert.equal(ev.skipped[0].reason, 'AGENT-ACTIVE');
  assert.equal(store.listRuns(id).length, 1);
  stopAll();
});

test('drain walks a card through every step by itself: Coder, Verifier, PR Review Agent', async () => {
  const { call, runner, store } = await board({ fake: FLOW });
  const { id } = (await call('POST', '/tasks', { title: 'end to end', repository: 'org/app' })).body;
  const settle = async (what) => {
    for (let i = 0; i < 200 && store.listRuns(id).some((r) => r.status === 'running'); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(!store.listRuns(id).some((r) => r.status === 'running'), `${what} still running`);
  };
  assert.deepEqual(runner.drain().started, [id]);
  await settle('coder');
  assert.equal(store.get(id).status, 'verify');
  assert.deepEqual(runner.drain().verifies, [id]);
  await settle('verifier');
  assert.equal(store.get(id).status, 'pr');
  assert.deepEqual(runner.drain().reviews, [id]);
  await settle('reviewer');
  const t = store.get(id);
  assert.equal(t.status, 'done');
  assert.deepEqual(t.workflowSteps.map((s) => s.step), [1, 2, 3, 4, 5]);
  assert.ok(t.workflowSteps.every((s) => s.endedAt));
  assert.deepEqual(store.listRuns(id).map((r) => `${r.kind}:${r.status}`).reverse(), ['coder:exited', 'verifier:exited', 'reviewer:exited']);
  const idle = runner.drain();
  assert.deepEqual([idle.started, idle.verifies, idle.reworks, idle.reviews], [[], [], [], []]);
});

test('drain claims no more than the board\'s coding limit and says CODING-FULL', async () => {
  const { call, runner, stopAll } = await board();
  await call('PATCH', '/settings', { limits: { coding: 1 } });
  await call('PATCH', '/claim-conditions', { maxParallel: 5 });
  await call('POST', '/tasks', { title: 'one', repository: 'org/app' });
  await call('POST', '/tasks', { title: 'two', repository: 'org/app' });
  const result = runner.drain();
  assert.equal(result.started.length, 1);
  assert.deepEqual(result.blockers.map((b) => [b.reason, b.value, b.limit]), [['CODING-FULL', 1, 1]]);
  stopAll();
});

test('drain is blocked by machine load and low disk', async () => {
  const { call, runner } = await board({ probes: { load: () => 50, freeDiskGb: () => 1 } });
  await call('POST', '/tasks', { title: 'one', repository: 'org/app' });
  const result = runner.drain();
  assert.deepEqual(result.started, []);
  assert.deepEqual(result.blockers.map((b) => b.reason), ['LOAD-HIGH', 'DISK-LOW']);
});

// ---------- runner parity B: quota fail-closed, drain band, Critical, no-new-claims, coding limit, QUEUE-HOLD, api-key env ----------

const reasonsOf = (ev) => ev.skipped.map((s) => s.reason);
const reading = (percent, ageMin = 0, extra = {}) => ({ id: 'claude', fiveHour: { percent }, sevenDay: { percent: 0 }, readAt: new Date(Date.now() - ageMin * 60_000).toISOString(), ...extra });

test('quota fails closed: a family with no reading or a stale one is QUOTA-UNKNOWN / QUOTA-STALE, never 0%', () => {
  const unread = [{ id: 'claude', fiveHour: null, sevenDay: null, readAt: null }];
  assert.deepEqual(reasonsOf(evalWith([todo('ok')], { usage: { cards: unread } })), ['QUOTA-UNKNOWN']);
  assert.deepEqual(reasonsOf(evalWith([todo('ok')], { usage: { cards: [] } })), ['QUOTA-UNKNOWN'], 'a family with its Token Checkup off is not listed');
  assert.deepEqual(reasonsOf(evalWith([todo('ok')], { usage: { cards: [{ id: 'claude', fiveHour: { percent: 1 }, sevenDay: null }] } })), ['QUOTA-UNKNOWN'], 'a figure with no readAt');
  const old = evalWith([todo('ok')], { usage: { cards: [reading(5, 31)] } });
  assert.deepEqual([old.candidate, old.skipped[0].reason, old.skipped[0].family], [null, 'QUOTA-STALE', 'claude']);
  assert.ok(old.skipped[0].readAt);
  assert.equal(evalWith([todo('ok')], { usage: { cards: [reading(5, 29)] } }).candidate.id, 'ok');
  // An API-key family has no quota to read; with both quota gates off nothing needs reading.
  assert.equal(evalWith([todo('ok')], { usage: { cards: [{ id: 'claude', authMode: 'api-key', fiveHour: null, sevenDay: null }] } }).candidate.id, 'ok');
  assert.equal(evalWith([todo('ok')], { usage: { cards: [] }, conditions: { quotaMaxPercent: null, quotaDrainPercent: null } }).candidate.id, 'ok');
  // Only one of the two windows (a plan with one window) is still a reading.
  assert.equal(evalWith([todo('ok')], { usage: { cards: [{ id: 'claude', fiveHour: null, sevenDay: { percent: 3 }, readAt: new Date().toISOString() }] } }).candidate.id, 'ok');
});

test('the drain band and 95% skip: Critical passes every quota gate while normal cards are skipped and non-quota gates still apply', () => {
  const at = (p, o = {}) => evalWith([todo('ok')], { usage: { cards: [reading(p)] }, ...o });
  assert.equal(at(80).candidate.id, 'ok', 'the band is "over 80"');
  const drained = at(81);
  assert.deepEqual([drained.candidate, drained.skipped[0].reason, drained.skipped[0].value, drained.skipped[0].limit], [null, 'QUOTA-DRAIN', 81, 80]);
  assert.equal(at(81, { conditions: { quotaDrainPercent: 90 } }).candidate.id, 'ok');
  assert.equal(at(99, { conditions: { quotaDrainPercent: null, quotaMaxPercent: null } }).candidate.id, 'ok');
  assert.equal(at(95).skipped[0].reason, 'QUOTA', 'at 95% a normal card is skipped with QUOTA');

  const critical = (extra) => [todo('c', { priority: 'critical' }), todo('n', { createdAt: '2026-11-24T00:00:00Z' }), ...(extra ?? [])];
  const band = evalWith(critical(), { usage: { cards: [reading(88)] } });
  assert.equal(band.candidate.id, 'c', 'a drained family still takes the Critical card');
  assert.deepEqual(band.skipped.map((s) => [s.id, s.reason]), [['n', 'QUOTA-DRAIN']]);
  assert.equal(evalWith(critical(), { usage: { cards: [] } }).candidate.id, 'c', 'Critical passes an unread quota');
  for (const pct of [95, 96, 100]) {
    const over = evalWith(critical(), { usage: { cards: [reading(pct)] } });
    assert.equal(over.candidate.id, 'c', `Critical passes QUOTA at ${pct}%`);
    assert.deepEqual(over.skipped.map((s) => [s.id, s.reason, s.value, s.limit]), [['n', 'QUOTA', pct, 95]], `normal is still skipped at ${pct}%`);
  }
  assert.equal(evalWith([todo('c', { priority: 'critical' })], { usage: { cards: [reading(96, 40)] } }).candidate.id, 'c', 'Critical passes a stale >=95% reading too');
  // Non-quota gates still apply to Critical cards.
  const capped = evalWith([todo('c', { priority: 'critical' })], { usage: { cards: [reading(96)] }, conditions: { familyCaps: { claude: 1 } }, activeRuns: [{ kind: 'verifier', family: 'claude' }] });
  assert.deepEqual([capped.candidate, capped.skipped[0].reason], [null, 'FAMILY-CAP']);
  const noEnv = evalWith([todo('c', { priority: 'critical' })], { usage: { cards: [reading(96)] }, authKeyMissing: (f) => (f === 'claude' ? 'ANTHROPIC_API_KEY' : null) });
  assert.deepEqual([noEnv.candidate, noEnv.skipped[0].reason], [null, 'AUTHMODE-NOENV']);
  // Another family's card goes on while this one drains.
  const mixed = evalWith([todo('cl'), todo('cx', { codingModel: 'gpt-6.1-sol' })], { usage: { cards: [reading(90), reading(10, 0, { id: 'codex' })] }, supported: ['claude', 'codex'] });
  assert.deepEqual([mixed.candidate.id, reasonsOf(mixed)], ['cx', ['QUOTA-DRAIN']]);
});

test('no-new-claims mode and the claim budget block Drain only; the Start button is the owner\'s own choice', () => {
  const off = evalWith([todo('ok')], { conditions: { claimNew: false } });
  assert.deepEqual([off.candidate, off.blockers.map((b) => b.reason)], [null, ['NO-NEW-CLAIMS']]);
  assert.equal(evalWith([todo('ok')], { conditions: { claimNew: false }, drain: false }).candidate.id, 'ok');
  assert.deepEqual(evalWith([todo('ok')], { conditions: { claimBudget: 0 } }).blockers.map((b) => b.reason), ['CLAIM-BUDGET']);
  assert.equal(evalWith([todo('ok')], { conditions: { claimBudget: 1 } }).candidate.id, 'ok');
  assert.equal(evalWith([todo('ok')], { conditions: { claimBudget: 0 }, drain: false }).candidate.id, 'ok');
});

test('coding limit: CODING-FULL counts the board\'s coding slot; reviewers do not count toward maxParallel; QUEUE-HOLD past 3 queued', () => {
  const inState = (id, status, extra = {}) => ({ id, title: id, status, priority: 'normal', repository: 'org/app', createdAt: '2026-11-23T00:00:00Z', ...extra });
  const full = evalWith([todo('ok'), inState('a', 'explore'), inState('b', 'implement'), inState('q', 'plan', { queuedAt: 'x' }), inState('v', 'verify')], { limits: { coding: 2 } });
  assert.deepEqual([full.candidate, full.blockers], [null, [{ reason: 'CODING-FULL', value: 2, limit: 2 }]], 'a queued card and a verify card hold no coding slot');
  assert.equal(evalWith([todo('ok'), inState('a', 'explore')], { limits: { coding: 2 } }).candidate.id, 'ok');
  assert.equal(evalWith([todo('ok'), inState('a', 'explore')], { limits: { coding: null } }).candidate.id, 'ok');

  const reviewers = [{ kind: 'reviewer', family: 'claude' }, { kind: 'verifier', family: 'claude' }];
  assert.equal(evalWith([todo('ok')], { activeRuns: reviewers }).candidate.id, 'ok', 'a reviewer and a Verifier do not use a coding slot');
  assert.deepEqual(evalWith([todo('ok')], { activeRuns: [{ kind: 'coder', family: 'claude' }, {}] }).blockers.map((b) => [b.reason, b.value]), [['MAX-PARALLEL', 2]]);

  const queued = (n, status) => Array.from({ length: n }, (_, i) => inState(`${status}${i}`, status, { queuedAt: 'x' }));
  assert.equal(evalWith([todo('ok'), ...queued(3, 'verify')]).candidate.id, 'ok', 'three queued is the limit, not over it');
  const hold = evalWith([todo('ok'), todo('crit', { priority: 'critical' }), ...queued(4, 'pr')]);
  assert.deepEqual([hold.candidate, hold.blockers], [null, [{ reason: 'QUEUE-HOLD', state: 'pr', value: 4, limit: 3 }]], 'Critical is held too');
  assert.equal(evalWith([todo('ok'), ...queued(9, 'pr')], { conditions: { queueHold: null } }).candidate.id, 'ok');
});

test('QUEUE-FULL: the board queue limit (Settings) blocks a claim once that many cards are queued in all states, as store.book() would', () => {
  const inState = (id, status, extra = {}) => ({ id, title: id, status, priority: 'normal', repository: 'org/app', createdAt: '2026-11-23T00:00:00Z', ...extra });
  const tasks = [todo('ok'), inState('p1', 'pr', { queuedAt: 'x' }), inState('v1', 'verify', { queuedAt: 'x' }), inState('gone', 'pr', { queuedAt: 'x', deletedAt: 'y' })];
  const full = evalWith(tasks, { queueLimit: 2 });
  assert.deepEqual([full.candidate, full.blockers], [null, [{ reason: 'QUEUE-FULL', value: 2, limit: 2 }]], 'a deleted card does not count');
  assert.equal(evalWith(tasks, { queueLimit: 3 }).candidate.id, 'ok');
  assert.equal(evalWith(tasks, { queueLimit: null }).candidate.id, 'ok');
  assert.deepEqual(evalWith(tasks, { queueLimit: 2, drain: false, overrideHold: true }).blockers.map((b) => b.reason), ['QUEUE-FULL'], 'the store refuses past it, so no override skips it');
});

test('overrideHold skips QUEUE-HOLD only on an owner Start (drain: false); Drain and other blockers still hold', () => {
  const inState = (id, status, extra = {}) => ({ id, title: id, status, priority: 'normal', repository: 'org/app', createdAt: '2026-11-23T00:00:00Z', ...extra });
  const queued = (n, status) => Array.from({ length: n }, (_, i) => inState(`${status}${i}`, status, { queuedAt: 'x' }));
  const heldTasks = [todo('ok'), ...queued(4, 'verify')];

  // Without overrideHold, manual Start is still held by QUEUE-HOLD.
  const noOverride = evalWith(heldTasks, { drain: false });
  assert.deepEqual([noOverride.candidate, noOverride.blockers.map((b) => b.reason)], [null, ['QUEUE-HOLD']]);

  // With overrideHold and drain: false, QUEUE-HOLD is skipped.
  const allowed = evalWith(heldTasks, { drain: false, overrideHold: true });
  assert.deepEqual([allowed.candidate?.id, allowed.blockers], ['ok', []]);

  // Drain (drain: true, the default) never honors overrideHold.
  const drainHeld = evalWith(heldTasks, { drain: true, overrideHold: true });
  assert.deepEqual([drainHeld.candidate, drainHeld.blockers.map((b) => b.reason)], [null, ['QUEUE-HOLD']]);

  // Other blockers still block even with overrideHold: true.
  const highLoad = evalWith(heldTasks, { drain: false, overrideHold: true, load: 25 });
  assert.deepEqual([highLoad.candidate, highLoad.blockers.map((b) => b.reason)], [null, ['LOAD-HIGH']]);

  const lowDisk = evalWith(heldTasks, { drain: false, overrideHold: true, freeDiskGb: 2 });
  assert.deepEqual([lowDisk.candidate, lowDisk.blockers.map((b) => b.reason)], [null, ['DISK-LOW']]);

  const maxPar = evalWith(heldTasks, { drain: false, overrideHold: true, activeRuns: [{ kind: 'coder', family: 'claude' }, { kind: 'coder', family: 'claude' }] });
  assert.deepEqual([maxPar.candidate, maxPar.blockers.map((b) => b.reason)], [null, ['MAX-PARALLEL']]);

  const codingFull = evalWith([...heldTasks, inState('c1', 'explore'), inState('c2', 'implement')], { drain: false, overrideHold: true, limits: { coding: 2 } });
  assert.deepEqual([codingFull.candidate, codingFull.blockers.map((b) => b.reason)], [null, ['CODING-FULL']]);

  // Per-card skips (quota, HOLD, etc.) still apply even with overrideHold: true.
  const highQuota = evalWith(heldTasks, { drain: false, overrideHold: true, usage: { cards: [reading(96)] } });
  assert.deepEqual([highQuota.candidate, highQuota.blockers, highQuota.skipped.map((s) => s.reason)], [null, [], ['QUOTA']]);

  const drainQuota = evalWith(heldTasks, { drain: false, overrideHold: true, usage: { cards: [reading(85)] } });
  assert.deepEqual([drainQuota.candidate, drainQuota.blockers, drainQuota.skipped.map((s) => s.reason)], [null, [], ['QUOTA-DRAIN']]);

  const onHoldCard = evalWith([todo('ok', { description: 'HOLD: wait' }), ...queued(4, 'verify')], { drain: false, overrideHold: true });
  assert.deepEqual([onHoldCard.candidate, onHoldCard.blockers, onHoldCard.skipped.map((s) => s.reason)], [null, [], ['HOLD']]);
});

test('AUTHMODE-NOENV: an api-key family without its env var is never claimed, and the reason names the variable', () => {
  const missing = (f) => (f === 'claude' ? 'ANTHROPIC_API_KEY' : null);
  const ev = evalWith([todo('ok')], { authKeyMissing: missing });
  assert.deepEqual([ev.candidate, ev.skipped[0].reason, ev.skipped[0].family, ev.skipped[0].env], [null, 'AUTHMODE-NOENV', 'claude', 'ANTHROPIC_API_KEY']);
  assert.equal(evalWith([todo('ok')], { authKeyMissing: () => null }).candidate.id, 'ok');
});

test('the new claim conditions are stored, shown in GET and refuse bad values', () => {
  const store = openStore(':memory:');
  const c = readConditions(store);
  assert.deepEqual([c.quotaDrainPercent, c.claimNew, c.claimBudget, c.queueHold], [80, true, null, 3]);
  const got = updateConditions(store, { quotaDrainPercent: 70, claimNew: false, claimBudget: 5, queueHold: null });
  assert.deepEqual([got.quotaDrainPercent, got.claimNew, got.claimBudget, got.queueHold], [70, false, 5, null]);
  for (const bad of [{ quotaDrainPercent: 0 }, { quotaDrainPercent: 101 }, { claimNew: 'no' }, { claimBudget: -1 }, { claimBudget: 1.5 }, { queueHold: -1 }]) {
    assert.throws(() => updateConditions(store, bad), ValidationError, JSON.stringify(bad));
  }
  assert.equal(readConditions(store).claimBudget, 5);
});

test('reviewerPlan: a Codex or AGY prModel falls back to Opus at its default effort, with a note', () => {
  assert.deepEqual(reviewerPlan({}), { model: 'claude-opus-5-6', effort: undefined });
  assert.deepEqual(reviewerPlan({ prModel: 'claude-sonnet-5-5', prEffort: 'high' }), { model: 'claude-sonnet-5-5', effort: 'high' });
  for (const prModel of ['gpt-6.1-sol', 'gemini-3.8-flash']) {
    const plan = reviewerPlan({ prModel, prEffort: 'high' });
    assert.deepEqual([plan.model, plan.effort], ['claude-opus-5-6', undefined]);
    assert.match(plan.note, new RegExp(`prModel ${prModel} is not a Claude model`));
  }
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A Token Checkup that answers after a moment, like the real one.
const unread = () => ({ id: 'claude', fiveHour: null, sevenDay: null, readAt: null });
const slowUsage = (percent) => {
  const cards = [unread()];
  return { refreshes: 0, get: () => ({ cards }), pending: () => null, refresh() { this.refreshes += 1; return sleep(20).then(() => { cards[0] = reading(percent); }); } };
};

test('drain waits one tick for an unread quota instead of claiming, and asks for a Token Checkup at most every 30 s', async () => {
  const usage = slowUsage(10);
  const { runner, store, stopAll } = await board({ usage });
  store.create({ title: 'one', repository: 'org/app' });
  const first = runner.drain(); // nothing read yet: no claim, a Token Checkup is asked for
  assert.deepEqual([first.started, first.skipped.map((s) => s.reason), usage.refreshes], [[], ['QUOTA-UNKNOWN'], 1]);
  await sleep(60);
  assert.equal(runner.drain().started.length, 1, 'the next tick has the reading');
  usage.get().cards[0] = unread(); // lost again: asking within 30 s of the last time is throttled
  assert.equal(runner.refreshIfStale(), null);
  assert.equal(usage.refreshes, 1);
  stopAll();
});

test('dry-run awaits the Token Checkup when a todo card\'s quota is unread, so it answers with the real reason', async () => {
  const { call, store } = await board({ usage: slowUsage(90) });
  store.create({ title: 'one', repository: 'org/app' });
  const dry = (await call('POST', '/claim/dry-run', {})).body;
  assert.deepEqual(dry.skipped.map((s) => [s.reason, s.value]), [['QUOTA-DRAIN', 90]], 'not QUOTA-UNKNOWN: the reading was awaited');
});

// A card in `verify` whose Coder already handed it over, with no agent on it: what Drain's Verifier start looks for.
function verifyDueCard(store, title) {
  const { id } = store.create({ title, repository: 'org/app' });
  const agentId = `ct:${id.slice(0, 8)}`;
  store.claimById(id, { agentId });
  for (let i = 0; i < 3; i++) store.advance(id, { agentId });
  store.saveRun({ id: `run-${id}`, taskId: id, kind: 'coder', agentId, round: 1, status: 'exited', family: 'claude', startedAt: new Date().toISOString(), endedAt: new Date().toISOString() });
  assert.equal(store.get(id).status, 'verify');
  return id;
}

test('no-new-claims: Drain still starts the Verifier and the review of cards in flight, and claims no Todo card', async () => {
  const { call, runner, store, stopAll } = await board();
  const verifying = verifyDueCard(store, 'in verify');
  const reviewing = (await call('POST', '/tasks', { title: 'in pr', repository: 'org/app' })).body.id;
  store.update(reviewing, { status: 'pr', pullRequestNumber: 21 });
  const waiting = (await call('POST', '/tasks', { title: 'todo', repository: 'org/app' })).body.id;
  await call('PATCH', '/claim-conditions', { claimNew: false, maxParallel: 3 });
  const r = runner.drain();
  assert.deepEqual([r.verifies, r.reviews, r.started, r.blockers.map((x) => x.reason)], [[verifying], [reviewing], [], ['NO-NEW-CLAIMS']]);
  assert.equal(store.get(waiting).status, 'todo');
  const dry = (await call('POST', '/claim/dry-run', {})).body;
  assert.deepEqual([dry.candidate, dry.blockers.map((x) => x.reason)], [null, ['NO-NEW-CLAIMS']]);
  await call('PATCH', '/claim-conditions', { claimNew: true });
  assert.deepEqual(runner.drain().started, [waiting], 'with the mode off again the card is claimed');
  stopAll();
});

test('claim budget: each Drain claim spends one, at 0 Drain claims no more; the Start button is not limited', async () => {
  const { call, runner, store, stopAll } = await board();
  await call('PATCH', '/claim-conditions', { claimBudget: 1, maxParallel: 5 });
  const [a, b, c] = ['one', 'two', 'three'].map((title) => store.create({ title, repository: 'org/app' }).id);
  const spent = runner.drain();
  assert.deepEqual([spent.started, spent.blockers.map((x) => x.reason)], [[a], ['CLAIM-BUDGET']]);
  assert.equal((await call('GET', '/claim-conditions')).body.claimBudget, 0);
  assert.deepEqual(runner.drain().started, []);
  assert.equal(store.get(b).status, 'todo');
  assert.equal((await call('POST', `/tasks/${c}/start`, {})).status, 201);
  await call('PATCH', '/claim-conditions', { claimBudget: null });
  assert.deepEqual(runner.drain().started, [b]);
  stopAll();
});

test('Coders at maxParallel never keep a Verifier or a reviewer from starting', async () => {
  for (const step of ['verify', 'review']) {
    const { call, runner, store, stopAll } = await board();
    await call('PATCH', '/claim-conditions', { maxParallel: 1 });
    const coding = store.create({ title: 'coding', repository: 'org/app' }).id;
    assert.deepEqual(runner.drain().started, [coding]);
    let due;
    if (step === 'verify') due = verifyDueCard(store, 'verify due');
    else {
      due = store.create({ title: 'pr', repository: 'org/app' }).id;
      store.update(due, { status: 'pr', pullRequestNumber: 22 });
    }
    const r = runner.drain();
    assert.deepEqual(step === 'verify' ? r.verifies : r.reviews, [due], step);
    assert.equal(store.get(coding).status, 'explore', 'the one Coder is still running');
    stopAll();
  }
});

test('a card passed over for an unread quota is the only one that asks for a Token Checkup; a family with no Token Checkup is never refreshed', async () => {
  const usage = slowUsage(10);
  const { runner, store } = await board({ usage });
  store.create({ title: 'held', repository: 'org/app', description: 'HOLD: ask me' });
  store.create({ title: 'crit', repository: 'org/app', priority: 'critical', codingModel: 'gemini-3.8-flash' });
  assert.equal(runner.refreshIfStale(), null, 'a HOLD card and an unlisted-family Critical card do not ask');
  assert.equal(usage.refreshes, 0);
  const off = (await board({ usage: { get: () => ({ cards: [reading(5)] }), refresh() { off.asked = true; }, pending: () => null } }));
  off.store.create({ title: 'agy', repository: 'org/app', codingModel: 'gemini-3.8-flash' });
  const ev = off.runner.evaluate();
  assert.deepEqual(ev.skipped.map((x) => [x.reason, x.family, x.listed]), [['QUOTA-UNKNOWN', 'agy-gemini', false]]);
  assert.match(ev.skipped[0].message, /Settings → Models/);
  assert.equal(off.runner.refreshIfStale(), null);
  assert.equal(off.asked, undefined);
});

test('a refresh that does not fix an unread quota backs off instead of running every tick', async () => {
  const usage = { refreshes: 0, get: () => ({ cards: [unread()] }), refresh() { this.refreshes += 1; return Promise.resolve(); }, pending: () => null };
  const { runner, store } = await board({ usage });
  store.create({ title: 'one', repository: 'org/app' });
  for (let i = 0; i < 5; i++) { runner.drain(); await sleep(5); }
  assert.equal(usage.refreshes, 1, 'the four later ticks waited');
});

test('Start\'s 409 names the whole reason: the env var, the queued state, the message', async () => {
  const { OPENAI_API_KEY, ...without } = process.env;
  const { call, store } = await board({ env: without });
  await call('PATCH', '/settings', { authModes: { codex: 'api-key' } });
  const card = store.create({ title: 'codex', repository: 'org/app', codingModel: 'gpt-6.1-sol' }).id;
  assert.match((await call('POST', `/tasks/${card}/start`, {})).body.error, /AUTHMODE-NOENV codex OPENAI_API_KEY/);
  await call('PATCH', '/settings', { authModes: { codex: 'subscription' } });
  await call('PATCH', '/settings', { limits: { verify: 1 } });
  for (let i = 0; i < 5; i++) { // the first fills the verify slot, the other four queue behind it
    const { id } = store.create({ title: `q${i}`, repository: 'org/app' });
    store.claimById(id, { agentId: `a${i}` });
    for (let n = 0; n < 3; n++) store.advance(id, { agentId: `a${i}` });
  }
  assert.equal(store.list().filter((t) => t.queuedAt).length, 4);
  assert.match((await call('POST', `/tasks/${card}/start`, {})).body.error, /QUEUE-HOLD verify 4\/3/);
});

test('POST /api/tasks/:id/start overrideHold starts one card past QUEUE-HOLD only; other blockers and Drain stay held', async () => {
  let load = 1;
  let freeDiskGb = 500;
  let quotaPercent = 10;
  const { call, runner, store, stopAll } = await board({
    probes: { load: () => load, freeDiskGb: () => freeDiskGb },
    usage: { get: () => ({ cards: [reading(quotaPercent)] }), refresh() {}, pending: () => null },
  });
  await call('PATCH', '/settings', { limits: { verify: 1 } });
  await call('PATCH', '/claim-conditions', { maxParallel: 2 });
  // Fill verify + 4 queued -> triggers QUEUE-HOLD (4 > 3).
  for (let i = 0; i < 5; i++) {
    const { id } = store.create({ title: `q${i}`, repository: 'org/app' });
    store.claimById(id, { agentId: `a${i}` });
    for (let n = 0; n < 3; n++) store.advance(id, { agentId: `a${i}` });
  }
  const c1 = store.create({ title: 'approved one', repository: 'org/app' }).id;
  const c2 = store.create({ title: 'second todo', repository: 'org/app' }).id;

  // Non-boolean overrideHold is rejected with 400.
  assert.equal((await call('POST', `/tasks/${c1}/start`, { overrideHold: 'yes' })).status, 400);

  // Without overrideHold, Start is rejected with 409 QUEUE-HOLD.
  const denied = await call('POST', `/tasks/${c1}/start`, {});
  assert.equal(denied.status, 409);
  assert.deepEqual(denied.body.blockers.map((b) => b.reason), ['QUEUE-HOLD']);

  // Drain does not start anything under QUEUE-HOLD.
  const d1 = runner.drain();
  assert.deepEqual([d1.started, d1.blockers.map((b) => b.reason)], [[], ['QUEUE-HOLD']]);

  // Other blockers (LOAD-HIGH, DISK-LOW, QUOTA) still reject even with overrideHold: true.
  load = 25;
  const loadBlocked = await call('POST', `/tasks/${c1}/start`, { overrideHold: true });
  assert.equal(loadBlocked.status, 409);
  assert.deepEqual(loadBlocked.body.blockers.map((b) => b.reason), ['LOAD-HIGH']);
  load = 1;

  freeDiskGb = 2;
  const diskBlocked = await call('POST', `/tasks/${c1}/start`, { overrideHold: true });
  assert.equal(diskBlocked.status, 409);
  assert.deepEqual(diskBlocked.body.blockers.map((b) => b.reason), ['DISK-LOW']);
  freeDiskGb = 500;

  quotaPercent = 96;
  const quotaBlocked = await call('POST', `/tasks/${c1}/start`, { overrideHold: true });
  assert.equal(quotaBlocked.status, 409);
  assert.deepEqual([quotaBlocked.body.blockers, quotaBlocked.body.skipped.map((s) => s.reason)], [[], ['QUOTA']]);
  quotaPercent = 10;

  // With only QUEUE-HOLD active, overrideHold: true starts this one card.
  const started = await call('POST', `/tasks/${c1}/start`, { overrideHold: true });
  assert.equal(started.status, 201);
  assert.equal(store.get(c1).status, 'explore');

  // Override is one-shot: Drain still refuses to claim c2, and plain Start on c2 still fails with QUEUE-HOLD.
  const d2 = runner.drain();
  assert.deepEqual([d2.started, d2.blockers.map((b) => b.reason)], [[], ['QUEUE-HOLD']]);
  assert.equal(store.get(c2).status, 'todo');
  assert.equal((await call('POST', `/tasks/${c2}/start`, {})).status, 409);

  // MAX-PARALLEL still blocks even with overrideHold: true.
  await call('PATCH', '/claim-conditions', { maxParallel: 1 });
  const parBlocked = await call('POST', `/tasks/${c2}/start`, { overrideHold: true });
  assert.equal(parBlocked.status, 409);
  assert.deepEqual(parBlocked.body.blockers.map((b) => b.reason), ['MAX-PARALLEL']);
  stopAll();
});

test('isQueueHoldOnly and dialog Start anyway (QUEUE-HOLD only) button wiring', () => {
  assert.equal(isQueueHoldOnly({ blockers: [{ reason: 'QUEUE-HOLD', state: 'verify', value: 4, limit: 3 }], skipped: [] }, 't1'), true);
  assert.equal(isQueueHoldOnly({ blockers: [{ reason: 'QUEUE-HOLD' }, { reason: 'QUEUE-HOLD' }], skipped: [] }, 't1'), true);
  assert.equal(isQueueHoldOnly({ blockers: [{ reason: 'QUEUE-HOLD' }, { reason: 'LOAD-HIGH' }], skipped: [] }, 't1'), false);
  assert.equal(isQueueHoldOnly({ blockers: [{ reason: 'QUEUE-HOLD' }], skipped: [{ id: 't1', reason: 'QUOTA' }] }, 't1'), false);
  assert.equal(isQueueHoldOnly({ blockers: [{ reason: 'QUEUE-HOLD' }], skipped: [{ id: 'other', reason: 'QUOTA' }] }, 't1'), true);
  assert.equal(isQueueHoldOnly({ blockers: [], skipped: [{ id: 't1', reason: 'HOLD' }] }, 't1'), false);
  assert.equal(isQueueHoldOnly(null, 't1'), false);

  const html = readFileSync(join(import.meta.dirname, '..', 'public', 'index.html'), 'utf8');
  const app = readFileSync(join(import.meta.dirname, '..', 'public', 'app.js'), 'utf8');
  assert.match(html, /id="start-override"[^>]*>Start anyway \(QUEUE-HOLD only\)<\/button>/);
  assert.match(app, /overrideHold:\s*true/);
  const startRoute = ROUTES.find((r) => r.method === 'post' && r.path === '/api/tasks/{id}/start');
  assert.match(startRoute.body, /overrideHold/);
});

test('drain starts the reviews of Critical cards first', async () => {
  const { call, runner, store, stopAll } = await board();
  await call('PATCH', '/claim-conditions', { maxParallel: 1 });
  const ids = [];
  for (const [title, priority] of [['old normal', 'normal'], ['new critical', 'critical']]) {
    const id = (await call('POST', '/tasks', { title, priority, repository: 'org/app' })).body.id;
    store.update(id, { status: 'pr', pullRequestNumber: 10 + ids.length });
    ids.push(id);
  }
  assert.deepEqual(runner.drain().reviews, [ids[1]]);
  stopAll();
});

test('a Codex prModel runs the reviewer on Opus at its default effort and the run says why', async () => {
  const { call, runner, store, stopAll } = await board();
  const id = (await call('POST', '/tasks', { title: 'codex pr model', repository: 'org/app', prModel: 'gpt-6.1-sol', prEffort: 'high' })).body.id;
  store.update(id, { status: 'pr', pullRequestNumber: 31 });
  const run = runner.review(id);
  assert.deepEqual([run.model, run.effort, run.family], ['claude-opus-5-6', null, 'claude']);
  assert.match(run.note, /prModel gpt-6\.1-sol is not a Claude model/);
  stopAll();
});

test('AUTHMODE-NOENV: a family set to api-key without its env var does not start; with it, it does', async () => {
  const { OPENAI_API_KEY, ...without } = process.env;
  const a = await board({ env: without });
  await a.call('PATCH', '/settings', { authModes: { codex: 'api-key' } });
  const card = (await a.call('POST', '/tasks', { title: 'codex api', repository: 'org/app', codingModel: 'gpt-6.1-sol' })).body;
  const dry = (await a.call('POST', '/claim/dry-run', {})).body;
  assert.deepEqual(dry.skipped.map((s) => [s.reason, s.family, s.env]), [['AUTHMODE-NOENV', 'codex', 'OPENAI_API_KEY']]);
  assert.equal(dry.candidate, null);
  assert.deepEqual(a.runner.drain().started, []);
  const run = await a.call('POST', `/tasks/${card.id}/run`, {});
  assert.equal(run.status, 400);
  assert.match(run.body.error, /AUTHMODE-NOENV codex.*OPENAI_API_KEY/);
  assert.equal(a.store.get(card.id).status, 'todo', 'the claim was given back');

  const b = await board({ env: { ...without, OPENAI_API_KEY: 'sk-test' } });
  await b.call('PATCH', '/settings', { authModes: { codex: 'api-key' } });
  const ok = (await b.call('POST', '/tasks', { title: 'codex api ok', repository: 'org/app', codingModel: 'gpt-6.1-sol' })).body;
  assert.equal((await b.call('POST', '/claim/dry-run', {})).body.candidate.id, ok.id);
  a.stopAll();
  b.stopAll();
});

test('GET /api/runner: an unread quota is null, not 0%; it lists the coding limit and what blocks a claim', async () => {
  const { call } = await board({ usage: { get: () => ({ cards: [{ id: 'claude', fiveHour: null, sevenDay: null, readAt: null }, reading(40, 45, { id: 'codex' })] }), refresh() {}, pending: () => null } });
  await call('PATCH', '/settings', { limits: { coding: 3 } });
  await call('POST', '/tasks', { title: 'one', repository: 'org/app' });
  const r = (await call('GET', '/runner')).body;
  assert.deepEqual(r.quota.map((q) => [q.family, q.percent, q.state]), [['claude', null, 'unknown'], ['codex', 40, 'stale']]);
  assert.deepEqual([r.codingRunning, r.codingActive, r.codingLimit], [0, 0, 3]);
  assert.deepEqual(r.claim, { blockers: [], skipped: { 'QUOTA-UNKNOWN': 1 } });
});

// ---------- auth ----------

test('auth: this machine has full access; others need the read token (GET only) or the write token', () => {
  const store = openStore(':memory:');
  const auth = createAuth(store);
  const { read, write } = store.getConfig('tokens');
  assert.notEqual(read, write);
  assert.deepEqual(createAuth(store) && store.getConfig('tokens'), { read, write }); // kept across restarts
  const req = (addr, headers = {}) => ({ socket: { remoteAddress: addr }, headers });
  const q = (s = '') => new URLSearchParams(s);
  assert.equal(auth.check(req('127.0.0.1'), q()).level, 'write');
  assert.equal(auth.check(req('::ffff:127.0.0.1'), q()).level, 'write');
  assert.equal(auth.check(req('192.0.2.1'), q()).level, null);
  assert.equal(auth.check(req('192.0.2.1', { authorization: `Bearer ${read}` }), q()).level, 'read');
  assert.equal(auth.check(req('192.0.2.1', { cookie: `x=1; ct_token=${write}` }), q()).level, null);
  assert.equal(auth.check(req('192.0.2.1', { authorization: 'Bearer wrong' }), q()).level, null);
  // Same character count as a real token but more bytes: refused, never thrown.
  assert.equal(auth.check(req('192.0.2.1', { authorization: `Bearer ${'é'.repeat(read.length)}` }), q()).level, null);
  const viaLink = auth.check(req('192.0.2.1'), q(`token=${read}`));
  assert.equal(viaLink.level, null);
  const links = auth.links(7001, ['192.0.2.1']);
  assert.ok(links.read.every((u) => u.startsWith('https://192.0.2.1:7001/pair#')));
});

test('GET /api/auth answers this machine with the phone links', async () => {
  const { call } = await board();
  const links = (await call('GET', '/auth')).body;
  assert.ok(Array.isArray(links.read) && Array.isArray(links.write));
});

// ---------- OpenAPI ----------

test('openapi.json lists every route, each route answers on the server, and every call the page makes is listed', async () => {
  const { call, base, store, stopAll } = await board();
  const doc = (await call('GET', '/openapi.json')).body;
  assert.equal(doc.openapi, '3.1.0');
  assert.equal(Object.values(doc.paths).reduce((n, p) => n + Object.keys(p).length, 0), ROUTES.length);

  // Each route against real ids: a missing route answers 405 or a bare 404 "not found" for a path that exists.
  const task = (await call('POST', '/tasks', { title: 'routes', repository: 'org/app' })).body;
  await call('POST', `/tasks/${task.id}/steps`, { step: 1 });
  const run = (await call('POST', `/tasks/${task.id}/run`, {})).body;
  const fill = (p) => p.replace('{id}', p.startsWith('/api/runs') ? run.id : task.id).replace('{index}', '0').replace('{job}', 'checkup');
  for (const r of ROUTES.filter((x) => x.method !== 'delete')) {
    const res = await fetch(base.replace(/\/api$/, '') + fill(r.path), {
      method: r.method.toUpperCase(), headers: { 'content-type': 'application/json' }, body: r.method === 'get' ? undefined : '{}',
    });
    const body = res.headers.get('content-type') === 'application/json' ? await res.json().catch(() => ({})) : (res.body?.cancel(), {});
    assert.notEqual(res.status, 405, `${r.method} ${r.path}`);
    assert.ok(!(res.status === 404 && body.error === 'not found'), `${r.method} ${r.path} is not routed`);
  }
  stopAll();
  assert.ok(store.listRuns().length > 0);

  // The page only calls listed routes.
  const listed = ROUTES.map((r) => [r.method, new RegExp(`^${r.path.replace(/\{\w+\}/g, '[^/]+')}$`)]);
  const pageCalls = readdirSync(join(import.meta.dirname, '..', 'public')).filter((f) => f.endsWith('.js'))
    .flatMap((f) => [...readFileSync(join(import.meta.dirname, '..', 'public', f), 'utf8').matchAll(/api\('(GET|POST|PATCH|DELETE)', [`'](\/[^`'?]*)/g)])
    .map(([, m, p]) => [m.toLowerCase(), `/api${p.replace(/\$\{[^}]+\}/g, 'x')}`]);
  assert.ok(pageCalls.length > 5);
  for (const [m, p] of pageCalls) assert.ok(listed.some(([lm, re]) => lm === m && re.test(p)), `the page calls ${m} ${p}, which is not in ROUTES`);
});

test('a reading older than the card\'s last quota stop is QUOTA-STALE, so the claim waits for a fresh one', () => {
  const stop = { status: 'stopped', stopReason: 'quota', round: 1, endedAt: new Date(Date.now() - 60_000).toISOString() };
  const lastRunOf = () => stop;
  const conditions = { maxAttempts: 3 };
  assert.deepEqual(reasonsOf(evalWith([todo('ok', { attemptCount: 1 })], { usage: { cards: [reading(5, 5)] }, lastRunOf, conditions })), ['QUOTA-STALE']);
  assert.equal(evalWith([todo('ok', { attemptCount: 1 })], { usage: { cards: [reading(5, 0)] }, lastRunOf, conditions }).candidate.id, 'ok', 'a reading after the stop is trusted');
});

test('a Codex quota refusal through Drain: no instant retry, a fresh reading is asked for, the card waits on QUOTA then goes again', async () => {
  const refusing = `#!/usr/bin/env node
console.log(JSON.stringify({ type: 'error', message: 'You’ve hit your usage limit. Try again at 7:56 AM.' }));
process.exit(1);
`;
  let cards = freshCards().map((c) => ({ ...c, readAt: new Date(Date.now() - 60_000).toISOString() }));
  const usage = { refreshes: 0, get: () => ({ cards }), refresh() { this.refreshes += 1; } };
  const { store, runner, call } = await board({ usage, fake: refusing });
  updateConditions(store, { maxAttempts: 2 });
  const { body: task } = await call('POST', '/tasks', { title: 'refused', repository: 'org/app' });
  assert.equal(runner.drain().started.length, 1);
  for (let i = 0; i < 100 && store.listRuns(task.id)[0]?.status === 'running'; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(store.listRuns(task.id)[0].status, 'stopped');

  const again = runner.drain();
  assert.deepEqual(again.started, [], 'the reading the claim trusted predates the refusal');
  assert.equal(again.skipped.find((s) => s.id === task.id).reason, 'QUOTA-STALE');
  assert.ok(usage.refreshes > 0);
  const held = store.get(task.id);
  assert.equal(held.attemptCount, 1);
  assert.equal(held.needsInput, null);

  cards = freshCards(100);
  assert.equal(runner.drain().skipped.find((s) => s.id === task.id).reason, 'QUOTA');
  cards = freshCards(0);
  assert.deepEqual(runner.drain().started, [task.id], 'quota back: the card goes again');
});

test('only one matching reviewer can request a merge and stale completion is refused', async t => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const { store, runner, call, stopAll } = await board({ probes: {
    mergeReviewed: async () => { started.resolve(); await finish.promise; },
  } });
  t.after(stopAll);
  const task = store.create({ title: 'Demo', repository: 'org/app', status: 'pr', pullRequestNumber: 7 });
  const reviewer = runner.review(task.id);
  const merge = agentId => call('POST', '/tasks/' + task.id + '/merge', { agentId, head: 'a'.repeat(40), reviewerDefects: 0 });
  assert.equal((await merge('other')).status, 409);
  const first = merge(reviewer.agentId);
  await started.promise;
  assert.equal((await merge(reviewer.agentId)).status, 409);
  store.update(task.id, { pullRequestNumber: 8 });
  finish.resolve();
  assert.equal((await first).status, 409);
  assert.equal(store.get(task.id).status, 'pr');
});

test('manual Drain previews review and claims, rejects missing or stale consent and runs once', async t => {
  const { store, call, stopAll } = await board();
  t.after(stopAll);
  const pr = store.create({ title: 'Review', status: 'pr', repository: 'org/app', pullRequestNumber: 7 });
  const preview = async () => (await call('POST', '/claim/dry-run', {})).body;
  const run = token => call('POST', '/scheduler/drain/run', { token });
  const first = await preview();
  assert.deepEqual(first.plan.map(x => [x.action, x.id]), [['review', pr.id]]);
  assert.equal(store.listActiveRuns().length, 0);
  assert.equal((await run()).status, 409);
  const task = store.create({ title: 'Code', repository: 'org/app' });
  assert.equal((await run(first.token)).status, 409);
  assert.equal(store.listActiveRuns().length, 0);
  const next = await preview();
  assert.deepEqual(next.plan.map(x => x.id), [pr.id, task.id]);
  const result = await run(next.token);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.jobs.drain.lastResult.reviews, [pr.id]);
  assert.deepEqual(result.body.jobs.drain.lastResult.started, [task.id]);
  assert.equal((await run(next.token)).status, 409);
});

test('lost merge confirmation can be recovered only for the recorded target, without another write', async t => {
  let writes = 0;
  const head = 'a'.repeat(40);
  const result = { number: 7, headRefOid: head, state: 'OPEN' };
  const { store, runner, call, stopAll } = await board({ probes: {
    mergeReviewed: async ({ beforeMerge }) => { beforeMerge(); writes++; throw new Error('Confirmation unavailable'); },
    mergeState: async () => result,
  } });
  t.after(stopAll);
  const task = store.create({ title: 'Review', status: 'pr', repository: 'org/app', pullRequestNumber: 7 });
  const run = runner.review(task.id);
  const post = (action, body = {}) => call('POST', '/tasks/' + task.id + '/' + action, body);
  const request = { agentId: run.agentId, head, reviewerDefects: 2 };
  assert.equal((await post('merge', request)).status, 409);
  assert.equal(writes, 1);
  assert.equal((await post('reconcile')).status, 409);
  result.state = 'MERGED';
  result.headRefOid = 'b'.repeat(40);
  assert.equal((await post('reconcile')).status, 409);
  assert.equal(store.get(task.id).status, 'pr');
  result.headRefOid = head;
  assert.equal((await post('merge', { ...request, head: 'b'.repeat(40) })).status, 409);
  assert.equal((await post('merge', request)).status, 200);
  assert.equal(writes, 1);
  assert.equal(store.get(task.id).reviewerDefects, 2);
  assert.equal(store.get(task.id).status, 'done');
});

test('light merges are counted per repository until a full run covers them, also when the merge is recovered', async t => {
  let tier = 'light';
  let lost = false;
  const seen = [];
  const head = 'a'.repeat(40);
  const { store, runner, call, stopAll } = await board({ probes: {
    mergeReviewed: async ({ beforeMerge, unverified, mainRed }) => { seen.push([unverified, mainRed]); beforeMerge(tier); if (lost) throw new Error('Confirmation unavailable'); return tier; },
    mergeState: async () => ({ number: 7, headRefOid: head, state: 'MERGED' }),
    lightRefusalOf: async ({ unverified }) => (unverified > 1 ? 'too many' : null),
  } });
  t.after(stopAll);
  const merge = async () => {
    const task = store.create({ title: 'Demo', repository: 'org/app', status: 'pr', pullRequestNumber: 7 });
    const run = runner.review(task.id);
    const asked = (await call('GET', `/tasks/${task.id}/light-gate`)).body;
    const send = () => call('POST', `/tasks/${task.id}/merge`, { agentId: run.agentId, head, reviewerDefects: 0 });
    const { status } = await send();
    if (lost) { assert.equal(status, 409); assert.equal((await send()).status, 200); } else assert.equal(status, 200);
    runner.stop(task.id);
    return asked;
  };
  assert.deepEqual(await merge(), { ok: true, reason: null });
  lost = true;
  await merge();
  lost = false;
  assert.deepEqual(store.getConfig('lightMerges'), { 'org/app': 2 });
  tier = null;
  assert.deepEqual(await merge(), { ok: false, reason: 'too many' });
  assert.deepEqual(store.getConfig('lightMerges'), { 'org/app': 2 }, 'a merge that covers nothing keeps the count');
  tier = 'full';
  await merge();
  assert.deepEqual(store.getConfig('lightMerges'), { 'org/app': 0 });
  assert.deepEqual(seen, [[0, false], [1, false], [2, false], [2, false]]);
  assert.equal((await call('GET', '/tasks/nope/light-gate')).status, 404);
  const todo = store.create({ title: 'Todo', repository: 'org/app' });
  assert.equal((await call('GET', `/tasks/${todo.id}/light-gate`)).status, 409);
});

test('with a light gate one repository merges one PR at a time, an unconfirmed light merge counts, and a red main stops it', async t => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const seen = [];
  let step = 'hold';
  const head = 'a'.repeat(40);
  const { store, runner, call, stopAll } = await board({ probes: {
    mergeReviewed: async ({ beforeMerge, unverified }) => {
      seen.push(unverified);
      if (step === 'hold') { started.resolve(); await finish.promise; }
      beforeMerge('light');
      if (step === 'hold') throw new Error('Confirmation unavailable');
      return 'light';
    },
  } });
  t.after(stopAll);
  const { path } = store.getSettings().repositories['org/app'];
  store.updateSettings({ repositories: { 'org/app': { path, gates: { light: 'true' } } } });
  const card = (pullRequestNumber) => {
    const task = store.create({ title: `Demo ${pullRequestNumber}`, repository: 'org/app', status: 'pr', pullRequestNumber, prFiles: [`${pullRequestNumber}.ts`] });
    const run = runner.review(task.id);
    return () => call('POST', `/tasks/${task.id}/merge`, { agentId: run.agentId, head, reviewerDefects: 0 });
  };
  const [one, two] = [card(7), card(8)];
  const first = one();
  await started.promise;
  assert.equal((await two()).status, 409, 'another merge of this repository is running');
  finish.resolve();
  assert.equal((await first).status, 409);
  step = 'go';
  runner.reportMainRed({ agentId: 'a1', repository: 'org/app', test: 'demo test', alone: true });
  const red = await two();
  assert.equal(red.status, 409);
  assert.match(red.body.error, /main is red/);
  runner.clearMainRed('org/app');
  assert.equal((await two()).status, 200);
  assert.deepEqual(seen, [0, 1, 1], 'the unconfirmed light merge of PR 7 counts');
  assert.deepEqual(store.getConfig('lightMerges'), { 'org/app': 1 });
});

test('manual Drain skips an unavailable review without blocking independent coding', async t => {
  const { store, runner, stopAll } = await board({ probes: { prHead: () => null, load: () => 1, freeDiskGb: () => 500 } });
  t.after(stopAll);
  const pr = store.create({ title: 'Review', status: 'pr', repository: 'org/app', pullRequestNumber: 7 });
  const card = store.create({ title: 'Example', repository: 'org/app' });
  const preview = runner.previewDrain();
  assert.deepEqual(preview.plan.map(p => p.id), [card.id]);
  assert.ok(preview.skipped.some(p => p.id === pr.id && p.reason === 'PR-UNAVAILABLE'));
});

// ---------- entering a step's slot takes the claim conditions too ----------

const VERIFY = 'claude-opus-5-6';
// A card of the board's own Coder (`ct:<id8>`) that is one advance away from verify.
function cardInImplement(store, title, extra = {}) {
  const t = store.create({ title, repository: 'org/app', codingModel: 'claude-sonnet-5-6', verificationModel: VERIFY, ...extra });
  const agentId = `ct:${t.id.slice(0, 8)}`;
  store.claimById(t.id, { agentId });
  store.advance(t.id, { agentId });
  store.advance(t.id, { agentId });
  return { id: t.id, agentId, advance: () => store.advance(t.id, { agentId }), queued: () => Boolean(store.get(t.id).queuedAt) };
}
const hostProbes = (host) => ({ load: () => host.load, freeDiskGb: () => host.disk, heavyLockAlert: () => null });

test('a free slot is not enough: a card entering a step queues while the load is too high, and Drain or Check-up lets it in later', async () => {
  const host = { load: 1, disk: 500 };
  const { store, runner } = await board({ probes: hostProbes(host) });
  const [a, b] = [cardInImplement(store, 'a'), cardInImplement(store, 'b')];
  host.load = 99;
  assert.equal(a.advance().status, 'verify');
  b.advance();
  assert.deepEqual([a.queued(), b.queued()], [true, true], 'verify has no limit, yet both wait');
  runner.drain();
  assert.deepEqual([a.queued(), b.queued()], [true, true]);

  host.load = 1;
  store.updateSettings({ limits: { verify: 1 } });
  assert.deepEqual([a.queued(), b.queued()], [false, true], 'conditions pass: the longest queued takes the only slot');

  host.disk = 1;
  store.updateSettings({ limits: { verify: 2 } });
  assert.equal(b.queued(), true, 'DISK-LOW holds it with a slot free');
  host.disk = 500;
  runner.tick();
  assert.equal(b.queued(), false, 'Check-up retries the queue, no board event needed');
});

test('Drain retries the queue once the conditions pass', async () => {
  const host = { load: 99, disk: 500 };
  const { store, runner } = await board({ probes: hostProbes(host) });
  const a = cardInImplement(store, 'a');
  a.advance();
  assert.equal(a.queued(), true);
  host.load = 1;
  runner.drain();
  assert.equal(a.queued(), false);
});

test('a waiting card goes before one that advances into the slot after the conditions clear', async () => {
  const host = { load: 99, disk: 500 };
  const { store } = await board({ probes: hostProbes(host) });
  store.updateSettings({ limits: { verify: 1 } });
  const [a, b] = [cardInImplement(store, 'a'), cardInImplement(store, 'b')];
  a.advance();
  host.load = 1;
  b.advance();
  assert.deepEqual([a.queued(), b.queued()], [false, true]);
});

test('the quota of the step\'s own model decides, and a Critical card passes it', async () => {
  const cards = freshCards();
  cards.find((c) => c.id === 'codex').fiveHour.percent = 99;
  const { store } = await board({ usage: { get: () => ({ cards }) } });
  const claude = cardInImplement(store, 'claude verifier', { codingModel: 'gpt-6.3-astra' });
  const codex = cardInImplement(store, 'codex verifier', { verificationModel: 'gpt-6.3-astra' });
  const critical = cardInImplement(store, 'critical', { verificationModel: 'gpt-6.3-astra', priority: 'critical' });
  for (const c of [claude, codex, critical]) c.advance();
  assert.deepEqual([claude.queued(), codex.queued(), critical.queued()], [false, true, false]);
});

test('a stale quota that holds only a queued card still asks for a Token Checkup', async () => {
  const usage = stubUsage();
  usage.get = () => ({ cards: freshCards().map((c) => ({ ...c, readAt: '2026-01-01T00:00:00.000Z' })) });
  const { store, runner } = await board({ usage });
  const a = cardInImplement(store, 'a');
  a.advance();
  assert.equal(a.queued(), true);
  runner.drain();
  assert.equal(usage.refreshes, 1);
});

test('a full or held queue never blocks the queue itself', async () => {
  const host = { load: 99, disk: 500 };
  const { store, runner } = await board({ probes: hostProbes(host) });
  const cards = ['a', 'b', 'c'].map((t) => cardInImplement(store, t));
  store.updateSettings({ queueLimit: 1 });
  store.setConfig('claim', { queueHold: 0 });
  for (const c of cards) c.advance();
  assert.ok(cards.every((c) => c.queued()));
  host.load = 1;
  runner.drain();
  assert.ok(cards.every((c) => !c.queued()));
});

test('a family cap holds when several queued cards are let in together, and then holds the next card in the queue', async () => {
  const host = { load: 99, disk: 500 };
  const { store, runner, stopAll } = await board({ probes: hostProbes(host) });
  store.setConfig('claim', { familyCaps: { claude: 1 } });
  const [a, b, c] = ['a', 'b', 'c'].map((t) => cardInImplement(store, t));
  const handOver = (x) => {
    store.saveRun({ id: `run-${x.id}`, taskId: x.id, kind: 'coder', status: 'exited', family: 'claude', round: 1, startedAt: new Date().toISOString() });
    x.advance();
  };
  handOver(a);
  handOver(b);
  host.load = 1;
  const out = runner.drain();
  assert.deepEqual([a.queued(), b.queued()], [false, false]);
  assert.deepEqual(out.verifies, [a.id]);
  assert.equal(out.skipped.find((s) => s.id === b.id)?.reason, 'FAMILY-CAP');
  handOver(c);
  assert.equal(c.queued(), true, 'a Verifier of the family is running');
  stopAll();
});

test('cards that hold a slot with no agent running do not count as agents', async () => {
  const { store } = await board();
  store.setConfig('claim', { maxParallel: 1 });
  const cards = ['a', 'b'].map((t) => cardInImplement(store, t));
  for (const x of cards) {
    store.saveRun({ id: `run-${x.id}`, taskId: x.id, kind: 'coder', status: 'exited', family: 'claude', round: 1, startedAt: new Date().toISOString() });
    x.advance();
  }
  assert.deepEqual(cards.map((x) => x.queued()), [false, false]);
});

test('rework back to implement waits in the queue under the same conditions', async () => {
  const host = { load: 1, disk: 500 };
  const { store, runner } = await board({ probes: hostProbes(host) });
  const a = cardInImplement(store, 'a');
  a.advance();
  host.load = 99;
  store.rework(a.id, { agentId: a.agentId });
  assert.deepEqual([store.get(a.id).status, a.queued()], ['implement', true]);
  host.load = 1;
  runner.drain();
  assert.equal(a.queued(), false);
});

test('an answered HOLD resumes queued while the conditions do not pass', async () => {
  const host = { load: 1, disk: 500 };
  const { store, runner } = await board({ probes: hostProbes(host) });
  const a = cardInImplement(store, 'a');
  a.advance();
  store.needsInput(a.id, { agentId: a.agentId, question: 'which one?' });
  store.update(a.id, { description: 'the first' });
  host.load = 99;
  store.resumeHeld(a.id, { agentId: a.agentId });
  assert.deepEqual([store.get(a.id).status, a.queued()], ['verify', true]);
  host.load = 1;
  runner.tick();
  assert.equal(a.queued(), false);
});

test('Drain starts the reviewer after a queued verify resume and rework', async () => {
  const fake = FLOW.replace("else if (brief.includes('# Verifier brief')) {", `
else if (brief.includes('# Verifier brief') && brief.includes('**Round:** 1 of')) ct('verdict', '1', 'revise');
else if (brief.includes('# Verifier brief')) {`);
  const { store, runner } = await board({ fake });
  store.updateSettings({ limits: { verify: 1, pr: 1 } });
  const { id } = store.create({ title: 'Resume verification', repository: 'org/app' });
  const settle = async () => {
    for (let i = 0; i < 200 && store.listActiveRuns().length; i++) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(store.listActiveRuns().length, 0);
    assert.equal(store.listRuns(id)[0].status, 'exited');
  };
  assert.deepEqual(runner.drain().started, [id]);
  await settle();
  const held = store.update(id, { reviewScore: 7, pullRequestNumber: 12 });
  store.needsInput(id, { agentId: held.claimedBy, question: 'Which option?' });
  const blocker = store.create({ title: 'Occupied slot', status: 'verify' });
  store.update(id, { description: 'Use the first option.' });
  const queued = runner.run(id);
  assert.ok(queued.queuedAt);
  assert.deepEqual([queued.status, queued.heldFrom, queued.attemptCount, queued.reviewScore, queued.pullRequestNumber],
    ['verify', 'verify', held.attemptCount, 7, 12]);
  store.update(blocker.id, { status: 'done' });
  assert.deepEqual(runner.drain().verifies, [id]);
  assert.equal(store.listActiveRuns().length, 1);
  const resumed = store.get(id);
  await settle();
  assert.equal(store.get(id).status, 'implement');
  assert.deepEqual(runner.drain().reworks, [id]);
  await settle();
  assert.deepEqual(runner.drain().verifies, [id]);
  await settle();
  assert.equal(store.get(id).status, 'pr');
  assert.deepEqual(runner.drain().reviews, [id]);
  await settle();
  assert.equal(resumed.heldFrom, null);
  assert.equal(store.get(id).status, 'done');
  assert.equal(store.get(id).attemptCount, held.attemptCount);
});

test('Drain resumes a promoted reviewer HOLD while Coders are at maxParallel', async () => {
  const fake = FLOW.replace("ct('merge', '0')", "ct('needs-input', 'Which option?')")
    .replace("else { ct('advance'); ct('advance'); ct('verify'); }", 'else setInterval(() => {}, 1000);');
  const { store, runner, stopAll } = await board({ fake });
  updateConditions(store, { maxParallel: 1 });
  store.updateSettings({ limits: { pr: 1 } });
  const { id } = store.create({ title: 'Resume review', repository: 'org/app', status: 'pr', pullRequestNumber: 12 });
  try {
    const initial = runner.review(id);
    for (let i = 0; i < 200 && store.getRun(initial.id).status === 'running'; i++) await sleep(25);
    assert.equal(store.getRun(initial.id).status, 'exited');
    const blocker = store.create({ title: 'Occupied PR slot', status: 'pr' });
    store.update(id, { description: 'Use the first option.' });
    assert.ok(runner.run(id).queuedAt);
    const coder = store.create({ title: 'Coding', repository: 'org/app' });
    assert.deepEqual(runner.drain().started, [coder.id]);

    store.update(blocker.id, { status: 'done' });
    store.promoteQueue();
    assert.equal(store.get(id).heldFrom, 'pr');
    const { plan } = runner.previewDrain();
    const result = runner.drain();
    assert.deepEqual(result.reviews, [id]);
    assert.deepEqual(plan.map(({ id, action }) => [id, action]), [[id, 'review']]);
    assert.ok(store.listActiveRuns().some(run => run.taskId === coder.id && run.kind === 'coder'));
  } finally {
    stopAll();
  }
});

test('Drain resumes answered Verifier and reviewer HOLDs from Todo while coding is full', async () => {
  for (const [step, kind] of [['verify', 'verifier'], ['pr', 'reviewer']]) {
    const fake = FLOW.replace(step === 'pr' ? "ct('merge', '0')" : "ct('verdict', '9', 'fine'); ct('pr', '12', 'flow');",
      step === 'pr' ? "ct('needs-input', 'Which option?')" : "ct('verdict', '1', 'Which option?');");
    const { store, runner, stopAll, bin } = await board({ fake });
    updateConditions(store, { maxParallel: 1, maxRounds: 1, claimBudget: 2 });
    store.updateSettings({ limits: { coding: 1 } });
    const { id } = store.create({ title: 'Resume held step', repository: 'org/app' });
    try {
      const settle = async (run) => {
        assert.ok(run?.id);
        for (let i = 0; i < 200 && store.listActiveRuns().length; i++) await sleep(25);
        const settled = store.getRun(run.id);
        assert.equal(settled.status, 'exited', `${step} ${settled.kind}: ${settled.error}`);
      };
      await settle(runner.run(id));
      await settle(runner.verify(id));
      if (step === 'pr') {
        await settle(runner.review(id));
      }
      writeFileSync(bin, FAKE);
      store.update(id, { description: 'Use the first option.' });
      assert.deepEqual([store.get(id).status, store.get(id).heldFrom], ['todo', step]);
      const next = store.create({ title: 'New coding work', repository: 'org/app' }).id;
      const role = step === 'pr' ? 'review' : 'verify';
      assert.deepEqual(runner.previewDrain().plan.map(({ id, role }) => [id, role]), [[id, role], [next, 'coding']]);
      const coding = store.create({ title: 'Occupy coding slot', repository: 'org/app' }).id;
      assert.equal(runner.run(coding)?.family, 'claude');

      updateConditions(store, { familyCaps: { claude: 1 } });
      const capped = runner.drain();
      assert.deepEqual(capped.started, []);
      assert.deepEqual(capped.skipped.find((s) => s.id === id),
        { id, title: 'Resume held step', reason: 'FAMILY-CAP', family: 'claude', value: 1, limit: 1 });
      assert.equal(store.get(id).status, 'todo');
      assert.ok(!store.get(id).queuedAt);
      assert.equal(readConditions(store).claimBudget, 2);
      updateConditions(store, { familyCaps: { claude: null } });

      const preview = runner.previewDrain();
      assert.deepEqual(preview.plan.map(({ id, role }) => [id, role]), [[id, role]]);
      assert.deepEqual(preview.blockers.map((b) => b.reason), ['MAX-PARALLEL', 'CODING-FULL']);
      assert.deepEqual(runner.status().claim.blockers, preview.blockers);
      assert.deepEqual(runner.drain().started, [id], step);
      assert.equal(store.listActiveRuns().find((run) => run.taskId === id)?.kind, kind);
      assert.equal(store.get(next).status, 'todo');
    } finally {
      stopAll();
    }
  }
});

test('a confirmed Drain runs its whole plan when a resumed reviewer HOLD only queues', async () => {
  const fake = FLOW.replace("ct('merge', '0')", "ct('needs-input', 'Which option?')");
  const { store, runner, stopAll, bin } = await board({ fake });
  updateConditions(store, { maxParallel: 2 });
  try {
    const held = [];
    for (const [title, pullRequestNumber] of [['Held A', 12], ['Held B', 13]]) {
      const { id } = store.create({ title, repository: 'org/app', status: 'pr', pullRequestNumber });
      const review = runner.review(id);
      for (let i = 0; i < 200 && store.getRun(review.id).status === 'running'; i++) await sleep(25);
      assert.equal(store.getRun(review.id).status, 'exited');
      held.push(id);
    }
    const [a, b] = held;
    writeFileSync(bin, FAKE);
    // The PR in review overlaps both held PRs (no file lists), so a resumed card queues and starts no reviewer.
    const inReview = store.create({ title: 'In review', repository: 'org/app', status: 'pr', pullRequestNumber: 14 });
    assert.ok(runner.review(inReview.id)?.id);
    for (const id of held) store.update(id, { description: 'Use the first option.' });
    const next = store.create({ title: 'New coding work', repository: 'org/app' }).id;

    const { plan, skipped } = runner.previewDrain();
    assert.deepEqual(plan.map(({ id, role }) => [id, role]), [[a, 'review'], [next, 'coding']]);
    assert.deepEqual(skipped, []);
    assert.deepEqual(runner.drain(Date.now(), plan).started, [a, next]);
    assert.ok(store.get(a).queuedAt);
    assert.equal(store.get(b).status, 'todo', 'a card outside the confirmed plan is not started');
    assert.deepEqual(runner.drain().started, [b], 'the next scheduled Drain takes it');
  } finally {
    stopAll();
  }
});

test('Start reports only blockers for an answered reviewer HOLD and can override QUEUE-HOLD', async () => {
  const host = { load: 1, disk: 500 };
  const fake = FLOW.replace("ct('merge', '0')", "ct('needs-input', 'Which option?')");
  const { store, runner, call, stopAll, bin } = await board({ fake, probes: hostProbes(host) });
  try {
    const { id } = store.create({ title: 'Resume review', repository: 'org/app', status: 'pr', pullRequestNumber: 12 });
    const review = runner.review(id);
    assert.ok(review?.id);
    for (let i = 0; i < 200 && store.getRun(review.id).status === 'running'; i++) await sleep(25);
    assert.equal(store.getRun(review.id).status, 'exited');
    assert.equal(store.get(id).heldFrom, 'pr');
    store.update(id, { description: 'Use the first option.' });
    writeFileSync(bin, FAKE);

    store.updateSettings({ limits: { verify: 1 } });
    cardInImplement(store, 'Occupy verify slot').advance();
    assert.ok(cardInImplement(store, 'Queue for verify').advance().queuedAt);
    store.updateSettings({ limits: { coding: 1 } });
    updateConditions(store, { maxParallel: 1, queueHold: 0 });
    const coding = store.create({ title: 'Occupy coding slot', repository: 'org/app' }).id;
    assert.ok(runner.run(coding)?.id);

    const start = (body) => call('POST', `/tasks/${id}/start`, body);
    const denied = await start({});
    assert.equal(denied.status, 409);
    assert.deepEqual([denied.body.blockers.map((b) => b.reason), denied.body.skipped], [['QUEUE-HOLD'], []]);
    assert.equal(isQueueHoldOnly(denied.body, id), true);

    host.load = 99;
    host.disk = 1;
    const hostBlocked = await start({ overrideHold: true });
    assert.equal(hostBlocked.status, 409);
    assert.deepEqual([hostBlocked.body.blockers.map((b) => b.reason), hostBlocked.body.skipped], [['LOAD-HIGH', 'DISK-LOW'], []]);
    host.load = 1;
    host.disk = 500;

    assert.equal((await start({ overrideHold: true })).status, 201);
    assert.equal(store.listActiveRuns().find((run) => run.taskId === id)?.kind, 'reviewer');
  } finally {
    stopAll();
  }
});

for (const [state, kind] of [['pr', 'reviewer'], ['verify', 'verifier']]) {
  test(`POST /run checks capacity and refreshes stale quota for a promoted ${kind} HOLD`, async () => {
    let cards = freshCards();
    const usage = { ...stubUsage(), get: () => ({ cards }), async refresh() {
      await sleep(1);
      this.refreshes += 1;
      cards = freshCards();
    } };
    const { store, runner, call, stopAll } = await board({ usage });
    updateConditions(store, { maxParallel: 1 });
    store.updateSettings({ limits: { [state]: 1 } });
    const task = cardInImplement(store, 'Resume held step', { pullRequestNumber: 12 });
    task.advance();
    const reviewer = { id: 'initial-review', taskId: task.id, agentId: 'reviewer:initial', kind: 'reviewer', status: 'running', startedAt: new Date().toISOString() };
    if (state === 'pr') {
      task.advance();
      store.saveRun(reviewer);
    }
    const held = store.needsInput(task.id, { agentId: state === 'pr' ? reviewer.agentId : task.agentId, question: 'Which option?' });
    assert.equal(held.heldFrom, state);
    if (state === 'pr') store.saveRun({ ...reviewer, status: 'exited' });
    const blocker = store.create({ title: 'Occupied slot', status: state });
    store.update(task.id, { description: 'Use the first option.' });
    assert.ok(store.resumeHeld(task.id, { agentId: task.agentId }).queuedAt);
    const coder = store.create({ title: 'Coding', repository: 'org/app' });
    try {
      store.update(blocker.id, { status: 'done' });
      store.promoteQueue();
      assert.deepEqual([store.get(task.id).heldFrom, task.queued()], [state, false]);
      const run = () => call('POST', `/tasks/${task.id}/run`, {});
      const occupied = { ...reviewer, id: 'occupied-step', taskId: blocker.id, agentId: 'agent:occupied', kind };
      store.saveRun(occupied);
      const denied = await run();
      assert.equal(denied.status, 409);
      assert.deepEqual(denied.body.blockers.map((b) => b.reason), ['MAX-PARALLEL']);
      assert.equal(usage.refreshes, 0);
      store.saveRun({ ...occupied, status: 'exited' });

      assert.equal(runner.run(coder.id).kind, 'coder');
      const readAt = new Date(Date.now() - 60 * 60_000).toISOString();
      cards = cards.map((card) => ({ ...card, readAt }));
      const result = await run();
      assert.equal(result.status, 201, JSON.stringify(result.body));
      assert.equal(result.body.kind, kind);
      assert.equal(usage.refreshes, 1);
    } finally {
      stopAll();
    }
  });
}

test('Drain respects maxAttempts when an answered reviewer HOLD cannot spawn', async () => {
  const fake = FLOW.replace("ct('merge', '0')", "ct('needs-input', 'Which option?')");
  const { store, runner, bin } = await board({ fake });
  const maxAttempts = 2;
  updateConditions(store, { maxAttempts });
  store.updateSettings({ limits: { pr: 1 } });
  const { id } = store.create({ title: 'Resume review', repository: 'org/app', status: 'pr', pullRequestNumber: 12 });
  const settle = async (run) => {
    for (let i = 0; i < 200 && store.getRun(run.id).status === 'running'; i++) await sleep(25);
    return store.getRun(run.id);
  };
  const initial = await settle(runner.review(id));
  assert.equal(initial.status, 'exited');
  assert.equal(store.get(id).heldFrom, 'pr');

  const blocker = store.create({ title: 'Occupied PR slot', status: 'pr' });
  store.update(id, { description: 'Use the first option.' });
  assert.ok(runner.run(id).queuedAt);
  store.update(blocker.id, { status: 'done' });
  rmSync(bin);

  for (let i = 0; i < maxAttempts; i++) {
    runner.drain();
    const [run] = store.listActiveRuns();
    assert.equal(run?.kind, 'reviewer');
    assert.equal(run.pid, null);
    assert.equal((await settle(run)).status, 'failed');
  }
  runner.drain();
  assert.equal(store.listRuns(id).length, 1 + maxAttempts);
});

test('Drain reviews a persisted PR card with a stale verify resume marker', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'drain-legacy-'));
  dirs.push(dir);
  const storePath = join(dir, 'board.db');
  const { store, runner, stopAll } = await board({ storePath });
  const task = store.create({ title: 'Legacy resume', repository: 'org/app', status: 'pr', pullRequestNumber: 12 });
  const db = new DatabaseSync(storePath);
  db.prepare('UPDATE tasks SET data = ? WHERE id = ?').run(JSON.stringify({ ...task, heldFrom: 'verify' }), task.id);
  db.close();
  try {
    assert.equal(store.get(task.id).heldFrom, null);
    assert.deepEqual(runner.previewDrain().plan.map(({ id, action }) => [id, action]), [[task.id, 'review']]);
    assert.deepEqual(runner.drain().reviews, [task.id]);
    assert.deepEqual(runner.drain().reviews, []);
    assert.equal(store.listRuns(task.id).length, 1);
  } finally {
    stopAll();
  }
});

test('pr reads the quota of the model that reviews: a non-Claude prModel is reviewed by Opus', async () => {
  const cards = freshCards();
  const { store } = await board({ usage: { get: () => ({ cards }) } });
  const inPr = (title, over) => {
    for (const c of cards) c.fiveHour.percent = c.id === over ? 99 : 0;
    const x = cardInImplement(store, title, { prModel: 'gpt-6.3-astra' });
    store.update(x.id, { prFiles: [`${title}.js`] });
    x.advance();
    x.advance();
    assert.equal(store.get(x.id).status, 'pr');
    return x.queued();
  };
  assert.equal(inPr('codex-over', 'codex'), false);
  assert.equal(inPr('claude-over', 'claude'), true);
});
