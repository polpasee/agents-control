import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize, performance, performanceKpis, performanceTrends, PERFORMANCE_RANGES, seriesName, family } from '../src/metrics.js';

const step = (n, startedAt, endedAt = null) => ({ step: n, round: 1, sub: null, model: 'gpt-6.1-sol', effort: 'low', startedAt, endedAt, score: null });

test('an open step of a done card is not running and its wall time stops growing', () => {
  const task = {
    status: 'done',
    statusHistory: [
      { status: 'implement', at: '2026-11-05T10:00:00Z' },
      { status: 'verify', at: '2026-11-05T11:00:00Z' },
      { status: 'done', at: '2026-11-05T12:00:00Z' },
    ],
    workflowSteps: [step(3, '2026-11-05T10:20:13Z')],
  };
  const a = summarize(task, Date.parse('2026-11-06T00:00:00Z'));
  const b = summarize(task, Date.parse('2026-11-07T00:00:00Z'));
  assert.equal(a.groups.some((g) => g.running), false);
  assert.equal(a.wallMs, Date.parse('2026-11-05T11:00:00Z') - Date.parse('2026-11-05T10:20:13Z'));
  assert.equal(a.wallMs, b.wallMs);
});

test('a done card never runs, even when no history entry follows the open step', () => {
  const task = { status: 'done', statusHistory: [{ status: 'done', at: '2026-11-05T12:00:00Z' }], workflowSteps: [step(5, '2026-11-05T12:10:00Z')] };
  const a = summarize(task, Date.parse('2026-11-06T00:00:00Z'));
  const b = summarize(task, Date.parse('2026-11-07T00:00:00Z'));
  assert.equal(a.groups.some((g) => g.running), false);
  assert.equal(a.wallMs, b.wallMs);
});

test('a step still in the card\'s current state keeps running', () => {
  const task = { status: 'implement', statusHistory: [{ status: 'implement', at: '2026-11-05T10:00:00Z' }], workflowSteps: [step(3, '2026-11-05T10:20:00Z')] };
  const m = summarize(task, Date.parse('2026-11-05T11:00:00Z'));
  assert.equal(m.groups[0].running, true);
  assert.equal(m.wallMs, 40 * 60000);
});

test('performance splits each state\'s time from its Queue wait, summed over revisits', () => {
  const at = (min) => new Date(Date.parse('2026-11-05T10:00:00Z') + min * 60_000).toISOString();
  const scored = { ...step(4, at(30), at(31)), score: 8 };
  const task = {
    id: 't1', title: 'split', status: 'pr', queuedAt: at(100),
    statusHistory: [
      { status: 'todo', at: at(-5) },
      { status: 'explore', at: at(0) },
      { status: 'plan', at: at(3) },
      { status: 'implement', at: at(7) },
      { status: 'verify', at: at(20), queuedUntil: at(29) },
      { status: 'implement', at: at(40) },
      { status: 'verify', at: at(50) },
      { status: 'pr', at: at(100) },
    ],
    workflowSteps: [scored],
  };
  const [row] = performance([task], Date.parse(at(130))).rows;
  // Verify: queued 9 then worked 11, plus a second visit of 50; pr is still queued, so all 30 is Queue wait.
  assert.deepEqual(row.stateMinutes,
    { todo: 5, explore: 3, plan: 4, implement: 23, implementQueued: 0, verify: 61, verifyQueued: 9, pr: 0, prQueued: 30 });
});

test('performance stops a deleted card\'s state time at deletedAt and rounds to one decimal', () => {
  const at = (min) => new Date(Date.parse('2026-11-05T10:00:00Z') + min * 60_000).toISOString();
  const scored = { ...step(4, at(20), at(21)), score: 8 };
  const card = (queuedAt) => ({
    id: 'd', title: 'deleted', status: 'pr', queuedAt, deletedAt: at(60), workflowSteps: [scored],
    statusHistory: [
      { status: 'todo', at: at(0) },
      { status: 'explore', at: at(1) },
      { status: 'implement', at: at(2) },
      { status: 'verify', at: at(10) },
      { status: 'pr', at: at(40) },
    ],
  });
  for (const now of [at(61), at(600)]) {
    const [active] = performance([card(null)], Date.parse(now)).rows;
    const [queued] = performance([card(at(40))], Date.parse(now)).rows;
    assert.deepEqual(active.stateMinutes, { todo: 1, explore: 1, plan: 0, implement: 8, implementQueued: 0, verify: 30, verifyQueued: 0, pr: 20, prQueued: 0 });
    assert.equal(queued.stateMinutes.pr, 0);
    assert.equal(queued.stateMinutes.prQueued, 20);
  }
});

test('performance keeps sub-minute state time to one decimal', () => {
  const at = (sec) => new Date(Date.parse('2026-11-05T10:00:00Z') + sec * 1000).toISOString();
  const task = {
    id: 'r', title: 'round', status: 'done', workflowSteps: [{ ...step(4, at(0), at(10)), score: 9 }],
    statusHistory: [{ status: 'explore', at: at(0) }, { status: 'plan', at: at(90) }, { status: 'done', at: at(100) }],
  };
  const [row] = performance([task], Date.parse(at(200))).rows;
  assert.equal(row.stateMinutes.explore, 1.5);
  assert.equal(row.stateMinutes.plan, 0.2);
});

const localAt = (y, m, d, h = 12) => new Date(y, m - 1, d, h).toISOString();
const localNow = (y, m, d, h = 12) => new Date(y, m - 1, d, h).getTime();

// Helper for priced tasks: claude-sonnet-5-5 is $2/1M input (so 500_000 input tokens = $1.00);
// claude-haiku-5-5 is $0.10/1M input (1_000_000 input tokens = $0.10);
// claude-opus-5-5 is $4/1M input (500_000 input tokens = $2.00).
function scoredTask(id, { model = 'claude-sonnet-5-5', effort = 'low', inputTokens = 500_000, score = 9, verifyModel = 'claude-sonnet-5-5', verifyInputTokens = 0, completedAt }) {
  const start = completedAt;
  return {
    id,
    title: id,
    status: 'done',
    codingModel: model,
    codingEffort: effort,
    statusHistory: [{ status: 'done', at: completedAt }],
    workflowSteps: [
      { step: 3, round: 1, sub: null, model, effort, inputTokens, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0, startedAt: start, endedAt: start, score: null },
      { step: 4, round: 1, sub: null, model: verifyModel, effort: 'medium', inputTokens: verifyInputTokens, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0, startedAt: start, endedAt: start, score },
    ],
  };
}

test('performance attributes verification to the first agent of the last Step 4 group', () => {
  const task = scoredTask('multiple-reviews', { score: 6, completedAt: '2026-11-24T02:00:00Z' });
  const firstReview = task.workflowSteps[1];
  const secondReview = {
    ...firstReview, round: 2, model: 'openai/gpt-6.2-sol', effort: 'high', score: 9,
    startedAt: '2026-11-24T02:01:00Z', endedAt: '2026-11-24T02:02:00Z',
  };
  task.verificationModel = 'claude-opus-5-5';
  task.verificationEffort = 'low';
  task.workflowSteps.push(secondReview, { ...secondReview, sub: 2, model: 'claude-haiku-5-5', effort: 'medium' });

  const [row] = performance([task]).rows;
  assert.equal(row.verifierFamily, 'codex-sol');
  assert.equal(row.verifierSeries, 'sol-6.2');
  assert.equal(row.verifierEffort, 'high');
  assert.equal(row.score, 6);
});

test('performance scores the first review round, counted for the card\'s R1 pair', () => {
  const task = scoredTask('escalated', { score: 6, completedAt: '2026-11-24T02:00:00Z' });
  task.workflowSteps.push({ ...task.workflowSteps[1], round: 5, score: 9, startedAt: '2026-11-24T02:05:00Z', endedAt: '2026-11-24T02:06:00Z' });
  const [row] = performance([task]).rows;
  assert.equal(row.score, 6);
  assert.equal(row.effort, 'low');
});

test('performance series count every scored round for the pair that ran it, at that round\'s cost', () => {
  const task = scoredTask('all-rounds', { score: 6, completedAt: '2026-11-24T02:00:00Z' });
  const [implement, review] = task.workflowSteps;
  task.workflowSteps.push(
    { ...implement, round: 2, effort: 'medium', inputTokens: 250_000 },
    { ...review, round: 2, score: 7 },
    { ...implement, round: 3, model: 'claude-opus-5-5', effort: 'medium' },
    { ...review, round: 3, score: 8 },
    { ...implement, round: 4, model: 'claude-opus-5-5', effort: 'medium', inputTokens: 1_000_000 },
    { ...review, round: 4, score: 9 },
  );
  const { rows, series } = performance([task]);
  assert.deepEqual(series, [
    { name: 'opus-5.5', points: [{ effort: 'medium', cost: 3, score: 8.5, n: 2 }] },
    { name: 'sonnet-5.5', points: [{ effort: 'medium', cost: 0.5, score: 7, n: 1 }, { effort: 'low', cost: 1, score: 6, n: 1 }] },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].score, 6);
});

test('performance series give a shared round to the pair that spent the most and skip a round with no Implement step', () => {
  const task = scoredTask('shared', { score: 6, completedAt: '2026-11-24T02:00:00Z' });
  const [implement, review] = task.workflowSteps;
  task.workflowSteps.push(
    { ...implement, sub: 2, model: 'claude-opus-5-5', effort: 'high' },
    { ...review, round: 2, score: 9 },
  );
  assert.deepEqual(performance([task]).series, [{ name: 'opus-5.5', points: [{ effort: 'high', cost: 2, score: 6, n: 1 }] }]);
});

test('performance uses card settings and defaults for missing verifier metadata on deleted cards', () => {
  const task = scoredTask('historical-review', { verifyModel: '', completedAt: '2026-11-24T02:00:00Z' });
  task.deletedAt = '2026-11-24T03:00:00Z';
  task.workflowSteps[1].effort = '';

  const [configured] = performance([{ ...task, verificationModel: 'claude-sonnet-5-5', verificationEffort: 'low' }]).rows;
  assert.equal(configured.verifierFamily, 'sonnet');
  assert.equal(configured.verifierSeries, 'sonnet-5.5');
  assert.equal(configured.verifierEffort, 'low');

  const [defaults] = performance([task]).rows;
  assert.equal(defaults.verifierFamily, 'opus');
  assert.equal(defaults.verifierSeries, 'opus-5.6');
  assert.equal(defaults.verifierEffort, 'medium');
});


test('performance kpis returns nulls when there are no priced rows', () => {
  const now = localNow(2026, 11, 21);
  assert.deepEqual((performance([], now).kpis), { best: null, costPerDay: null, costPerWeek: null, costPerMonth: null });
  const unpriced = scoredTask('u1', { model: 'unknown-model', inputTokens: 1_000_000, completedAt: localAt(2026, 11, 10) });
  assert.deepEqual((performance([unpriced], now).kpis), { best: null, costPerDay: null, costPerWeek: null, costPerMonth: null });
});

test('performance kpis enforces n >= 5 guard on best pair', () => {
  const now = localNow(2026, 11, 21);
  const done = localAt(2026, 11, 21);
  // 4 cheap haiku tasks ($0.10 each) should NOT beat 5 sonnet tasks ($1.00 each).
  const cheapFour = Array.from({ length: 4 }, (_, i) => scoredTask(`h${i}`, { model: 'claude-haiku-5-5', effort: 'low', inputTokens: 1_000_000, score: 10, completedAt: done }));
  assert.deepEqual((performance(cheapFour, now).kpis), {
    best: null,
    costPerDay: 0.4,
    costPerWeek: 0.4 * 7,
    costPerMonth: 0.4 * 30,
  });

  const sonnetFive = Array.from({ length: 5 }, (_, i) => scoredTask(`s${i}`, { model: 'claude-sonnet-5-5', effort: 'low', inputTokens: 500_000, score: 9, completedAt: done }));
  const { kpis } = performance([...cheapFour, ...sonnetFive], now);
  assert.deepEqual(kpis.best, { family: 'sonnet', effort: 'low', n: 5, mean: 9, avgTotal: 1, perOk: 1 });
});

test('performance kpis excludes pairs with 0 accepted tasks (score < 8)', () => {
  const now = localNow(2026, 11, 21);
  const done = localAt(2026, 11, 21);
  // 5 cheap haiku tasks all below 8 (0 accepted) must be excluded.
  const zeroAccepted = Array.from({ length: 5 }, (_, i) => scoredTask(`h${i}`, { model: 'claude-haiku-5-5', effort: 'low', inputTokens: 1_000_000, score: 7.9, completedAt: done }));
  assert.equal(performance(zeroAccepted, now).kpis.best, null);

  // 5 sonnet tasks: 2 accepted (scores 8 and 9) and 3 below 8 (score 7), $2.00 total each ($1.50 impl + $0.50 verify).
  const scores = [8, 9, 7, 7, 7];
  const sonnetFive = scores.map((score, i) => scoredTask(`s${i}`, {
    model: 'claude-sonnet-5-5', effort: 'low', inputTokens: 750_000, verifyInputTokens: 250_000, score, completedAt: done,
  }));
  const { kpis } = performance([...zeroAccepted, ...sonnetFive], now);
  assert.deepEqual(kpis.best, { family: 'sonnet', effort: 'low', n: 5, mean: 7.6, avgTotal: 2, perOk: 5 });
});

test('performance kpis breaks $/ok ties by higher mean score', () => {
  const now = localNow(2026, 11, 21);
  const done = localAt(2026, 11, 21);
  // Both pairs have n=5, 5 accepted, total=$2/task -> $/ok = $2.00; sonnet sorts later alphabetically
  // than opus ('opus' < 'sonnet') but has the higher mean score (9 vs 8), so sonnet must win.
  const sonnet = Array.from({ length: 5 }, (_, i) => scoredTask(`s${i}`, { model: 'claude-sonnet-5-5', effort: 'low', inputTokens: 1_000_000, score: 9, completedAt: done }));
  const opus = Array.from({ length: 5 }, (_, i) => scoredTask(`o${i}`, { model: 'claude-opus-5-5', effort: 'low', inputTokens: 500_000, score: 8, completedAt: done }));
  assert.deepEqual(performance([...sonnet, ...opus], now).kpis.best, { family: 'sonnet', effort: 'low', n: 5, mean: 9, avgTotal: 2, perOk: 2 });
  assert.deepEqual(performance([...opus, ...sonnet], now).kpis.best, { family: 'sonnet', effort: 'low', n: 5, mean: 9, avgTotal: 2, perOk: 2 });
});

test('performance kpis treats unpriced Step 4 as 0 and sums allStepsCost', () => {
  const now = localNow(2026, 11, 21);
  const done = localAt(2026, 11, 21);
  const rows = [
    { family: 'sonnet', effort: 'low', score: 9, cost: 1, verifyCost: 0.5, allStepsCost: 1.5, completedAt: done },
    { family: 'sonnet', effort: 'low', score: 9, cost: 1, verifyCost: 0.5, allStepsCost: 1.5, completedAt: done },
    { family: 'sonnet', effort: 'low', score: 9, cost: 1, verifyCost: 0.5, allStepsCost: 1.5, completedAt: done },
    { family: 'sonnet', effort: 'low', score: 9, cost: 1, verifyCost: 0.5, allStepsCost: 1.5, completedAt: done },
    { family: 'sonnet', effort: 'low', score: 9, cost: 1, verifyCost: null, allStepsCost: 1, completedAt: done },
  ];
  assert.deepEqual(performanceKpis(rows, now), {
    best: { family: 'sonnet', effort: 'low', n: 5, mean: 9, avgTotal: 1.4, perOk: 1.4 },
    costPerDay: 7,
    costPerWeek: 49,
    costPerMonth: 210,
  });

  // Through performance(): an unpriced Step 4 reviewer contributes 0 verifyCost without dropping the row.
  const tasks = [
    ...Array.from({ length: 4 }, (_, i) => scoredTask(`p${i}`, { inputTokens: 500_000, verifyInputTokens: 250_000, score: 9, completedAt: done })),
    scoredTask('p4', { inputTokens: 500_000, verifyModel: 'unknown-reviewer', verifyInputTokens: 999_999, score: 9, completedAt: done }),
  ];
  assert.deepEqual(performance(tasks, now).kpis.best, { family: 'sonnet', effort: 'low', n: 5, mean: 9, avgTotal: 1.4, perOk: 1.4 });
});

test('performance prices all steps 1-5 in allStepsCost and kpis while keeping cost and verifyCost unchanged', () => {
  const now = localNow(2026, 11, 21);
  const done = localAt(2026, 11, 21);
  const makeStep = (stepNum, inputTokens, { model = 'claude-sonnet-5-5', score = null } = {}) => ({
    step: stepNum, round: 1, sub: null, model, effort: 'low',
    inputTokens, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0,
    startedAt: done, endedAt: done, score,
  });
  // claude-sonnet-5-5 is $2/1M input: Step 1=$1, Step 2=$2, Step 3=$3, Step 4=$4, Step 5=$5 -> allStepsCost=$15.
  const scores = [9, 9, 9, 6, 7];
  const tasks = scores.map((score, i) => ({
    id: `all${i}`,
    title: `all${i}`,
    status: 'done',
    codingModel: 'claude-sonnet-5-5',
    codingEffort: 'low',
    statusHistory: [{ status: 'done', at: done }],
    workflowSteps: [
      makeStep(1, 500_000),
      makeStep(2, 1_000_000),
      makeStep(3, 1_500_000),
      makeStep(4, 2_000_000, { score }),
      makeStep(5, 2_500_000),
    ],
  }));

  const { rows, kpis } = performance(tasks, now);
  for (const r of rows) {
    assert.equal(r.cost, 3);
    assert.equal(r.verifyCost, 4);
    assert.equal(r.allStepsCost, 15);
  }
  // 5 tasks × $15 = $75 over 1 day; 3 accepted (score >= 8) -> $/ok = $25, mean = 40/5 = 8.
  assert.deepEqual((kpis), {
    best: { family: 'sonnet', effort: 'low', n: 5, mean: 8, avgTotal: 15, perOk: 25 },
    costPerDay: 75,
    costPerWeek: 525,
    costPerMonth: 2250,
  });
});

test('performance excludes a task with unpriced Implement from kpis even when steps 1, 2, 4, 5 are priced', () => {
  const now = localNow(2026, 11, 21);
  const done = localAt(2026, 11, 21);
  const makeStep = (stepNum, model, inputTokens, score = null) => ({
    step: stepNum, round: 1, sub: null, model, effort: 'low',
    inputTokens, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0,
    startedAt: done, endedAt: done, score,
  });
  const task = {
    id: 'unpriced-impl',
    title: 'unpriced-impl',
    status: 'done',
    codingModel: 'unknown-coder',
    codingEffort: 'low',
    statusHistory: [{ status: 'done', at: done }],
    workflowSteps: [
      makeStep(1, 'claude-sonnet-5-5', 500_000),
      makeStep(2, 'claude-sonnet-5-5', 500_000),
      makeStep(3, 'unknown-coder', 500_000),
      makeStep(4, 'claude-sonnet-5-5', 500_000, 9),
      makeStep(5, 'claude-sonnet-5-5', 500_000),
    ],
  };

  const { rows, kpis } = performance([task], now);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cost, null);
  assert.equal(rows[0].allStepsCost, 4);
  assert.deepEqual((kpis), { best: null, costPerDay: null, costPerWeek: null, costPerMonth: null });
});

test('performance sets allStepsCost to 0 (not null) when every step is unpriced', () => {
  const now = localNow(2026, 11, 21);
  const done = localAt(2026, 11, 21);
  const task = scoredTask('all-unpriced', {
    model: 'unknown-coder', inputTokens: 500_000,
    verifyModel: 'unknown-reviewer', verifyInputTokens: 500_000,
    score: 9, completedAt: done,
  });
  const { rows, kpis } = performance([task], now);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cost, null);
  assert.equal(rows[0].allStepsCost, 0);
  assert.deepEqual((kpis), { best: null, costPerDay: null, costPerWeek: null, costPerMonth: null });
});

test('performance kpis excludes unpriced rows from pair counts and spend-rate day span', () => {
  const now = localNow(2026, 11, 21);
  // 4 priced sonnet tasks + 1 unpriced task much earlier (Nov 1):
  // - unpriced task must not push sonnet to n=5
  // - unpriced task's Nov 1 date must not widen the spend-rate span beyond Nov 18..Nov 21 (4 days inclusive)
  const tasks = [
    scoredTask('u1', { model: 'claude-sonnet-5-5', effort: 'low', inputTokens: 0, score: 10, completedAt: localAt(2026, 11, 1) }),
    scoredTask('s1', { model: 'claude-sonnet-5-5', effort: 'low', inputTokens: 2_500_000, score: 9, completedAt: localAt(2026, 11, 18) }),
    scoredTask('s2', { model: 'claude-sonnet-5-5', effort: 'low', inputTokens: 2_500_000, score: 9, completedAt: localAt(2026, 11, 19) }),
    scoredTask('s3', { model: 'claude-sonnet-5-5', effort: 'low', inputTokens: 2_500_000, score: 9, completedAt: localAt(2026, 11, 20) }),
    scoredTask('s4', { model: 'claude-sonnet-5-5', effort: 'low', inputTokens: 2_500_000, score: 9, completedAt: localAt(2026, 11, 21) }),
  ];
  // 4 tasks × $5.00 = $20.00 across 4 local calendar days (Nov 18, 19, 20, 21) -> $5/day, $35/week, $150/month.
  assert.deepEqual((performance(tasks, now).kpis), {
    best: null,
    costPerDay: 5,
    costPerWeek: 35,
    costPerMonth: 150,
  });
});

test('performance kpis counts local calendar days across midnight boundaries', (t) => {
  // Pin a non-UTC zone so a UTC-day implementation fails here even on a TZ=UTC CI host.
  const savedTz = process.env.TZ;
  process.env.TZ = 'Asia/Bangkok';
  t.after(() => { if (savedTz === undefined) delete process.env.TZ; else process.env.TZ = savedTz; });
  // Same local day (00:30 to 23:30) is 1 local calendar day, even though in non-UTC time zones it spans 2 UTC days.
  const sameDayStart = new Date(2026, 10, 20, 0, 30).toISOString();
  const sameDayNow = new Date(2026, 10, 20, 23, 30).getTime();
  const sameDay = performance([scoredTask('m1', { inputTokens: 2_000_000, completedAt: sameDayStart })], sameDayNow).kpis;
  assert.deepEqual((sameDay), { best: null, costPerDay: 4, costPerWeek: 28, costPerMonth: 120 });

  // Across local midnight (23:30 to next day 00:30) is 2 local calendar days, even though in non-UTC time zones it can share 1 UTC day.
  const crossStart = new Date(2026, 10, 20, 23, 30).toISOString();
  const crossNow = new Date(2026, 10, 21, 0, 30).getTime();
  const crossDay = performance([scoredTask('m2', { inputTokens: 2_000_000, completedAt: crossStart })], crossNow).kpis;
  assert.deepEqual((crossDay), { best: null, costPerDay: 2, costPerWeek: 14, costPerMonth: 60 });
});

test('seriesName maps model ids to model + version', () => {
  const cases = {
    'claude-sonnet-5-6': 'sonnet-5.6', 'claude-opus-5-6': 'opus-5.6', 'gpt-6.3-astra': 'astra-6.3',
    'claude-sonnet-5-5': 'sonnet-5.5', 'claude-opus-5-5': 'opus-5.5', 'claude-fable-5-2': 'fable-5.2', 'claude-haiku-5-5': 'haiku-5.5',
    'gpt-6.2-sol': 'sol-6.2', 'gpt-6.1-sol': 'sol-6.1', 'gpt-6.2-astra': 'astra-6.2',
    'gemini-4-neon': 'neon-4', 'gemini-4-argon': 'argon-4', 'gemini-4-hydrogen': 'hydrogen-4',
    'gemini-3.8-flash': 'gemini-3.8',
    'codex-sol': 'sol-6.1', 'claude-opus': 'opus-5.5', 'codex:gpt-6.2-sol-high': 'sol-6.2',
    mystery: 'mystery',
  };
  for (const [id, name] of Object.entries(cases)) assert.equal(seriesName(id), name, id);
  assert.equal(family('gpt-6.2-sol'), 'codex-sol');
});

test('performance splits series by version but rows keep the family', () => {
  const at = localAt(2026, 11, 10);
  const { rows, series } = performance([
    scoredTask('v1', { model: 'gpt-6.1-sol', completedAt: at }),
    scoredTask('v2', { model: 'gpt-6.2-sol', completedAt: at }),
    scoredTask('v3', { model: 'codex-sol', completedAt: at }),
  ], localNow(2026, 11, 21));
  assert.deepEqual(rows.map((r) => r.family), ['codex-sol', 'codex-sol', 'codex-sol']);
  assert.deepEqual(series.map((s) => [s.name, s.points[0].n]), [['sol-6.1', 2], ['sol-6.2', 1]]);
});

test('performance range filters rows on local calendar day boundaries and keeps future clock-skew rows', () => {
  assert.deepEqual(PERFORMANCE_RANGES, ['today', 'week', 'month', 'quarter', 'all']);
  const now = new Date(2026, 10, 21, 14, 0).getTime();
  const atLocal = (y, m, d, h, mi) => new Date(y, m - 1, d, h, mi).toISOString();
  const tasks = [
    scoredTask('skewNextDay', { completedAt: atLocal(2026, 11, 22, 0, 5) }),
    scoredTask('skewLaterToday', { completedAt: atLocal(2026, 11, 21, 16, 0) }),
    scoredTask('todayStart', { completedAt: atLocal(2026, 11, 21, 0, 0) }),
    scoredTask('yesterdayEnd', { completedAt: atLocal(2026, 11, 20, 23, 59) }),
    scoredTask('weekEdgeIn', { completedAt: atLocal(2026, 11, 15, 0, 0) }),
    scoredTask('weekEdgeOut', { completedAt: atLocal(2026, 11, 14, 23, 59) }),
    scoredTask('monthEdgeIn', { completedAt: atLocal(2026, 10, 23, 0, 0) }),
    scoredTask('monthEdgeOut', { completedAt: atLocal(2026, 10, 22, 23, 59) }),
  ];
  const ids = (range) => performance(tasks, now, range).rows.map((r) => r.taskId);

  assert.deepEqual(ids('today'), ['skewNextDay', 'skewLaterToday', 'todayStart']);
  assert.deepEqual(ids('week'), ['skewNextDay', 'skewLaterToday', 'todayStart', 'yesterdayEnd', 'weekEdgeIn']);
  assert.deepEqual(ids('month'), ['skewNextDay', 'skewLaterToday', 'todayStart', 'yesterdayEnd', 'weekEdgeIn', 'weekEdgeOut', 'monthEdgeIn']);
  assert.deepEqual(ids('all'), ['skewNextDay', 'skewLaterToday', 'todayStart', 'yesterdayEnd', 'weekEdgeIn', 'weekEdgeOut', 'monthEdgeIn', 'monthEdgeOut']);
  assert.deepEqual(performance(tasks, now), performance(tasks, now, 'all'));
});

test('performance range computes series and kpis only from filtered rows', () => {
  const now = new Date(2026, 10, 21, 12, 0).getTime();
  const todayDone = new Date(2026, 10, 21, 9, 0).toISOString();
  const oldDone = new Date(2026, 10, 11, 9, 0).toISOString(); // 10 days ago: in month, outside week & today
  const oldHaiku = Array.from({ length: 5 }, (_, i) => scoredTask(`h${i}`, {
    model: 'claude-haiku-5-5', effort: 'low', inputTokens: 1_000_000, score: 10, completedAt: oldDone,
  }));
  const todaySonnet = Array.from({ length: 5 }, (_, i) => scoredTask(`s${i}`, {
    model: 'claude-sonnet-5-5', effort: 'low', inputTokens: 500_000, score: 9, completedAt: todayDone,
  }));
  const all = [...oldHaiku, ...todaySonnet];

  // Unfiltered / month: cheap haiku ($0.10/task) beats sonnet ($1.00/task); span is 11 local days.
  const monthRes = performance(all, now, 'month');
  assert.deepEqual(monthRes.series.map((s) => s.name), ['haiku-5.5', 'sonnet-5.5']);
  assert.equal(monthRes.kpis.best.family, 'haiku');
  assert.ok(Math.abs(monthRes.kpis.costPerDay - 5.5 / 11) < 1e-9);

  // Today / week: old haiku drops out, leaving only sonnet across 1 day ($5.00/day).
  for (const range of ['today', 'week']) {
    const res = performance(all, now, range);
    assert.deepEqual(res.series.map((s) => s.name), ['sonnet-5.5']);
    assert.deepEqual((res.kpis), {
      best: { family: 'sonnet', effort: 'low', n: 5, mean: 9, avgTotal: 1, perOk: 1 },
      costPerDay: 5,
      costPerWeek: 35,
      costPerMonth: 150,
    });
  }

  // Empty range yields empty rows/series/trends and null kpis.
  assert.deepEqual(performance(oldHaiku, now, 'today'), {
    rows: [],
    series: [],
    kpis: { best: null, costPerDay: null, costPerWeek: null, costPerMonth: null },
    trends: [],
  });
});

test('performance range uses local calendar day for UTC ISO timestamps under any TZ', () => {
  const localDay = (ms) => {
    const d = new Date(ms);
    return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000);
  };
  const now = Date.parse('2026-11-21T18:00:00Z');
  const stamps = [
    ['utcNov21Late', '2026-11-21T17:30:00Z'],
    ['utcNov21Mid', '2026-11-21T16:30:00Z'],
    ['utcNov20Late', '2026-11-20T17:30:00Z'],
  ];
  const tasks = stamps.map(([id, completedAt]) => scoredTask(id, { completedAt }));
  const expected = stamps
    .filter(([, iso]) => localDay(Date.parse(iso)) >= localDay(now))
    .map(([id]) => id);
  assert.deepEqual(performance(tasks, now, 'today').rows.map((r) => r.taskId), expected);
});

test('performance range today follows Asia/Bangkok local day when UTC date differs', (t) => {
  const savedTz = process.env.TZ;
  process.env.TZ = 'Asia/Bangkok';
  t.after(() => { if (savedTz === undefined) delete process.env.TZ; else process.env.TZ = savedTz; });
  // 2026-11-21T02:00:00Z is 2026-11-21 09:00 Asia/Bangkok.
  // 2026-11-20T17:00:00Z is 2026-11-21 00:00 Asia/Bangkok (previous UTC date, same BKK date -> in today).
  // 2026-11-20T16:59:59Z is 2026-11-20 23:59:59 Asia/Bangkok (previous BKK date -> excluded).
  const morningNow = Date.parse('2026-11-21T02:00:00Z');
  const morningTasks = [
    scoredTask('bkkMidnightIn', { completedAt: '2026-11-20T17:00:00Z' }),
    scoredTask('bkkPrevSecOut', { completedAt: '2026-11-20T16:59:59Z' }),
  ];
  assert.deepEqual(performance(morningTasks, morningNow, 'today').rows.map((r) => r.taskId), ['bkkMidnightIn']);

  // 2026-11-21T18:00:00Z is 2026-11-22 01:00 Asia/Bangkok.
  // 2026-11-21T17:00:00Z is 2026-11-22 00:00 Asia/Bangkok (same BKK date -> in today).
  // 2026-11-21T16:59:59Z is 2026-11-21 23:59:59 Asia/Bangkok (same UTC date, previous BKK date -> excluded).
  const nightNow = Date.parse('2026-11-21T18:00:00Z');
  const nightTasks = [
    scoredTask('bkkNextDayIn', { completedAt: '2026-11-21T17:00:00Z' }),
    scoredTask('sameUtcPrevBkkOut', { completedAt: '2026-11-21T16:59:59Z' }),
  ];
  assert.deepEqual(performance(nightTasks, nightNow, 'today').rows.map((r) => r.taskId), ['bkkNextDayIn']);
});

test('performance falls back to the card reviewScore when a card has no steps', () => {
  const task = {
    id: 'nt', title: 'no transcript', status: 'done', reviewScore: 9.5, pullRequestNumber: 308,
    statusHistory: [{ status: 'todo', at: '2026-11-24T01:00:00Z' }, { status: 'done', at: '2026-11-24T02:00:00Z' }],
    workflowSteps: [], verificationModel: 'claude-opus-5-5', verificationEffort: 'high',
  };
  const now = Date.parse('2026-11-24T03:00:00Z');
  const [row] = performance([task], now).rows;
  assert.equal(row.score, 9.5);
  assert.equal(row.verifierFamily, null);
  assert.equal(row.verifierSeries, null);
  assert.equal(row.verifierEffort, null);
  assert.equal(row.pullRequestNumber, 308);
  assert.equal(row.completedAt, '2026-11-24T02:00:00Z');
  assert.equal(row.cost, null);
  assert.equal(performance([{ ...task, reviewScore: null }], now).rows.length, 0);
});

test('performance leaves rows with no coding effort out of series points but keeps them in rows', () => {
  const at = localAt(2026, 11, 10);
  const { rows, series } = performance([
    scoredTask('e1', { effort: 'low', completedAt: at }),
    scoredTask('e2', { effort: '', completedAt: at }),
  ], localNow(2026, 11, 21));
  assert.equal(rows.length, 2);
  assert.deepEqual(series.flatMap((s) => s.points.map((p) => [p.effort, p.n])), [['low', 1]]);
});

// A scored card that spent `parts` ([status, minutes, queuedMinutes?]) in order; `done` makes it finish at doneAt,
// otherwise the card stays in its last part's state.
const timedCard = (id, doneAt, parts, done = true) => {
  const iso = (ms) => new Date(ms).toISOString();
  let t = doneAt - parts.reduce((x, [, m]) => x + m, 0) * 60_000;
  const statusHistory = parts.map(([status, minutes, queued]) => {
    const h = { status, at: iso(t), ...(queued ? { queuedUntil: iso(t + queued * 60_000) } : {}) };
    t += minutes * 60_000;
    return h;
  });
  if (done) statusHistory.push({ status: 'done', at: iso(doneAt) });
  return {
    id, title: id, status: done ? 'done' : parts.at(-1)[0], statusHistory,
    workflowSteps: [{ ...step(4, iso(doneAt - 120_000), iso(doneAt - 60_000)), score: 9 }],
  };
};

test('performance trends average each time group per completed day, keeping Queue wait out of Step 4 and Step 5', () => {
  const now = new Date(2026, 10, 10, 12).getTime();
  const card = (id, doneAt, parts) => timedCard(id, doneAt, parts);
  const d10 = now - 3_600_000;
  const d9 = now - 86_400_000;
  const tasks = [
    card('q', d10, [['todo', 5], ['explore', 3], ['plan', 4], ['implement', 13], ['verify', 20, 9], ['implement', 10], ['verify', 50], ['pr', 30, 12]]),
    card('r', d10, [['todo', 15], ['implement', 10]]),
    card('s', d9, [['implement', 40], ['verify', 20]]),
  ];
  const { rows, trends } = performance(tasks, now);
  assert.deepEqual(rows.find((r) => r.taskId === 'q').stateMinutes,
    { todo: 5, explore: 3, plan: 4, implement: 23, implementQueued: 0, verify: 61, verifyQueued: 9, pr: 18, prQueued: 12 });
  assert.deepEqual(trends.map((t) => t.day), ['2026-11-09', '2026-11-10']);
  assert.deepEqual(trends[0], { day: '2026-11-09', n: 1, rounds: 1, steps13: 40, step4: 20, step5: 0, queue: 0, total: 60 });
  // q: steps13 30, step4 61, step5 18, queue 21, total 130; r: steps13 10, total 10 (todo wait is left out of total).
  assert.deepEqual(trends[1], { day: '2026-11-10', n: 2, rounds: 1, steps13: 20, step4: 30.5, step5: 9, queue: 10.5, total: 70 });
});

test('performance trends count a Queue wait on implement, so queue and total stay finite', () => {
  const now = new Date(2026, 10, 10, 12).getTime();
  const [t] = performance([timedCard('i', now - 3_600_000, [['implement', 30, 10], ['verify', 20, 5]])], now).trends;
  assert.equal(t.queue, 15);
  assert.equal(t.steps13, 20);
  assert.equal(t.total, 50);
});

test('performance trends follow the range filter and skip a scored card that is not done yet', () => {
  const now = new Date(2026, 10, 10, 12).getTime();
  const day = 86_400_000;
  const tasks = [
    timedCard('recent', now - 3_600_000, [['implement', 10], ['verify', 20]]),
    timedCard('old', now - 3 * day, [['implement', 30], ['verify', 40]]),
    timedCard('running', now - 1_800_000, [['implement', 100], ['verify', 50]], false),
  ];
  assert.deepEqual(performance(tasks, now, 'today').trends.map((t) => [t.day, t.n, t.step4]), [['2026-11-10', 1, 20]]);
  assert.deepEqual(performance(tasks, now, 'week').trends.map((t) => [t.day, t.n]), [['2026-11-07', 1], ['2026-11-10', 1]]);
});

test('performance trends leave cards without a transcript (rounds 0) out of rounds, and are empty without done rows', () => {
  const row = (rounds, completedAt) => ({ done: true, rounds, completedAt, stateMinutes: { todo: 0, explore: 0, plan: 0, implement: 0, implementQueued: 0, verify: 0, verifyQueued: 0, pr: 0, prQueued: 0 } });
  const at = localAt(2026, 11, 21);
  const [t] = performanceTrends([row(0, at), row(2, at), row(3, at)]);
  assert.equal(t.n, 3);
  assert.equal(t.rounds, 2.5);
  assert.equal(performanceTrends([row(0, at)])[0].rounds, null);
  assert.deepEqual(performance([], Date.now()).trends, []);
  assert.deepEqual(performanceTrends([{ ...row(1, at), done: false }]), []);
});
