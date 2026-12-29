import { onHold } from '../public/board.js';
import { family } from './metrics.js';
import { ValidationError, PRIORITIES } from './store.js';
import { mayRetry } from './recovery.js';

// The claim conditions the owner sets (Settings → Claim conditions, or PATCH /api/claim-conditions). They decide
// which todo card Drain starts next. HOLD / needs-input and a missing repository profile are always applied: no switch.
export const CLAIM_DEFAULTS = {
  order: 'priority',          // 'priority': critical first, then oldest; 'oldest': oldest first
  minPriority: null,         // null = every priority; else this priority and higher
  repositories: null,         // null = every repository with a profile; else only these
  maxParallel: 2,             // coding agents (Coders) running at once; the board's coding limit applies too. Verifiers and reviewers together are held to the same number, apart from the Coders
  claimNew: true,             // false = Drain mode "no new claims": reviews, verifies and rework go on, no todo card is claimed
  claimBudget: null,          // claims Drain may still make (a run's "N tasks"); each claim spends one, at 0 Drain claims no more; null = unlimited
  queueHold: 3,               // a state with more than this many queued cards = QUEUE-HOLD, no new claim (Critical too); null = off
  maxLoad: 20,                // 1-minute load average above it = LOAD-HIGH; null = off
  minFreeDiskGb: 10,          // free disk under it = DISK-LOW; null = off
  quotaDrainPercent: 80,      // a family whose 5-hour or 7-day use is over it gets no new card, its running work finishes (QUOTA-DRAIN); Critical cards pass; null = off
  quotaMaxPercent: 95,        // a family whose 5-hour or 7-day use reaches it is skipped (QUOTA); Critical cards pass; null = off
  quotaStopPercent: 95,       // a running agent whose family reaches it is stopped, its work committed first; Critical cards are never stopped; null = off
  familyCaps: { codex: 2 },   // the most agents of one family at once; a family left out has no cap
  passScore: 8,               // Step 4: the verifier's score (0-10) a round needs to go on to the PR
  maxRounds: 5,               // Step 4: rounds before a failing card goes on HOLD for the owner
  // Recovery (Check-up and Drain): stall, retry and PR-STALE rules. null = off.
  stallMinutes: 30,           // a running agent whose log has not moved this long, with no process of its own working, is STALLED
  stallHardMinutes: 30,       // still quiet this long after STALLED: STALLED-HARD, the agent is stopped and Drain starts a new one in place (no attempt used); null = never stop it
  maxAttempts: 2,             // a card whose last run failed (or was stopped by the quota guard; a stall restarts in place and does not count) is retried by Drain while attemptCount < this, then goes on HOLD; null = the owner retries
  prStaleMinutes: 120,        // a card in PR / Merge this long (or whose reviewer ended without merging) gets a PR-STALE alert
  // Resource limits for each agent the Runner starts (null = off): they keep the machine usable while suites run.
  testWorkers: 6,             // AGENTS_CONTROL_VITEST_MAX_WORKERS: opt-in Vitest unit worker limit
  mathThreads: 4,             // OMP / MKL / OpenBLAS threads per process (torch, numpy)
  agentNice: 10,              // the agent's process priority (nice 0-19); its tests and builds inherit it
};
export const QUOTA_STALE_MS = 30 * 60_000; // a reading older than this is not trusted
export const ORDERS = ['priority', 'oldest'];
export const FAMILIES = ['claude', 'codex', 'agy-gemini'];

// The usage-card family of a model id; an empty model is the Runner's default, Claude.
export function familyOf(model) {
  if (!model) return 'claude';
  const f = family(model);
  if (['fable', 'opus', 'sonnet', 'haiku'].includes(f)) return 'claude';
  if (f?.startsWith('codex')) return 'codex';
  if (f?.startsWith('gemini')) return 'agy-gemini';
  return f;
}

const check = (ok, message) => { if (!ok) throw new ValidationError(message); };
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

export function readConditions(store) {
  return { ...CLAIM_DEFAULTS, ...(store.getConfig('claim') ?? {}) };
}

// Only the keys sent change. 400 (ValidationError) on an unknown key or a bad value; nothing is stored then.
export function updateConditions(store, input) {
  check(input && typeof input === 'object' && !Array.isArray(input), 'body must be a JSON object');
  for (const key of Object.keys(input)) check(key in CLAIM_DEFAULTS, `unknown claim condition: ${key}`);
  const { order, minPriority, repositories, maxParallel, claimNew, claimBudget, queueHold, quotaDrainPercent, maxLoad, minFreeDiskGb, quotaMaxPercent, quotaStopPercent, familyCaps, passScore, maxRounds, testWorkers, mathThreads, agentNice, stallMinutes, stallHardMinutes, maxAttempts, prStaleMinutes } = input;
  const intOrNull = (v, min, max = Infinity) => v === undefined || v === null || (Number.isInteger(v) && v >= min && v <= max);
  check(intOrNull(testWorkers, 1), 'testWorkers must be null or an integer >= 1');
  check(intOrNull(mathThreads, 1), 'mathThreads must be null or an integer >= 1');
  check(intOrNull(agentNice, 0, 19), 'agentNice must be null or an integer 0-19');
  for (const [key, v] of Object.entries({ stallMinutes, stallHardMinutes, prStaleMinutes })) check(v === undefined || v === null || (isNum(v) && v > 0), `${key} must be null or a number > 0`);
  check(maxAttempts === undefined || maxAttempts === null || (Number.isInteger(maxAttempts) && maxAttempts >= 1), 'maxAttempts must be null or an integer >= 1');
  check(passScore === undefined || (isNum(passScore) && passScore >= 0 && passScore <= 10), 'passScore must be a number 0-10');
  check(maxRounds === undefined || (Number.isInteger(maxRounds) && maxRounds >= 1), 'maxRounds must be an integer >= 1');
  check(order === undefined || ORDERS.includes(order), `order must be one of ${ORDERS.join(', ')}`);
  check(minPriority == null || PRIORITIES.includes(minPriority), `minPriority must be null or one of ${PRIORITIES.join(', ')}`);
  check(repositories === undefined || repositories === null || (Array.isArray(repositories) && repositories.every((r) => typeof r === 'string')),
    'repositories must be null or a list of owner/repo names');
  check(claimNew === undefined || typeof claimNew === 'boolean', 'claimNew must be true or false');
  check(intOrNull(claimBudget, 0), 'claimBudget must be null or an integer >= 0');
  check(intOrNull(queueHold, 0), 'queueHold must be null or an integer >= 0');
  check(quotaDrainPercent === undefined || quotaDrainPercent === null || (isNum(quotaDrainPercent) && quotaDrainPercent > 0 && quotaDrainPercent <= 100),
    'quotaDrainPercent must be null or a number in 1-100');
  check(maxParallel === undefined || (Number.isInteger(maxParallel) && maxParallel >= 1), 'maxParallel must be an integer >= 1');
  check(maxLoad === undefined || maxLoad === null || (isNum(maxLoad) && maxLoad > 0), 'maxLoad must be null or a number > 0');
  check(minFreeDiskGb === undefined || minFreeDiskGb === null || (isNum(minFreeDiskGb) && minFreeDiskGb >= 0), 'minFreeDiskGb must be null or a number >= 0');
  check(quotaMaxPercent === undefined || quotaMaxPercent === null || (isNum(quotaMaxPercent) && quotaMaxPercent > 0 && quotaMaxPercent <= 100),
    'quotaMaxPercent must be null or a number in 1-100');
  check(quotaStopPercent === undefined || quotaStopPercent === null || (isNum(quotaStopPercent) && quotaStopPercent > 0 && quotaStopPercent <= 100),
    'quotaStopPercent must be null or a number in 1-100');
  check(familyCaps === undefined || (familyCaps && typeof familyCaps === 'object' && !Array.isArray(familyCaps)
    && Object.entries(familyCaps).every(([k, v]) => FAMILIES.includes(k) && (v === null || (Number.isInteger(v) && v >= 0)))),
  `familyCaps must map ${FAMILIES.join(', ')} to an integer >= 0 or null`);
  const stored = store.getConfig('claim') ?? {};
  const caps = familyCaps === undefined ? stored.familyCaps : Object.fromEntries(Object.entries({ ...(stored.familyCaps ?? CLAIM_DEFAULTS.familyCaps), ...familyCaps }).filter(([, v]) => v !== null));
  store.setConfig('claim', { ...stored, ...input, ...(caps && { familyCaps: caps }) });
  return readConditions(store);
}

export const usedPercent = (card) => Math.max(card?.fiveHour?.percent ?? 0, card?.sevenDay?.percent ?? 0);

// 'api-key' (billed per token: no quota to read), 'unknown' (no figure was ever read, or the family's Token Checkup is off so
// it is not listed), 'stale' (the last figure is older than QUOTA_STALE_MS) or 'ok'. An unread quota is not an ok one: a claim
// treats unknown and stale as a block, never as 0%.
// A quota stop newer than the family's reading: that reading did not see the quota that stopped the run, so it is not trusted.
export const readBeforeStop = (card, run) => run?.stopReason === 'quota' && Boolean(card?.readAt && run.endedAt) && Date.parse(card.readAt) < Date.parse(run.endedAt);

export function quotaState(card, now = Date.now()) {
  if (card?.authMode === 'api-key') return 'api-key';
  if (!card || (card.fiveHour?.percent == null && card.sevenDay?.percent == null) || !card.readAt) return 'unknown';
  return now - Date.parse(card.readAt) > QUOTA_STALE_MS ? 'stale' : 'ok';
}

// Spends one of Drain's claims (a budget of null is unlimited). Nothing else touches claimBudget while Drain runs.
export function spendClaim(store) {
  const stored = store.getConfig('claim') ?? {};
  if (stored.claimBudget != null) store.setConfig('claim', { ...stored, claimBudget: Math.max(0, stored.claimBudget - 1) });
}

// The cards that hold a coding slot (explore, plan, implement; a queued card holds none): what the board's coding limit counts.
export const CODING_STATES = ['explore', 'plan', 'implement'];

// The two groups of conditions a claim and every later step share (evaluateClaim, evaluateStep).
// The machine: LOAD-HIGH, DISK-LOW.
function hostBlockers(c, load, freeDiskGb) {
  const blockers = [];
  if (c.maxLoad != null && load > c.maxLoad) blockers.push({ reason: 'LOAD-HIGH', value: Math.round(load * 10) / 10, limit: c.maxLoad });
  if (c.minFreeDiskGb != null && freeDiskGb < c.minFreeDiskGb) blockers.push({ reason: 'DISK-LOW', value: Math.round(freeDiskGb * 10) / 10, limit: c.minFreeDiskGb });
  return blockers;
}
// The model family (group) the agent would run on: its key, quota and cap. last = the card's run whose quota stop may outdate the reading.
function familyReason({ group, critical, last, conditions: c, activeRuns, usage, authKeyMissing, now }) {
  const running = activeRuns.filter((r) => r.family === group).length;
  const card = usage?.cards?.find((u) => u.id === group);
  const quotaOn = c.quotaMaxPercent != null || c.quotaDrainPercent != null;
  const state = readBeforeStop(card, last) && quotaState(card, now) === 'ok' ? 'stale' : quotaState(card, now);
  if (authKeyMissing(group)) return { reason: 'AUTHMODE-NOENV', family: group, env: authKeyMissing(group) };
  if (quotaOn && !critical && (state === 'unknown' || state === 'stale')) {
    // listed: false = the family has no Token Checkup card (switched off in Settings → Models): no refresh can read it.
    return { reason: state === 'stale' ? 'QUOTA-STALE' : 'QUOTA-UNKNOWN', family: group, ...(state === 'stale' && { readAt: card.readAt }),
      ...(!card && { listed: false, message: 'no Token Checkup for this family: switch it on in Settings → Models' }) };
  }
  if (c.quotaMaxPercent != null && !critical && state !== 'api-key' && usedPercent(card) >= c.quotaMaxPercent) return { reason: 'QUOTA', family: group, value: usedPercent(card), limit: c.quotaMaxPercent };
  if (c.quotaDrainPercent != null && !critical && state !== 'api-key' && usedPercent(card) > c.quotaDrainPercent) return { reason: 'QUOTA-DRAIN', family: group, value: usedPercent(card), limit: c.quotaDrainPercent };
  if (c.familyCaps?.[group] != null && running >= c.familyCaps[group]) return { reason: 'FAMILY-CAP', family: group, value: running, limit: c.familyCaps[group] };
  return null;
}

// Why a card in flight may not take a free slot of its next step now, or null. The conditions of a claim that are about running
// an agent. Left out: those that pick or budget new work (NO-NEW-CLAIMS, CLAIM-BUDGET, MAIN-RED, priority, repositories), the slot
// limit (the store checks it), and QUEUE-HOLD / QUEUE-FULL: a full queue would then keep itself from emptying.
// kind and family are the step's own agent's. MAX-PARALLEL counts Coders apart from Verifiers and reviewers, as Drain does.
export function evaluateStep({ task, kind, family, conditions: c, activeRuns, load, freeDiskGb, ...rest }) {
  const [host] = hostBlockers(c, load, freeDiskGb);
  if (host) return host;
  const isCoder = (k) => (k ?? 'coder') === 'coder';
  const agents = activeRuns.filter((r) => isCoder(r.kind) === isCoder(kind)).length;
  if (agents >= c.maxParallel) return { reason: 'MAX-PARALLEL', value: agents, limit: c.maxParallel };
  return familyReason({ group: family, critical: task.priority === 'critical', conditions: c, activeRuns, ...rest });
}

// Which todo card Drain may start now, and why the others may not. Pure: every input is passed in.
// Drain reports blockers for new claims even when a held review or verify can resume. Start reports blockers for its one card.
// Held reviews and verifies use their own agent limits instead of the Coder's MAX-PARALLEL and CODING-FULL.
// skipped lists each todo card passed over and why.
// lastRunOf(taskId) = the card's newest Coder run or null: a card whose last run failed or was stopped is left to the
// owner (LAST-RUN-FAILED; the card's Run button still starts it), so Drain never retries a failing card every tick. The one
// exception is the auto-retry: a failed round-1 run (or one stopped by the quota guard) with attemptCount < maxAttempts goes again;
// a rework-round run is retried in flight by Drain (runner.js), never through todo, which would restart the card at round 1.
// mainRed = { "owner/repo": { fixTaskId } }: a repository whose main is red claims nothing but its fix card.
// activeRuns counts every agent (each has a kind; none = Coder): MAX-PARALLEL counts the Coders, a family cap every agent of the family.
// limits = the board's slot limits ({ coding }); authKeyMissing(family) = the env var an api-key family lacks, or null;
// drain = false for the card dialog's Start button, which the owner presses on purpose: it skips NO-NEW-CLAIMS and CLAIM-BUDGET.
// overrideHold = true (honored only when drain is false) skips QUEUE-HOLD for that one owner-approved card; every other
// blocker and per-card check still applies, and Drain never uses it.
// Critical cards pass every quota gate: the drain band, an unknown or stale reading and the 95% skip.
export function evaluateClaim({ tasks, repositories, conditions: c, activeRuns, usage, load, freeDiskGb, supported, limits = {}, queueLimit = null, authKeyMissing = () => null, now = Date.now(), drain = true, overrideHold = false, retry = false, lastRunOf = () => null, mainRed = {}, heldStep = () => null }) {
  const blockers = [];
  const coding = activeRuns.filter((r) => (r.kind ?? 'coder') === 'coder');
  if (drain && c.claimNew === false) blockers.push({ reason: 'NO-NEW-CLAIMS', message: 'Drain finishes reviews, verifies and rework and claims no new card' });
  if (drain && c.claimBudget != null && c.claimBudget <= 0) blockers.push({ reason: 'CLAIM-BUDGET', message: 'no claims left in the budget' });
  if (coding.length >= c.maxParallel) blockers.push({ reason: 'MAX-PARALLEL', value: coding.length, limit: c.maxParallel });
  const inCoding = tasks.filter((t) => CODING_STATES.includes(t.status) && !t.deletedAt && !t.queuedAt).length;
  if (limits.coding && inCoding >= limits.coding) blockers.push({ reason: 'CODING-FULL', value: inCoding, limit: limits.coding });
  if (c.queueHold != null && !(overrideHold && !drain)) {
    for (const state of [...CODING_STATES, 'verify', 'pr']) {
      const queued = tasks.filter((t) => t.status === state && t.queuedAt && !t.deletedAt).length;
      if (queued > c.queueHold) blockers.push({ reason: 'QUEUE-HOLD', state, value: queued, limit: c.queueHold });
    }
  }
  // The board's queue limit (Settings → queueLimit): store.book() refuses a claim once this many cards are queued in all states.
  const queuedAll = tasks.filter((t) => t.queuedAt && !t.deletedAt).length;
  if (queueLimit && queuedAll >= queueLimit) blockers.push({ reason: 'QUEUE-FULL', value: queuedAll, limit: queueLimit });
  const host = hostBlockers(c, load, freeDiskGb);
  blockers.push(...host);
  const resumeBlockers = blockers.filter((b) => b.reason !== 'MAX-PARALLEL' && b.reason !== 'CODING-FULL');

  const todo = tasks.filter((t) => t.status === 'todo' && !t.deletedAt).sort((a, b) =>
    (c.order === 'priority' ? PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority) : 0) || a.createdAt.localeCompare(b.createdAt));
  const skipped = [];
  const minPriorityRank = PRIORITIES.indexOf(c.minPriority);
  let candidate = null;
  let reportedBlockers = blockers;
  for (const t of todo) {
    const group = familyOf(t.codingModel);
    const last = lastRunOf(t.id);
    const step = heldStep(t);
    const cardBlockers = step ? resumeBlockers : blockers;
    if (!drain && step) reportedBlockers = cardBlockers;
    let reason = null;
    if (t.needsInput || onHold(t)) reason = { reason: 'HOLD' };
    else if (activeRuns.some((r) => r.taskId === t.id)) reason = { reason: 'AGENT-ACTIVE' };
    else if (!retry && last && ['failed', 'stopped'].includes(last.status) && !((last.round ?? 1) === 1 && mayRetry(last, t.attemptCount ?? 0, c.maxAttempts))) reason = { reason: 'LAST-RUN-FAILED', status: last.status, error: last.error ?? null };
    else if (!repositories[t.repository]) reason = { reason: 'NO-REPO-PROFILE', repository: t.repository ?? null };
    else if (mainRed[t.repository] && mainRed[t.repository].fixTaskId !== t.id) reason = { reason: 'MAIN-RED', repository: t.repository, fixTaskId: mainRed[t.repository].fixTaskId ?? null };
    else if (c.repositories && !c.repositories.includes(t.repository)) reason = { reason: 'REPO-NOT-ALLOWED', repository: t.repository };
    else if (minPriorityRank >= 0 && PRIORITIES.indexOf(t.priority) > minPriorityRank) reason = { reason: 'BELOW-MIN-PRIORITY', value: t.priority, limit: c.minPriority };
    else if (!supported.includes(group)) reason = { reason: 'UNSUPPORTED-MODEL', family: group };
    else if (!step) reason = familyReason({ group, critical: t.priority === 'critical', last, conditions: c, activeRuns, usage, authKeyMissing, now });
    // The host reasons are already in cardBlockers.
    else if (!host.length) reason = evaluateStep({ task: t, ...step, conditions: c, activeRuns, usage, load, freeDiskGb, authKeyMissing, now });
    if (reason) skipped.push({ id: t.id, title: t.title, ...reason });
    else if (!candidate && !cardBlockers.length) candidate = { id: t.id, title: t.title };
  }
  return { candidate, blockers: reportedBlockers, skipped, todo: todo.length };
}
