// Where a task has been: time in each working state (from its status history) and who worked it
// (from the steps of the same number). Todo and done are not work, so they get no segment.
export const WORK_STATES = ['explore', 'plan', 'implement', 'verify', 'pr'];

// Each history entry's span, split into its Queue wait (from entering the state until the board gave it a slot:
// queuedUntil, or now while the card is still queued) and the state's own time after it.
export function spans(task, now) {
  const history = task.statusHistory;
  return history.map((entry, i) => {
    const start = Date.parse(entry.at);
    const last = i + 1 === history.length;
    const end = last ? now : Date.parse(history[i + 1].at);
    const queuedUntil = entry.queuedUntil ? Date.parse(entry.queuedUntil) : last && task.queuedAt ? now : start;
    const queue = Math.max(0, Math.min(queuedUntil, end) - start);
    return { status: entry.status, queue, ms: Math.max(0, end - start - queue), ended: !last };
  });
}

// Time spent queued is not the state's time: it gets a Queue wait row of its own, after the states.
export function stateTimes(task, now) {
  const ms = Object.fromEntries(WORK_STATES.map((s) => [s, 0]));
  let queue = 0;
  for (const span of spans(task, now)) {
    if (!(span.status in ms)) continue;
    ms[span.status] += span.ms;
    queue += span.queue;
  }
  const states = WORK_STATES.map((state, i) => {
    const groups = task.metrics.groups.filter((g) => g.step === i + 1);
    return {
      state,
      ms: ms[state],
      current: task.status === state && !task.queuedAt,
      models: [...new Set(groups.flatMap((g) => g.models))],
      tokens: groups.reduce((sum, g) => sum + g.tokens.total, 0),
    };
  }).filter((s) => s.ms > 0 || s.current);
  return queue > 0 || task.queuedAt
    ? [...states, { state: 'queue', ms: queue, current: Boolean(task.queuedAt), models: [], tokens: 0 }]
    : states;
}

// A long state followed by one that ended in under a minute: the Coder most likely ran `board.py advance`
// late, all at once (2026-11-04: Plan 1h51m, Implement 1s, Verify 1s). Display only. The first such pair, or null.
const LATE_LONG_MS = 30 * 60_000;
const LATE_SHORT_MS = 60_000;
export function advanceLate(task, now) {
  const work = spans(task, now).filter((s) => WORK_STATES.includes(s.status));
  for (let i = 0; i + 1 < work.length; i += 1) {
    const [long, short] = [work[i], work[i + 1]];
    if (long.ms >= LATE_LONG_MS && short.ended && short.ms + short.queue < LATE_SHORT_MS) {
      return { long: long.status, longMs: long.ms, short: short.status, shortMs: short.ms };
    }
  }
  return null;
}

// Drops the vendor prefix and all-number version segments:
// "claude-sonnet-5-5:low" -> "sonnet:low", "gpt-6.2-sol:low" -> "sol:low", "gemini-4-neon:medium" -> "neon:medium"
export const shortModel = (models) => models
  .map((m) => m.replace(/^(?:claude|gpt|gemini|codex)-/, '').replace(/(?:^|-)[\d.]+(?=-|:|$)/g, '').replace(/^-/, ''))
  .join(', ');
