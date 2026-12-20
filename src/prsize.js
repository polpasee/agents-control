import { execFileSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

// A PR's change size for the Performance table: filesChanged, additions,
// deletions, testFilesChanged, hasMigration, hasNewDependency and prFiles (pr's queue order and overlap check).
// {} when gh cannot answer, so a run never fails on it. `gh pr view` lists at most 100 files: totals are exact, the
// test/migration counts are best effort on a bigger PR, and prFiles is null then (the board reads it as "overlaps every PR").
const TEST_PATH = /(^|\/)(tests?|__tests__|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.py$/;
const MIGRATION_PATH = /(^|\/)(drizzle|migrations?)\/[^/]+\.(sql|ts|js)$/;
const DEP_LINE = /^[+-]\s+"((?:@[\w.-]+\/)?[\w.-]+)":\s*"(?:[\^~]|>=?|<=?)?\d[^"]*",?$/;

export function prHead(repo, pr, ghBin = process.env.GH_BIN || join(homedir(), '.local', 'bin', 'gh')) {
  try {
    const info = JSON.parse(execFileSync(ghBin, ['pr', 'view', String(pr), '--repo', repo, '--json', 'number,state,isDraft,headRefOid'],
      { cwd: tmpdir(), encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] }));
    if (info.number === pr && info.state === 'OPEN' && info.isDraft === false && /^[0-9a-f]{40}$/.test(info.headRefOid)) return info.headRefOid;
  } catch { /* An unverified PR cannot be reviewed. */ }
  return null;
}

export function prSize(repo, pr, ghBin = process.env.GH_BIN || join(homedir(), '.local', 'bin', 'gh')) {
  const gh = (...args) => execFileSync(ghBin, args, { cwd: tmpdir(), encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  let d;
  try { d = JSON.parse(gh('pr', 'view', String(pr), '--repo', repo, '--json', 'additions,deletions,changedFiles,files')); } catch { return {}; }
  if (!Number.isInteger(d.changedFiles) || !Number.isInteger(d.additions)) return {};
  const paths = (d.files ?? []).map((f) => f.path ?? '');
  let hasNewDependency = false;
  if (paths.includes('package.json')) {
    let diff = '';
    try { diff = gh('pr', 'diff', String(pr), '--repo', repo); } catch { /* unknown: no new dependency seen */ }
    const part = diff.split('diff --git a/package.json b/package.json')[1]?.split('\ndiff --git ')[0] ?? '';
    const added = new Set();
    const removed = new Set();
    for (const line of part.split('\n')) {
      const m = DEP_LINE.exec(line);
      if (m) (line[0] === '+' ? added : removed).add(m[1]);
    }
    hasNewDependency = [...added].some((name) => !removed.has(name));
  }
  return {
    filesChanged: d.changedFiles,
    additions: d.additions,
    deletions: d.deletions ?? 0,
    testFilesChanged: paths.filter((p) => TEST_PATH.test(p)).length,
    hasMigration: paths.some((p) => MIGRATION_PATH.test(p)),
    hasNewDependency,
    prFiles: paths.length === d.changedFiles ? paths : null,
  };
}
