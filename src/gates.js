// Gate discipline for `ct gate`, `ct ci`, `ct overlap` and `ct push` (bin/ct). No board state here: pure helpers and the
// machine-wide heavy lock, so they can be tested alone.
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { DIFF_FILE, sqlFiles, TEST_PATH } from './warnings.js';

export const GATE_NAMES = ['quick', 'fast', 'light', 'full', 'build', 'e2e'];
// Run on a committed tree, one at a time on the whole machine, and in the CI clone (ciPath) when the profile has one.
export const HEAVY = ['light', 'full', 'build', 'e2e'];
// A missing fast/full gate stops the agent (NO-GATE), as TP's ci-fast / full-suite did; a missing quick/build/e2e is skipped.
export const REQUIRED = ['fast', 'full'];

export const gateCommand = (profile, name) => (profile?.gates?.[name] || '').trim() || null;

// The heavy lock: one heavy suite or push at a time on this machine. A lock whose holder process is gone is taken over.
export const lockPath = () => process.env.CT_HEAVY_LOCK || join(tmpdir(), 'ct-heavy.lock');
export const HEAVY_LOCK_OLD_MS = 75 * 60_000; // alert-only threshold

// Read-only check of the heavy lock's age for Check-up / Control Room alerts. Never removes or takes over the lock.
export function heavyLockAlert(now = Date.now(), dir = lockPath()) {
  let stat;
  try { stat = statSync(dir); } catch { return null; }
  let owner = null;
  try { owner = JSON.parse(readFileSync(join(dir, 'holder.json'), 'utf8')); } catch { /* torn or missing: fall back to dir mtime */ }
  const parsed = owner?.at ? Date.parse(owner.at) : NaN;
  const since = Number.isFinite(parsed) ? parsed : stat.mtimeMs;
  const ageMs = now - since;
  if (!(ageMs >= HEAVY_LOCK_OLD_MS)) return null;
  const ageMinutes = Math.round(ageMs / 60_000);
  const holder = owner?.what ?? '?';
  return {
    kind: 'HEAVY-LOCK-OLD',
    taskId: null,
    holder,
    where: owner?.where ?? null,
    pid: owner?.pid ?? null,
    ageMinutes,
    message: `heavy lock held by ${holder}${owner?.where ? ` (${owner.where})` : ''}${owner?.pid ? ` pid ${owner.pid}` : ''} for ${ageMinutes} min`,
  };
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };

function tryLock(dir, holder) {
  try {
    mkdirSync(dir);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    let owner = null;
    try { owner = JSON.parse(readFileSync(join(dir, 'holder.json'), 'utf8')); } catch { /* being written, or torn: wait */ }
    if (owner && !alive(owner.pid)) { rmSync(dir, { recursive: true, force: true }); return tryLock(dir, holder); }
    return owner ?? { what: '?' };
  }
  writeFileSync(join(dir, 'holder.json'), JSON.stringify({ pid: process.pid, ...holder, at: new Date().toISOString() }));
  return null;
}

// Waits for the lock (HEAVY-WAIT lines on `log`), at most `waitMs`, then goes on without it, as TP did. Returns release().
export async function heavyLock(holder, { log = console.log, pollMs = Number(process.env.CT_HEAVY_POLL_MS || 30000), waitMs = Number(process.env.CT_HEAVY_WAIT_MS || 45 * 60000) } = {}) {
  const dir = lockPath();
  const begin = Date.now();
  let other = tryLock(dir, holder);
  if (other) log(`HEAVY-WAIT ${other.what ?? '?'} running in ${other.where ?? '?'}`);
  while (other) {
    if (Date.now() - begin >= waitMs) {
      log(`HEAVY-WAIT TIMEOUT after ${Math.round((Date.now() - begin) / 1000)} s: going on`);
      return () => {};
    }
    await sleep(pollMs);
    other = tryLock(dir, holder);
    if (!other) log(`HEAVY-WAIT END after ${Math.round((Date.now() - begin) / 1000)} s`);
  }
  // process.exit (ct's fail) skips finally blocks: the exit hook frees the lock then too.
  const release = () => { process.off('exit', release); rmSync(dir, { recursive: true, force: true }); };
  process.once('exit', release);
  return release;
}

// One statusCheckRollup item: ok | pending | failed | null (a shape we do not know).
export function checkState(c) {
  if (c.__typename === 'StatusContext') return { SUCCESS: 'ok', PENDING: 'pending', EXPECTED: 'pending', FAILURE: 'failed', ERROR: 'failed' }[c.state] ?? null;
  if (!c.status) return null;
  if (c.status !== 'COMPLETED') return 'pending';
  if (!c.conclusion) return null;
  return ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c.conclusion) ? 'ok' : 'failed';
}

export const BILLING = 'The job was not started because recent account payments have failed or your spending limit needs to be increased';

// A failed check is billing-blocked when every `failure` annotation is GitHub's billing sentence (the whole sentence:
// a real test may print the word). annotations = null when they could not be read.
export function failedVerdict(c, annotations) {
  if (c.__typename === 'StatusContext') return 'red';
  if (!Array.isArray(annotations)) return null;
  const failures = annotations.filter((n) => n?.annotation_level === 'failure');
  return failures.length && failures.every((n) => String(n.message).startsWith(BILLING)) ? 'billing' : 'red';
}

// The GitHub API path of a check's annotations, or null when the check is not a check run of `repo`.
export function annotationsPath(c, repo) {
  const m = (c.detailsUrl ?? '').match(new RegExp(`^https://github\\.com/${repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/(?:actions/runs/\\d+/job|runs)/(\\d+)(?:[/?#]|$)`, 'i'));
  return m && `repos/${repo}/check-runs/${m[1]}/annotations?per_page=100`;
}

// The PR's checks -> { result: GREEN | BILLING | PENDING | RED | UNKNOWN, names }. Zero checks is UNKNOWN, never a pass;
// a mix of billing and real failures is RED. annotationsOf(check) gives the check's annotations or null.
export function ciVerdict(checks, annotationsOf) {
  if (!Array.isArray(checks) || !checks.length) return { result: 'UNKNOWN', names: ['no checks reported'] };
  const groups = { pending: [], billing: [], red: [], unknown: [] };
  for (const c of checks) {
    const name = c.name || c.context || '?';
    const state = checkState(c);
    if (state === 'pending') groups.pending.push(name);
    else if (state === 'failed') {
      const v = failedVerdict(c, annotationsOf(c));
      (v ? groups[v] : groups.unknown).push(v ? name : `${name}: annotations unreadable`);
    } else if (state === null) groups.unknown.push(`${name}: unknown state`);
  }
  for (const [key, result] of [['red', 'RED'], ['unknown', 'UNKNOWN'], ['pending', 'PENDING'], ['billing', 'BILLING']]) {
    if (groups[key].length) return { result, names: groups[key] };
  }
  return { result: 'GREEN', names: [] };
}

// The billing-blocked fallback merge gate: the board recorded passing, clean fast and full gates and a passing build or e2e
// gate on `sha`. A profile with neither build nor e2e set needs fast and full only. light: a light pass stands in for full,
// unless full ran on `sha` and did not pass.
export function localGatesPass(gates, sha, profile, light = false) {
  const ok = (name) => gates?.[name]?.head === sha && gates[name].exit === 0 && !gates[name].dirty;
  const lightCovers = light && ok('light') && gates.full?.head !== sha;
  const second = ['build', 'e2e'].filter((n) => gateCommand(profile, n));
  const missing = [...['fast', 'full'].filter((n) => !ok(n) && !(n === 'full' && lightCovers)), ...(second.length && !second.some(ok) ? [second.join(' or ')] : [])];
  return { ok: missing.length === 0, missing };
}

// The light tier: a small, low-risk PR may merge on the profile's `light` gate instead of `full`. Nothing is dropped, only
// delayed: every PR is rebased on main, so the next full run also tests the light merges before it, and after `unverified`
// of them in a row the next PR must run full. Anything unknown means full.
export const LIGHT = { lines: 100, files: 8, unverified: 4 };
const LIGHT_PATH = /\.(tsx?|css|md)$/; // so no migration, dependency, script, Python or CI file
const RISKY_PATH = /(^|\/)(\(?auth\)?|api|db|drizzle|migrations?|middleware|proxy)(\/|\.)|permission|can-edit|session|\.config\./i;
const RISKY_WORD = /permission|session|auth(?!ors?\b)|admin|owner|role(?!=["'{])|token|cookie|jwt|password|secret|forbidden|\b(require|verify)\w*\(|\.where\(/i;
const RISKY_CALL = /\bcan[A-Z]\w*\(/;
// Outside these, a folder named tests or e2e may hold shipped code, which the checks below would skip as a test.
const REAL_TEST = /^(tests|e2e)\/|\.(test|spec)\.tsx?$/;
const RISKY_WORK = ['migration', 'concurrency-permissions'];

// Why this PR needs the full gate, or null when light is enough. pr = gh's { additions, deletions, changedFiles, files }.
export function lightRefusal({ workType, pr, diff, unverified, mainRed }) {
  if (mainRed) return 'main is red';
  if (unverified >= LIGHT.unverified) return `${unverified} light merges since the last full run`;
  if (RISKY_WORK.includes(workType)) return `work type ${workType}`;
  const paths = (pr?.files ?? []).map((f) => f.path);
  if (![pr?.additions, pr?.deletions, pr?.changedFiles].every(Number.isInteger) || !paths.length || paths.length !== pr.changedFiles || !diff) return 'the PR could not be read in full';
  const lines = pr.additions + pr.deletions;
  if (lines > LIGHT.lines) return `${lines} changed lines (limit ${LIGHT.lines})`;
  if (paths.length > LIGHT.files) return `${paths.length} changed files (limit ${LIGHT.files})`;
  const risky = paths.find((p) => !LIGHT_PATH.test(p) || (RISKY_PATH.test(p) && !p.endsWith('.md')) || (TEST_PATH.test(p) && !REAL_TEST.test(p)));
  if (risky) return `changes ${risky}`;
  // gh lists a moved file under its new name only.
  if (/^(rename|copy) from /m.test(diff)) return 'moves or copies a file';
  // Removed lines count like added ones: dropping a check or a filter is as risky as adding one. Docs and tests change no
  // behaviour, and the light gate runs the changed tests.
  let path = '';
  const changed = diff.split('\n').filter((l) => {
    path = DIFF_FILE.exec(l)?.[1] ?? path;
    return /^[+-](?!\+\+ |-- )/.test(l) && !path.endsWith('.md') && !TEST_PATH.test(path);
  });
  const [sql] = sqlFiles(diff.replace(/^-(?!-- )/gm, '+'));
  if (sql) return `changes SQL in ${sql}`;
  return changed.some((l) => RISKY_WORD.test(l) || RISKY_CALL.test(l)) ? 'changes a line about access, auth, sessions or a query filter' : null;
}

// A gate that passed cleanly with the same command on this exact tree need not run again (a rebase onto an unmoved
// main, or an empty commit, keeps the tree): the stored record, or null. No tree read is never a hit.
const SHA40 = /^[0-9a-f]{40}$/;
export function reusableGate(record, tree, command) {
  const hit = record && SHA40.test(tree ?? '') && record.tree === tree && record.exit === 0 && !record.dirty && record.command === command;
  return hit ? record : null;
}

// fast + full run everything a repository's pre-push hook runs (e.g. tsc, lint, migrations, typecheck:tests, unit),
// so once both passed on this very HEAD, ct push may skip the hook and the heavy lock it needs. A light gate must run the hook's checks too.
export const hookCovered = (gates, head) => {
  const ok = (n) => gates?.[n]?.head === head && gates[n].exit === 0 && !gates[n].dirty;
  return ok('fast') && (ok('full') || ok('light'));
};

// This branch's changed files against every other open PR's: [{ number, branch, shared }].
export function overlap(mine, prs, branch) {
  const set = new Set(mine);
  return prs.filter((p) => p.headRefName !== branch)
    .map((p) => ({ number: p.number, branch: p.headRefName, shared: (p.files ?? []).map((f) => f.path).filter((f) => set.has(f)).sort() }))
    .filter((p) => p.shared.length);
}
