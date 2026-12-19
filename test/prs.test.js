import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../server.js';
import { openStore } from '../src/store.js';
import { createPrs, prsKpis, readGh } from '../src/prs.js';
import { stubUsage } from './helpers.js';

// Local wall-clock times, so every case holds in any time zone. Today is 2026-11-18.
const NOW = () => new Date(2026, 10, 18, 12).getTime();
const at = (y, m, d, h = 12, min = 0, additions = 0, deletions = 0) => ({ mergedAt: new Date(y, m - 1, d, h, min).toISOString(), additions, deletions });
const prsOf = (lists, extra = {}) => createPrs({ read: async (repo) => lists[repo], repositories: () => Object.keys(lists), now: NOW, ...extra });
const deferred = () => {
  const d = {};
  d.promise = new Promise((resolve, reject) => Object.assign(d, { resolve, reject }));
  return d;
};

test('a PR belongs to the local day it merged on, and the same day sums', async () => {
  const prs = prsOf({ 'a/b': [at(2026, 11, 10, 23, 30), at(2026, 11, 11, 0, 30), at(2026, 11, 11, 9), at(2026, 11, 11, 17)] });
  await prs.refresh();
  assert.deepEqual(prs.get().days, [
    { day: '2026-11-10', repository: 'a/b', count: 1 },
    { day: '2026-11-11', repository: 'a/b', count: 3 },
  ]);
});

test('the window is the 365 local days ending today', async () => {
  const prs = prsOf({
    'a/b': [at(2025, 11, 19, 0, 0), at(2025, 11, 18, 23, 59), at(2025, 11, 1), at(2026, 11, 18, 23, 59), at(2026, 11, 19, 0, 0), at(2027, 1, 1)],
  });
  await prs.refresh();
  const { from, to, days } = prs.get();
  assert.equal(from, '2025-11-19');
  assert.equal(to, '2026-11-18');
  assert.deepEqual(days, [
    { day: '2025-11-19', repository: 'a/b', count: 1 },
    { day: '2026-11-18', repository: 'a/b', count: 1 },
  ]);
});

test('counts are split by repository, in the order of repositories(), days ascending', async () => {
  const prs = prsOf({
    'z/last-alpha': [at(2026, 11, 2), at(2026, 11, 1)],
    'a/first-alpha': [at(2026, 11, 2), at(2026, 11, 2), at(2026, 11, 3)],
  });
  await prs.refresh();
  const snapshot = prs.get();
  assert.deepEqual(snapshot.repositories, ['z/last-alpha', 'a/first-alpha']);
  assert.deepEqual(snapshot.days, [
    { day: '2026-11-01', repository: 'z/last-alpha', count: 1 },
    { day: '2026-11-02', repository: 'z/last-alpha', count: 1 },
    { day: '2026-11-02', repository: 'a/first-alpha', count: 2 },
    { day: '2026-11-03', repository: 'a/first-alpha', count: 1 },
  ]);
  assert.deepEqual(snapshot.errors, []);
  assert.equal(snapshot.checkedAt, new Date(NOW()).toISOString());
});

test('a repository that fails keeps its last data, is listed in errors, and clears on the next success', async () => {
  let bFails = true;
  const read = async (repo) => {
    if (repo === 'a/bad' && bFails) throw new Error('HTTP 502\nsecond line');
    return [at(2026, 11, repo === 'a/bad' ? 5 : 6)];
  };
  const prs = createPrs({ read, repositories: () => ['a/ok', 'a/bad'], now: NOW });
  await prs.refresh();
  assert.deepEqual(prs.get().days, [{ day: '2026-11-06', repository: 'a/ok', count: 1 }]);
  assert.deepEqual(prs.get().errors, [{ repository: 'a/bad', message: 'HTTP 502' }]);

  bFails = false;
  await prs.refresh();
  assert.deepEqual(prs.get().days, [
    { day: '2026-11-05', repository: 'a/bad', count: 1 },
    { day: '2026-11-06', repository: 'a/ok', count: 1 },
  ]);
  assert.deepEqual(prs.get().errors, []);

  bFails = true;
  await prs.refresh();
  assert.equal(prs.get().days.length, 2);
  assert.deepEqual(prs.get().errors, [{ repository: 'a/bad', message: 'HTTP 502' }]);
  assert.equal(prs.get().checkedAt, new Date(NOW()).toISOString());
});

test('every repository failing still ends the round', async () => {
  const prs = createPrs({ read: async () => { throw new Error('gh: command not found'); }, repositories: () => ['a/b'], now: NOW });
  await prs.refresh();
  assert.deepEqual(prs.get(), {
    checkedAt: new Date(NOW()).toISOString(),
    from: '2025-11-19',
    to: '2026-11-18',
    repositories: ['a/b'],
    days: [],
    before: [{ repository: 'a/b', count: 0 }],
    lines: [],
    linesBefore: 0,
    additions: 0,
    deletions: 0,
    maxPerDay: null,
    avgPerDay: null,
    errors: [{ repository: 'a/b', message: 'gh: command not found' }],
  });
});

test('a long error message is cut', async () => {
  const prs = createPrs({ read: async () => { throw new Error('x'.repeat(500)); }, repositories: () => ['a/b'], now: NOW });
  await prs.refresh();
  assert.deepEqual(prs.get().errors, [{ repository: 'a/b', message: 'x'.repeat(200) }]);
});

test('a repository removed from the list is dropped, with its data and its error', async () => {
  let listed = ['a/ok', 'a/bad'];
  const read = async (repo) => {
    if (repo === 'a/bad') throw new Error('nope');
    return repo === 'a/ok' ? [at(2026, 11, 6)] : [];
  };
  const prs = createPrs({ read, repositories: () => listed, now: NOW });
  await prs.refresh();
  listed = ['a/bad', 'a/other'];
  assert.deepEqual(prs.get().errors, [{ repository: 'a/bad', message: 'nope' }]);
  await prs.refresh();
  const snapshot = prs.get();
  assert.deepEqual(snapshot.repositories, ['a/bad', 'a/other']);
  assert.deepEqual(snapshot.days, []);
  listed = ['a/ok'];
  assert.deepEqual(prs.get().days, [], 'a/ok was dropped by the round that did not list it');
  assert.deepEqual(prs.get().errors, []);
});

test('refresh does not overlap', async () => {
  const gate = deferred();
  const calls = [];
  const read = async (repo) => {
    calls.push(repo);
    await gate.promise;
    return [at(2026, 11, 6)];
  };
  const prs = createPrs({ read, repositories: () => ['a/b', 'c/d'], now: NOW });
  const first = prs.refresh();
  const second = prs.refresh();
  assert.equal(first, second);
  assert.deepEqual(calls, ['a/b', 'c/d']);
  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(calls, ['a/b', 'c/d']);
  await prs.refresh();
  assert.deepEqual(calls, ['a/b', 'c/d', 'a/b', 'c/d']);
});

test('a round that throws does not wedge later refreshes', async () => {
  let listFails = true;
  let reads = 0;
  const repositories = () => {
    if (listFails) throw new Error('settings unavailable');
    return ['a/b'];
  };
  const prs = createPrs({ read: async () => { reads += 1; return [at(2026, 11, 6)]; }, repositories, now: NOW });
  await prs.refresh();
  assert.equal(reads, 0);
  listFails = false;
  await prs.refresh();
  assert.equal(reads, 1);
  assert.deepEqual(prs.get().days, [{ day: '2026-11-06', repository: 'a/b', count: 1 }]);
});

test('get re-filters the window as the days pass, without a refresh', async () => {
  let clock = NOW();
  const prs = prsOf({ 'a/b': [at(2025, 11, 19), at(2026, 11, 18)] }, { now: () => clock });
  await prs.refresh();
  assert.equal(prs.get().days.length, 2);
  clock = new Date(2026, 10, 19, 12).getTime();
  const { from, to, days } = prs.get();
  assert.equal(from, '2025-11-20');
  assert.equal(to, '2026-11-19');
  assert.deepEqual(days, [{ day: '2026-11-18', repository: 'a/b', count: 1 }]);
});

test('the next round starts 30 minutes after a round', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let reads = 0;
    const prs = createPrs({ read: async () => { reads += 1; return []; }, repositories: () => ['a/b'], now: NOW });
    await prs.refresh();
    assert.equal(reads, 1);
    mock.timers.tick(30 * 60_000 - 1);
    assert.equal(reads, 1);
    mock.timers.tick(1);
    assert.equal(reads, 2);
  } finally {
    mock.timers.reset();
  }
});

test('a refresh between rounds replaces the pending timer instead of adding one', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let reads = 0;
    const prs = createPrs({ read: async () => { reads += 1; return []; }, repositories: () => ['a/b'], now: NOW });
    await prs.refresh();
    mock.timers.tick(10 * 60_000);
    await prs.refresh();
    assert.equal(reads, 2);
    mock.timers.tick(20 * 60_000);
    assert.equal(reads, 2);
    mock.timers.tick(10 * 60_000);
    assert.equal(reads, 3);
  } finally {
    mock.timers.reset();
  }
});

test('get answers at once while a refresh is pending', async () => {
  const gate = deferred();
  let round = 0;
  const read = async () => {
    round += 1;
    if (round > 1) await gate.promise;
    return [at(2026, 11, 6)];
  };
  const prs = createPrs({ read, repositories: () => ['a/b'], now: NOW });
  assert.deepEqual(prs.get(), { checkedAt: null, from: '2025-11-19', to: '2026-11-18', repositories: ['a/b'], days: [], before: [{ repository: 'a/b', count: 0 }], lines: [], linesBefore: 0, additions: 0, deletions: 0, maxPerDay: null, avgPerDay: null, errors: [] });
  await prs.refresh();
  const pending = prs.refresh();
  assert.deepEqual(prs.get().days, [{ day: '2026-11-06', repository: 'a/b', count: 1 }]);
  gate.resolve();
  await pending;
});

test('GET /api/prs-per-day answers the snapshot without waiting for GitHub', async () => {
  const prs = createPrs({ read: () => new Promise(() => {}), repositories: () => ['a/b'], now: NOW });
  const server = createServer(openStore(':memory:'), stubUsage(), prs);
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    prs.refresh();
    const res = await fetch(`http://localhost:${server.address().port}/api/prs-per-day`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { checkedAt: null, from: '2025-11-19', to: '2026-11-18', repositories: ['a/b'], days: [], before: [{ repository: 'a/b', count: 0 }], lines: [], linesBefore: 0, additions: 0, deletions: 0, maxPerDay: null, avgPerDay: null, errors: [] });
  } finally {
    server.close();
  }
});

async function withGh(script, run) {
  const dir = mkdtempSync(join(tmpdir(), 'prs-test-'));
  const bin = join(dir, 'gh');
  const saved = process.env.GH_BIN;
  writeFileSync(bin, script.replaceAll('ARGV_FILE', join(dir, 'argv')));
  chmodSync(bin, 0o755);
  process.env.GH_BIN = bin;
  try {
    return await run(join(dir, 'argv'));
  } finally {
    if (saved === undefined) delete process.env.GH_BIN;
    else process.env.GH_BIN = saved;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('readGh pages through GraphQL and returns mergedAt, additions and deletions per line', async () => {
  const script = '#!/bin/sh\nprintf "%s\\n" "$@" > ARGV_FILE\nprintf "2026-11-01T01:00:00Z 10 2\\n2026-11-02T02:00:00Z 0 5\\n\\n2026-11-03T03:00:00Z 7 0\\n"\n';
  await withGh(script, async (argvFile) => {
    assert.deepEqual(await readGh('Example-Org/demo-app2'), [
      { mergedAt: '2026-11-01T01:00:00Z', additions: 10, deletions: 2 },
      { mergedAt: '2026-11-02T02:00:00Z', additions: 0, deletions: 5 },
      { mergedAt: '2026-11-03T03:00:00Z', additions: 7, deletions: 0 },
    ]);
    const argv = readFileSync(argvFile, 'utf8').split('\n');
    assert.ok(argv.includes('owner=Example-Org'));
    assert.ok(argv.includes('name=demo-app2'));
    assert.ok(argv.includes('--paginate'));
    const query = argv.find((line) => line.startsWith('query='));
    assert.ok(query.includes('after:$endCursor'));
    assert.ok(query.includes('pageInfo{hasNextPage endCursor}'));
    assert.ok(query.includes('nodes{mergedAt additions deletions}'));
    assert.ok(argv.includes('graphql'));
    assert.ok(!argv.includes('search'));
  });
});

test('readGh rejects when gh exits non-zero', async () => {
  await withGh('#!/bin/sh\necho "HTTP 401: Bad credentials" >&2\nexit 1\n', async () => {
    await assert.rejects(readGh('a/b'), (err) => err.stderr.includes('HTTP 401: Bad credentials'));
  });
});

test('a failing gh is reported with its own first stderr line', async () => {
  await withGh('#!/bin/sh\necho "HTTP 401: Bad credentials" >&2\nexit 1\n', async () => {
    const prs = createPrs({ repositories: () => ['a/b'], now: NOW });
    await prs.refresh();
    assert.deepEqual(prs.get().errors, [{ repository: 'a/b', message: 'HTTP 401: Bad credentials' }]);
  });
});

test('maxPerDay sums counts across repositories on the same day', async () => {
  // Single-repo peak is 3 (a/one on Nov 12), but combined Nov 10 is 2 + 2 = 4.
  const prs = prsOf({
    'a/one': [at(2026, 11, 10, 9), at(2026, 11, 10, 15), at(2026, 11, 12, 9), at(2026, 11, 12, 11), at(2026, 11, 12, 14)],
    'b/two': [at(2026, 11, 10, 10), at(2026, 11, 10, 16)],
  });
  await prs.refresh();
  const { maxPerDay, avgPerDay } = prs.get();
  assert.deepEqual(maxPerDay, { day: '2026-11-10', count: 4 });
  // Total 7 PRs across Nov 10..Nov 18 inclusive = 9 calendar days.
  assert.equal(avgPerDay, 7 / 9);
});

test('avgPerDay divides by calendar days from the first merge day to today inclusive', async () => {
  // 3 PRs on Nov 11 + 5 PRs on Nov 15 = 8 PRs; Nov 11..Nov 18 inclusive = 8 calendar days -> avgPerDay = 1
  // (NOT 8 / 365 and NOT 8 / 2 merge days).
  const prs = prsOf({
    'a/b': [
      at(2026, 11, 11, 9), at(2026, 11, 11, 11), at(2026, 11, 11, 15),
      at(2026, 11, 15, 8), at(2026, 11, 15, 10), at(2026, 11, 15, 12), at(2026, 11, 15, 14), at(2026, 11, 15, 16),
    ],
  });
  await prs.refresh();
  const { maxPerDay, avgPerDay } = prs.get();
  assert.deepEqual(maxPerDay, { day: '2026-11-15', count: 5 });
  assert.equal(avgPerDay, 1);

  // Multi-month DST-spanning range: 2026-03-09..2026-11-21 inclusive is 258 calendar days.
  assert.deepEqual(prsKpis([
    { day: '2026-03-09', repository: 'a/one', count: 1 },
    { day: '2026-05-01', repository: 'a/one', count: 40 },
    { day: '2026-05-01', repository: 'b/two', count: 38 },
  ], '2026-11-21'), {
    maxPerDay: { day: '2026-05-01', count: 78 },
    avgPerDay: 79 / 258,
  });
});

test('maxPerDay and avgPerDay are null when there are no merged PRs', async () => {
  const prs = prsOf({ 'a/b': [] });
  assert.deepEqual(prs.get().maxPerDay, null);
  assert.deepEqual(prs.get().avgPerDay, null);
  await prs.refresh();
  assert.equal(prs.get().maxPerDay, null);
  assert.equal(prs.get().avgPerDay, null);
  assert.deepEqual(prsKpis([], '2026-11-18'), { maxPerDay: null, avgPerDay: null });
});

test('get(range) filters today/week/month/all on local-day boundaries and recomputes KPIs', async () => {
  // Today is 2026-11-18. Place PRs on exact inclusive boundary days and the day before each boundary:
  // today:  2026-11-18 (2)  | day before: 2026-11-17 (1)
  // week:   2026-11-12 (3)  | day before: 2026-11-11 (4)
  // month:  2026-10-20 (5)  | day before: 2026-10-19 (6)
  // all:    2025-11-19 (1)  | day before: 2025-11-18 (10, outside 365-day window)
  const repeat = (y, m, d, h, min, n) => Array.from({ length: n }, (_, i) => at(y, m, d, h, min + i));
  const prs = prsOf({
    'a/b': [
      ...repeat(2025, 11, 18, 23, 0, 10),
      at(2025, 11, 19, 0, 0),
      ...repeat(2026, 10, 19, 23, 0, 6),
      ...repeat(2026, 10, 20, 0, 0, 5),
      ...repeat(2026, 11, 11, 23, 0, 4),
      ...repeat(2026, 11, 12, 0, 0, 3),
      at(2026, 11, 17, 23, 59),
      at(2026, 11, 18, 0, 0),
      at(2026, 11, 18, 23, 59),
    ],
  });
  await prs.refresh();

  const today = prs.get('today');
  assert.equal(today.from, '2026-11-18');
  assert.equal(today.to, '2026-11-18');
  assert.deepEqual(today.days, [{ day: '2026-11-18', repository: 'a/b', count: 2 }]);
  assert.deepEqual(today.maxPerDay, { day: '2026-11-18', count: 2 });
  assert.equal(today.avgPerDay, 2);

  const week = prs.get('week');
  assert.equal(week.from, '2026-11-12');
  assert.equal(week.to, '2026-11-18');
  assert.deepEqual(week.days, [
    { day: '2026-11-12', repository: 'a/b', count: 3 },
    { day: '2026-11-17', repository: 'a/b', count: 1 },
    { day: '2026-11-18', repository: 'a/b', count: 2 },
  ]);
  assert.deepEqual(week.maxPerDay, { day: '2026-11-12', count: 3 });
  assert.equal(week.avgPerDay, 6 / 7);

  const month = prs.get('month');
  assert.equal(month.from, '2026-10-20');
  assert.equal(month.to, '2026-11-18');
  assert.deepEqual(month.days, [
    { day: '2026-10-20', repository: 'a/b', count: 5 },
    { day: '2026-11-11', repository: 'a/b', count: 4 },
    { day: '2026-11-12', repository: 'a/b', count: 3 },
    { day: '2026-11-17', repository: 'a/b', count: 1 },
    { day: '2026-11-18', repository: 'a/b', count: 2 },
  ]);
  assert.deepEqual(month.maxPerDay, { day: '2026-10-20', count: 5 });
  assert.equal(month.avgPerDay, 15 / 30);

  const all = prs.get('all');
  assert.equal(all.from, '2025-11-19');
  assert.equal(all.to, '2026-11-18');
  assert.deepEqual(all.days, [
    { day: '2025-11-19', repository: 'a/b', count: 1 },
    { day: '2026-10-19', repository: 'a/b', count: 6 },
    { day: '2026-10-20', repository: 'a/b', count: 5 },
    { day: '2026-11-11', repository: 'a/b', count: 4 },
    { day: '2026-11-12', repository: 'a/b', count: 3 },
    { day: '2026-11-17', repository: 'a/b', count: 1 },
    { day: '2026-11-18', repository: 'a/b', count: 2 },
  ]);
  assert.deepEqual(all.maxPerDay, { day: '2026-10-19', count: 6 });
  assert.equal(all.avgPerDay, 22 / 365);
  assert.deepEqual(prs.get(), all);
});

test('get(range) decides boundary inclusion by local calendar day under Asia/Bangkok', async (t) => {
  const savedTz = process.env.TZ;
  process.env.TZ = 'Asia/Bangkok';
  t.after(() => { if (savedTz === undefined) delete process.env.TZ; else process.env.TZ = savedTz; });

  // 2026-11-22T05:00:00Z is 2026-11-22 12:00 Asia/Bangkok -> week is 2026-11-16..2026-11-22.
  // 2026-11-15T18:30:00Z is 2026-11-16 01:30 Asia/Bangkok (in week) vs Nov 15 UTC (outside week).
  // 2026-11-15T16:59:59Z is 2026-11-15 23:59:59 Asia/Bangkok (outside week).
  const prs = createPrs({
    read: async () => ['2026-11-15T16:59:59Z', '2026-11-15T18:30:00Z', '2026-11-22T01:00:00Z'].map((mergedAt) => ({ mergedAt, additions: 0, deletions: 0 })),
    repositories: () => ['a/b'],
    now: () => Date.parse('2026-11-22T05:00:00Z'),
  });
  await prs.refresh();

  const week = prs.get('week');
  assert.equal(week.from, '2026-11-16');
  assert.equal(week.to, '2026-11-22');
  assert.deepEqual(week.days, [
    { day: '2026-11-16', repository: 'a/b', count: 1 },
    { day: '2026-11-22', repository: 'a/b', count: 1 },
  ]);
  assert.deepEqual(week.maxPerDay, { day: '2026-11-16', count: 1 });
  assert.equal(week.avgPerDay, 2 / 7);
});

test('GET /api/prs-per-day supports range query param, rejects invalid values, and never re-reads GitHub', async () => {
  let reads = 0;
  const prs = createPrs({
    read: async () => {
      reads += 1;
      return [at(2026, 10, 1), at(2026, 11, 15), at(2026, 11, 18), at(2026, 11, 18)];
    },
    repositories: () => ['a/b'],
    now: NOW,
  });
  await prs.refresh();
  assert.equal(reads, 1);

  const server = createServer(openStore(':memory:'), stubUsage(), prs);
  await new Promise((resolve) => server.listen(0, resolve));
  const base = `http://localhost:${server.address().port}/api/prs-per-day`;
  try {
    const weekRes = await fetch(`${base}?range=week`);
    assert.equal(weekRes.status, 200);
    const week = await weekRes.json();
    assert.equal(week.from, '2026-11-12');
    assert.equal(week.to, '2026-11-18');
    assert.deepEqual(week.days, [
      { day: '2026-11-15', repository: 'a/b', count: 1 },
      { day: '2026-11-18', repository: 'a/b', count: 2 },
    ]);
    assert.deepEqual(week.maxPerDay, { day: '2026-11-18', count: 2 });
    assert.equal(week.avgPerDay, 3 / 4);

    const omittedRes = await fetch(base);
    const allRes = await fetch(`${base}?range=all`);
    assert.equal(omittedRes.status, 200);
    assert.equal(allRes.status, 200);
    assert.deepEqual(await omittedRes.json(), await allRes.json());

    for (const bad of ['?range=bogus', '?range=']) {
      const res = await fetch(`${base}${bad}`);
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), { error: 'range must be one of today, week, month, quarter, all' });
    }

    assert.equal(reads, 1);
  } finally {
    server.close();
  }
});

test('PRs merged before the range are counted in before, per repository, back to the first merge', async () => {
  const prs = prsOf({
    'a/b': [at(2020, 1, 1), at(2026, 10, 1), at(2026, 11, 18)],
    'c/d': [at(2026, 11, 17)],
  });
  await prs.refresh();
  const week = prs.get('week');
  assert.deepEqual(week.before, [{ repository: 'a/b', count: 2 }, { repository: 'c/d', count: 0 }]);
  assert.deepEqual(prs.get('all').before, [{ repository: 'a/b', count: 1 }, { repository: 'c/d', count: 0 }]);
});

test('net lines of code are summed across repositories per day, and before the range', async () => {
  const prs = prsOf({
    'a/b': [at(2020, 1, 1, 12, 0, 100, 10), at(2026, 11, 17, 9, 0, 50, 20), at(2026, 11, 18, 9, 0, 5, 30)],
    'c/d': [at(2026, 11, 17, 10, 0, 7, 0)],
  });
  await prs.refresh();
  const week = prs.get('week');
  assert.equal(week.linesBefore, 90);
  assert.deepEqual(week.lines, [{ day: '2026-11-17', lines: 37 }, { day: '2026-11-18', lines: -25 }]);
  assert.deepEqual([week.additions, week.deletions], [62, 50]);
});

test('get("quarter") is the 90 local days ending today', async () => {
  const prs = prsOf({ 'a/b': [at(2026, 8, 20, 23, 59), at(2026, 8, 21), at(2026, 11, 18)] });
  await prs.refresh();
  const { from, to, days, before } = prs.get('quarter');
  assert.equal(from, '2026-08-21');
  assert.equal(to, '2026-11-18');
  assert.equal(days.length, 2);
  assert.deepEqual(before, [{ repository: 'a/b', count: 1 }]);
});
