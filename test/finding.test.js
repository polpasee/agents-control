import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../server.js';
import { openStore } from '../src/store.js';
import { createRunner } from '../src/runner.js';
import { stubUsage } from './helpers.js';

const REPO = 'org/app';
const CT_BIN = join(import.meta.dirname, '..', 'bin', 'ct');

let dir, store, server, base, port;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'finding-'));
  store = openStore(':memory:');
  const runner = createRunner(store, { runsDir: join(dir, 'runs'), usage: stubUsage(), boardUrl: () => `http://127.0.0.1:${port}` });
  server = createServer(store, stubUsage(), { get: () => ({}) }, runner);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  base = `http://127.0.0.1:${port}/api`;
});

after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const call = async (method, path, body) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
};

function startRun(taskId, kind = 'verifier', agentId = `${kind}:${randomUUID().slice(0, 8)}`) {
  const id = randomUUID();
  store.saveRun({
    id, taskId, kind, agentId, round: 1, pid: null, status: 'running',
    startedAt: new Date().toISOString(), endedAt: null,
  });
  return { id, agentId };
}

function endRun(runId) {
  store.saveRun({ ...store.getRun(runId), status: 'exited', endedAt: new Date().toISOString() });
}

function runCt(taskId, agentId, ...args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CT_BIN, ...args], {
      encoding: 'utf8',
      env: { ...process.env, CT_URL: `http://127.0.0.1:${port}`, CT_TASK_ID: taskId, CT_AGENT_ID: agentId },
    }, (err, stdout, stderr) => resolve({ status: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr }));
  });
}

test('new finding cards inherit all six model/effort fields from the parent card', async () => {
  const models = {
    codingModel: 'claude-sonnet-5-5', codingEffort: 'high',
    verificationModel: 'claude-opus-5-5', verificationEffort: 'medium',
    prModel: 'claude-opus-5-5', prEffort: 'low',
  };
  const parent = store.create({ title: 'parent with models', repository: REPO, ...models });
  const run = startRun(parent.id, 'verifier');
  const res = await call('POST', `/tasks/${parent.id}/findings`, {
    agentId: run.agentId, kind: 'out-of-scope', title: 'stale cache', detail: 'src/cache.js misses TTL',
  });
  assert.equal(res.status, 201);
  const made = store.get(res.body.id);
  for (const [k, v] of Object.entries(models)) assert.equal(made[k], v, k);

  // Partial model/effort fields leave the rest empty.
  const partial = store.create({ title: 'partial models', repository: REPO, codingModel: 'codex-sol', codingEffort: 'xhigh' });
  const run2 = startRun(partial.id, 'verifier');
  const res2 = await call('POST', `/tasks/${partial.id}/findings`, {
    agentId: run2.agentId, kind: 'follow-up', title: 'retry backoff', detail: 'src/net.js',
  });
  assert.equal(res2.status, 201);
  const made2 = store.get(res2.body.id);
  assert.equal(made2.codingModel, 'codex-sol');
  assert.equal(made2.codingEffort, 'xhigh');
  assert.equal(made2.verificationModel, '');
  assert.equal(made2.prEffort, '');
  endRun(run.id);
  endRun(run2.id);
});

test('dedup: repeat titles for the same card/PR return existing todo id without creating a new card', async () => {
  const parent = store.create({ title: 'dedup parent', repository: REPO });
  const v1 = startRun(parent.id, 'verifier');
  const beforeCount = store.list().length;

  const first = await call('POST', `/tasks/${parent.id}/findings`, {
    agentId: v1.agentId, kind: 'out-of-scope', title: 'Old Bug.', detail: 'src/x.js',
  });
  assert.equal(first.status, 201);
  assert.equal(store.list().length, beforeCount + 1);

  // Same card, different case / spacing / trailing punctuation -> returns existing id with 200.
  const dup1 = await call('POST', `/tasks/${parent.id}/findings`, {
    agentId: v1.agentId, kind: 'out-of-scope', title: '  old   bug?!  ', detail: 'src/x.js again',
  });
  assert.equal(dup1.status, 200);
  assert.equal(dup1.body.id, first.body.id);
  assert.equal(dup1.body.duplicate, true);
  assert.equal(store.list().length, beforeCount + 1);
  endRun(v1.id);

  // Later reviewer on the same card (now carrying PR #42) files the same title under another kind -> still dedups.
  store.update(parent.id, { pullRequestNumber: 42 });
  const rev = startRun(parent.id, 'reviewer');
  const dup2 = await call('POST', `/tasks/${parent.id}/findings`, {
    agentId: rev.agentId, kind: 'follow-up', title: 'OLD BUG:', detail: 'src/x.js',
  });
  assert.equal(dup2.status, 200);
  assert.equal(dup2.body.id, first.body.id);
  assert.equal(dup2.body.duplicate, true);
  assert.equal(store.list().length, beforeCount + 1);

  // Operators stay distinct: `count > 0` vs `count < 0` both create cards.
  const gt = await call('POST', `/tasks/${parent.id}/findings`, {
    agentId: rev.agentId, kind: 'follow-up', title: 'check count > 0', detail: 'src/y.js',
  });
  const lt = await call('POST', `/tasks/${parent.id}/findings`, {
    agentId: rev.agentId, kind: 'follow-up', title: 'check count < 0', detail: 'src/y.js',
  });
  assert.equal(gt.status, 201);
  assert.equal(lt.status, 201);
  assert.notEqual(gt.body.id, lt.body.id);

  // Once the existing card is no longer todo (e.g. done), filing the same title creates a new card.
  store.update(first.body.id, { status: 'done' });
  const afterDone = await call('POST', `/tasks/${parent.id}/findings`, {
    agentId: rev.agentId, kind: 'follow-up', title: 'old bug', detail: 'came back',
  });
  assert.equal(afterDone.status, 201);
  assert.notEqual(afterDone.body.id, first.body.id);

  // Same PR number in a different repository must NOT dedup against this repo's card.
  const otherRepoCard = store.create({ title: 'other repo', repository: 'other/repo', pullRequestNumber: 42 });
  const otherRev = startRun(otherRepoCard.id, 'reviewer');
  const otherRes = await call('POST', `/tasks/${otherRepoCard.id}/findings`, {
    agentId: otherRev.agentId, kind: 'follow-up', title: 'old bug', detail: 'other repo',
  });
  assert.equal(otherRes.status, 201);
  assert.notEqual(otherRes.body.id, afterDone.body.id);

  // Long (>200 char) titles truncate identically and still deduplicate.
  const longTitle = 'very long finding title ' + 'x'.repeat(210);
  const long1 = await call('POST', `/tasks/${parent.id}/findings`, { agentId: rev.agentId, kind: 'follow-up', title: longTitle, detail: 'd' });
  const long2 = await call('POST', `/tasks/${parent.id}/findings`, { agentId: rev.agentId, kind: 'follow-up', title: longTitle + '!', detail: 'd' });
  assert.equal(long1.status, 201);
  assert.equal(long2.status, 200);
  assert.equal(long2.body.id, long1.body.id);
  assert.equal(long2.body.duplicate, true);

  endRun(rev.id);
  endRun(otherRev.id);
});

test('no OOS chains: out-of-scope cards refuse out-of-scope and follow-up with 409 "fix in this PR", while security still files', async () => {
  for (const title of ['PR#7 out-of-scope: cleanup', 'Card a1b2c3d4 out-of-scope: cleanup', 'OOS-PR#7 follow-ups (1 sub-task): cleanup']) {
    const oos = store.create({ title, repository: REPO, codingModel: 'claude-sonnet-5-5', codingEffort: 'medium' });
    const run = startRun(oos.id, 'verifier');
    const beforeCount = store.list().length;

    for (const kind of ['out-of-scope', 'follow-up']) {
      const res = await call('POST', `/tasks/${oos.id}/findings`, {
        agentId: run.agentId, kind, title: 'nested issue', detail: 'src/z.js',
      });
      assert.equal(res.status, 409, `${title} + ${kind}`);
      assert.match(res.body.error, /fix in this PR/i);
    }
    assert.equal(store.list().length, beforeCount, 'nothing created on 409');

    // security is still allowed on an OOS card.
    const sec = await call('POST', `/tasks/${oos.id}/findings`, {
      agentId: run.agentId, kind: 'security', title: 'hardcoded secret', detail: 'src/z.js',
    });
    assert.equal(sec.status, 201, `${title} + security`);
    const made = store.get(sec.body.id);
    assert.equal(made.priority, 'high');
    assert.equal(made.codingModel, 'claude-sonnet-5-5');
    endRun(run.id);
  }

  // A normal card whose title starts with "Oops" or mentions "OOS" mid-title is NOT treated as an OOS card.
  const normal = store.create({ title: 'Oops: handle OOS titles cleanly', repository: REPO });
  const run = startRun(normal.id, 'verifier');
  const ok = await call('POST', `/tasks/${normal.id}/findings`, {
    agentId: run.agentId, kind: 'out-of-scope', title: 'unrelated refactor', detail: 'src/other.js',
  });
  assert.equal(ok.status, 201);
  endRun(run.id);
});

test('HELD while PR is open: non-security findings in prFiles are held (not created); security, other files, and merged PRs file normally', async () => {
  const card = store.create({
    title: 'open pr task', repository: REPO, status: 'pr',
    pullRequestNumber: 99, prFiles: ['src/a.js', 'test/a.test.js'],
  });
  const rev = startRun(card.id, 'reviewer');
  const beforeCount = store.list().length;

  // Explicit `file` (with line suffix and leading ./) matching prFiles -> HELD.
  const h1 = await call('POST', `/tasks/${card.id}/findings`, {
    agentId: rev.agentId, kind: 'out-of-scope', title: 'missing guard', detail: 'should check null', file: './src/a.js:42',
  });
  assert.equal(h1.status, 200);
  assert.equal(h1.body.held, true);
  assert.equal(h1.body.file, 'src/a.js');
  assert.match(h1.body.reason, /PR #99[\s\S]*src\/a\.js[\s\S]*fix in this PR/i);

  // Without `file`, matching path in `detail` -> HELD.
  const h2 = await call('POST', `/tasks/${card.id}/findings`, {
    agentId: rev.agentId, kind: 'follow-up', title: 'flaky assertion', detail: 'test/a.test.js:18 races on timer',
  });
  assert.equal(h2.status, 200);
  assert.equal(h2.body.held, true);
  assert.equal(h2.body.file, 'test/a.test.js');
  assert.equal(store.list().length, beforeCount, 'HELD never creates a card');

  // Non-matching path suffix / prefix in detail is NOT falsely held.
  const notHeld1 = await call('POST', `/tasks/${card.id}/findings`, {
    agentId: rev.agentId, kind: 'out-of-scope', title: 'backup file', detail: 'src/a.js.bak and other/src/a.js are stale',
  });
  assert.equal(notHeld1.status, 201);

  // Explicit `file` outside prFiles wins even if `detail` mentions a PR file for comparison.
  const notHeld2 = await call('POST', `/tasks/${card.id}/findings`, {
    agentId: rev.agentId, kind: 'out-of-scope', title: 'sibling bug', detail: 'similar to src/a.js', file: 'src/b.js',
  });
  assert.equal(notHeld2.status, 201);
  assert.match(store.get(notHeld2.body.id).description, /; file: src\/b\.js\.$/);

  // Security findings in prFiles are NEVER held.
  const sec = await call('POST', `/tasks/${card.id}/findings`, {
    agentId: rev.agentId, kind: 'security', title: 'sql injection', detail: 'src/a.js builds raw SQL', file: 'src/a.js',
  });
  assert.equal(sec.status, 201);

  // Bad `file` type -> 400.
  const bad = await call('POST', `/tasks/${card.id}/findings`, {
    agentId: rev.agentId, kind: 'follow-up', title: 'bad file', file: 123,
  });
  assert.equal(bad.status, 400);

  // After merge (`status: 'done'`), a post-merge follow-up in prFiles IS filed (not held).
  store.update(card.id, { status: 'done' });
  const postMerge = await call('POST', `/tasks/${card.id}/findings`, {
    agentId: rev.agentId, kind: 'follow-up', title: 'post-merge defect', detail: 'src/a.js broke after merge', file: 'src/a.js',
  });
  assert.equal(postMerge.status, 201);
  endRun(rev.id);

  // Also held during a rework round in verify when the PR is still open.
  const reworkCard = store.create({
    title: 'rework open pr', repository: REPO, status: 'verify',
    pullRequestNumber: 100, prFiles: ['src/r.js'],
  });
  const ver = startRun(reworkCard.id, 'verifier');
  const h3 = await call('POST', `/tasks/${reworkCard.id}/findings`, {
    agentId: ver.agentId, kind: 'out-of-scope', title: 'edge case', detail: 'src/r.js:10',
  });
  assert.equal(h3.status, 200);
  assert.equal(h3.body.held, true);
  assert.equal(h3.body.file, 'src/r.js');
  endRun(ver.id);
});

test('bin/ct finding CLI handles new cards, --file, duplicates, HELD, OOS 409, and bad usage', async () => {
  const card = store.create({
    title: 'cli parent', repository: REPO, status: 'pr',
    pullRequestNumber: 55, prFiles: ['src/changed.js'],
    codingModel: 'claude-sonnet-5-5', codingEffort: 'high',
  });
  const rev = startRun(card.id, 'reviewer');

  // File a new card with --file outside prFiles.
  const r1 = await runCt(card.id, rev.agentId, 'finding', 'out-of-scope', 'Old CLI bug', 'missing validation', '--file', 'src/other.js:9');
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /FINDING filed card [0-9a-f]{8}: PR#55 out-of-scope: Old CLI bug/);

  // Duplicate via CLI exits 0 and prints the existing card id.
  const r2 = await runCt(card.id, rev.agentId, 'finding', 'follow-up', '  old cli bug! ', 'repeat');
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /FINDING duplicate of card [0-9a-f]{8}: PR#55 out-of-scope: Old CLI bug/);

  // HELD via CLI with --file= syntax exits 0 and prints HELD.
  const r3 = await runCt(card.id, rev.agentId, 'finding', 'out-of-scope', 'In PR file', 'fix null', '--file=src/changed.js:12');
  assert.equal(r3.status, 0, r3.stderr);
  assert.match(r3.stdout, /FINDING HELD \(src\/changed\.js\):.*fix in this PR/i);

  // Missing argument after --file exits 2.
  const rBad = await runCt(card.id, rev.agentId, 'finding', 'follow-up', 'Title', 'Detail', '--file');
  assert.equal(rBad.status, 2);
  endRun(rev.id);

  // OOS card via CLI exits 1 with 409 and "fix in this PR".
  const oos = store.create({ title: 'PR#55 out-of-scope: Old CLI bug', repository: REPO });
  const oosRun = startRun(oos.id, 'verifier');
  const r4 = await runCt(oos.id, oosRun.agentId, 'finding', 'out-of-scope', 'Another OOS', 'src/z.js');
  assert.equal(r4.status, 1);
  assert.match(r4.stderr, /-> 409 .*fix in this PR/i);
  endRun(oosRun.id);
});

test('ct <cmd> --help prints usage and never reaches the board (a reviewer once put a card on HOLD asking "--help")', async () => {
  const task = store.create({ title: 'help is not a question', repository: REPO });
  const run = startRun(task.id, 'reviewer');
  for (const args of [['needs-input', '--help'], ['finding', '-h'], ['--help']]) {
    const res = await runCt(task.id, run.agentId, ...args);
    assert.equal(res.status, 0, args.join(' '));
    assert.match(res.stdout, /^usage: ct /, args.join(' '));
  }
  assert.equal(store.get(task.id).needsInput ?? null, null);
  endRun(run.id);
});
