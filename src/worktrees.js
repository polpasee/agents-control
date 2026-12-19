import { execFileSync, execSync } from 'node:child_process';
import { accessSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

// A card's worktree: set up for the gates (env file, node_modules, venv), cleaned up after its merge, and swept by the
// check-up when its card is gone or its PR was closed.
// Removing a worktree or a branch destroys work, so every removal first proves it is safe and otherwise keeps it, saying why.

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
const ghBin = () => process.env.GH_BIN || join(homedir(), '.local', 'bin', 'gh');
const psqlBin = () => process.env.PSQL_BIN || 'psql';
const gh = (...args) => execFileSync(ghBin(), args, { cwd: tmpdir(), encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] });
const present = (p) => { try { lstatSync(p); return true; } catch { return false; } };
const isDir = (p) => { try { return lstatSync(p).isDirectory(); } catch { return false; } };

export const worktreeOf = (repoPath, id) => ({ dir: join(repoPath, '.claude', 'worktrees', `tp-${id.slice(0, 8)}`), branch: `tp/${id.slice(0, 8)}` });

// The main checkout's virtualenvs (<dir>/.venv with bin/python), at most three folders deep.
function venvs(root, rel = '', depth = 0) {
  let entries = [];
  try { entries = readdirSync(join(root, rel), { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of entries.filter((x) => x.isDirectory())) {
    const p = join(rel, e.name);
    if (e.name === '.venv') {
      try { accessSync(join(root, p, 'bin', 'python'), constants.X_OK); out.push(p); } catch { /* no interpreter: not a venv */ }
    } else if (depth < 3 && !e.name.startsWith('.') && e.name !== 'node_modules') out.push(...venvs(root, p, depth + 1));
  }
  return out;
}

// What the gates need in a worktree, from the main checkout; nothing that already exists is touched (never overwritten,
// never a copy of node_modules or a venv: a relative link). Safe to call on every run.
export function setupWorktree(repoPath, wtDir, { envFile } = {}) {
  if (envFile && existsSync(join(repoPath, envFile)) && !present(join(wtDir, envFile))) {
    mkdirSync(dirname(join(wtDir, envFile)), { recursive: true });
    copyFileSync(join(repoPath, envFile), join(wtDir, envFile));
  }
  if (isDir(join(repoPath, 'node_modules')) && !present(join(wtDir, 'node_modules'))) {
    symlinkSync(relative(wtDir, join(repoPath, 'node_modules')), join(wtDir, 'node_modules'));
  }
  for (const v of venvs(repoPath)) {
    const link = join(wtDir, v);
    if (isDir(dirname(link)) && !present(link)) symlinkSync(relative(dirname(link), join(repoPath, v)), link);
  }
}

// What `git status` shows in a worktree besides what setupWorktree put there and the agent's .context/ notes.
export function dirtyEntries(wtDir, envFile) {
  const ours = new Set(['?? node_modules', '?? .context/', ...(envFile ? [`?? ${envFile}`] : [])]);
  return git(wtDir, 'status', '--porcelain').split('\n').filter((l) => l && !ours.has(l) && !/^\?\? (.+\/)?\.venv$/.test(l));
}

const hasOrigin = (repoPath) => git(repoPath, 'remote').split('\n').includes('origin');
// origin's default branch (origin/HEAD), else main, else master.
function defaultBranch(repoPath, origin) {
  if (origin) { try { return git(repoPath, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD').trim().replace(/^origin\//, ''); } catch { /* not set */ } }
  for (const b of ['main', 'master']) if (git(repoPath, 'branch', '--list', b).trim()) return b;
  throw new Error('no default branch (origin/HEAD, main or master)');
}
const registered = (repoPath, dir) => git(repoPath, 'worktree', 'list', '--porcelain').split('\n').includes(`worktree ${realpathSync(dir)}`);

export function databaseUrl(repoPath, envFile) {
  if (!envFile) return null;
  let text = '';
  try { text = readFileSync(join(repoPath, envFile), 'utf8'); } catch { return null; }
  const m = /^DATABASE_URL=(.*)$/m.exec(text);
  return m ? m[1].trim().replace(/^["']|["']$/g, '') : null;
}

// Tags in drizzle/meta/_journal.json whose .sql sha256 is not in the database's drizzle.__drizzle_migrations: drizzle skips a
// migration whose journal `when` is older than the newest applied one, so "migrate exited 0" is not proof.
export function missingMigrations(repoPath, url) {
  const journal = JSON.parse(readFileSync(join(repoPath, 'drizzle', 'meta', '_journal.json'), 'utf8'));
  let have;
  try {
    have = new Set(execFileSync(psqlBin(), [url, '-Atc', 'select hash from drizzle.__drizzle_migrations'], { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }).split('\n'));
  } catch {
    throw new Error('psql could not read drizzle.__drizzle_migrations from DATABASE_URL'); // the URL holds a password: never echoed
  }
  return journal.entries.map((e) => e.tag)
    .filter((tag) => !have.has(createHash('sha256').update(readFileSync(join(repoPath, 'drizzle', `${tag}.sql`))).digest('hex')));
}

// After the reviewer's merge (and again from POST /api/tasks/:id/cleanup). Each step is recorded { step, ok, error?, note? }:
//   PR merged (gh: MERGED, head branch = this card's tp/<id8>) - otherwise nothing else runs;
//   remove worktree (only when clean) -> delete branch (only when the worktree went);
//   delete remote branch (gh api DELETE, proved gone by ls-remote) -> fetch --prune -> update main checkout (on the default
//   branch, pull --rebase --autostash, origin's HEAD in HEAD) -> hooks path (husky: absolute core.hooksPath) -> migrate (only on an
//   up-to-date main checkout; DATABASE_URL from the env file; drizzle: every journal entry's hash recorded after it).
export function cleanupMerged(profile, task) {
  const repo = profile.path;
  const wt = worktreeOf(repo, task.id);
  const url = databaseUrl(repo, profile.envFile);
  const steps = [];
  const step = (name, fn) => {
    try {
      const note = fn();
      steps.push({ step: name, ok: true, ...(note && { note }) });
      return true;
    } catch (err) {
      let error = String(err.stderr || err.message).trim();
      if (url) error = error.replaceAll(url, '<DATABASE_URL>');
      steps.push({ step: name, ok: false, error: error.slice(0, 500) });
      return false;
    }
  };
  const merged = step('PR merged', () => {
    if (!task.pullRequestNumber) throw new Error('the card has no PR number');
    const pr = JSON.parse(gh('pr', 'view', String(task.pullRequestNumber), '--repo', task.repository, '--json', 'state,headRefName'));
    if (pr.state !== 'MERGED') throw new Error(`PR #${task.pullRequestNumber} is ${pr.state}, not MERGED: nothing cleaned up`);
    if (pr.headRefName !== wt.branch) throw new Error(`PR #${task.pullRequestNumber} is from ${pr.headRefName}, not ${wt.branch}: nothing cleaned up`);
  });
  if (!merged) return steps;
  let removed = true;
  if (existsSync(wt.dir)) {
    removed = step('remove worktree', () => {
      const dirty = dirtyEntries(wt.dir, profile.envFile);
      if (dirty.length) throw new Error(`kept: uncommitted changes (${dirty.slice(0, 5).join(', ')})`);
      git(repo, 'worktree', 'remove', '--force', wt.dir); // --force only for our own untracked links, checked above
    });
  }
  if (removed && git(repo, 'branch', '--list', wt.branch).trim()) step('delete branch', () => git(repo, 'branch', '-D', wt.branch));
  const origin = hasOrigin(repo);
  if (origin) {
    step('delete remote branch', () => {
      const ref = `refs/heads/${wt.branch}`;
      if (!git(repo, 'ls-remote', 'origin', ref).trim()) return 'already gone';
      gh('api', '-X', 'DELETE', `repos/${task.repository}/git/${ref}`);
      if (git(repo, 'ls-remote', 'origin', ref).trim()) throw new Error(`${wt.branch} still exists on origin`);
    });
    step('fetch', () => git(repo, 'fetch', '--prune', '-q', 'origin') && null);
  }
  const upToDate = step('update main checkout', () => {
    const branch = defaultBranch(repo, origin);
    const head = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim();
    if (head !== branch) throw new Error(`the main checkout is on ${head}, not ${branch}: not pulled`);
    if (!origin) return 'no origin remote: nothing to pull';
    git(repo, 'pull', '--rebase', '--autostash', '-q');
    try { git(repo, 'merge-base', '--is-ancestor', `origin/${branch}`, 'HEAD'); } catch { throw new Error(`HEAD does not contain origin/${branch} after the pull`); }
  });
  if (isDir(join(repo, '.husky'))) {
    step('hooks path', () => {
      const want = join(repo, '.husky', '_');
      let have = '';
      try { have = git(repo, 'config', '--get', 'core.hooksPath').trim(); } catch { /* unset */ }
      if (have === want) return null;
      git(repo, 'config', 'core.hooksPath', want);
      return `core.hooksPath re-asserted to ${want}`;
    });
  }
  if (profile.migrate && task.hasMigration) {
    step('migrate', () => {
      if (!upToDate) throw new Error('not run: the main checkout is not up to date');
      const drizzle = existsSync(join(repo, 'drizzle', 'meta', '_journal.json'));
      if (drizzle && !url) throw new Error(`no DATABASE_URL in ${profile.envFile ?? 'the env file (none set)'}: cannot check the drizzle journal`);
      execSync(profile.migrate, { cwd: repo, env: { ...process.env, ...(url && { DATABASE_URL: url }) }, stdio: ['ignore', 'pipe', 'pipe'] });
      if (!drizzle) return null;
      const missing = missingMigrations(repo, url);
      if (missing.length) throw new Error(`migrate exited 0 but not applied: ${missing.join(', ')}`);
      return 'every drizzle journal entry is recorded';
    });
  }
  return steps;
}

// The card's lastError for a cleanup: '' when every step held.
export const cleanupError = (steps) => steps.filter((s) => !s.ok).map((s) => `cleanup ${s.step}: ${s.error}`).join('; ');

// After a Coder closes a card with `ct complete-nopr` (no PR): remove the worktree and its local branch only when the
// branch has no commit beyond the default branch and the worktree has no uncommitted changes (besides setupWorktree links
// and .context/). Keeping a worktree with commits or uncommitted changes is safe, not a failure (recorded as ok + note).
export function cleanupNoPr(profile, task) {
  const repo = profile.path;
  const wt = worktreeOf(repo, task.id);
  const steps = [];
  const step = (name, fn) => {
    try {
      const note = fn();
      steps.push({ step: name, ok: true, ...(note && { note }) });
      return true;
    } catch (err) {
      steps.push({ step: name, ok: false, error: String(err.stderr || err.message).trim().slice(0, 500) });
      return false;
    }
  };
  const hasDir = existsSync(wt.dir);
  const hasBranch = git(repo, 'branch', '--list', wt.branch).trim() !== '';
  if (!hasDir && !hasBranch) return steps;

  let keepReason = null;
  const checked = step('check commits', () => {
    const base = defaultBranch(repo, hasOrigin(repo));
    const branchAhead = hasBranch ? Number(git(repo, 'rev-list', '--count', `${base}..${wt.branch}`).trim()) : 0;
    const headAhead = hasDir ? Number(git(wt.dir, 'rev-list', '--count', `${base}..HEAD`).trim()) : 0;
    const ahead = Math.max(branchAhead, headAhead);
    if (ahead > 0) {
      keepReason = `kept: ${wt.branch} has ${ahead} commit(s) not on ${base}`;
      return keepReason;
    }
    if (hasDir) {
      if (!registered(repo, wt.dir)) {
        keepReason = 'kept: not a registered git worktree';
        return keepReason;
      }
      const dirty = dirtyEntries(wt.dir, profile.envFile);
      if (dirty.length) {
        keepReason = `kept: uncommitted changes (${dirty.slice(0, 5).join(', ')})`;
        return keepReason;
      }
    }
    return null;
  });
  if (!checked || keepReason) return steps;

  let removed = true;
  if (hasDir) {
    removed = step('remove worktree', () => {
      git(repo, 'worktree', 'remove', '--force', wt.dir); // --force only for our own untracked links, checked above
    });
  }
  if (removed && hasBranch) {
    step('delete branch', () => {
      git(repo, 'branch', '-D', wt.branch);
    });
  }
  return steps;
}

// The check-up's sweep of .claude/worktrees/tp-<id8> in every repository. A worktree is removed (with its local branch) only
// when it is a registered git worktree with no agent on its card and nothing uncommitted, and either
//   - closed: its card is done or deleted and gh says its PR is CLOSED or MERGED (GitHub keeps the PR's commits), or
//   - orphan: no card has it (or a deleted one without a PR) and its branch has no commit beyond the default branch.
// A live card's worktree (todo, in work, pr) is never touched. Returns what was removed and what was kept, and why.
export function sweepWorktrees({ repositories, tasks, activeTaskIds }) {
  const out = [];
  for (const [repository, profile] of Object.entries(repositories)) {
    const root = join(profile.path, '.claude', 'worktrees');
    let names = [];
    try { names = readdirSync(root).filter((n) => /^tp-[0-9a-f]{8}$/.test(n)); } catch { continue; }
    for (const name of names) {
      const id8 = name.slice(3);
      const dir = join(root, name);
      const branch = `tp/${id8}`;
      const card = tasks.find((t) => t.id.startsWith(id8) && t.repository === repository) ?? null;
      if (card && !card.deletedAt && card.status !== 'done') continue; // live
      const keep = (reason) => out.push({ repository, worktree: name, action: 'kept', reason });
      try {
        if (activeTaskIds.has(card?.id)) { keep('an agent is on the card'); continue; }
        if (!registered(profile.path, dir)) { keep('not a registered git worktree'); continue; }
        let why;
        if (card?.pullRequestNumber) {
          let state = 'unknown';
          try { state = JSON.parse(gh('pr', 'view', String(card.pullRequestNumber), '--repo', repository, '--json', 'state')).state; } catch { /* keep */ }
          if (!['CLOSED', 'MERGED'].includes(state)) { keep(`PR #${card.pullRequestNumber} is ${state}`); continue; }
          why = `PR #${card.pullRequestNumber} ${state.toLowerCase()}`;
        } else if (card && !card.deletedAt) {
          keep('done card without a PR'); continue;
        } else {
          const base = defaultBranch(profile.path, hasOrigin(profile.path));
          const ahead = Number(git(profile.path, 'rev-list', '--count', `${base}..${branch}`).trim());
          if (ahead > 0) { keep(`${branch} has ${ahead} commit(s) not on ${base}`); continue; }
          why = card ? 'card deleted' : 'no card';
        }
        const dirty = dirtyEntries(dir, profile.envFile);
        if (dirty.length) { keep(`uncommitted changes (${dirty.slice(0, 5).join(', ')})`); continue; }
        git(profile.path, 'worktree', 'remove', '--force', dir);
        if (git(profile.path, 'branch', '--list', branch).trim()) git(profile.path, 'branch', '-D', branch);
        out.push({ repository, worktree: name, action: 'removed', reason: why });
      } catch (err) {
        keep(String(err.stderr || err.message).trim().slice(0, 300));
      }
    }
  }
  return out;
}
