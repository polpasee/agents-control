import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store.js';

const run = (id, status, startedAt, extra = {}) => ({ id, taskId: 't1', status, startedAt, logPath: `/x/${id}.jsonl`, ...extra });

test('listActiveRuns returns only running and paused runs, newest first, with legacy kinds read as coder', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'store-runs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(join(dir, 'board.db'));
  store.saveRun(run('a', 'exited', '2026-12-01T00:00:00Z', { kind: 'coder' }));
  store.saveRun(run('b', 'running', '2026-12-02T00:00:00Z'));
  store.saveRun(run('c', 'paused', '2026-12-03T00:00:00Z', { kind: 'orchestrator' }));
  store.saveRun(run('d', 'failed', '2026-12-04T00:00:00Z', { kind: 'verifier' }));
  store.saveRun(run('e', 'running', '2026-12-05T00:00:00Z', { kind: 'reviewer' }));

  assert.deepEqual(store.listActiveRuns().map((r) => [r.id, r.kind]), [['e', 'reviewer'], ['c', 'coder'], ['b', 'coder']]);
  assert.deepEqual(store.listActiveRuns(), store.listRuns().filter((r) => ['running', 'paused'].includes(r.status)));
});

test('getRun reads one run by id the same way listRuns does', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'store-runs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(join(dir, 'board.db'));
  store.saveRun(run('a', 'exited', '2026-12-01T00:00:00Z'));
  store.saveRun(run('b', 'running', '2026-12-02T00:00:00Z', { kind: 'verifier' }));

  assert.deepEqual(store.getRun('a'), store.listRuns().find((r) => r.id === 'a'));
  assert.equal(store.getRun('a').kind, 'coder');
  assert.equal(store.getRun('b').kind, 'verifier');
  assert.equal(store.getRun('missing'), null);
});
