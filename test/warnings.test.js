import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sqlFiles, noReloopWarning, reviewerWarnings } from '../src/warnings.js';
import { openStore } from '../src/store.js';
import { createRunner } from '../src/runner.js';

test('sqlFiles detects drizzle migrations, SQL patterns, and lib/db chains while ignoring tests, comments, and tsx CSS', () => {
  const diff = [
    'diff --git a/drizzle/0012_add_idx.sql b/drizzle/0012_add_idx.sql',
    '+++ b/drizzle/0012_add_idx.sql',
    '+CREATE INDEX idx_users ON users(id);',
    'diff --git a/src/repo.ts b/src/repo.ts',
    '+++ b/src/repo.ts',
    '+const rows = await db.select().from(users);',
    'diff --git a/lib/db/orders.ts b/lib/db/orders.ts',
    '+++ b/lib/db/orders.ts',
    '+  .update(orders)',
    'diff --git a/src/other.ts b/src/other.ts',
    '+++ b/src/other.ts',
    '+  .update(items)',
    'diff --git a/src/cast.ts b/src/cast.ts',
    '+++ b/src/cast.ts',
    "+const x = '123'::uuid;",
    'diff --git a/src/ui.tsx b/src/ui.tsx',
    '+++ b/src/ui.tsx',
    '+const cls = "li::marker text-sm";',
    'diff --git a/src/comments.ts b/src/comments.ts',
    '+++ b/src/comments.ts',
    '+// SELECT * FROM users',
    '-await db.delete(users);',
    'diff --git a/src/repo.test.ts b/src/repo.test.ts',
    '+++ b/src/repo.test.ts',
    '+await db.insert(users).values({});',
    'diff --git a/tests/test_db.py b/tests/test_db.py',
    '+++ b/tests/test_db.py',
    '+cur.execute("DELETE FROM users")',
  ].join('\n');

  assert.deepEqual(sqlFiles(diff), [
    'drizzle/0012_add_idx.sql',
    'src/repo.ts',
    'lib/db/orders.ts',
    'src/cast.ts',
  ]);
});

test('noReloopWarning flags single low verifier score and Step 3 after last verifier', () => {
  const id = '12345678-aaaa-bbbb-cccc-1234567890ab';

  // Single score below passScore
  assert.equal(
    noReloopWarning({ id, workflowSteps: [{ step: 4, score: 7.5, endedAt: '2026-01-01T00:05:00Z' }] }, 8),
    'NO-RELOOP 12345678: first SCORE 7.5 with no second verifier round',
  );

  // Respects custom passScore
  assert.equal(
    noReloopWarning({ id, workflowSteps: [{ step: 4, score: 7.5, endedAt: '2026-01-01T00:05:00Z' }] }, 7),
    null,
  );

  // Two verifier rounds (reloop happened) -> clean
  assert.equal(
    noReloopWarning({
      id,
      workflowSteps: [
        { step: 4, score: 6, endedAt: '2026-01-01T00:05:00Z' },
        { step: 3, endedAt: '2026-01-01T00:08:00Z' },
        { step: 4, score: 8.5, endedAt: '2026-01-01T00:10:00Z' },
      ],
    }, 8),
    null,
  );

  // Step 3 ended after the last scored Step 4 -> NO-RELOOP
  assert.equal(
    noReloopWarning({
      id,
      workflowSteps: [
        { step: 4, score: 8.5, endedAt: '2026-01-01T00:05:00Z' },
        { step: 3, endedAt: '2026-01-01T00:07:00Z' },
      ],
    }, 8),
    'NO-RELOOP 12345678: a Step 3 run ended 2026-01-01T00:07:00Z, after the last verifier ended 2026-01-01T00:05:00Z; a code or test fix needs a new Step 4 Verify round (docs-only does not)',
  );

  // own: true Step 3 row is ignored
  assert.equal(
    noReloopWarning({
      id,
      workflowSteps: [
        { step: 4, score: 8.5, endedAt: '2026-01-01T00:05:00Z' },
        { step: 3, own: true, endedAt: '2026-01-01T00:07:00Z' },
      ],
    }, 8),
    null,
  );
});

test('reviewerWarnings combines SQL-CHANGE / SQL-CHANGE UNKNOWN and NO-RELOOP', () => {
  const base = {
    id: 'abcdef01-2222-3333-4444-555555555555',
    repository: 'org/repo',
    pullRequestNumber: 42,
    workflowSteps: [{ step: 4, score: 7, endedAt: '2026-01-01T00:05:00Z' }],
  };

  assert.deepEqual(reviewerWarnings(base, { passScore: 8, diff: null }), [
    'SQL-CHANGE UNKNOWN abcdef01',
    'NO-RELOOP abcdef01: first SCORE 7 with no second verifier round',
  ]);

  const sqlDiff = 'diff --git a/src/db.ts b/src/db.ts\n+++ b/src/db.ts\n+const q = sql`SELECT 1`;\n';
  assert.deepEqual(reviewerWarnings(base, { passScore: 8, diff: sqlDiff }), [
    'SQL-CHANGE abcdef01: src/db.ts: integration run required',
    'NO-RELOOP abcdef01: first SCORE 7 with no second verifier round',
  ]);

  assert.deepEqual(
    reviewerWarnings({ ...base, workflowSteps: [{ step: 4, score: 9, endedAt: '2026-01-01T00:05:00Z' }] }, { passScore: 8, diff: '' }),
    [],
  );
});

test('runner.review writes Warnings header into the PR Review Agent brief', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'warnings-runner-'));
  const repoDir = join(dir, 'repo');
  const runsDir = join(dir, 'runs');
  const fakeClaude = join(dir, 'fake-claude');
  writeFileSync(fakeClaude, '#!/usr/bin/env node\nprocess.exit(0);\n');
  chmodSync(fakeClaude, 0o755);
  execFileSync('git', ['init', '-b', 'main', repoDir]);
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 't@t']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 't']);
  writeFileSync(join(repoDir, 'README.md'), 'hi\n');
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init']);

  const store = openStore(join(dir, 'db.sqlite'));
  try {
    store.updateSettings({ repositories: { 'org/repo': { path: repoDir, gates: {} } } });
    const t = store.create({ title: 'sql pr', repository: 'org/repo', status: 'pr', pullRequestNumber: 9 });
    store.addStep(t.id, { step: 4, round: 1, score: 7, startedAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-01T00:05:00Z' });

    const runner = createRunner(store, {
      claudeBin: fakeClaude,
      runsDir,
      probes: { prHead: () => 'a'.repeat(40), prDiff: () => 'diff --git a/drizzle/0001.sql b/drizzle/0001.sql\n+++ b/drizzle/0001.sql\n+SELECT 1;\n' },
    });
    const run = runner.review(t.id);
    const brief = readFileSync(run.briefPath, 'utf8');
    assert.match(brief, new RegExp(`\\*\\*Warnings:\\*\\* SQL-CHANGE ${t.id.slice(0, 8)}: drizzle/0001\\.sql: integration run required`));
    assert.match(brief, new RegExp(`NO-RELOOP ${t.id.slice(0, 8)}: first SCORE 7 with no second verifier round`));
    await new Promise((r) => setTimeout(r, 150));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
