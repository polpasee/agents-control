import { execFile, spawn } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

// Token Checkup: the 5-hour and 7-day quota each CLI reports, asked of the CLI itself.
const CARDS = [['codex', 'Codex'], ['claude', 'Claude'], ['agy-gemini', 'AGY Gemini']];
const IDLE_REFRESH_MS = 15 * 60_000;
const CODEX_TIMEOUT_MS = 20_000;
const CLAUDE_TIMEOUT_MS = 45_000;
const AGY_TIMEOUT_MS = 45_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const AGY_GROUPS = { 'Gemini Models': 'agy-gemini' };
const AGY_WINDOWS = { 'Five Hour Limit Remaining': 'fiveHour', 'Weekly Limit Remaining': 'sevenDay' };

const execFileAsync = promisify(execFile);
const percent = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : null);
const epochIso = (s) => (typeof s === 'number' && s > 0 ? new Date(s * 1000).toISOString() : null);

// The `rateLimits` of Codex app-server's `account/rateLimits/read`; a plan may have only one window.
export function codexRate(limits) {
  const rate = { fiveHour: null, sevenDay: null };
  for (const w of [limits?.primary, limits?.secondary]) {
    if (!(w?.windowDurationMins > 0)) continue;
    rate[w.windowDurationMins >= 7 * 24 * 60 ? 'sevenDay' : 'fiveHour'] = { percent: percent(w.usedPercent), resetsAt: epochIso(w.resetsAt) };
  }
  return rate;
}

// "Oct 30 at 2:30pm (Asia/Bangkok)", or just "2:30pm (Asia/Bangkok)" for a reset later today.
function claudeResetIso(text, now) {
  const m = /^(?:([A-Z][a-z]{2}) (\d{1,2}) at )?(\d{1,2})(?::(\d{2}))?(am|pm) \(([^)]+)\)$/.exec(text?.trim() ?? '');
  if (!m) return null;
  const [, mon, day, h12, min = '0', ampm, zone] = m;
  try {
    const wall = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: 'numeric', day: 'numeric', hourCycle: 'h23', hour: 'numeric', minute: 'numeric' });
    const part = (t, at) => Number(wall.formatToParts(at).find((p) => p.type === t).value);
    // The wall-clock time as if it were UTC, minus the zone's offset at that moment, is the real instant.
    const at = (year, month, date) => {
      const guess = Date.UTC(year, month, date, (Number(h12) % 12) + (ampm === 'pm' ? 12 : 0), Number(min));
      const seen = Date.UTC(part('year', guess), part('month', guess) - 1, part('day', guess), part('hour', guess), part('minute', guess));
      return guess - (seen - guess);
    };
    const today = [part('year', now), part('month', now) - 1, part('day', now)];
    let t = mon ? at(today[0], MONTHS.indexOf(mon), Number(day)) : at(...today);
    if (t < now) t = mon ? at(today[0] + 1, MONTHS.indexOf(mon), Number(day)) : at(today[0], today[1], today[2] + 1);
    return new Date(t).toISOString();
  } catch {
    return null;
  }
}

// `claude -p /usage` prints "Current session: 1% used · resets ..." and "Current week (all models): 87% used · resets ...".
export function parseClaudeUsage(stdout, now = Date.now()) {
  const window = (label) => {
    const m = new RegExp(`^${label}:\\s*(\\d+(?:\\.\\d+)?)% used(?: · [^·]*?)*?(?: · resets (.+))?$`, 'm').exec(stdout);
    return m ? { percent: percent(Number(m[1])), resetsAt: claudeResetIso(m[2], now) } : null;
  };
  return { fiveHour: window('Current session'), sevenDay: window('Current week \\(all models\\)') };
}

// `agy -p /usage` prints "<group>\t<window> Limit Remaining\t<pct>%\t<reset>".
export function parseAgyUsage(stdout) {
  const cards = {};
  for (const line of stdout.split('\n')) {
    const [group, window, remaining, reset, ...rest] = line.trim().split('\t');
    const id = AGY_GROUPS[group];
    const slot = AGY_WINDOWS[window];
    const pct = /^(\d+(?:\.\d+)?)%$/.exec(remaining ?? '');
    if (!id || !slot || !pct || rest.length) continue;
    cards[id] ??= { fiveHour: null, sevenDay: null };
    cards[id][slot] = { percent: 100 - Number(pct[1]), resetsAt: Number.isNaN(Date.parse(reset)) ? null : new Date(reset).toISOString() };
  }
  return cards;
}

// Asks `codex app-server` (JSON lines over stdio) for `account/rateLimits/read`, then stops it.
function readCodex() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.CODEX_BIN || join(homedir(), '.local', 'bin', 'codex'), ['app-server'], { cwd: tmpdir(), stdio: ['pipe', 'pipe', 'ignore'] });
    const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
    const done = (fn, v) => {
      clearTimeout(timer);
      child.kill();
      fn(v);
    };
    const timer = setTimeout(() => done(reject, new Error('codex app-server timed out')), CODEX_TIMEOUT_MS);
    child.on('error', (e) => done(reject, e));
    child.stdin.on('error', () => {});
    createInterface({ input: child.stdout }).on('line', (line) => {
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (m.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/rateLimits/read' });
      } else if (m.id === 2) {
        if (m.error) done(reject, new Error(m.error.message));
        else done(resolve, { codex: codexRate(m.result?.rateLimits) });
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agents-control', title: 'agents-control', version: '1' } } });
  });
}

// Runs a CLI's one-shot `/usage` and returns its stdout.
async function runUsage(envVar, name, args, timeout, env = process.env) {
  const pending = execFileAsync(process.env[envVar] || join(homedir(), '.local', 'bin', name), args, { cwd: tmpdir(), timeout, env });
  pending.child.stdin?.end();
  return (await pending).stdout;
}

// Each `claude -p /usage` is a full CLI session: hooks are off and nothing is saved, or every checkup would start the owner's
// plugin hooks and leave one more transcript for them to scan.
const CLAUDE_USAGE_ARGS = ['-p', '/usage', '--settings', '{"disableAllHooks":true}', '--no-session-persistence'];

// With ANTHROPIC_API_KEY set (e.g. a server started from a Claude session), `claude -p /usage` bills the API key
// and prints no subscription windows, so the key is dropped for this one call.
const readClaude = async () => {
  const { ANTHROPIC_API_KEY, ...env } = process.env;
  return { claude: parseClaudeUsage(await runUsage('CLAUDE_BIN', 'claude', CLAUDE_USAGE_ARGS, CLAUDE_TIMEOUT_MS, env)) };
};
const readAgy = async () => parseAgyUsage(await runUsage('AGY_BIN', 'agy', ['-p', '/usage'], AGY_TIMEOUT_MS));

// refresh() never runs two checkups at once: a call during one makes it run once more.
// After each checkup the next one is scheduled IDLE_REFRESH_MS later unless a call comes first.
// A model `enabled(id)` rejects is neither checked nor reported; one `apiKey(id)` accepts is not
// checked either, and is reported with `authMode: 'api-key'` and null windows (the stored snapshot stays untouched).
export function createUsage(readers = { codex: readCodex, claude: readClaude, 'agy-gemini': readAgy }, enabled = () => true, apiKey = () => false) {
  let snapshot = { checkedAt: null, cards: CARDS.map(([id, label]) => ({ id, label, fiveHour: null, sevenDay: null, readAt: null })) };
  let running = null;
  let again = false;
  let timer;

  async function collect() {
    // A reader that fails, or a window it reports without a figure, keeps the last good reading.
    const fresh = Object.assign({}, ...await Promise.all(Object.entries(readers).filter(([id]) => enabled(id) && !apiKey(id)).map(([, read]) => read().catch(() => null))));
    const keep = (next, last) => (next?.percent == null ? last : next);
    const now = new Date().toISOString();
    // readAt: when a window of this card last came back with a figure (checkedAt moves even when every reader failed),
    // so a claim can tell a fresh reading from one kept after failures.
    snapshot = {
      checkedAt: now,
      cards: snapshot.cards.map((c) => ({
        ...c, fiveHour: keep(fresh[c.id]?.fiveHour, c.fiveHour), sevenDay: keep(fresh[c.id]?.sevenDay, c.sevenDay),
        readAt: fresh[c.id]?.fiveHour?.percent != null || fresh[c.id]?.sevenDay?.percent != null ? now : c.readAt ?? null,
      })),
    };
  }

  function refresh() {
    if (running) {
      again = true;
      return running;
    }
    clearTimeout(timer);
    running = (async () => {
      do {
        again = false;
        await collect();
      } while (again);
      running = null;
      timer = setTimeout(refresh, IDLE_REFRESH_MS).unref();
    })();
    return running;
  }

  return {
    get: () => ({
      ...snapshot,
      cards: snapshot.cards.filter((c) => enabled(c.id)).map((c) => (apiKey(c.id)
        ? { ...c, fiveHour: null, sevenDay: null, authMode: 'api-key' }
        : { ...c, authMode: 'subscription' })),
    }),
    refresh,
    pending: () => running, // the check-up in flight, or null: a caller that needs fresh figures waits for it instead of queueing another
  };
}
