import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { runInNewContext } from 'node:vm';
import { createServer } from '../server.js';
import { openStore } from '../src/store.js';
import { createRunner } from '../src/runner.js';
import { createScheduler } from '../src/scheduler.js';
import { readConditions } from '../src/conditions.js';
import { forceStartInfo, formatForceTooltip, isForceableStartError, isQueueHoldOnly } from '../public/board.js';
import { quotaId } from '../public/control.js';
import { changes } from '../public/edits.js';
import { stubUsage, freshCards } from './helpers.js';

const FAKE = `#!/usr/bin/env node
console.log(JSON.stringify({ type: 'system' }));
setInterval(() => {}, 1000);
`;

const dirs = [];
const servers = [];
after(() => {
  for (const s of servers) s.close();
  try { execFileSync('pkill', ['-f', 'fake-force-sleeper.mjs']); } catch { /* none left */ }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function board({ probes = {}, usage = stubUsage(), fake = FAKE, env = process.env } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'force-start-')));
  dirs.push(dir);
  const bin = join(dir, 'fake-force-sleeper.mjs');
  writeFileSync(bin, fake);
  chmodSync(bin, 0o755);
  const repo = join(dir, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo });
  const store = openStore(':memory:');
  store.updateSettings({ repositories: { 'org/app': { path: repo } } });
  process.env.CT_BIN = join(import.meta.dirname, '..', 'bin', 'ct');
  let port;
  const runner = createRunner(store, {
    claudeBin: bin, codexBin: bin, agyBin: bin, runsDir: join(dir, 'runs'), killGraceMs: 100, usage,
    probes: { load: () => 1, freeDiskGb: () => 500, heavyLockAlert: () => null, cleanupMerged: () => [], mergeReviewed: async () => {}, prHead: () => 'a'.repeat(40), prDiff: () => '', ...probes },
    env, boardUrl: () => `http://localhost:${port}`,
  });
  const scheduler = createScheduler(store, { checkup: () => runner.tick(), drain: () => runner.drain() }, { autoStart: false });
  const server = createServer(store, usage, { get: () => ({}) }, runner, scheduler);
  servers.push(server);
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  const base = `http://localhost:${port}/api`;
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: res.status === 204 ? null : await res.json() };
  };
  const stopAll = () => store.listRuns().filter((r) => ['running', 'paused'].includes(r.status)).forEach((r) => runner.stop(r.taskId, { force: true }));
  return { store, runner, scheduler, server, call, stopAll, repo, dir };
}

function httpRequest(server, { method, url, headers = {}, body = null, encrypted = false, remoteAddress = '127.0.0.1' }) {
  return new Promise((resolve) => {
    const payload = body == null ? '' : JSON.stringify(body);
    const req = Readable.from(payload ? [Buffer.from(payload)] : []);
    req.method = method;
    req.url = url;
    req.headers = { host: 'localhost', ...(body != null && { 'content-type': 'application/json' }), ...headers };
    req.socket = { encrypted, remoteAddress };
    let statusCode = 200;
    let raw = '';
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      writeHead(code, h = {}) { statusCode = this.statusCode = code; for (const [k, v] of Object.entries(h)) this.headers[k.toLowerCase()] = v; },
      end(chunk = '') {
        raw += chunk;
        resolve({ status: statusCode, body: raw ? JSON.parse(raw) : null });
      },
      once() {},
      on() {},
    };
    server.emit('request', req, res);
  });
}

// Helper to mark a card queued in a working state (via store advance/rework when slot is full).
function seedRunningCoder(store, runner, title = 'occupant') {
  const t = store.create({ title, repository: 'org/app', priority: 'normal' });
  const r = runner.run(t.id);
  return { task: store.get(t.id), run: r };
}

test('force-start works on every state (todo, explore, plan, implement/rework, verify, pr) when slots are full without evicting active work', async (t) => {
  const b = await board();
  t.after(b.stopAll);
  await b.call('PATCH', '/settings', { limits: { coding: 1, verify: 1, pr: 1 } });
  await b.call('PATCH', '/claim-conditions', { maxParallel: 1 });

  // Fill coding (1/1), verify (1/1), and pr (1/1) with active cards.
  const occCoding = seedRunningCoder(b.store, b.runner, 'coding occupant');
  const occVerify = b.store.create({ title: 'verify occupant', repository: 'org/app', status: 'verify' });
  const occPr = b.store.create({ title: 'pr occupant', repository: 'org/app', status: 'pr', pullRequestNumber: 10, prFiles: ['src/shared.js'] });

  // 1. todo (high, coding 1/1 & maxParallel 1/1) -> force-start claims into explore and starts Coder
  const todoCard = b.store.create({ title: 'urgent todo', repository: 'org/app', priority: 'high' });
  const rTodo = await b.call('POST', `/tasks/${todoCard.id}/force-start`, {});
  assert.equal(rTodo.status, 201);
  assert.deepEqual([rTodo.body.kind, rTodo.body.forced, rTodo.body.status], ['coder', true, 'running']);
  assert.deepEqual([b.store.get(todoCard.id).status, b.store.get(todoCard.id).queuedAt], ['explore', null]);
  assert.equal(b.store.get(occCoding.task.id).status, 'explore');
  assert.equal(b.store.getRun(occCoding.run.id).status, 'running', 'occupant coder is never evicted');

  // 2. queued explore (via answered HOLD when coding is full) -> force-start unqueues and starts Coder
  const expCard = b.store.create({ title: 'queued explore', repository: 'org/app', priority: 'high' });
  const expAgent = `ct:${expCard.id.slice(0, 8)}`;
  b.store.claimById(expCard.id, { agentId: expAgent }, Date.now(), { force: true });
  b.store.needsInput(expCard.id, { agentId: expAgent, question: 'confirm?' });
  b.store.update(expCard.id, { description: 'confirmed' });
  b.store.resumeHeld(expCard.id, { agentId: expAgent }); // queues in explore because coding is full (2/1)
  assert.equal(b.store.get(expCard.id).status, 'explore');
  assert.ok(b.store.get(expCard.id).queuedAt);
  const rExp = await b.call('POST', `/tasks/${expCard.id}/force-start`, {});
  assert.equal(rExp.status, 201);
  assert.deepEqual([rExp.body.kind, rExp.body.forced], ['coder', true]);
  assert.equal(b.store.get(expCard.id).queuedAt, null);

  // 3. queued plan (via answered HOLD from plan) -> force-start unqueues and starts Coder in plan
  const planCard = b.store.create({ title: 'queued plan', repository: 'org/app', priority: 'critical' });
  const planAgent = `ct:${planCard.id.slice(0, 8)}`;
  b.store.claimById(planCard.id, { agentId: planAgent }, Date.now(), { force: true });
  b.store.advance(planCard.id, { agentId: planAgent }); // explore -> plan
  b.store.needsInput(planCard.id, { agentId: planAgent, question: 'plan ok?' });
  b.store.update(planCard.id, { description: 'ok' });
  b.store.resumeHeld(planCard.id, { agentId: planAgent }); // queues in plan
  assert.equal(b.store.get(planCard.id).status, 'plan');
  assert.ok(b.store.get(planCard.id).queuedAt);
  const rPlan = await b.call('POST', `/tasks/${planCard.id}/force-start`, {});
  assert.equal(rPlan.status, 201);
  assert.deepEqual([rPlan.body.kind, rPlan.body.forced], ['coder', true]);
  assert.equal(b.store.get(planCard.id).queuedAt, null);

  // 4. queued implement rework -> force-start unqueues and starts Coder round 2 with Verifier findings
  const impCard = b.store.create({ title: 'queued rework', repository: 'org/app', priority: 'high' });
  const impAgent = `ct:${impCard.id.slice(0, 8)}`;
  b.store.claimById(impCard.id, { agentId: impAgent }, Date.now(), { force: true });
  b.store.advance(impCard.id, { agentId: impAgent }); // plan
  b.store.advance(impCard.id, { agentId: impAgent }); // implement
  b.store.advance(impCard.id, { agentId: impAgent }); // verify (queued)
  b.store.saveRun({ id: 'ver-rw-1', taskId: impCard.id, kind: 'verifier', agentId: impAgent, round: 1, status: 'exited', startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), verdict: { score: 5, result: 'REWORK', findings: 'Fix edge case X' } });
  b.store.rework(impCard.id, { agentId: impAgent }); // implement (queued because coding is full)
  assert.equal(b.store.get(impCard.id).status, 'implement');
  assert.ok(b.store.get(impCard.id).queuedAt);
  const rImp = await b.call('POST', `/tasks/${impCard.id}/force-start`, {});
  assert.equal(rImp.status, 201);
  assert.deepEqual([rImp.body.kind, rImp.body.round, rImp.body.forced], ['coder', 2, true]);
  assert.equal(b.store.get(impCard.id).queuedAt, null);
  assert.match(readFileSync(rImp.body.briefPath, 'utf8'), /Rework round 2[\s\S]*Fix edge case X/);

  // 5. queued verify -> force-start unqueues and starts Verifier (verify active exceeds 1/1 -> 2/1)
  const verCard = b.store.create({ title: 'queued verify', repository: 'org/app', priority: 'high' });
  const verAgent = `ct:${verCard.id.slice(0, 8)}`;
  b.store.claimById(verCard.id, { agentId: verAgent }, Date.now(), { force: true });
  b.store.advance(verCard.id, { agentId: verAgent });
  b.store.advance(verCard.id, { agentId: verAgent });
  b.store.advance(verCard.id, { agentId: verAgent }); // verify (queued because occVerify holds 1/1)
  assert.equal(b.store.get(verCard.id).status, 'verify');
  assert.ok(b.store.get(verCard.id).queuedAt);
  const rVer = await b.call('POST', `/tasks/${verCard.id}/force-start`, {});
  assert.equal(rVer.status, 201);
  assert.deepEqual([rVer.body.kind, rVer.body.forced], ['verifier', true]);
  assert.equal(b.store.get(verCard.id).queuedAt, null);
  assert.equal(b.store.get(occVerify.id).status, 'verify');
  assert.equal(b.store.get(occVerify.id).queuedAt, null);

  // 6. queued pr (full 1/1 AND overlapping src/shared.js) -> review-target?force=1 + force-start starts PR Review Agent
  const prCard = b.store.create({ title: 'queued pr', repository: 'org/app', priority: 'high', pullRequestNumber: 77, prFiles: ['src/shared.js'] });
  const prAgent = `ct:${prCard.id.slice(0, 8)}`;
  b.store.claimById(prCard.id, { agentId: prAgent }, Date.now(), { force: true });
  b.store.advance(prCard.id, { agentId: prAgent });
  b.store.advance(prCard.id, { agentId: prAgent });
  b.store.advance(prCard.id, { agentId: prAgent }); // verify
  b.store.advance(prCard.id, { agentId: prAgent }); // pr (queued)
  assert.equal(b.store.get(prCard.id).status, 'pr');
  assert.ok(b.store.get(prCard.id).queuedAt);
  // Normal review-target refuses queued card; force=1 returns target.
  assert.equal((await b.call('GET', `/tasks/${prCard.id}/review-target`)).status, 409);
  const targetRes = await b.call('GET', `/tasks/${prCard.id}/review-target?force=1`);
  assert.equal(targetRes.status, 200);
  assert.deepEqual(targetRes.body, { repository: 'org/app', pullRequestNumber: 77, head: 'a'.repeat(40) });
  // Missing or mismatched target is refused (409) and card stays queued.
  assert.equal((await b.call('POST', `/tasks/${prCard.id}/force-start`, {})).status, 409);
  assert.equal((await b.call('POST', `/tasks/${prCard.id}/force-start`, { ...targetRes.body, head: 'b'.repeat(40) })).status, 409);
  assert.ok(b.store.get(prCard.id).queuedAt);
  // Confirmed target succeeds, unqueues past slot limit AND PR overlap without evicting occPr.
  const rPr = await b.call('POST', `/tasks/${prCard.id}/force-start`, targetRes.body);
  assert.equal(rPr.status, 201);
  assert.deepEqual([rPr.body.kind, rPr.body.forced], ['reviewer', true]);
  assert.equal(b.store.get(prCard.id).queuedAt, null);
  assert.equal(b.store.get(occPr.id).status, 'pr');
  assert.equal(b.store.get(occPr.id).queuedAt, null);
});

test('todo card with answered HOLD (heldFrom) resumes its held step on force-start even when slot and queue are full', async (t) => {
  const b = await board();
  t.after(b.stopAll);
  await b.call('PATCH', '/settings', { limits: { coding: 1, verify: 1, pr: 1 }, queueLimit: 1 });
  b.store.create({ title: 'v-occ', repository: 'org/app', status: 'verify' });
  b.store.create({ title: 'p-occ', repository: 'org/app', status: 'pr', pullRequestNumber: 1, prFiles: ['a.js'] });

  // Answered verify HOLD with kept worktree
  const heldVer = b.store.create({ title: 'held verify', repository: 'org/app', priority: 'high' });
  const r1 = b.runner.run(heldVer.id);
  b.runner.stop(heldVer.id, { force: true });
  for (let i = 0; i < 60 && b.store.getRun(r1.id).status !== 'stopped'; i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(b.store.getRun(r1.id).status, 'stopped');
  const vAgent = `ct:${heldVer.id.slice(0, 8)}`;
  b.store.claimById(heldVer.id, { agentId: vAgent }, Date.now(), { force: true });
  b.store.advance(heldVer.id, { agentId: vAgent });
  b.store.advance(heldVer.id, { agentId: vAgent });
  b.store.advance(heldVer.id, { agentId: vAgent }); // verify (queued; also fills queueLimit 1/1)
  b.store.needsInput(heldVer.id, { agentId: vAgent, question: 'check?' });
  b.store.update(heldVer.id, { description: 'answered' });
  // Fill queueLimit 1/1 with another card
  const qFiller = b.store.create({ title: 'q-fill', repository: 'org/app' });
  const qAgent = `ct:${qFiller.id.slice(0, 8)}`;
  b.store.claimById(qFiller.id, { agentId: qAgent }, Date.now(), { force: true });
  b.store.advance(qFiller.id, { agentId: qAgent });
  b.store.advance(qFiller.id, { agentId: qAgent });
  b.store.advance(qFiller.id, { agentId: qAgent }); // verify queued (queue 1/1)

  const res = await b.call('POST', `/tasks/${heldVer.id}/force-start`, {});
  assert.equal(res.status, 201);
  assert.deepEqual([res.body.kind, res.body.forced], ['verifier', true]);
  assert.deepEqual([b.store.get(heldVer.id).status, b.store.get(heldVer.id).queuedAt], ['verify', null]);
  assert.ok(r1);
});

test('force-start bypasses every blocker group: counts, host, quota, family cap, main-red, repo-allowlist, min-priority, last-run-failed, PR overlap', async (t) => {
  const host = { load: 99, freeDiskGb: 1 };
  let quotaCards = [{ id: 'claude', fiveHour: { percent: 99 }, sevenDay: { percent: 99 }, readAt: new Date().toISOString() }];
  const usage = { get: () => ({ cards: quotaCards }), refresh() {}, pending: () => null };
  const b = await board({ probes: { load: () => host.load, freeDiskGb: () => host.freeDiskGb }, usage });
  t.after(b.stopAll);

  // Set extreme limits across every category simultaneously:
  // coding=1, queueLimit=1, maxParallel=1, queueHold=0, maxLoad=5, minFreeDiskGb=100,
  // quotaDrainPercent=50, quotaMaxPercent=60, familyCaps={claude:0}, minPriority='critical', repositories=['org/other'].
  await b.call('PATCH', '/settings', { limits: { coding: 1, pr: 2 }, queueLimit: 1 });
  await b.call('PATCH', '/claim-conditions', {
    maxParallel: 1, queueHold: 0, maxLoad: 5, minFreeDiskGb: 100,
    quotaDrainPercent: 50, quotaMaxPercent: 60, familyCaps: { claude: 0 },
    minPriority: 'critical', repositories: ['org/other'],
  });
  // Report main-red on org/app
  await b.call('POST', '/main-red', { agentId: 'a1', repository: 'org/app', test: 'unit', alone: true });
  // Occupy coding slot + queue slot
  const occ = b.store.create({ title: 'occ', repository: 'org/app', status: 'explore' });
  const qCard = b.store.create({ title: 'q-hold', repository: 'org/app', priority: 'normal' });
  const qa = `ct:${qCard.id.slice(0, 8)}`;
  b.store.claimById(qCard.id, { agentId: qa }, Date.now(), { force: true });
  b.store.advance(qCard.id, { agentId: qa });
  b.store.advance(qCard.id, { agentId: qa });
  b.store.advance(qCard.id, { agentId: qa }); // queued in verify (triggers QUEUE-HOLD and QUEUE-FULL)

  // High card with LAST-RUN-FAILED
  const card = b.store.create({ title: 'blocked high', repository: 'org/app', priority: 'high' });
  b.store.saveRun({ id: 'prev-fail', taskId: card.id, kind: 'coder', round: 1, status: 'failed', error: 'boom', startedAt: new Date().toISOString(), endedAt: new Date().toISOString() });

  // Normal Start is blocked by all of these.
  assert.equal((await b.call('POST', `/tasks/${card.id}/start`, {})).status, 409);

  // Force-start bypasses ALL of them (QUOTA 99%, LOAD-HIGH, DISK-LOW, CODING-FULL, QUEUE-HOLD, QUEUE-FULL, FAMILY-CAP 0, MAIN-RED, REPO-NOT-ALLOWED, BELOW-MIN-PRIORITY, LAST-RUN-FAILED)!
  const res = await b.call('POST', `/tasks/${card.id}/force-start`, {});
  assert.equal(res.status, 201);
  assert.deepEqual([res.body.kind, res.body.forced], ['coder', true]);
  assert.equal(b.store.get(card.id).status, 'explore');
  assert.equal(b.store.get(occ.id).status, 'explore');

  // Also test QUOTA-DRAIN, QUOTA-STALE, QUOTA-UNKNOWN on separate high cards
  for (const [label, cards] of [
    ['QUOTA-DRAIN', [{ id: 'claude', fiveHour: { percent: 55 }, sevenDay: { percent: 0 }, readAt: new Date().toISOString() }]],
    ['QUOTA-STALE', [{ id: 'claude', fiveHour: { percent: 10 }, sevenDay: { percent: 0 }, readAt: new Date(Date.now() - 45 * 60_000).toISOString() }]],
    ['QUOTA-UNKNOWN', []],
  ]) {
    quotaCards = cards;
    const c2 = b.store.create({ title: `high ${label}`, repository: 'org/app', priority: 'high' });
    assert.equal((await b.call('POST', `/tasks/${c2.id}/start`, {})).status, 409, `${label} blocks normal Start`);
    const r2 = await b.call('POST', `/tasks/${c2.id}/force-start`, {});
    assert.equal(r2.status, 201, `${label} is bypassed by force-start`);
  }

  // PR overlap bypass even when pr slot has room (2/2 limit, only 1 active, overlapping prFiles)
  await b.call('PATCH', '/settings', { queueLimit: null });
  b.store.create({ title: 'pr-a', repository: 'org/app', status: 'pr', pullRequestNumber: 1, prFiles: ['src/overlap.js'] });
  await b.call('PATCH', '/settings', { queueLimit: 1 });
  const prB = b.store.create({ title: 'pr-b', repository: 'org/app', priority: 'high', pullRequestNumber: 2, prFiles: ['src/overlap.js'] });
  const pba = `ct:${prB.id.slice(0, 8)}`;
  b.store.claimById(prB.id, { agentId: pba }, Date.now(), { force: true });
  b.store.advance(prB.id, { agentId: pba });
  b.store.advance(prB.id, { agentId: pba });
  b.store.advance(prB.id, { agentId: pba });
  b.store.advance(prB.id, { agentId: pba }); // queued in pr due to overlap (and host/quota)
  assert.ok(b.store.get(prB.id).queuedAt);
  const target = (await b.call('GET', `/tasks/${prB.id}/review-target?force=1`)).body;
  const rPr = await b.call('POST', `/tasks/${prB.id}/force-start`, target);
  assert.equal(rPr.status, 201);
  assert.equal(b.store.get(prB.id).queuedAt, null);
});

test('force-start never bypasses normal/low priority, read-only token, AGENT-ACTIVE, HOLD, NEED INPUT, NO-REPO-PROFILE, UNSUPPORTED-MODEL, AUTHMODE-NOENV, missing PR, pendingMerge or expected mismatch', async (t) => {
  const b = await board({ env: { ...process.env, ANTHROPIC_API_KEY: '' } });
  t.after(b.stopAll);

  // 1. normal & low priority -> 403 and card untouched
  for (const priority of ['normal', 'low']) {
    const task = b.store.create({ title: `${priority} card`, repository: 'org/app', priority });
    const before = b.store.get(task.id);
    const res = await b.call('POST', `/tasks/${task.id}/force-start`, {});
    assert.equal(res.status, 403);
    assert.deepEqual(b.store.get(task.id), before);
    assert.equal(b.store.listRuns(task.id).length, 0);
  }

  // 2. read-only token -> 403 and card untouched
  const roCard = b.store.create({ title: 'high ro', repository: 'org/app', priority: 'high' });
  const { read: readToken } = b.store.getConfig('tokens');
  const roRes = await httpRequest(b.server, {
    method: 'POST', url: `/api/tasks/${roCard.id}/force-start`, body: {},
    encrypted: true, remoteAddress: '192.0.2.10', headers: { authorization: `Bearer ${readToken}` },
  });
  assert.equal(roRes.status, 403);
  assert.equal(b.store.get(roCard.id).status, 'todo');

  // 3. HOLD & NEED INPUT -> 409
  const holdCard = b.store.create({ title: 'high hold', repository: 'org/app', priority: 'high', description: 'HOLD wait for owner' });
  assert.equal((await b.call('POST', `/tasks/${holdCard.id}/force-start`, {})).status, 409);
  assert.equal(b.store.get(holdCard.id).status, 'todo');

  const needCard = b.store.create({ title: 'high need', repository: 'org/app', priority: 'high' });
  const na = `ct:${needCard.id.slice(0, 8)}`;
  b.store.claimById(needCard.id, { agentId: na });
  b.store.needsInput(needCard.id, { agentId: na, question: 'which option?' });
  assert.equal((await b.call('POST', `/tasks/${needCard.id}/force-start`, {})).status, 409);
  assert.equal(b.store.get(needCard.id).status, 'todo');

  // 4. NO-REPO-PROFILE -> 400
  const noRepo = b.store.create({ title: 'no profile', repository: 'org/unregistered', priority: 'high' });
  assert.equal((await b.call('POST', `/tasks/${noRepo.id}/force-start`, {})).status, 400);
  assert.equal(b.store.get(noRepo.id).status, 'todo');

  // 5. UNSUPPORTED-MODEL -> 400
  const badModel = b.store.create({ title: 'bad model', repository: 'org/app', priority: 'high', codingModel: 'unknown-model-9' });
  assert.equal((await b.call('POST', `/tasks/${badModel.id}/force-start`, {})).status, 400);
  assert.equal(b.store.get(badModel.id).status, 'todo');

  // 6. AUTHMODE-NOENV -> 400
  await b.call('PATCH', '/settings', { authModes: { claude: 'api-key' } });
  const noEnv = b.store.create({ title: 'no key', repository: 'org/app', priority: 'high', codingModel: 'claude-sonnet-5-5' });
  assert.equal((await b.call('POST', `/tasks/${noEnv.id}/force-start`, {})).status, 400);
  assert.equal(b.store.get(noEnv.id).status, 'todo');
  await b.call('PATCH', '/settings', { authModes: { claude: 'subscription' } });

  // 7. Missing PR -> 409
  const noPr = b.store.create({ title: 'no pr', repository: 'org/app', priority: 'high', status: 'pr' });
  assert.equal((await b.call('POST', `/tasks/${noPr.id}/force-start`, {})).status, 409);

  // 8. pendingMerge -> 409 on both review-target?force=1 and force-start
  const pmPr = b.store.create({ title: 'pending merge', repository: 'org/app', priority: 'high', status: 'pr', pullRequestNumber: 88 });
  b.store.saveRun({ id: 'rev-pm', taskId: pmPr.id, kind: 'reviewer', status: 'exited', startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), pendingMerge: { repository: 'org/app', pullRequestNumber: 88, head: 'a'.repeat(40), reviewerDefects: 0 } });
  assert.equal((await b.call('GET', `/tasks/${pmPr.id}/review-target?force=1`)).status, 409);
  assert.equal((await b.call('POST', `/tasks/${pmPr.id}/force-start`, { repository: 'org/app', pullRequestNumber: 88, head: 'a'.repeat(40) })).status, 409);

  // 9. expected mismatch -> 409 and card unchanged
  const expCard = b.store.create({ title: 'expected check', repository: 'org/app', priority: 'high' });
  assert.equal((await b.call('POST', `/tasks/${expCard.id}/force-start`, { expected: { title: 'stale title' } })).status, 409);
  assert.equal(b.store.get(expCard.id).status, 'todo');

  // 10. AGENT-ACTIVE -> 409
  const activeCard = b.store.create({ title: 'active card', repository: 'org/app', priority: 'high' });
  assert.equal((await b.call('POST', `/tasks/${activeCard.id}/force-start`, {})).status, 201);
  assert.equal((await b.call('POST', `/tasks/${activeCard.id}/force-start`, {})).status, 409);

  // 11. claimed by another agent -> 409
  for (const status of ['implement', 'verify']) {
    const other = b.store.create({ title: `other ${status}`, repository: 'org/app', priority: 'high' });
    b.store.claimById(other.id, { agentId: 'someone-else' }, Date.now(), { force: true });
    for (const s of ['plan', 'implement', 'verify'].slice(0, status === 'verify' ? 3 : 2)) assert.equal(b.store.advance(other.id, { agentId: 'someone-else' }).status, s);
    assert.equal((await b.call('POST', `/tasks/${other.id}/force-start`, {})).status, 409);
    assert.equal(b.store.listRuns(other.id).length, 0);
  }

  // 12. done -> 409
  const doneCard = b.store.create({ title: 'done card', repository: 'org/app', priority: 'critical', status: 'done' });
  assert.equal((await b.call('POST', `/tasks/${doneCard.id}/force-start`, {})).status, 409);
});

test('failed agent start rolls back cleanly so the card never stays holding a slot without an agent', async (t) => {
  const b = await board();
  t.after(b.stopAll);
  await b.call('PATCH', '/settings', { limits: { coding: 1, verify: 1 }, repositories: { 'org/broken': { path: join(b.dir, 'does-not-exist') } } });

  // Broken repo in todo -> stays todo (does not occupy coding slot)
  const todoBroken = b.store.create({ title: 'broken todo', repository: 'org/broken', priority: 'high' });
  const r1 = await b.call('POST', `/tasks/${todoBroken.id}/force-start`, {});
  assert.equal(r1.status, 500);
  assert.deepEqual([b.store.get(todoBroken.id).status, b.store.get(todoBroken.id).claimedBy], ['todo', null]);

  // Broken repo queued in verify -> stays queued with original queuedAt (does not occupy verify slot)
  b.store.create({ title: 'v-occ', repository: 'org/app', status: 'verify' });
  const verBroken = b.store.create({ title: 'broken verify', repository: 'org/broken', priority: 'high' });
  const va = `ct:${verBroken.id.slice(0, 8)}`;
  b.store.claimById(verBroken.id, { agentId: va }, Date.now(), { force: true });
  b.store.advance(verBroken.id, { agentId: va });
  b.store.advance(verBroken.id, { agentId: va });
  b.store.advance(verBroken.id, { agentId: va }); // queued in verify
  const origQueuedAt = b.store.get(verBroken.id).queuedAt;
  assert.ok(origQueuedAt);
  const r2 = await b.call('POST', `/tasks/${verBroken.id}/force-start`, {});
  assert.equal(r2.status, 500);
  assert.equal(b.store.get(verBroken.id).queuedAt, origQueuedAt, 'card remains queued and holds no verify slot');
});

// Moves a new card to the given step the way the board does; it is queued there when the state is full.
function cardAt(b, step, fields = {}) {
  const task = b.store.create({ title: `card at ${step}`, repository: 'org/app', priority: 'high', ...fields });
  const agentId = `ct:${task.id.slice(0, 8)}`;
  b.store.claimById(task.id, { agentId }, Date.now(), { force: true });
  for (const s of ['plan', 'implement', 'verify', 'pr'].slice(0, ['explore', 'plan', 'implement', 'verify', 'pr'].indexOf(step))) assert.equal(b.store.advance(task.id, { agentId }).status, s);
  return { id: task.id, agentId };
}
const until = async (ok) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(ok());
};
const removeCli = (b) => rmSync(join(b.dir, 'fake-force-sleeper.mjs'));
const restoreCli = (b) => { writeFileSync(join(b.dir, 'fake-force-sleeper.mjs'), FAKE); chmodSync(join(b.dir, 'fake-force-sleeper.mjs'), 0o755); };
const placeOf = (task) => Object.fromEntries(['status', 'queuedAt', 'heldFrom', 'claimedBy', 'attemptCount', 'statusHistory'].map((k) => [k, task[k]]));
const active = (b, status) => b.store.list().filter((t) => t.status === status && !t.queuedAt).length;
const PR = { repository: 'org/app', pullRequestNumber: 7, head: 'a'.repeat(40) };

for (const [step, maxAttempts] of ['implement', 'verify', 'pr'].flatMap((s) => [[s, 2], [s, null]])) {
  test(`a missing agent CLI puts a force-started queued ${step} card back in its queue, and no attempt is used (maxAttempts ${maxAttempts})`, async (t) => {
    const b = await board();
    t.after(b.stopAll);
    await b.call('PATCH', '/settings', { limits: { coding: 1, verify: 1, pr: 1 } });
    await b.call('PATCH', '/claim-conditions', { maxAttempts });
    const occupant = b.store.create({ title: 'occupant', repository: 'org/app', status: step, ...(step === 'pr' && { pullRequestNumber: 1, prFiles: ['a.js'] }) });
    const { id, agentId } = cardAt(b, step === 'implement' ? 'verify' : step, step === 'pr' ? { pullRequestNumber: 7, prFiles: ['b.js'] } : {});
    const at = new Date().toISOString();
    b.store.saveRun({ id: 'c1', taskId: id, kind: 'coder', agentId, round: 1, status: 'exited', startedAt: new Date(Date.now() - 1000).toISOString(), endedAt: at });
    if (step === 'implement') {
      b.store.saveRun({ id: 'v1', taskId: id, kind: 'verifier', agentId, round: 1, status: 'exited', startedAt: at, endedAt: at, verdict: { score: 5, result: 'REWORK', findings: 'x' } });
      b.store.rework(id, { agentId });
    }
    const before = placeOf(b.store.get(id));
    assert.deepEqual([before.status, Boolean(before.queuedAt)], [step, true]);

    removeCli(b);
    for (let i = 1; i <= 2; i++) {
      const res = await b.call('POST', `/tasks/${id}/force-start`, step === 'pr' ? PR : {});
      assert.equal(res.status, 201);
      await until(() => b.store.getRun(res.body.id).status === 'failed');
      assert.deepEqual(placeOf(b.store.get(id)), before);
      assert.equal(b.store.get(id).needsInput ?? null, null);
      assert.equal(active(b, step), 1);
    }
    assert.match(b.store.get(id).lastError, /agent exited with code -1/, 'the failure stays recorded on the card');

    // The slot frees: the normal rules start the card, which the two failed forces did not use up.
    restoreCli(b);
    b.store.delete(occupant.id);
    b.store.promoteQueue();
    b.runner.drain();
    const run = b.store.listRuns(id).find((r) => r.status === 'running');
    assert.deepEqual([b.store.get(id).queuedAt, run?.kind, run?.forced], [null, { implement: 'coder', verify: 'verifier', pr: 'reviewer' }[step], undefined]);
  });
}

for (const step of ['implement', 'verify', 'pr']) {
  test(`a missing agent CLI puts a force-started todo card held from ${step} back in todo with heldFrom`, async (t) => {
    const b = await board();
    t.after(b.stopAll);
    await b.call('PATCH', '/settings', { limits: { coding: 1, verify: 1, pr: 1 } });
    const { id, agentId } = cardAt(b, step, step === 'pr' ? { pullRequestNumber: 7, prFiles: ['b.js'] } : {});
    execFileSync('git', ['worktree', 'add', '-q', '-b', `tp/${id.slice(0, 8)}`, join(b.repo, '.claude', 'worktrees', `tp-${id.slice(0, 8)}`)], { cwd: b.repo });
    const at = new Date().toISOString();
    b.store.saveRun({ id: 'c2', taskId: id, kind: 'coder', agentId, round: 2, status: 'exited', startedAt: at, endedAt: at });
    if (step === 'pr') b.store.saveRun({ id: 'r1', taskId: id, kind: 'reviewer', agentId: 'reviewer:1', round: 2, status: 'running', startedAt: at });
    assert.ok(b.store.needsInput(id, { agentId: step === 'pr' ? 'reviewer:1' : agentId, question: 'ok?' }));
    if (step === 'pr') b.store.saveRun({ ...b.store.getRun('r1'), status: 'exited', endedAt: at });
    b.store.update(id, { description: 'yes' });
    b.store.create({ title: 'occupant', repository: 'org/app', status: step, ...(step === 'pr' && { pullRequestNumber: 1, prFiles: ['a.js'] }) });
    const before = placeOf(b.store.get(id));
    assert.deepEqual([before.status, before.heldFrom], ['todo', step]);

    if (step === 'pr') {
      // The held review still refuses another commit and a merge that is not confirmed.
      assert.equal((await b.call('POST', `/tasks/${id}/force-start`, { ...PR, head: 'b'.repeat(40) })).status, 409);
      b.store.saveRun({ ...b.store.getRun('r1'), pendingMerge: PR });
      assert.equal((await b.call('POST', `/tasks/${id}/force-start`, {})).status, 409);
      b.store.saveRun({ ...b.store.getRun('r1'), pendingMerge: null });
      assert.deepEqual(placeOf(b.store.get(id)), before);
    }
    removeCli(b);
    const res = await b.call('POST', `/tasks/${id}/force-start`, {});
    assert.deepEqual([res.status, res.body.kind], [201, { implement: 'coder', verify: 'verifier', pr: 'reviewer' }[step]]);
    await until(() => b.store.getRun(res.body.id).status === 'failed');
    assert.deepEqual(placeOf(b.store.get(id)), before);
    assert.equal(active(b, step), 1);
    assert.equal(b.runner.evaluate().skipped.find((s) => s.id === id)?.reason === 'LAST-RUN-FAILED', false, 'the force that never ran does not block Drain');
  });
}

test('the task dialog Force start survives a check-up heartbeat and still refuses a real change', async (t) => {
  const b = await board();
  t.after(b.stopAll);
  await b.call('PATCH', '/settings', { limits: { verify: 1 } });
  b.store.create({ title: 'occupant', repository: 'org/app', status: 'verify' });
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const force = async (id, opened) => {
    const shown = Object.fromEntries(['title', 'priority', 'description', 'codingModel', 'status'].map((f) => [f, opened[f] ?? '']));
    const error = {};
    const context = {
      form: { reportValidity: () => true, elements: { status: { value: shown.status } } }, dialog: { open: true }, editingId: id, tasks: [opened],
      originalTask: { ...shown }, initialValues: { ...shown }, taskValues: () => ({ ...shown }), changes, runsByTask: new Map(), openedAt: opened.updatedAt,
      $: (s) => (s === '#form-error' ? error : {}), updateStartLabel() {}, clearDraft() {}, showToast() {}, load() {}, loadRunner() {}, openLog() {},
      isQueueHoldOnly, isForceableStartError, formatForceTooltip,
      api: async (method, path, body) => {
        const res = await b.call(method, path, structuredClone(body));
        if (res.status >= 400) throw Object.assign(new Error(res.body.error), { data: res.body });
        return res.body;
      },
    };
    await runInNewContext(
      app.slice(app.indexOf('async function agentAction'), app.indexOf('// A Stop'))
      + app.slice(app.indexOf('async function saveEdits'), app.indexOf('let openedAt;'))
      + "\nagentAction('force-start', editingId, { fromDialog: true })", context);
    return error.textContent;
  };

  const { id } = cardAt(b, 'verify');
  const opened = b.store.get(id);
  await new Promise((r) => setTimeout(r, 5));
  b.runner.tick();
  assert.notEqual(b.store.get(id).updatedAt, opened.updatedAt, 'the check-up touched the queued card');
  assert.equal(await force(id, opened), '');
  assert.deepEqual([b.store.get(id).queuedAt, b.store.listRuns(id)[0]?.kind], [null, 'verifier']);

  const other = cardAt(b, 'verify');
  const stale = b.store.get(other.id);
  b.store.update(other.id, { title: 'renamed elsewhere' });
  assert.match(await force(other.id, stale), /changed elsewhere/);
  assert.equal(b.store.listRuns(other.id).length, 0);
});

test('force-start on a failed rework round continues that round with its findings', async (t) => {
  const b = await board();
  t.after(b.stopAll);
  const { id, agentId } = cardAt(b, 'implement');
  const at = (s) => new Date(Date.now() - s * 1000).toISOString();
  b.store.saveRun({ id: 'v1', taskId: id, kind: 'verifier', agentId, round: 1, status: 'exited', startedAt: at(20), endedAt: at(15), verdict: { score: 5, result: 'REWORK', findings: 'Fix edge case Y' } });
  b.store.saveRun({ id: 'c2', taskId: id, kind: 'coder', agentId, round: 2, status: 'failed', startedAt: at(10), endedAt: at(5) });
  const res = await b.call('POST', `/tasks/${id}/force-start`, {});
  assert.deepEqual([res.status, res.body.kind, res.body.round], [201, 'coder', 2]);
  assert.match(readFileSync(res.body.briefPath, 'utf8'), /Rework round 2[\s\S]*Fix edge case Y[\s\S]*respawn in place/);
});

test('Force start on a pr card saves the dialog edits, confirms with ?force=1 and posts to force-start', async (t) => {
  const b = await board();
  t.after(b.stopAll);
  await b.call('PATCH', '/settings', { limits: { pr: 1 } });
  b.store.create({ title: 'occupant', repository: 'org/app', status: 'pr', pullRequestNumber: 1, prFiles: ['a.js'] });
  const { id } = cardAt(b, 'pr', { priority: 'normal', pullRequestNumber: 7, prFiles: ['b.js'] });
  assert.ok(b.store.get(id).queuedAt);
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const shown = { title: 'card at pr', priority: 'normal', prModel: '', status: 'pr' };
  const elements = {};
  const el = (s) => (elements[s] ??= { classList: { toggle() {} }, addEventListener() {}, showModal() { this.open = true; }, close() { this.open = false; } });
  const calls = [];
  const context = {
    form: { reportValidity: () => true, elements: { status: { value: 'pr' } } }, dialog: { open: true }, editingId: id, tasks: b.store.list(),
    originalTask: { ...shown }, initialValues: { ...shown }, taskValues: () => ({ ...shown, priority: 'high', prModel: 'claude-sonnet-5-6' }), changes, runsByTask: new Map(),
    $: el, reviewDialog: el('dialog'), reviewConfirm: el('confirm'), reviewCancel: el('cancel'), document: {},
    updateStartLabel() {}, clearDraft() {}, showToast() {}, loadRunner() {}, openLog() {}, restoreBoardFocus() {},
    load() { context.tasks = b.store.list(); },
    api: async (method, path, body) => {
      calls.push(`${method} ${path.replace(id, 'ID')}`);
      const res = await b.call(method, path, structuredClone(body));
      if (res.status >= 400) throw Object.assign(new Error(res.body.error), { data: res.body });
      return res.body;
    },
  };
  await runInNewContext(
    app.slice(app.indexOf('async function confirmReview'), app.indexOf('// A Stop'))
    + app.slice(app.indexOf('async function saveEdits'), app.indexOf('let openedAt;'))
    + "\nagentAction('force-start', editingId, { fromDialog: true })", context);
  assert.equal(el('#review-target').textContent, `org/app #7\n${'a'.repeat(40)}`);
  assert.equal(context.form.inert, false);
  assert.equal(b.store.listRuns(id).length, 0, 'nothing starts before the owner confirms');
  await el('confirm').onclick();
  assert.equal(el('#review-error').textContent, '');
  assert.deepEqual(calls, ['PATCH /tasks/ID', 'GET /tasks/ID/review-target?force=1', 'POST /tasks/ID/force-start']);
  const run = b.store.listRuns(id)[0];
  assert.deepEqual([b.store.get(id).queuedAt, run.kind, run.model, run.forced], [null, 'reviewer', 'claude-sonnet-5-6', true]);
});

test('the runner refresh redraws the Kanban board only once the cards are loaded', async () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const source = app.slice(app.indexOf('let boardNeedsRedraw'), app.indexOf('let boardNeedsRedraw') + app.slice(app.indexOf('let boardNeedsRedraw')).indexOf('\n}\n') + 3);
  for (const tasksLoaded of [false, true]) {
    let drawn = 0;
    await runInNewContext(`${source}\nloadRunner()`, {
      tasksLoaded, meta: { runnerEnabled: true }, api: async () => ({}), viewState: 'Online', connection() {}, $: () => ({ hidden: true }), renderWelcome() {},
      currentView: () => 'kanban', renderBoard() { drawn += 1; }, dialog: { open: false }, editingId: null, updateForceStartDialog() {}, renderAttention() {}, renderRunner() {},
    });
    assert.equal(drawn, tasksLoaded ? 1 : 0);
  }
});

test('the card buttons: Force start only for a high card, and a forced start that never ran hides no button', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const html = (priority, fields = { status: 'verify', queuedAt: '2026-01-01T00:00:00Z' }, allRuns = []) => {
    const card = { id: 'card-0001', priority, repository: 'org/app', ...fields };
    return runInNewContext(`${app.slice(app.indexOf('const ACTIVE_RUN'), app.indexOf('const reviewDialog'))}\nagentControlsHtml(card)`, {
      card, meta: { runnerEnabled: true }, allRuns, runsByTask: new Map(allRuns.slice(0, 1).map((r) => [r.taskId, r])), lastCoderByTask: new Map(), tasks: [card], settings: { repositories: { 'org/app': {} } },
      runnerState: null, esc: String, onHold: () => false, quotaId, forceStartInfo,
    });
  };
  assert.match(html('high'), /data-act="force-start" data-id="card-0001"/);
  assert.doesNotMatch(html('normal'), /force-start/);

  const neverRan = { taskId: 'card-0001', kind: 'coder', round: 2, status: 'failed', forced: true, forcedFrom: { status: 'implement' } };
  const rework = { taskId: 'card-0001', kind: 'verifier', round: 1, status: 'exited', verdict: { score: 5, result: 'REWORK' } };
  assert.match(html('high', { status: 'implement', claimedBy: 'ct:card-000' }, [neverRan, rework]), /data-act="run"[^>]*>▶ Rework round 2/);
  assert.doesNotMatch(html('high', { status: 'todo' }, [neverRan]), /Last run failed/);
});

test('the Force start button follows what Start and Run really refuse: LAST-RUN-FAILED on todo, no family limit on rework', async (t) => {
  let percent = 10;
  const usage = { get: () => ({ cards: [{ id: 'claude', fiveHour: { percent }, sevenDay: { percent: 0 }, readAt: new Date().toISOString() }] }), refresh() {}, pending: () => null };
  const b = await board({ usage });
  t.after(b.stopAll);
  const info = (id) => {
    const runs = b.store.listRuns(id);
    return forceStartInfo(b.store.get(id), { run: runs[0], lastCoder: runs.find((r) => r.kind === 'coder'), tasks: b.store.list(), settings: b.store.getSettings(), runner: b.runner.status(), conditions: readConditions(b.store) });
  };

  // The rule matches Start for every kind of ended Coder run, with attempts left, used up and with no auto-retry.
  for (const maxAttempts of [2, null]) {
    await b.call('PATCH', '/claim-conditions', { maxAttempts });
    for (const last of [{ status: 'failed', round: 1 }, { status: 'failed', round: 2 }, { status: 'stopped', round: 1 }, { status: 'stopped', round: 1, stopReason: 'quota' }, { status: 'exited', round: 1 }]) {
      for (const attempts of [0, 2]) {
        const { id, agentId } = cardAt(b, 'explore');
        b.store.release(id, agentId);
        if (attempts === 2) { b.store.claimById(id, { agentId }); b.store.release(id, agentId); }
        const started = new Date().toISOString();
        b.store.saveRun({ id: `run-${id}`, taskId: id, kind: 'coder', startedAt: started, endedAt: started, ...last });
        const shown = Boolean(info(id)?.reasons.includes('LAST-RUN-FAILED'));
        const refused = b.runner.evaluate([b.store.get(id)], { drain: false }).skipped.some((s) => s.reason === 'LAST-RUN-FAILED');
        assert.equal(shown, refused, JSON.stringify({ maxAttempts, last, attempts }));
        if (last.round === 2 && attempts === 2) {
          const res = await b.call('POST', `/tasks/${id}/start`, {});
          assert.deepEqual([res.status, isForceableStartError(res.body, b.store.get(id)), shown], [409, true, true]);
        }
        b.store.delete(id);
      }
    }
  }

  // A rework card at 85% quota and at the family cap: Run is accepted, so there is no button.
  const rework = () => {
    const { id, agentId } = cardAt(b, 'verify');
    const at = new Date().toISOString();
    b.store.saveRun({ id: `ver-${id}`, taskId: id, kind: 'verifier', agentId, round: 1, status: 'exited', startedAt: at, endedAt: at, verdict: { score: 5, result: 'REWORK', findings: 'x' } });
    b.store.rework(id, { agentId });
    return id;
  };
  const first = rework();
  const second = rework();
  await b.call('PATCH', '/claim-conditions', { maxParallel: 1, familyCaps: { claude: 0 } });
  percent = 85;
  assert.equal(b.store.get(first).queuedAt, null);
  assert.equal(info(first), null);
  assert.equal((await b.call('POST', `/tasks/${first}/run`, {})).status, 201);
  // That Coder fills maxParallel: now Run is refused and the button shows, for that reason only.
  assert.equal((await b.call('POST', `/tasks/${second}/run`, {})).status, 409);
  assert.deepEqual(info(second)?.reasons, ['MAX-PARALLEL']);
});

test('force-start applies to one step only (next full state queues normally), quotaGuard skips forced high runs, and Drain/dry-run never force', async (t) => {
  const usage = { get: () => ({ cards: [{ id: 'claude', fiveHour: { percent: 97 }, sevenDay: { percent: 0 }, readAt: new Date().toISOString() }] }), refresh() {}, pending: () => null };
  const b = await board({ usage });
  t.after(b.stopAll);
  await b.call('PATCH', '/settings', { limits: { coding: 1, verify: 1 } });
  await b.call('PATCH', '/claim-conditions', { quotaStopPercent: 95, quotaMaxPercent: 95, maxParallel: 1 });

  // Normal (non-forced) high card vs forced high card in the same family at 97% quota
  const nonForced = b.store.create({ title: 'normal high', repository: 'org/app', priority: 'high', codingModel: 'claude-sonnet-5-5' });
  const nfRun = b.runner.run(nonForced.id);
  const forced = b.store.create({ title: 'forced high', repository: 'org/app', priority: 'high', codingModel: 'claude-sonnet-5-5' });
  const fRes = await b.call('POST', `/tasks/${forced.id}/force-start`, {});
  assert.equal(fRes.status, 201);
  assert.equal(fRes.body.forced, true);

  // previewDrain and tick quotaGuard stop only the non-forced high card, never the forced one
  const dry = (await b.call('POST', '/claim/dry-run', {})).body;
  assert.deepEqual(dry.plan.filter((p) => p.action === 'quota stop').map((p) => p.id), [nonForced.id]);

  const tick = b.runner.tick();
  assert.deepEqual(tick.quotaStops.map((q) => q.taskId), [nonForced.id]);
  assert.equal(b.store.getRun(fRes.body.id).status, 'running', 'forced high run survives quotaGuard');
  assert.ok(nfRun);

  // Single-state scope: advancing the forced card into a full verify state queues it under normal rules
  b.store.create({ title: 'verify occupant', repository: 'org/app', status: 'verify' });
  const fa = `ct:${forced.id.slice(0, 8)}`;
  b.store.advance(forced.id, { agentId: fa }); // plan (keeps coding slot)
  b.store.advance(forced.id, { agentId: fa }); // implement (keeps coding slot)
  const inVerify = b.store.advance(forced.id, { agentId: fa }); // verify (full -> queued!)
  assert.equal(inVerify.status, 'verify');
  assert.ok(inVerify.queuedAt, 'next state uses normal queue/limit rules');

  // Drain and dry-run never force-start queued or blocked high/critical cards
  const waitingCrit = b.store.create({ title: 'waiting crit', repository: 'org/app', priority: 'critical' });
  const drainBefore = b.runner.drain();
  assert.equal(drainBefore.started.includes(waitingCrit.id), false);
  assert.equal(b.store.get(waitingCrit.id).status, 'todo');
  assert.ok(b.store.get(forced.id).queuedAt, 'Drain does not force-unqueue verify card');
});

test('forceStartInfo shows Force start only for high/critical cards when queued or limit-blocked, with exact bypassed reasons in tooltip', () => {
  const settings = { limits: { coding: 1, verify: 1, pr: 1 }, queueLimit: 2, repositories: { 'org/app': { path: '/repo' } }, authModes: { claude: 'subscription' } };
  const baseRunner = { supported: ['claude', 'codex'], load: 1, freeDiskGb: 500, codingRunning: 0, running: 0, paused: 0, runningByFamily: {}, quota: [{ family: 'claude', percent: 20, state: 'ok', authMode: 'subscription' }], claim: { blockers: [], skipped: {} }, alerts: [] };
  const baseCond = { maxParallel: 2, queueHold: 3, maxLoad: 20, minFreeDiskGb: 10, quotaDrainPercent: 80, quotaMaxPercent: 95, familyCaps: { codex: 2 } };
  const fam = (m) => (m ? quotaId(m) : 'claude');
  const info = (task, extra = {}) => forceStartInfo(task, { settings, runner: baseRunner, conditions: baseCond, familyOf: fam, ...extra });

  // Priority check: normal and low never see Force start, even when queued
  for (const priority of ['normal', 'low']) {
    assert.equal(info({ id: 't1', status: 'verify', priority, repository: 'org/app', queuedAt: '2026-12-01T00:00:00Z' }), null);
    assert.equal(info({ id: 't2', status: 'todo', priority, repository: 'org/app' }, { runner: { ...baseRunner, claim: { blockers: [{ reason: 'CODING-FULL' }] } } }), null);
  }

  // Active agent -> hidden
  assert.equal(info({ id: 't3', status: 'implement', priority: 'high', repository: 'org/app', queuedAt: '2026-12-01T00:00:00Z' }, { run: { status: 'running' } }), null);
  assert.equal(info({ id: 't3', status: 'implement', priority: 'critical', repository: 'org/app', queuedAt: '2026-12-01T00:00:00Z' }, { run: { status: 'paused' } }), null);

  // Non-bypassable guards -> hidden
  assert.equal(info({ id: 't4', status: 'todo', priority: 'high', repository: 'org/app', description: 'HOLD' }, { runner: { ...baseRunner, claim: { blockers: [{ reason: 'CODING-FULL' }] } } }), null);
  assert.equal(info({ id: 't5', status: 'todo', priority: 'high', repository: 'org/app', needsInput: { question: '?' } }, { runner: { ...baseRunner, claim: { blockers: [{ reason: 'CODING-FULL' }] } } }), null);
  assert.equal(info({ id: 't6', status: 'todo', priority: 'high', repository: 'org/missing' }, { runner: { ...baseRunner, claim: { blockers: [{ reason: 'CODING-FULL' }] } } }), null);
  assert.equal(info({ id: 't7', status: 'todo', priority: 'high', repository: 'org/app', codingModel: 'unsupported-x' }, { runner: { ...baseRunner, claim: { blockers: [{ reason: 'CODING-FULL' }] } } }), null);
  assert.equal(info({ id: 't8', status: 'pr', priority: 'high', repository: 'org/app', queuedAt: '2026-12-01T00:00:00Z' }), null, 'pr without pullRequestNumber');
  assert.equal(info({ id: 't9', status: 'pr', priority: 'high', repository: 'org/app', pullRequestNumber: 5, queuedAt: '2026-12-01T00:00:00Z' }, { run: { status: 'exited', pendingMerge: { head: 'a'.repeat(40) } } }), null, 'pr with pendingMerge');
  assert.equal(info({ id: 't10', status: 'done', priority: 'critical', repository: 'org/app' }), null);

  // Queued high/critical cards in every state show button + exact reasons in tooltip
  const occCoding = { id: 'occ-c', status: 'explore', queuedAt: null };
  const qImp = info({ id: 'q1', status: 'implement', priority: 'high', repository: 'org/app', queuedAt: '2026-12-01T00:00:00Z' }, { tasks: [occCoding] });
  assert.ok(qImp);
  assert.ok(qImp.reasons.includes('CODING-FULL'));
  assert.match(qImp.title, /CODING-FULL/);

  const occVer = { id: 'occ-v', status: 'verify', queuedAt: null };
  const qVer = info({ id: 'q2', status: 'verify', priority: 'critical', repository: 'org/app', queuedAt: '2026-12-01T00:00:00Z' }, { tasks: [occVer] });
  assert.ok(qVer);
  assert.ok(qVer.reasons.includes('VERIFY-FULL'));

  const occPr = { id: 'occ-p', status: 'pr', queuedAt: null, pullRequestNumber: 1, prFiles: ['src/a.js'] };
  const qPr = info({ id: 'q3', status: 'pr', priority: 'high', repository: 'org/app', pullRequestNumber: 2, prFiles: ['src/a.js'], queuedAt: '2026-12-01T00:00:00Z' }, { tasks: [occPr] });
  assert.ok(qPr);
  assert.ok(qPr.reasons.includes('PR-FULL'));
  assert.ok(qPr.reasons.includes('PR-OVERLAP'));

  // Todo high card: hidden when unblocked (or Drain-only NO-NEW-CLAIMS / CLAIM-BUDGET), shown when limit-blocked
  const todoHigh = { id: 'td1', status: 'todo', priority: 'high', repository: 'org/app' };
  assert.equal(info(todoHigh), null);
  assert.equal(info(todoHigh, { runner: { ...baseRunner, claim: { blockers: [{ reason: 'NO-NEW-CLAIMS' }, { reason: 'CLAIM-BUDGET' }] } } }), null);
  const blockedTodo = info(todoHigh, {
    runner: { ...baseRunner, load: 30, quota: [{ family: 'claude', percent: 85, state: 'ok', authMode: 'subscription' }], claim: { blockers: [{ reason: 'CODING-FULL' }, { reason: 'LOAD-HIGH' }] } },
  });
  assert.ok(blockedTodo);
  assert.ok(blockedTodo.reasons.includes('CODING-FULL'));
  assert.ok(blockedTodo.reasons.includes('LOAD-HIGH'));
  assert.ok(blockedTodo.reasons.includes('QUOTA-DRAIN'));

  // Non-queued rework card: hidden when unblocked (even if it occupies 1/1 coding slot), shown when MAX-PARALLEL blocks /run
  const rwTask = { id: 'rw123456', status: 'implement', priority: 'high', repository: 'org/app', claimedBy: 'ct:rw123456', queuedAt: null };
  const rwRun = { kind: 'verifier', status: 'exited', verdict: { result: 'REWORK', score: 6 } };
  assert.equal(info(rwTask, { run: rwRun, tasks: [rwTask] }), null);
  const rwBlocked = info(rwTask, { run: rwRun, tasks: [rwTask], runner: { ...baseRunner, codingRunning: 2 } });
  assert.ok(rwBlocked);
  assert.ok(rwBlocked.reasons.includes('MAX-PARALLEL'));

  // isForceableStartError + isQueueHoldOnly coexistence
  assert.equal(isForceableStartError({ blockers: [{ reason: 'QUEUE-HOLD' }], skipped: [] }, todoHigh), true);
  assert.equal(isQueueHoldOnly({ blockers: [{ reason: 'QUEUE-HOLD' }], skipped: [] }, todoHigh.id), true);
  assert.equal(isForceableStartError({ blockers: [], skipped: [{ id: todoHigh.id, reason: 'NO-REPO-PROFILE' }] }, todoHigh), false);
  assert.equal(isForceableStartError({ blockers: [{ reason: 'CODING-FULL' }], skipped: [] }, { ...todoHigh, priority: 'normal' }), false);
  assert.match(formatForceTooltip(['CODING-FULL', 'QUOTA']), /CODING-FULL, QUOTA/);
});

test('UI wiring keeps Start anyway (QUEUE-HOLD only), adds #start-force, hides it in read-only mode, and styles mobile touch targets', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(html, /id="start-override"[^>]*>Start anyway \(QUEUE-HOLD only\)<\/button>/);
  assert.match(html, /id="start-force"[^>]*>⚡ Force start<\/button>/);
  assert.match(html, /\/api\/tasks\/\{id\}\/force-start/);
  assert.match(css, /\.agent-btn\.warn\s*\{/);
  assert.match(css, /\.read-only :is\([^)]*#start-force/);
  assert.match(app, /forceStartInfo\(/);
  assert.match(app, /data-act="force-start"|btn\('force-start'/);
});
