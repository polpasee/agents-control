import { fromSource } from './operations.js';
import { ValidationError } from './store.js';

// The board's own timers, in place of a crontab: each job has an interval and an on/off switch the owner sets
// (Settings → Scheduler, or the /api/scheduler endpoints). Both are stored, so a job switched off stays off
// after a restart. A changed interval takes effect at once: the job is re-armed.
export const JOB_DEFAULTS = {
  checkup: { enabled: true, intervalSec: 600 }, // heartbeats running agents, ends runs whose process is gone, flags stalled agents and stale PRs
  drain: { enabled: false, intervalSec: 60, keepAwake: true }, // starts reviews and claims todo cards under the claim conditions;
  // keepAwake: while Drain is on the Mac does not sleep, even with the lid closed (src/awake.js)
};
export const MIN_INTERVAL_SEC = 10;
export const MAX_INTERVAL_SEC = 86_400;

const check = (ok, message) => { if (!ok) throw new ValidationError(message); };

// onDrain(on) hears whether to keep the Mac awake (Drain on and its keepAwake on): at start and whenever an update touches drain.
export function createScheduler(store, handlers, { autoStart = true, onDrain } = {}) {
  const state = Object.fromEntries(Object.keys(JOB_DEFAULTS).map((j) => [j, { timer: null, lastRunAt: null, nextRunAt: null, lastResult: null, lastError: null, runs: 0 }]));

  const config = () => {
    const stored = store.getConfig('scheduler') ?? {};
    return Object.fromEntries(Object.entries(JOB_DEFAULTS).map(([j, d]) => [j, { ...d, ...stored[j] }]));
  };

  const arm = (job) => {
    const s = state[job];
    clearTimeout(s.timer);
    s.timer = null;
    s.nextRunAt = null;
    const { enabled, intervalSec } = config()[job];
    if (!enabled || !autoStart) return;
    s.timer = setTimeout(() => fromSource(job, () => fire(job)), intervalSec * 1000);
    s.timer.unref?.();
    s.nextRunAt = new Date(Date.now() + intervalSec * 1000).toISOString();
  };

  // Runs the job now (a timer, or "Run now") and re-arms it, so the next run is a full interval later.
  const fire = (job, handler = handlers[job]) => {
    const s = state[job];
    try {
      s.lastResult = handler() ?? null;
      s.lastError = null;
    } catch (err) {
      s.lastError = err.message;
    }
    s.lastRunAt = new Date().toISOString();
    s.runs += 1;
    arm(job);
    return s.lastResult;
  };

  const status = () => {
    const cfg = config();
    return {
      now: new Date().toISOString(),
      jobs: Object.fromEntries(Object.keys(JOB_DEFAULTS).map((j) => {
        const { timer, ...s } = state[j];
        return [j, { ...cfg[j], ...s }];
      })),
    };
  };

  // { checkup: { intervalSec: 300 }, drain: { enabled: true } }: only what is sent changes.
  const persist = (input) => {
    check(input && typeof input === 'object' && !Array.isArray(input), 'body must be a JSON object');
    const stored = store.getConfig('scheduler') ?? {};
    for (const [job, patch] of Object.entries(input)) {
      check(Object.hasOwn(JOB_DEFAULTS, job), `unknown job: ${job} (jobs: ${Object.keys(JOB_DEFAULTS).join(', ')})`);
      check(patch && typeof patch === 'object' && !Array.isArray(patch), `${job} must be an object`);
      for (const key of Object.keys(patch)) check(key in JOB_DEFAULTS[job], `unknown ${job} setting: ${key}`);
      for (const key of ['enabled', 'keepAwake']) check(patch[key] === undefined || typeof patch[key] === 'boolean', `${job}.${key} must be true or false`);
      check(patch.intervalSec === undefined || (Number.isInteger(patch.intervalSec) && patch.intervalSec >= MIN_INTERVAL_SEC && patch.intervalSec <= MAX_INTERVAL_SEC),
        `${job}.intervalSec must be an integer from ${MIN_INTERVAL_SEC} to ${MAX_INTERVAL_SEC}`);
    }
    for (const [job, patch] of Object.entries(input)) stored[job] = { ...stored[job], ...patch };
    store.setConfig('scheduler', stored);
    // The combined Settings save must commit before changing timers or sleep prevention.
    return () => {
      for (const job of Object.keys(input)) arm(job);
      if ('drain' in input) awake();
    };
  };
  const update = (input) => {
    const apply = persist(input);
    apply();
    return status();
  };

  const known = (job) => job in JOB_DEFAULTS;
  function awake() { const { enabled, keepAwake } = config().drain; onDrain?.(enabled && keepAwake); }

  for (const job of Object.keys(JOB_DEFAULTS)) arm(job);
  awake();

  return {
    status,
    persist,
    update,
    known,
    start: (job) => update({ [job]: { enabled: true } }),
    stop: (job) => update({ [job]: { enabled: false } }),
    runNow: (job, handler) => (fire(job, handler), status()),
    close: () => Object.values(state).forEach((s) => clearTimeout(s.timer)),
  };
}
