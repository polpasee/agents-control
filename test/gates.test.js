import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freshBoard } from './helpers.js';
import { BILLING, ciVerdict, heavyLock, heavyLockAlert, HEAVY_LOCK_OLD_MS, hookCovered, LIGHT, lightRefusal, localGatesPass, overlap, reusableGate } from '../src/gates.js';

const CT = join(import.meta.dirname, '..', 'bin', 'ct');
const SHA = 'a'.repeat(40);

test('ciVerdict: green, pending, red, billing-only, mixed, no checks', () => {
  const ok = { name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' };
  const failed = { name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' };
  const billing = [{ annotation_level: 'failure', message: `${BILLING}.` }, { annotation_level: 'notice', message: 'runner labels' }];
  assert.deepEqual(ciVerdict([ok], () => null), { result: 'GREEN', names: [] });
  assert.equal(ciVerdict([ok, { name: 'e2e', status: 'IN_PROGRESS' }], () => null).result, 'PENDING');
  assert.deepEqual(ciVerdict([failed], () => billing), { result: 'BILLING', names: ['test'] });
  assert.equal(ciVerdict([failed], () => [{ annotation_level: 'failure', message: 'expected 1 got 2' }]).result, 'RED');
  assert.equal(ciVerdict([failed, { ...failed, name: 'b' }], (c) => (c.name === 'b' ? [{ annotation_level: 'failure', message: 'x' }] : billing)).result, 'RED');
  assert.equal(ciVerdict([failed], () => null).result, 'UNKNOWN');
  assert.equal(ciVerdict([], () => null).result, 'UNKNOWN');
});

test('localGatesPass: full and one of build/e2e, clean, on the PR head', () => {
  const profile = { gates: { full: 'x', build: 'y', e2e: 'z' } };
  const rec = { head: SHA, exit: 0, dirty: false };
  assert.equal(localGatesPass({ fast: rec, full: rec, e2e: rec }, SHA, profile).ok, true);
  assert.deepEqual(localGatesPass({ fast: rec, full: rec }, SHA, profile).missing, ['build or e2e']);
  assert.deepEqual(localGatesPass({ fast: rec, full: { ...rec, head: 'b'.repeat(40) }, build: rec }, SHA, profile).missing, ['full']);
  assert.deepEqual(localGatesPass({ fast: { ...rec, dirty: true }, full: rec }, SHA, { gates: { full: 'x' } }).missing, ['fast']);
  assert.equal(localGatesPass({ fast: rec, full: rec }, SHA, { gates: { full: 'x' } }).ok, true);
  assert.deepEqual(localGatesPass({ fast: rec, light: rec, e2e: rec }, SHA, profile).missing, ['full'], 'light counts only when asked for');
  assert.equal(localGatesPass({ fast: rec, light: rec, e2e: rec }, SHA, profile, true).ok, true);
  assert.deepEqual(localGatesPass({ fast: rec, light: { ...rec, exit: 1 }, e2e: rec }, SHA, profile, true).missing, ['full']);
  assert.deepEqual(localGatesPass({ fast: rec, light: rec, e2e: rec, full: { ...rec, exit: 1 } }, SHA, profile, true).missing, ['full'], 'light never hides a failed full');
  assert.deepEqual(localGatesPass({ light: rec }, SHA, profile, true).missing, ['fast', 'build or e2e']);
});

test('lightRefusal: only a small, fully read, low-risk PR may skip full', () => {
  const diff = (line, path = 'app/landing/page.tsx') => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${line}\n`;
  const pr = (paths, additions = 10, deletions = 5) => ({ additions, deletions, changedFiles: paths.length, files: paths.map((path) => ({ path })) });
  const small = { workType: 'ui-text', pr: pr(['app/landing/page.tsx', 'tests/unit/landing.test.tsx', 'wiki/log.md']), diff: diff('+  <h1>Hello</h1>'), unverified: 0, mainRed: false };
  const refusal = (patch) => lightRefusal({ ...small, ...patch });
  assert.equal(refusal({}), null);
  assert.equal(refusal({ unverified: LIGHT.unverified - 1, pr: pr(['a.ts'], LIGHT.lines, 0) }), null, 'the limits themselves pass');
  assert.match(refusal({ mainRed: true }), /main is red/);
  assert.match(refusal({ unverified: LIGHT.unverified }), /since the last full run/);
  assert.match(refusal({ workType: 'migration' }), /work type/);
  assert.match(refusal({ workType: 'concurrency-permissions' }), /work type/);
  assert.match(refusal({ pr: pr(['a.ts'], LIGHT.lines, 1) }), /changed lines/);
  assert.match(refusal({ pr: pr(Array.from({ length: LIGHT.files + 1 }, (_, i) => `${i}.ts`)) }), /changed files/);
  for (const path of ['drizzle/0001.sql', 'package.json', 'scripts/run.mjs', 'jobs/sync.py', '.github/workflows/ci.yml', 'vitest.config.ts', 'lib/auth/helpers.ts',
    'lib/auth.ts', 'app/(auth)/login/page.tsx', 'app/api/x/route.ts', 'lib/db/schema.ts', 'middleware.ts', 'app/tests/page.tsx', 'lib/e2e/run.ts', 'components/permission-badge.tsx', 'lib/floor-can-edit.ts']) {
    assert.equal(refusal({ pr: pr(['app/landing/page.tsx', path]) }), `changes ${path}`);
  }
  assert.match(refusal({ diff: diff('+const rows = await db.select().from(users);', 'lib/users.ts') }), /SQL in lib\/users\.ts/);
  assert.match(refusal({ diff: diff('-const rows = await db.select().from(users);', 'lib/users.ts') }), /SQL in lib\/users\.ts/, 'removed SQL counts');
  assert.match(refusal({ diff: 'diff --git a/lib/auth/check.ts b/lib/check.ts\nsimilarity index 100%\nrename from lib/auth/check.ts\nrename to lib/check.ts\n' }), /moves or copies/);
  assert.equal(refusal({ diff: diff('+  <div role="status" title="The authors, or one author, can cancel()">') }), null);
  for (const line of ['-  if (!hasPermission(user)) return null;', '+  const session = await auth();', '+  if (canEdit(user)) return x;', '+  await requireAuth();', '-  if (user.isAdmin) return x;', '+type SessionUser = string;', '+  if (user.ROLE === 1) return x;',
    '-  if (ownerId !== me) throw forbidden();', '+  cookies().set(name, value);', '-  verifyToken(t);', '-  .where(eq(a.vendor, vendor))',
    '-  if (!isAuthorized(user)) return null;', '+  authorize(user);', '-  return unauthorized();', '+  const { authority } = user;', '-  if (!hasRole(user)) return null;', '+  const userRole = 1;', '-  role = next;']) {
    assert.match(refusal({ diff: diff(line) }), /access, auth, sessions/);
  }
  for (const path of ['wiki/architecture/auth.md', 'tests/unit/landing.test.tsx']) {
    assert.equal(refusal({ pr: pr([path]), diff: diff('+the admin role needs a token', path) }), null, 'docs and tests change no behaviour');
  }
  assert.match(refusal({ diff: `${diff('+fine', 'a.md')}${diff('-  requireAdmin();')}` }), /access, auth/, 'each line belongs to its own file');
  for (const unread of [{ pr: null }, { diff: null }, { diff: '' }, { pr: pr([]) }, { pr: { ...pr(['a.ts']), changedFiles: 2 } }, { pr: { ...pr(['a.ts']), additions: undefined } }]) {
    assert.match(refusal(unread), /could not be read/);
  }
});

test('reusableGate: a clean pass of the same command on the same tree only; hookCovered: fast and full passed on this HEAD', () => {
  const T = 'a'.repeat(40);
  const pass = { head: SHA, tree: T, exit: 0, dirty: false, command: 'npm test' };
  assert.equal(reusableGate(pass, T, 'npm test'), pass);
  assert.equal(reusableGate({ ...pass, exit: 1 }, T, 'npm test'), null);
  assert.equal(reusableGate({ ...pass, dirty: true }, T, 'npm test'), null);
  assert.equal(reusableGate(pass, 'b'.repeat(40), 'npm test'), null, 'another tree');
  assert.equal(reusableGate(pass, T, 'npm run other'), null, 'the profile command changed');
  assert.equal(reusableGate({ ...pass, tree: null }, null, 'npm test'), null, 'no tree read is never a hit');
  assert.equal(reusableGate(undefined, T, 'npm test'), null);

  const ok = { head: SHA, exit: 0, dirty: false };
  assert.equal(hookCovered({ fast: ok, full: ok }, SHA), true);
  assert.equal(hookCovered({ fast: ok }, SHA), false);
  assert.equal(hookCovered({ fast: ok, full: { ...ok, exit: 2 } }, SHA), false);
  assert.equal(hookCovered({ fast: ok, full: { ...ok, head: 'c'.repeat(40) } }, SHA), false);
  assert.equal(hookCovered(undefined, SHA), false);
  assert.equal(hookCovered({ fast: ok, light: ok }, SHA), true);
  assert.equal(hookCovered({ fast: ok, light: { ...ok, exit: 1 } }, SHA), false);
});

test('overlap: shared files with other open PRs only', () => {
  const prs = [
    { number: 1, headRefName: 'mine', files: [{ path: 'a.js' }] },
    { number: 2, headRefName: 'other', files: [{ path: 'b.js' }, { path: 'a.js' }] },
    { number: 3, headRefName: 'far', files: [{ path: 'c.js' }] },
  ];
  assert.deepEqual(overlap(['a.js', 'b.js'], prs, 'mine'), [{ number: 2, branch: 'other', shared: ['a.js', 'b.js'] }]);
});

test('heavyLock: one holder at a time; a dead holder is taken over', async () => {
  process.env.CT_HEAVY_LOCK = join(mkdtempSync(join(tmpdir(), 'ct-lock-')), 'lock');
  try {
    const release = await heavyLock({ what: 'a' });
    const lines = [];
    const second = heavyLock({ what: 'b' }, { log: (l) => lines.push(l), pollMs: 10, waitMs: 5000 });
    await new Promise((r) => setTimeout(r, 30));
    assert.match(lines[0], /^HEAVY-WAIT a/);
    release();
    (await second)();
    assert.match(lines.at(-1), /^HEAVY-WAIT END/);
    mkdirSync(process.env.CT_HEAVY_LOCK);
    writeFileSync(join(process.env.CT_HEAVY_LOCK, 'holder.json'), JSON.stringify({ pid: 2 ** 22 + 7, what: 'dead' }));
    const out = [];
    (await heavyLock({ what: 'c' }, { log: (l) => out.push(l), pollMs: 10, waitMs: 1000 }))();
    assert.deepEqual(out, []);
    assert.equal(existsSync(process.env.CT_HEAVY_LOCK), false);
  } finally {
    delete process.env.CT_HEAVY_LOCK;
  }
});

test('heavyLockAlert: alerts when heavy lock is >= 75 min old without removing it', () => {
  const root = mkdtempSync(join(tmpdir(), 'ct-lock-alert-'));
  const dir = join(root, 'lock');
  try {
    const base = Date.parse('2026-12-02T10:00:00.000Z');
    assert.equal(heavyLockAlert(base, dir), null, 'absent lock');
    mkdirSync(dir);
    writeFileSync(join(dir, 'holder.json'), JSON.stringify({ pid: 12345, what: 'gate full', where: '/repo/wt', at: new Date(base).toISOString() }));
    assert.equal(heavyLockAlert(base + HEAVY_LOCK_OLD_MS - 1000, dir), null, 'under 75 min');
    const alert = heavyLockAlert(base + HEAVY_LOCK_OLD_MS + 5 * 60_000, dir);
    assert.equal(alert.kind, 'HEAVY-LOCK-OLD');
    assert.equal(alert.holder, 'gate full');
    assert.equal(alert.where, '/repo/wt');
    assert.equal(alert.pid, 12345);
    assert.equal(alert.ageMinutes, 80);
    assert.match(alert.message, /gate full.*80 min/);
    assert.equal(existsSync(dir), true, 'alert-only: lock directory is never removed');

    // Corrupt/missing holder.json falls back to directory mtime.
    writeFileSync(join(dir, 'holder.json'), '{bad json');
    const fallback = heavyLockAlert(Date.now() + HEAVY_LOCK_OLD_MS + 60_000, dir);
    assert.equal(fallback.kind, 'HEAVY-LOCK-OLD');
    assert.equal(fallback.holder, '?');
    assert.equal(existsSync(dir), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('POST /tasks/{id}/gates records a gate against its HEAD for the claim holder or a running agent of the card', async () => {
  const { call, close, store } = await freshBoard();
  try {
    const { body: task } = await call('POST', '/tasks', { title: 't' });
    await call('POST', `/tasks/${task.id}/claim`, { agentId: 'a1' });
    store.saveRun({ id: 'r1', taskId: task.id, kind: 'reviewer', agentId: 'reviewer:1', status: 'running', startedAt: new Date().toISOString() });
    assert.equal((await call('POST', `/tasks/${task.id}/gates`, { agentId: 'reviewer:1', name: 'full', head: SHA, exit: 0 })).status, 200);
    assert.equal((await call('POST', `/tasks/${task.id}/gates`, { agentId: 'other', name: 'fast', head: SHA, exit: 0 })).status, 409);
    assert.equal((await call('POST', `/tasks/${task.id}/gates`, { agentId: 'a1', name: 'slow', head: SHA, exit: 0 })).status, 400);
    assert.equal((await call('POST', `/tasks/${task.id}/gates`, { agentId: 'a1', name: 'fast', head: 'abc', exit: 0 })).status, 400);
    const res = await call('POST', `/tasks/${task.id}/gates`, { agentId: 'a1', name: 'fast', head: SHA, exit: 0, command: 'npm test' });
    assert.equal(res.status, 200);
    assert.deepEqual({ ...res.body.gates.fast, at: null }, { head: SHA, exit: 0, dirty: false, command: 'npm test', where: null, tree: null, ms: null, waitMs: null, reusedFrom: null, at: null });
    const timed = await call('POST', `/tasks/${task.id}/gates`, { agentId: 'a1', name: 'fast', head: SHA, exit: 0, tree: 'b'.repeat(40), ms: 1500, waitMs: 20, reusedFrom: 'c'.repeat(40) });
    assert.deepEqual([timed.body.gates.fast.tree, timed.body.gates.fast.ms, timed.body.gates.fast.waitMs, timed.body.gates.fast.reusedFrom], ['b'.repeat(40), 1500, 20, 'c'.repeat(40)]);
    assert.equal((await call('POST', `/tasks/${task.id}/gates`, { agentId: 'a1', name: 'fast', head: SHA, exit: 0, ms: -1 })).status, 400);
    assert.equal((await call('POST', `/tasks/${task.id}/gates`, { agentId: 'a1', name: 'fast', head: SHA, exit: 0, tree: 'nope' })).status, 400);
  } finally {
    close();
  }
});

// A stub `gh` on PATH: the first key of GH_STUB's JSON that starts its argument line answers (a string as is, else JSON).
const stubBin = mkdtempSync(join(tmpdir(), 'ct-gh-'));
writeFileSync(join(stubBin, 'gh'), `#!${process.execPath}
const fs = require('node:fs');
const line = process.argv.slice(2).join(' ');
const hit = Object.entries(JSON.parse(fs.readFileSync(process.env.GH_STUB, 'utf8'))).find(([k]) => line.startsWith(k));
if (!hit) process.exit(1);
process.stdout.write(typeof hit[1] === 'string' ? hit[1] : JSON.stringify(hit[1]));
`, { mode: 0o755 });

// A git repository with one commit, and a board card claimed by `a1` whose repository profile has `gates`.
async function cardWithRepo(gates, ciPath = null, runner) {
  const board = await freshBoard(runner);
  const lock = join(mkdtempSync(join(tmpdir(), 'ct-lockdir-')), 'lock');
  const ghStub = join(stubBin, `${Math.random()}.json`);
  const dir = mkdtempSync(join(tmpdir(), 'ct-gate-'));
  const g = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: dir, encoding: 'utf8' }).trim();
  g('init', '-q'); writeFileSync(join(dir, 'f'), '1'); g('add', '.'); g('commit', '-qm', 'one');
  await board.call('PATCH', '/settings', { repositories: { 'o/r': { path: dir, gates, ciPath } } });
  const { body: task } = await board.call('POST', '/tasks', { title: 't', repository: 'o/r' });
  await board.call('POST', `/tasks/${task.id}/claim`, { agentId: 'a1' });
  const ct = (...args) => new Promise((resolve) => execFile(process.execPath, [CT, ...args], {
    cwd: dir, env: { ...process.env, CT_URL: board.url.replace(/\/api$/, ''), CT_TASK_ID: task.id, CT_AGENT_ID: 'a1', CT_HEAVY_LOCK: lock, GH_STUB: ghStub, PATH: `${stubBin}:${process.env.PATH}` },
  }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: stdout + stderr })));
  const gh = (answers) => writeFileSync(ghStub, JSON.stringify(answers));
  return { ...board, dir, task, ct, gh, lock, head: g('rev-parse', 'HEAD'), g };
}

test('ct gate runs the profile gate on HEAD, records it, stops on NO-GATE and skips an unset build', async () => {
  // .context/ is not ignored here: the gate's own record must not make the tree dirty.
  const b = await cardWithRepo({ quick: 'true', fast: 'exit 3', full: 'true' });
  try {
    const quick = await b.ct('gate', 'quick');
    assert.equal(quick.code, 0, quick.out);
    assert.match(quick.out, /GATE quick ok on/);
    const fast = await b.ct('gate', 'fast');
    assert.equal(fast.code, 1);
    assert.match(fast.out, /GATE FAIL fast \(exit 3\)/);
    const { body } = await b.call('GET', `/tasks/${b.task.id}`);
    assert.equal(body.gates.quick.head, b.head);
    assert.equal(body.gates.fast.exit, 3);
    assert.equal(JSON.parse(readFileSync(join(b.dir, '.context', 'gate.json'), 'utf8')).quick.head, b.head);
    assert.match((await b.ct('gate', 'build')).out, /SKIP-GATE build/);
    writeFileSync(join(b.dir, 'f'), 'changed');
    assert.match((await b.ct('gate', 'full')).out, /uncommitted changes/);
    b.g('checkout', '--', 'f');
    const full = await b.ct('gate', 'full');
    assert.equal(full.code, 0, full.out);
  } finally {
    b.close();
  }
  const none = await cardWithRepo({});
  try {
    assert.match((await none.ct('gate', 'quick')).out, /SKIP-GATE quick/);
    const r = await none.ct('gate', 'fast');
    assert.equal(r.code, 4);
    assert.match(r.out, /STOP: NO-GATE fast for o\/r/);
  } finally {
    none.close();
  }
});

test('ct gate full runs in the CI clone on the worktree HEAD when ciPath is set', async () => {
  const clone = mkdtempSync(join(tmpdir(), 'ct-ci-'));
  execFileSync('git', ['init', '-q'], { cwd: clone });
  const b = await cardWithRepo({ full: 'git rev-parse HEAD > "$CT_WORKTREE/ran.txt"' }, clone);
  try {
    writeFileSync(join(b.dir, '.git', 'info', 'exclude'), 'ran.txt\n');
    const r = await b.ct('gate', 'full');
    assert.equal(r.code, 0, r.out);
    assert.equal(readFileSync(join(b.dir, 'ran.txt'), 'utf8').trim(), b.head);
    const { body } = await b.call('GET', `/tasks/${b.task.id}`);
    assert.equal(body.gates.full.where, clone);
  } finally {
    b.close();
  }
});

test('ct ci: billing-blocked CI merges only on local fast + full + build|e2e on the PR head; red and no checks block', async () => {
  const b = await cardWithRepo({ fast: 'true', full: 'true', build: 'true' });
  try {
    const failed = { name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/o/r/actions/runs/9/job/42' };
    const base = { 'repo view': 'o/r', 'pr view 7': { statusCheckRollup: [failed], headRefOid: b.head } };
    b.gh({ ...base, 'api --paginate --slurp repos/o/r/check-runs/42/annotations': [[{ annotation_level: 'failure', message: BILLING }]] });
    const missing = await b.ct('ci', '7');
    assert.equal(missing.code, 1, missing.out);
    assert.match(missing.out, /CI BILLING test/);
    assert.match(missing.out, /LOCAL-GATES MISSING fast, full, build on/);
    for (const name of ['fast', 'full', 'build']) assert.equal((await b.ct('gate', name)).code, 0);
    const ok = await b.ct('ci', '7');
    assert.equal(ok.code, 0, ok.out);
    assert.match(ok.out, /LOCAL-GATES ok on/);
    b.gh({ ...base, 'api --paginate --slurp repos/o/r/check-runs/42/annotations': [[{ annotation_level: 'failure', message: 'expected 1' }]] });
    const red = await b.ct('ci', '7');
    assert.equal(red.code, 1);
    assert.match(red.out, /CI RED test/);
    b.gh({ ...base, 'pr view 7': { statusCheckRollup: [], headRefOid: b.head } });
    assert.match((await b.ct('ci', '7')).out, /CI UNKNOWN no checks reported/);
  } finally {
    b.close();
  }
});

test('ct ci checks live PR text before accepting green CI in a privacy-enabled checkout', async () => {
  const b = await cardWithRepo({});
  try {
    b.g('config', 'core.hooksPath', '.privacy-hooks');
    mkdirSync(join(b.dir, 'scripts'));
    copyFileSync(join(import.meta.dirname, '../scripts/privacy.mjs'), join(b.dir, 'scripts/privacy.mjs'));
    writeFileSync(join(b.dir, '.git', 'privacy-terms'), 'hiddenfixture');
    const view = { headRefOid: b.head, title: 'Release', body: 'HiddenFixture', statusCheckRollup: [{ name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }] };
    b.gh({ 'repo view': 'o/r', 'pr view 7': view });
    const bad = await b.ct('ci', '7');
    assert.equal(bad.code, 1, bad.out);
    assert.match(bad.out, /privacy/i);
    assert.doesNotMatch(bad.out, /HiddenFixture|CI GREEN/);
    b.gh({ 'repo view': 'o/r', 'pr view 7': { ...view, body: 'Summary' } });
    assert.match((await b.ct('ci', '7')).out, /CI GREEN/);
    b.gh({ 'repo view': 'o/r', 'pr view 7': { ...view, body: 'Summary', headRefOid: 'a'.repeat(40) } });
    const changed = await b.ct('ci', '7');
    assert.equal(changed.code, 1);
    assert.match(changed.out, /local HEAD differs/);
  } finally {
    b.close();
  }
});

test('ct gate reuses a pass on the same tree (no re-run) and runs again when the tree changes; it records run time', async () => {
  const count = join(mkdtempSync(join(tmpdir(), 'ct-count-')), 'n');
  const b = await cardWithRepo({ fast: `echo run >> '${count}'` });
  const runs = () => readFileSync(count, 'utf8').split('\n').filter(Boolean).length;
  try {
    assert.equal((await b.ct('gate', 'fast')).code, 0);
    const first = (await b.call('GET', `/tasks/${b.task.id}`)).body.gates.fast;
    assert.equal(Number.isInteger(first.ms) && Number.isInteger(first.waitMs), true);
    assert.match(first.tree, /^[0-9a-f]{40}$/);
    b.g('commit', '-q', '--allow-empty', '-m', 'same tree'); // a rebase onto an unmoved main keeps the tree
    const again = await b.ct('gate', 'fast');
    assert.equal(again.code, 0, again.out);
    assert.match(again.out, /GATE fast ok on \w+ \(reused: same tree as /);
    assert.equal(runs(), 1, 'not run again');
    const rec = (await b.call('GET', `/tasks/${b.task.id}`)).body.gates.fast;
    assert.deepEqual([rec.head, rec.reusedFrom, rec.exit], [b.g('rev-parse', 'HEAD'), b.head, 0]);
    writeFileSync(join(b.dir, 'f'), 'new'); b.g('commit', '-qam', 'new tree');
    assert.equal((await b.ct('gate', 'fast')).code, 0);
    assert.equal(runs(), 2, 'a new tree runs the gate');
    assert.equal((await b.call('GET', `/tasks/${b.task.id}`)).body.gates.fast.reusedFrom, null);
  } finally {
    b.close();
  }
});

test('ct push skips the pre-push hook (and the heavy lock) only once fast and full passed on HEAD', async () => {
  const b = await cardWithRepo({ fast: 'true', full: 'true' });
  try {
    const bare = mkdtempSync(join(tmpdir(), 'ct-remote-'));
    execFileSync('git', ['init', '-q', '--bare'], { cwd: bare });
    b.g('remote', 'add', 'origin', bare);
    b.g('checkout', '-qb', 'work');
    writeFileSync(join(b.dir, '.git', 'hooks', 'pre-push'), '#!/bin/sh\necho HOOK-RAN; exit 1\n', { mode: 0o755 });
    const hooked = await b.ct('push');
    assert.equal(hooked.code, 1, hooked.out);
    assert.match(hooked.out, /HOOK-RAN/);
    assert.match(hooked.out, /PUSH FAIL work/);
    assert.equal((await b.ct('gate', 'fast')).code, 0);
    assert.match((await b.ct('push')).out, /HOOK-RAN/, 'fast alone does not cover the hook');
    assert.equal((await b.ct('gate', 'full')).code, 0);
    b.g('config', 'core.hooksPath', '.privacy-hooks');
    const missing = await b.ct('push');
    assert.equal(missing.code, 1, missing.out);
    assert.match(missing.out, /privacy hook/i);
    mkdirSync(join(b.dir, '.privacy-hooks'));
    writeFileSync(join(b.dir, '.privacy-hooks', 'pre-push'), '#!/bin/sh\necho PRIVACY-RAN; exit 1\n', { mode: 0o755 });
    const privacy = await b.ct('push');
    assert.equal(privacy.code, 1, privacy.out);
    assert.match(privacy.out, /PRIVACY-RAN/);
    b.g('config', '--unset', 'core.hooksPath');
    mkdirSync(b.lock); // held by someone else: a hook-free push does not wait for it
    const pushed = await b.ct('push');
    assert.equal(pushed.code, 0, pushed.out);
    assert.doesNotMatch(pushed.out, /HOOK-RAN/);
    assert.match(pushed.out, /PUSHED work \(pre-push hook skipped: fast and full passed on /);
    assert.equal(execFileSync('git', ['rev-parse', 'refs/heads/work'], { cwd: bare, encoding: 'utf8' }).trim(), b.head);
  } finally {
    b.close();
  }
});

test('ct gate light runs only when the board allows it, then covers the push', async () => {
  let answer = { ok: false, reason: '900 changed lines (limit 100)' };
  const b = await cardWithRepo({ fast: 'true', light: 'echo LIGHT-RAN', full: 'true' }, null, { lightGate: async () => answer });
  try {
    const refused = await b.ct('gate', 'light');
    assert.equal(refused.code, 3, refused.out);
    assert.match(refused.out, /LIGHT-NO 900 changed lines \(limit 100\): run ct gate full/);
    assert.doesNotMatch(refused.out, /LIGHT-RAN/);
    assert.equal((await b.call('GET', `/tasks/${b.task.id}`)).body.gates?.light, undefined);
    answer = false; // no PR in review
    assert.equal((await b.ct('gate', 'light')).code, 3);
    answer = { ok: true, reason: null };
    const ran = await b.ct('gate', 'light');
    assert.equal(ran.code, 0, ran.out);
    assert.match(ran.out, /LIGHT-RAN[\s\S]*GATE light ok/);
    assert.equal((await b.call('GET', `/tasks/${b.task.id}`)).body.gates.light.head, b.head);
    assert.equal((await b.ct('gate', 'fast')).code, 0);
    const bare = mkdtempSync(join(tmpdir(), 'ct-remote-'));
    execFileSync('git', ['init', '-q', '--bare'], { cwd: bare });
    b.g('remote', 'add', 'origin', bare);
    b.g('checkout', '-qb', 'work');
    writeFileSync(join(b.dir, '.git', 'hooks', 'pre-push'), '#!/bin/sh\necho HOOK-RAN; exit 1\n', { mode: 0o755 });
    assert.match((await b.ct('push')).out, /PUSHED work \(pre-push hook skipped: fast and light passed on /);
  } finally {
    b.close();
  }
});

test('ct overlap lists other open PRs on the same files; ct push pushes with a lease and frees the lock', async () => {
  const b = await cardWithRepo({});
  try {
    const bare = mkdtempSync(join(tmpdir(), 'ct-remote-'));
    execFileSync('git', ['init', '-q', '--bare'], { cwd: bare });
    b.g('remote', 'add', 'origin', bare);
    b.g('push', '-q', 'origin', 'HEAD:main');
    b.g('fetch', '-q', 'origin');
    b.g('checkout', '-qb', 'work');
    writeFileSync(join(b.dir, 'g.js'), '1');
    b.g('add', 'g.js'); b.g('commit', '-qm', 'two');
    b.gh({ 'pr list': [{ number: 5, headRefName: 'other', files: [{ path: 'g.js' }] }, { number: 6, headRefName: 'work', files: [{ path: 'g.js' }] }] });
    const hit = await b.ct('overlap');
    assert.equal(hit.code, 0, hit.out);
    assert.match(hit.out, /OVERLAP #5 other: g\.js/);
    assert.doesNotMatch(hit.out, /#6/);
    b.gh({ 'pr list': [] });
    assert.match((await b.ct('overlap')).out, /^none/m);
    const pushed = await b.ct('push');
    assert.equal(pushed.code, 0, pushed.out);
    assert.equal(execFileSync('git', ['rev-parse', 'refs/heads/work'], { cwd: bare, encoding: 'utf8' }).trim(), b.g('rev-parse', 'HEAD'));
    assert.equal(existsSync(b.lock), false);
  } finally {
    b.close();
  }
});

test('ct gate still records a gate that outlasts the board keep-alive (the pooled socket is dead by then)', async () => {
  const b = await cardWithRepo({ fast: 'sleep 6' });
  try {
    const r = await b.ct('gate', 'fast');
    assert.equal(r.code, 0, r.out);
    assert.equal((await b.call('GET', `/tasks/${b.task.id}`)).body.gates.fast.head, b.head);
  } finally {
    b.close();
  }
});
