import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setupWorktree, cleanupMerged, cleanupNoPr, cleanupError, sweepWorktrees, worktreeOf } from '../src/worktrees.js';

// A stand-in for gh: `pr view` answers from pr.json beside it ({ state, headRefName }); `api -X DELETE .../refs/heads/<b>`
// deletes the branch in the bare origin named in origin.txt (not when api-noop is there). A stand-in for psql prints the hashes in hashes.txt.
const FAKE_GH = `#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const here = new URL('.', import.meta.url).pathname;
const a = process.argv.slice(2);
if (a[0] === 'api') {
  if (existsSync(here + 'api-noop')) process.exit(0);
  const ref = a.at(-1).replace(/^.*\\/git\\//, '');
  execFileSync('git', ['--git-dir', readFileSync(here + 'origin.txt', 'utf8'), 'update-ref', '-d', ref]);
  process.exit(0);
}
console.log(readFileSync(here + 'pr.json', 'utf8'));
`;
const FAKE_PSQL = `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
console.log(readFileSync(new URL('.', import.meta.url).pathname + 'hashes.txt', 'utf8'));
`;

const ID = 'abcdef12-0000-0000-0000-000000000000';
const BRANCH = 'tp/abcdef12';
let dir, origin, repo;
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const pr = (state, headRefName = BRANCH) => writeFileSync(join(dir, 'pr.json'), JSON.stringify({ state, headRefName }));
const task = (extra = {}) => ({ id: ID, repository: 'org/app', pullRequestNumber: 5, status: 'done', ...extra });

// A fresh origin and main checkout with the card's worktree, one commit on its branch, pushed.
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'wt-')));
  for (const [name, src] of [['gh', FAKE_GH], ['psql', FAKE_PSQL]]) { writeFileSync(join(dir, `${name}.mjs`), src); chmodSync(join(dir, `${name}.mjs`), 0o755); }
  process.env.GH_BIN = join(dir, 'gh.mjs');
  process.env.PSQL_BIN = join(dir, 'psql.mjs');
  origin = join(dir, 'origin.git');
  writeFileSync(join(dir, 'origin.txt'), origin);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  repo = join(dir, 'repo');
  execFileSync('git', ['clone', '-q', origin, repo], { stdio: 'ignore' });
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  const wt = worktreeOf(repo, ID).dir;
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt);
  writeFileSync(join(wt, 'a.txt'), 'a');
  git(wt, 'add', 'a.txt');
  git(wt, 'commit', '-q', '-m', 'work');
  git(wt, 'push', '-q', 'origin', BRANCH);
  pr('MERGED');
});
after(() => rmSync(dir, { recursive: true, force: true }));

const wtDir = () => worktreeOf(repo, ID).dir;
const localBranch = () => git(repo, 'branch', '--list', BRANCH).trim() !== '';
const remoteBranch = () => git(repo, 'ls-remote', 'origin', `refs/heads/${BRANCH}`).trim() !== '';

test('setupWorktree copies the env file and links node_modules and venvs, never replacing what is there', () => {
  writeFileSync(join(repo, '.env'), 'DATABASE_URL=x');
  mkdirSync(join(repo, 'node_modules'));
  mkdirSync(join(repo, 'py', '.venv', 'bin'), { recursive: true });
  writeFileSync(join(repo, 'py', '.venv', 'bin', 'python'), '');
  chmodSync(join(repo, 'py', '.venv', 'bin', 'python'), 0o755);
  mkdirSync(join(wtDir(), 'py'));
  setupWorktree(repo, wtDir(), { envFile: '.env' });
  assert.equal(readFileSync(join(wtDir(), '.env'), 'utf8'), 'DATABASE_URL=x');
  assert.equal(readlinkSync(join(wtDir(), 'node_modules')), '../../../node_modules');
  assert.ok(lstatSync(join(wtDir(), 'py', '.venv')).isSymbolicLink());
  assert.ok(existsSync(join(wtDir(), 'py', '.venv', 'bin', 'python')));
  writeFileSync(join(wtDir(), '.env'), 'mine');
  setupWorktree(repo, wtDir(), { envFile: '.env' }); // again: nothing overwritten, no error
  assert.equal(readFileSync(join(wtDir(), '.env'), 'utf8'), 'mine');
});

test('a merged PR: worktree, local and remote branch go, the main checkout is pulled; the links do not count as changes', () => {
  writeFileSync(join(repo, '.env'), 'X=1');
  mkdirSync(join(repo, 'node_modules'));
  setupWorktree(repo, wtDir(), { envFile: '.env' });
  mkdirSync(join(wtDir(), '.context'));
  writeFileSync(join(wtDir(), '.context', 'plan.md'), 'p');
  const steps = cleanupMerged({ path: repo, envFile: '.env' }, task());
  assert.equal(cleanupError(steps), '', JSON.stringify(steps));
  assert.ok(!existsSync(wtDir()));
  assert.ok(!localBranch());
  assert.ok(!remoteBranch());
});

test('not MERGED, or merged from another branch: nothing is touched', () => {
  for (const [state, head] of [['OPEN', BRANCH], ['CLOSED', BRANCH], ['MERGED', 'tp/99999999']]) {
    pr(state, head);
    const steps = cleanupMerged({ path: repo, envFile: null }, task());
    assert.deepEqual(steps.map((s) => [s.step, s.ok]), [['PR merged', false]]);
    assert.ok(existsSync(wtDir()) && localBranch() && remoteBranch());
  }
  const steps = cleanupMerged({ path: repo }, task({ pullRequestNumber: null }));
  assert.match(steps[0].error, /no PR number/);
});

test('uncommitted changes keep the worktree and its local branch, and say why', () => {
  writeFileSync(join(wtDir(), 'a.txt'), 'changed');
  writeFileSync(join(wtDir(), 'new.txt'), 'n');
  const steps = cleanupMerged({ path: repo }, task());
  const rm = steps.find((s) => s.step === 'remove worktree');
  assert.equal(rm.ok, false);
  assert.match(rm.error, /uncommitted changes.*a\.txt.*new\.txt/);
  assert.ok(existsSync(wtDir()) && localBranch());
  assert.ok(!steps.some((s) => s.step === 'delete branch'));
  assert.match(cleanupError(steps), /^cleanup remove worktree: kept/);
});

test('a remote branch still on origin after the DELETE is a failed step', () => {
  writeFileSync(join(dir, 'api-noop'), '');
  const steps = cleanupMerged({ path: repo }, task());
  assert.match(steps.find((s) => s.step === 'delete remote branch').error, /still exists on origin/);
  assert.match(cleanupError(steps), /cleanup delete remote branch/);
  assert.ok(remoteBranch());
});

test('a main checkout with its own commit and uncommitted changes is rebased onto origin, not left diverged', () => {
  // cleanupMerged runs Git outside the test helper, so the rebase needs a local committer.
  git(repo, 'config', '--local', 'user.name', 'Test User');
  git(repo, 'config', '--local', 'user.email', 'dev@example.com');
  const other = join(dir, 'other');
  execFileSync('git', ['clone', '-q', origin, other], { stdio: 'ignore' });
  git(other, 'commit', '-q', '--allow-empty', '-m', 'merged on origin');
  git(other, 'push', '-q', 'origin', 'main');
  writeFileSync(join(repo, 'note.md'), 'n');
  git(repo, 'add', 'note.md');
  git(repo, 'commit', '-q', '-m', 'local auto commit');
  writeFileSync(join(repo, 'note.md'), 'edited');
  const steps = cleanupMerged({ path: repo }, task());
  assert.equal(cleanupError(steps), '', JSON.stringify(steps));
  git(repo, 'merge-base', '--is-ancestor', 'origin/main', 'HEAD');
  assert.equal(git(repo, 'log', '-1', '--format=%s').trim(), 'local auto commit');
  assert.equal(readFileSync(join(repo, 'note.md'), 'utf8'), 'edited');
});

test('a main checkout off the default branch is not pulled and migrate does not run', () => {
  git(repo, 'checkout', '-q', '-b', 'other');
  const steps = cleanupMerged({ path: repo, migrate: 'touch migrated' }, task({ hasMigration: true }));
  assert.match(steps.find((s) => s.step === 'update main checkout').error, /on other, not main/);
  assert.match(steps.find((s) => s.step === 'migrate').error, /not run/);
  assert.ok(!existsSync(join(repo, 'migrated')));
});

test('migrate gets DATABASE_URL from the env file; a drizzle migration missing after it fails without echoing the URL', () => {
  const url = 'postgres://example.org/db';
  writeFileSync(join(repo, '.env'), `DATABASE_URL="${url}"\n`);
  mkdirSync(join(repo, 'drizzle', 'meta'), { recursive: true });
  writeFileSync(join(repo, 'drizzle', 'meta', '_journal.json'), JSON.stringify({ entries: [{ tag: '0001_a' }] }));
  writeFileSync(join(repo, 'drizzle', '0001_a.sql'), 'select 1;');
  writeFileSync(join(dir, 'hashes.txt'), 'nothing');
  const profile = { path: repo, envFile: '.env', migrate: 'echo "$DATABASE_URL" > got.txt' };
  let steps = cleanupMerged(profile, task({ hasMigration: true }));
  let m = steps.find((s) => s.step === 'migrate');
  assert.equal(readFileSync(join(repo, 'got.txt'), 'utf8').trim(), url);
  assert.match(m.error, /not applied: 0001_a/);
  assert.doesNotMatch(JSON.stringify(steps), /secret/);
  // recorded: the check passes (the worktree is already gone, so only the later steps run)
  writeFileSync(join(dir, 'hashes.txt'), createHash('sha256').update('select 1;').digest('hex'));
  steps = cleanupMerged(profile, task({ hasMigration: true }));
  m = steps.find((s) => s.step === 'migrate');
  assert.ok(m.ok, JSON.stringify(m));
  // a failing migrate is a failed step too
  steps = cleanupMerged({ ...profile, migrate: 'exit 4' }, task({ hasMigration: true }));
  assert.equal(steps.find((s) => s.step === 'migrate').ok, false);
});
test('husky: core.hooksPath is re-asserted absolute', () => {
  mkdirSync(join(repo, '.husky'));
  git(repo, 'config', 'core.hooksPath', '.husky/_');
  const steps = cleanupMerged({ path: repo }, task());
  assert.ok(steps.find((s) => s.step === 'hooks path').ok);
  assert.equal(git(repo, 'config', '--get', 'core.hooksPath').trim(), join(repo, '.husky', '_'));
});

const sweep = (tasks, active = []) => sweepWorktrees({ repositories: { 'org/app': { path: repo, envFile: null } }, tasks, activeTaskIds: new Set(active) });

test('sweep: a live card, an active agent, an open PR or an unknown PR state keep the worktree', () => {
  for (const status of ['todo', 'explore', 'implement', 'verify', 'pr']) assert.deepEqual(sweep([task({ status })]), []);
  assert.equal(sweep([task()], [ID])[0].reason, 'an agent is on the card');
  pr('OPEN');
  assert.match(sweep([task()])[0].reason, /OPEN/);
  writeFileSync(join(dir, 'pr.json'), 'not json');
  assert.match(sweep([task()])[0].reason, /unknown/);
  assert.match(sweep([task({ pullRequestNumber: null })])[0].reason, /without a PR/);
  assert.ok(existsSync(wtDir()) && localBranch());
});

test('sweep: an orphan with commits of its own, or with uncommitted changes, is kept', () => {
  assert.match(sweep([])[0].reason, /1 commit\(s\) not on main/);
  pr('CLOSED');
  writeFileSync(join(wtDir(), 'x.txt'), 'x');
  assert.match(sweep([task()])[0].reason, /uncommitted/);
  assert.ok(existsSync(wtDir()) && localBranch());
});

test('sweep: a deleted card with an open PR, or without a PR but with commits of its own, is kept', () => {
  const deletedAt = '2026-12-01T00:00:00Z';
  pr('OPEN');
  assert.match(sweep([task({ deletedAt })])[0].reason, /PR #5 is OPEN/);
  assert.match(sweep([task({ deletedAt, pullRequestNumber: null })])[0].reason, /1 commit\(s\) not on main/);
  assert.ok(existsSync(wtDir()) && localBranch());
});

test('sweep: a closed PR of a done card, and an orphan with nothing of its own, are removed with their branch', () => {
  pr('CLOSED');
  assert.deepEqual(sweep([task()]).map((r) => [r.action, r.reason]), [['removed', 'PR #5 closed']]);
  assert.ok(!existsSync(wtDir()) && !localBranch());
  assert.ok(remoteBranch(), 'the closed PR keeps its remote branch');
  git(repo, 'worktree', 'add', '-q', '-b', 'tp/12345678', join(repo, '.claude', 'worktrees', 'tp-12345678'));
  assert.deepEqual(sweep([]).map((r) => [r.worktree, r.action, r.reason]), [['tp-12345678', 'removed', 'no card']]);
});

test('sweep: a leftover directory git does not list is kept', () => {
  mkdirSync(join(repo, '.claude', 'worktrees', 'tp-00000000'), { recursive: true });
  const r = sweep([task({ status: 'todo' })]);
  assert.deepEqual(r.map((x) => [x.worktree, x.reason]), [['tp-00000000', 'not a registered git worktree']]);
});

test('cleanupNoPr removes a clean 0-commit worktree and branch (links and .context/ ignored)', () => {
  const noPrId = '11112222-0000-0000-0000-000000000000';
  const wt = worktreeOf(repo, noPrId);
  git(repo, 'worktree', 'add', '-q', '-b', wt.branch, wt.dir);
  writeFileSync(join(repo, '.env'), 'X=1');
  mkdirSync(join(repo, 'node_modules'));
  setupWorktree(repo, wt.dir, { envFile: '.env' });
  mkdirSync(join(wt.dir, '.context'));
  writeFileSync(join(wt.dir, '.context', 'plan.md'), 'checked main');

  const steps = cleanupNoPr({ path: repo, envFile: '.env' }, { id: noPrId });
  assert.equal(cleanupError(steps), '', JSON.stringify(steps));
  assert.ok(!existsSync(wt.dir));
  assert.equal(git(repo, 'branch', '--list', wt.branch).trim(), '');
  assert.deepEqual(steps.map((s) => [s.step, s.ok]), [['check commits', true], ['remove worktree', true], ['delete branch', true]]);
  // Already gone: no-op
  assert.deepEqual(cleanupNoPr({ path: repo, envFile: '.env' }, { id: noPrId }), []);
});

test('cleanupNoPr keeps worktree and branch when commits or uncommitted changes exist (no error)', () => {
  // Default fixture branch has 1 commit beyond main.
  const withCommit = cleanupNoPr({ path: repo }, task({ pullRequestNumber: null }));
  assert.equal(cleanupError(withCommit), '', JSON.stringify(withCommit));
  assert.equal(withCommit[0].ok, true);
  assert.match(withCommit[0].note, /kept:.*1 commit\(s\) not on main/);
  assert.ok(existsSync(wtDir()) && localBranch());

  // 0 commits, but dirty working tree.
  const dirtyId = '33334444-0000-0000-0000-000000000000';
  const wt = worktreeOf(repo, dirtyId);
  git(repo, 'worktree', 'add', '-q', '-b', wt.branch, wt.dir);
  writeFileSync(join(wt.dir, 'scratch.txt'), 'wip');
  const withDirty = cleanupNoPr({ path: repo }, { id: dirtyId });
  assert.equal(cleanupError(withDirty), '', JSON.stringify(withDirty));
  assert.equal(withDirty[0].ok, true);
  assert.match(withDirty[0].note, /kept: uncommitted changes.*scratch\.txt/);
  assert.ok(existsSync(wt.dir));
  assert.ok(git(repo, 'branch', '--list', wt.branch).trim() !== '');
});
