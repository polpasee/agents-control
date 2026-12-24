import { execFileSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

// Reviewer warnings:
// SQL-CHANGE / SQL-CHANGE UNKNOWN (PR diff touches SQL or migrations) and NO-RELOOP (first verifier score below
// passScore with no second round, or a Step 3 Implement run ended after the last scored Step 4 Verifier round).
export const TEST_PATH = /(^|\/)(tests?|__tests__|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.py$/;
const CODE_PATH = /\.([cm]?[jt]sx?|py|sql)$/;
const COMMENT_ADD = /^\+\s*(\/\/|\/\*|\*|#)/;
export const DIFF_FILE = /^diff --git .* "?b\/(.*?)"?$/;
const DB_CHAIN = /^\+\s*\.(?:select|insert|update|delete)\(/;

const SQL_CAST = "|[\\w'\")]::[a-z_]+\\b"; // in a .tsx file `li::marker` is CSS, not Postgres
const SQL_LINE_SRC = "sql`|\\.execute\\(|\\.query\\(|\\b(?:db|tx|trx)\\.(?:select|insert|update|delete)\\("
  + SQL_CAST
  + '|\\b(SELECT\\s.+\\sFROM|INSERT INTO|DELETE FROM|UPDATE\\s+\\w+\\s+SET|(LEFT|INNER) JOIN|ORDER BY|GROUP BY|WHERE\\s)';
const SQL_LINE = new RegExp(SQL_LINE_SRC);
const SQL_LINE_TSX = new RegExp(SQL_LINE_SRC.replace(SQL_CAST, ''));

export function prDiff(repo, pr, ghBin = process.env.GH_BIN || join(homedir(), '.local', 'bin', 'gh')) {
  try {
    return execFileSync(ghBin, ['pr', 'diff', String(pr), '--repo', repo], {
      cwd: tmpdir(), encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

export function sqlFiles(diff) {
  const found = [];
  let path = null;
  for (const line of diff.split('\n')) {
    const m = DIFF_FILE.exec(line);
    if (m) {
      path = m[1];
      if (path.startsWith('drizzle/') && !found.includes(path)) found.push(path);
    } else if (
      path && !found.includes(path) && !TEST_PATH.test(path) && CODE_PATH.test(path)
      && line.startsWith('+') && !line.startsWith('+++ ') && !COMMENT_ADD.test(line)
      && ((path.endsWith('.tsx') ? SQL_LINE_TSX : SQL_LINE).test(line)
        || (/^lib\/db\/.*\.ts$/.test(path) && DB_CHAIN.test(line)))
    ) {
      found.push(path);
    }
  }
  return found;
}

export function noReloopWarning(task, passScore = 8) {
  const tid = task.id.slice(0, 8);
  const steps = task.workflowSteps ?? [];
  const scores = steps.filter((r) => r.step === 4 && r.score != null).map((r) => r.score);
  if (scores.length === 1 && scores[0] < passScore) {
    return `NO-RELOOP ${tid}: first SCORE ${scores[0]} with no second verifier round`;
  }
  const rows = steps.filter((r) => !r.own);
  const ended = rows.filter((r) => r.step === 4 && r.score != null).map((r) => r.endedAt);
  if (ended.length > 0 && ended.every(Boolean)) {
    const maxEnded = ended.reduce((a, b) => (a > b ? a : b));
    const late = rows
      .filter((r) => r.step === 3)
      .map((r) => r.endedAt || r.startedAt || '')
      .filter((at) => at > maxEnded);
    if (late.length > 0) {
      const maxLate = late.reduce((a, b) => (a > b ? a : b));
      return `NO-RELOOP ${tid}: a Step 3 run ended ${maxLate}, after the last verifier ended ${maxEnded}; a code or test fix needs a new Step 4 Verify round (docs-only does not)`;
    }
  }
  return null;
}

export function reviewerWarnings(task, { passScore = 8, diff } = {}) {
  const tid = task.id.slice(0, 8);
  const warnings = [];
  const resolvedDiff = diff === undefined ? prDiff(task.repository, task.pullRequestNumber) : diff;
  if (resolvedDiff === null) {
    warnings.push(`SQL-CHANGE UNKNOWN ${tid}`);
  } else {
    const files = sqlFiles(resolvedDiff);
    if (files.length > 0) warnings.push(`SQL-CHANGE ${tid}: ${files.join(', ')}: integration run required`);
  }
  const noReloop = noReloopWarning(task, passScore);
  if (noReloop) warnings.push(noReloop);
  return warnings;
}
