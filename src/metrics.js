// Derived run metrics for a task. Nothing here is stored: it is recomputed on every read
// so a step that is patched later (endedAt, tokens, score) never leaves a stale aggregate.
import { spans } from '../public/journey.js';

export const DEFAULT_VERIFY = ['claude-opus-5-6', 'medium']; // empty card verification settings (README)

// USD per million tokens: input, 5-minute cache write, cache read, output (provider list price). Models not listed have no cost and show as unknown.
const price = (input, cacheWrite, cacheRead, output) => ({ input, cacheWrite, cacheRead, output });
export const PRICING = {
  'claude-opus-5-6': price(4, 5, 0.2, 20),
  'claude-sonnet-5-6': price(2, 2.5, 0.1, 10),
  'gpt-6.3-astra': price(8, 10, 0.4, 40),
  // 5-2, 6.2-astra and 6.2-sol are priced like their predecessors (assumption, not confirmed by the owner).
  'claude-fable-5-2': price(10, 12.5, 0.25, 50),
  'gpt-6.2-astra': price(10, 12.5, 1, 50),
  'gpt-6.2-sol': price(2, 2.5, 0.1, 10),
  'claude-fable-5-1': price(10, 12.5, 0.25, 50),
  'claude-opus-5-5': price(4, 5, 0.2, 20),
  'claude-sonnet-5-5': price(2, 2.5, 0.2, 10),
  'claude-haiku-5-5': price(0.1, 0.125, 0.01, 0.5),
  'claude-opus-4-6': price(5, 6.25, 0.5, 25),
  'claude-sonnet-4-6': price(3, 3.75, 0.3, 15),
  'gpt-6-astra': price(10, 12.5, 1, 50),
  'gpt-6.1-sol': price(2, 2.5, 0.1, 10),
  'gpt-6-sol': price(2, 2.5, 0.2, 10),
  'gpt-6-luna': price(0.1, 0.125, 0.01, 0.5),
  'deepseek-v4-pro': price(1.32, 1.32, 0.044, 3.96),
  'glm-5.3': price(1.4, 1.4, 0.26, 4.4),
  'glm-5.3-flash': price(0.15, 0.15, 0.03, 0.5),
  'gemini-4-neon': price(3, 3, 0.15, 15),
  'gemini-4-argon': price(2, 2, 0.1, 10),
  'gemini-4-hydrogen': price(1.5, 1.5, 0.075, 7.5),
  'gemini-3.8-flash': price(0.75, 0.75, 0.075, 3.75),
  'gpt-oss-120b': price(0.15, 0.15, 0.075, 0.6),
};

// Models suggested in the New/Edit Task dialog. Separate from PRICING: older ids stay priced for past steps.
export const SUGGESTED_MODELS = [
  'claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'gpt-6.3-astra', 'gpt-6.2-sol',
  'gemini-4-neon', 'gemini-4-hydrogen',
];

// Board ids are priced as the model they run.
const ALIASES = {
  'claude-fable': 'claude-fable-5-1',
  'claude-opus': 'claude-opus-5-5',
  'claude-sonnet': 'claude-sonnet-5-5',
  'claude-haiku': 'claude-haiku-5-5',
  'codex-astra': 'gpt-6-astra',
  'codex-sol': 'gpt-6.1-sol',
  'codex-luna': 'gpt-6-luna',
  deepseek: 'deepseek-v4-pro',
  glm: 'glm-5.3',
  'agy-gemini': 'gemini-3.8-flash',
  'agy-sonnet': 'claude-sonnet-4-6',
  'agy-opus': 'claude-opus-4-6',
  'agy-gpt-oss': 'gpt-oss-120b',
};

// "codex:gpt-6.1-sol", "openai/gpt-6.1-sol", "codex-sol" and "gpt-6.1-sol-high" all name gpt-6.1-sol.
export function modelId(model) {
  const id = (model || '').toLowerCase().replace(/^.*[/:]/, '').replace(/-(low|medium|high|xhigh)$/, '');
  return ALIASES[id] || id;
}

export const priceFor = (model) => PRICING[modelId(model)] ?? null;

// Series name for a coder model: claude-opus-5-5 → opus, gpt-6.1-sol or codex-sol → codex-sol, gemini-4-argon → gemini-4-argon.
export function family(model) {
  const id = modelId(model);
  const claude = id.match(/^claude-(fable|opus|sonnet|haiku)\b/);
  if (claude) return claude[1];
  const codex = id.match(/^gpt-[\d.]+-(astra|sol|luna)$/);
  if (codex) return `codex-${codex[1]}`;
  if (id.startsWith('gemini-')) return id;
  return id.split(/[-._]/)[0] || null;
}

// Chart series name = model + version, from modelId(): claude-sonnet-5-5 → sonnet-5.5, gpt-6.2-sol → sol-6.2,
// gemini-4-neon → neon-4, gemini-3.8-flash → gemini-3.8. Anything else keeps its family() name.
export function seriesName(model) {
  const id = modelId(model);
  const claude = id.match(/^claude-([a-z]+)-(\d+)-(\d+)$/);
  if (claude) return `${claude[1]}-${claude[2]}.${claude[3]}`;
  const codex = id.match(/^gpt-([\d.]+)-([a-z]+)$/);
  if (codex) return `${codex[2]}-${codex[1]}`;
  if (id === 'gemini-3.8-flash') return 'gemini-3.8';
  const gemini = id.match(/^gemini-([\d.]+)-([a-z]+)$/);
  if (gemini) return `${gemini[2]}-${gemini[1]}`;
  return family(model);
}

const STEP_STATES = { 1: 'explore', 2: 'plan', 3: 'implement', 4: 'verify', 5: 'pr' };
export const STEP_NAMES = { 1: 'Explore', 2: 'Plan', 3: 'Implement', 4: 'Verification', 5: 'PR/Merge' };

function stepCost(s) {
  const p = priceFor(s.model);
  if (!p) return null;
  return (s.inputTokens * p.input + s.cacheWriteTokens * p.cacheWrite
    + s.cacheReadTokens * p.cacheRead + s.outputTokens * p.output) / 1e6;
}

function emptyTokens() {
  return { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, total: 0 };
}

function addTokens(t, s) {
  t.input += s.inputTokens;
  t.cacheWrite += s.cacheWriteTokens;
  t.cacheRead += s.cacheReadTokens;
  t.output += s.outputTokens;
  t.total += s.inputTokens + s.cacheWriteTokens + s.cacheReadTokens + s.outputTokens;
}

// Share of prompt tokens served from cache; a low value on a long step is the cheapest fix.
function cacheHit(t) {
  const prompt = t.input + t.cacheWrite + t.cacheRead;
  return prompt ? t.cacheRead / prompt : null;
}

// Agents with the same step and round form one group (Step 3.1, 3.2 ...). The group's wall
// time runs from the first agent's start to the last agent's end, as parallel agents overlap.
export function summarize(task, now = Date.now()) {
  // A step left open once its card moved on (or reached done) ended when the card left that state.
  const leftStateAt = (s, start) => {
    const state = STEP_STATES[s.step];
    const left = (task.statusHistory || []).find((h) => h.status !== state && Date.parse(h.at) > start);
    if (left) return Date.parse(left.at);
    if (task.status !== 'done') return null;
    const doneAt = Date.parse(task.statusHistory?.findLast((h) => h.status === 'done')?.at);
    return Math.max(start, Number.isNaN(doneAt) ? start : doneAt); // a done card never runs
  };
  const byKey = new Map();
  task.workflowSteps.forEach((s, index) => {
    const key = `${s.step}:${s.round}`;
    if (!byKey.has(key)) byKey.set(key, { key, step: s.step, round: s.round, name: STEP_NAMES[s.step], agents: [] });
    const start = Date.parse(s.startedAt);
    const closedAt = s.endedAt ? Date.parse(s.endedAt) : leftStateAt(s, start);
    const end = closedAt ?? now;
    const tokens = emptyTokens();
    addTokens(tokens, s);
    byKey.get(key).agents.push({
      ...s, index, start, end,
      label: s.sub ? `${s.step}.${s.sub}` : String(s.step),
      tokens, cost: stepCost(s), durationMs: end - start, running: closedAt === null, cacheHit: cacheHit(tokens),
    });
  });

  const groups = [...byKey.values()].map((g) => {
    const tokens = emptyTokens();
    g.agents.forEach((a) => addTokens(tokens, a));
    const costs = g.agents.map((a) => a.cost);
    const known = costs.filter((c) => c !== null);
    const scores = g.agents.map((a) => a.score).filter((x) => x !== null);
    const start = Math.min(...g.agents.map((a) => a.start));
    const end = Math.max(...g.agents.map((a) => a.end));
    return {
      ...g,
      models: [...new Set(g.agents.map((a) => `${a.model || '?'}:${a.effort || '-'}`))],
      tokens,
      cost: known.length ? known.reduce((x, y) => x + y, 0) : null,
      costPartial: known.length > 0 && known.length < costs.length,
      start, end,
      wallMs: end - start,
      agentMs: g.agents.reduce((x, a) => x + a.durationMs, 0),
      running: g.agents.some((a) => a.running),
      cacheHit: cacheHit(tokens),
      score: scores.length ? scores.reduce((x, y) => x + y, 0) / scores.length : null,
    };
  }).sort((a, b) => a.start - b.start || a.step - b.step);

  const totals = emptyTokens();
  task.workflowSteps.forEach((s) => addTokens(totals, s));
  const costed = groups.filter((g) => g.cost !== null);
  const wallMs = groups.length ? Math.max(...groups.map((g) => g.end)) - Math.min(...groups.map((g) => g.start)) : 0;

  // A bottleneck is only meaningful when there is more than one group to compare.
  const maxBy = (list, f) => (list.length > 1 ? list.reduce((a, b) => (f(b) > f(a) ? b : a)).key : null);

  return {
    groups,
    tokens: totals,
    cost: costed.length ? costed.reduce((x, g) => x + g.cost, 0) : null,
    costPartial: costed.length > 0 && groups.some((g) => g.cost === null || g.costPartial),
    wallMs,
    cacheHit: cacheHit(totals),
    bottleneck: { time: maxBy(groups, (g) => g.wallMs), cost: maxBy(costed, (g) => g.cost) },
    reviewRounds: groups.filter((g) => g.step === 4).map((g) => ({ round: g.round, score: g.score })),
  };
}

function localDayNumber(ms) {
  const d = new Date(ms);
  return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000);
}

// KPI summary over /api/performance rows with a known price (cost != null).
// Each priced row's total is every step 1-5 (`allStepsCost`: Explore, Plan, Implement, every Verification round, PR/Merge).
// Best pair: lowest $/ok (Σ total / accepted, where score >= 8) among pairs with n >= 5 and >= 1 accepted;
// ties break on higher mean score. Spend rates divide total priced spend by local calendar days from the
// earliest priced completedAt to today inclusive.
export function performanceKpis(rows, now = Date.now()) {
  const pairs = new Map();
  let totalSpend = 0;
  let earliestDay = Infinity;
  let pricedCount = 0;

  for (const r of rows) {
    if (r.cost == null) continue;
    const total = r.allStepsCost;
    pricedCount += 1;
    totalSpend += total;
    const day = localDayNumber(Date.parse(r.completedAt));
    if (day < earliestDay) earliestDay = day;

    if (!r.family) continue;
    const effort = r.effort ?? '';
    const key = `${r.family}\0${effort}`;
    const p = pairs.get(key) ?? { family: r.family, effort, n: 0, scoreSum: 0, totalSum: 0, accepted: 0 };
    p.n += 1;
    p.scoreSum += r.score;
    p.totalSum += total;
    if (r.score >= 8) p.accepted += 1;
    pairs.set(key, p);
  }

  const eligible = [...pairs.values()]
    .filter((p) => p.n >= 5 && p.accepted >= 1)
    .map((p) => ({
      family: p.family,
      effort: p.effort,
      n: p.n,
      mean: p.scoreSum / p.n,
      avgTotal: p.totalSum / p.n,
      perOk: p.totalSum / p.accepted,
    }))
    .sort((a, b) => a.perOk - b.perOk || b.mean - a.mean || a.family.localeCompare(b.family) || a.effort.localeCompare(b.effort));

  if (!pricedCount) {
    return { best: null, costPerDay: null, costPerWeek: null, costPerMonth: null };
  }
  const spanDays = Math.max(1, localDayNumber(now) - earliestDay + 1);
  const costPerDay = totalSpend / spanDays;
  return {
    best: eligible[0] ?? null,
    costPerDay,
    costPerWeek: costPerDay * 7,
    costPerMonth: costPerDay * 30,
  };
}

// Per local completedAt day (ascending) over the done rows of /api/performance: the mean of each time group and the
// mean review rounds. A card that never entered a group counts 0 in it; a card with rounds 0 (no transcript, so its
// rounds are unknown) is left out of `rounds` (null when the day has none). Minutes come from stateMinutes;
// `total` is Steps 1-3 + Step 4 + Step 5 + Queue wait; Todo wait is not counted.
const TIME_GROUPS = {
  steps13: (s) => s.explore + s.plan + s.implement,
  step4: (s) => s.verify,
  step5: (s) => s.pr,
  queue: (s) => s.implementQueued + s.verifyQueued + s.prQueued,
  total: (s) => s.explore + s.plan + s.implement + s.verify + s.pr + s.implementQueued + s.verifyQueued + s.prQueued,
};

export function performanceTrends(rows) {
  const days = new Map();
  for (const r of rows) {
    if (!r.done) continue;
    const d = new Date(r.completedAt);
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(r);
  }
  const mean = (values) => (values.length ? values.reduce((x, v) => x + v, 0) / values.length : null);
  return [...days.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, list]) => ({
    day,
    n: list.length,
    rounds: mean(list.filter((r) => r.rounds >= 1).map((r) => r.rounds)),
    ...Object.fromEntries(Object.entries(TIME_GROUPS).map(([name, minutes]) => [name, mean(list.map((r) => minutes(r.stateMinutes)))])),
  }));
}

export const PERFORMANCE_RANGES = ['today', 'week', 'month', 'quarter', 'all'];
export const RANGE_DAYS = { today: 1, week: 7, month: 30, quarter: 90 };

// Every scored review round of a task with the Coder that ran it: the model:effort recorded on the same round's
// Implement step (the card's effort when the step has none) and what that pair spent there. When several pairs
// shared a round, the one that spent the most takes it. A round with no Implement step, no effort or no known price
// cannot be placed and is left out.
function coderRounds(task, m) {
  const implement = new Map(m.groups.filter((g) => g.step === 3).map((g) => [g.round, g]));
  return m.reviewRounds.flatMap(({ round, score }) => {
    if (score === null) return [];
    const pairs = new Map();
    for (const a of implement.get(round)?.agents ?? []) {
      const series = seriesName(a.model);
      const effort = a.effort || task.codingEffort;
      const key = `${series}\0${effort}`;
      const p = pairs.get(key) ?? { series, effort, score, cost: 0 };
      p.cost += a.cost ?? NaN;
      pairs.set(key, p);
    }
    return [...pairs.values()].filter((p) => p.series && p.effort && p.cost > 0).sort((a, b) => b.cost - a.cost).slice(0, 1);
  });
}

// One row per task with a review score (its first scored round), plus chart points grouped by
// coder series + effort over every scored round (coderRounds).
// A row's cost is the coder's Implement-step spend only (every round), so models are compared on the
// work they were picked for; a task with an unpriced Implement agent stays in the table with no cost.
// stateMinutes splits the status history as the card's journey does (spans): a state's Queue wait is
// <state>Queued. A card can queue on implement, verify or pr. A card not yet done counts to now,
// or to its deletedAt once deleted.
export function performance(tasks, now = Date.now(), range = 'all') {
  const rows = [];
  const roundsByTask = new Map();
  for (const task of tasks) {
    const m = summarize(task);
    const scores = m.reviewRounds.map((r) => r.score).filter((x) => x !== null);
    // A card run without a transcript (API-key `claude -p`) has no steps; its card-level reviewScore stands in.
    if (!scores.length && typeof task.reviewScore === 'number') scores.push(task.reviewScore);
    if (!scores.length) continue;

    const implement = m.groups.filter((g) => g.step === 3);
    const firstAgent = implement[0]?.agents[0];
    const model = task.codingModel || firstAgent?.model || '';
    const effort = task.codingEffort || firstAgent?.effort || '';
    const coder = family(model);
    const agents = implement.flatMap((g) => g.agents).filter((a) => family(a.model) === coder);
    const total = agents.reduce((x, a) => x + (a.cost ?? NaN), 0);
    const lastReview = m.groups.filter((g) => g.step === 4).at(-1);
    const verifier = lastReview?.agents[0];
    const verifierModel = lastReview ? verifier?.model || task.verificationModel || DEFAULT_VERIFY[0] : null;
    const verifierEffort = lastReview ? verifier?.effort || task.verificationEffort || DEFAULT_VERIFY[1] : null;
    const stateMs = { todo: 0, explore: 0, plan: 0, implement: 0, implementQueued: 0, verify: 0, verifyQueued: 0, pr: 0, prQueued: 0 };
    for (const span of spans(task, task.deletedAt ? Date.parse(task.deletedAt) : now)) {
      if (span.status in stateMs) stateMs[span.status] += span.ms;
      if (span.queue) stateMs[`${span.status}Queued`] += span.queue;
    }

    roundsByTask.set(task.id, coderRounds(task, m));
    rows.push({
      taskId: task.id,
      title: task.title,
      pullRequestNumber: task.pullRequestNumber ?? null,
      completedAt: task.statusHistory.findLast((h) => h.status === 'done')?.at
        ?? new Date(lastReview?.end ?? now).toISOString(),
      family: coder,
      series: seriesName(model),
      effort,
      verifierFamily: family(verifierModel),
      verifierSeries: seriesName(verifierModel),
      verifierEffort,
      score: scores[0], // the first review round only: later rounds ran an escalated Coder, so they never mix into the R1 pair's stats
      reviewerDefects: task.reviewerDefects ?? null,
      cost: total > 0 ? total : null,
      attempts: implement.length ? new Set(implement.map((g) => g.round)).size : null,
      rounds: m.reviewRounds.length,
      verifyCost: m.groups.filter((g) => g.step === 4).reduce((x, g) => x + (g.cost ?? 0), 0),
      allStepsCost: m.cost ?? 0,
      workType: task.workType || null,
      filesChanged: task.filesChanged ?? null,
      additions: task.additions ?? null,
      deletions: task.deletions ?? null,
      testFilesChanged: task.testFilesChanged ?? null,
      hasMigration: task.hasMigration ?? null,
      hasNewDependency: task.hasNewDependency ?? null,
      done: task.statusHistory.some((h) => h.status === 'done'),
      stateMinutes: Object.fromEntries(Object.entries(stateMs).map(([k, ms]) => [k, Math.round(ms / 6_000) / 10])),
    });
  }
  rows.sort((a, b) => b.completedAt.localeCompare(a.completedAt));
  const days = RANGE_DAYS[range];
  const minDay = days ? localDayNumber(now) - (days - 1) : -Infinity;
  const filtered = days ? rows.filter((r) => localDayNumber(Date.parse(r.completedAt)) >= minDay) : rows;

  const bySeries = new Map();
  for (const r of filtered.flatMap((row) => roundsByTask.get(row.taskId))) {
    if (!bySeries.has(r.series)) bySeries.set(r.series, new Map());
    const points = bySeries.get(r.series);
    const p = points.get(r.effort) ?? { effort: r.effort, cost: 0, score: 0, n: 0 };
    p.cost += r.cost;
    p.score += r.score;
    p.n += 1;
    points.set(r.effort, p);
  }
  const series = [...bySeries.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, points]) => ({
      name,
      points: [...points.values()]
        .map((p) => ({ effort: p.effort, cost: p.cost / p.n, score: p.score / p.n, n: p.n }))
        .sort((a, b) => a.cost - b.cost),
    }));

  return { rows: filtered, series, kpis: performanceKpis(filtered, now), trends: performanceTrends(filtered) };
}
