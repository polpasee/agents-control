import { AsyncLocalStorage } from 'node:async_hooks';

const source = new AsyncLocalStorage();
export const fromSource = (actor, fn) => source.run(actor, fn);

const settings = new Set(['limits', 'repositories', 'models', 'authModes', 'queueLimit', 'scheduler', 'claim', 'mainRed']);
const skipFields = new Set(['updatedAt', 'leaseUntil', 'claimedAt', 'statusHistory', 'usedTokens']);
function event(table, key, before, after) {
  const actor = source.getStore() ?? 'system';
  if (table === 'settings') {
    if (!settings.has(key) || before === after || (!before && ['{}', 'null'].includes(after))) return null;
    const old = JSON.parse(before ?? 'null');
    const next = JSON.parse(after);
    const changes = {};
    const compare = (name, a, b) => {
      const safe = v => v == null || typeof v === 'number' || typeof v === 'boolean';
      if (a !== b && safe(a) && safe(b)) changes[name] = [a ?? null, b ?? null];
    };
    if (key === 'queueLimit') compare(key, old, next);
    if (key === 'claim' || key === 'limits') {
      for (const field of ['maxParallel', 'maxLoad', 'claimNew', 'claimBudget', 'passScore', 'maxRounds', 'maxAttempts',
        'minFreeDiskGb', 'quotaStopPercent', 'queueHold', 'coding', 'verify', 'pr']) compare(field, old?.[field], next?.[field]);
    }
    if (key === 'scheduler') {
      for (const job of ['drain', 'checkup']) for (const field of ['enabled', 'intervalSec', 'keepAwake']) {
        compare(job + '.' + field, old?.[job]?.[field], next?.[job]?.[field]);
      }
    }
    return { action: 'settings', actor, fields: [key], changes };
  }
  const old = before && JSON.parse(before);
  const next = JSON.parse(after);
  const state = { from: old?.status ?? null, to: next.status };
  if (table === 'runs') {
    if (state.from === state.to) return null;
    return { action: 'run', actor, taskId: next.taskId, runId: key, kind: next.kind, ...state, reason: ['quota', 'stall', 'manual', 'owner'].includes(next.stopReason) ? next.stopReason : undefined };
  }
  const fields = old ? Object.keys({ ...old, ...next }).filter(k => !skipFields.has(k) && JSON.stringify(old[k]) !== JSON.stringify(next[k])) : [];
  if (old && !fields.length) return null;
  const action = !old ? 'created' : next.deletedAt ? 'deleted' : old.deletedAt ? 'restored'
    : old.status !== next.status ? 'moved' : 'edited';
  return { actor, taskId: key, action, fields, ...state };
}

// Connection-local triggers keep each event in the same SQLite statement as its write.
// Settings history includes only section names and allowlisted numbers or switches.
export function operations(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY, at TEXT NOT NULL, detail TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS health_hours (hour INTEGER PRIMARY KEY, requests INTEGER, errors INTEGER, peakMb INTEGER, lagMs INTEGER);`);
  db.function('audit_event', (table, key, before, after) => {
    const detail = event(table, key, before, after);
    return detail && JSON.stringify(detail);
  });
  // Keep change cursors transactional. Monitoring samples must not invalidate the board.
  db.exec(`CREATE TEMP TABLE board_version(n INTEGER);
    INSERT INTO board_version VALUES(0);
    CREATE TEMP TABLE task_versions(id TEXT PRIMARY KEY, n INTEGER);`);
  for (const table of ['tasks', 'runs', 'settings']) {
    const [key, value] = table === 'settings' ? ['key', 'value'] : ['id', 'data'];
    for (const op of ['INSERT', 'UPDATE']) {
      const old = op === 'INSERT' ? 'NULL' : 'OLD.' + value;
      db.exec(`CREATE TEMP TRIGGER log_${table}_${op} AFTER ${op} ON ${table} BEGIN
        UPDATE board_version SET n=n+1;
        ${table === 'tasks' ? 'INSERT INTO task_versions VALUES(NEW.id,(SELECT n FROM board_version)) ON CONFLICT(id) DO UPDATE SET n=excluded.n;' : ''}
        INSERT INTO audit(at, detail) SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now'), detail
          FROM (SELECT audit_event('${table}',NEW.${key},${old},NEW.${value}) AS detail LIMIT 1)
          WHERE detail IS NOT NULL;
      END;`);
    }
  }
  db.exec(`CREATE TEMP TRIGGER trim_history AFTER INSERT ON audit WHEN NEW.seq % 100 = 0 BEGIN
    DELETE FROM audit WHERE seq <= NEW.seq - 5000;
  END;`);
  const changed = db.prepare('SELECT id FROM task_versions WHERE n > ?');
  const history = db.prepare(`SELECT * FROM audit WHERE seq < ?
    AND (? = '' OR instr(json_extract(detail, '$.taskId'), ?) = 1)
    AND (? = '' OR json_extract(detail, '$.action') = ?) ORDER BY seq DESC LIMIT 50`);
  const put = db.prepare(`INSERT INTO health_hours VALUES(?,?,?,?,?) ON CONFLICT(hour) DO UPDATE SET
    requests=requests+excluded.requests, errors=errors+excluded.errors,
    peakMb=max(peakMb,excluded.peakMb), lagMs=max(lagMs,excluded.lagMs)`);
  const trim = db.prepare('DELETE FROM health_hours WHERE hour <= ?');
  const hours = db.prepare('SELECT * FROM health_hours ORDER BY hour DESC LIMIT 720');
  return {
    changedSince: n => new Set(changed.all(n).map(r => r.id)),
    history: (before, task = '', action = '') => history.all(before, task, task, action, action).map(({ seq, at, detail }) => ({ seq, at, ...JSON.parse(detail) })),
    saveHealth(hour, requests, errors, peakMb, lagMs) {
      put.run(hour, requests, errors, peakMb, lagMs);
      trim.run(hour - 720);
    },
    hours: () => hours.all(),
  };
}

export function healthAlerts({ hours, errors, sampleFailed, elapsed }, jobs = {}) {
  const alerts = [];
  if (sampleFailed || elapsed > 125000) alerts.push('Monitoring sample overdue or unavailable');
  if (errors > 0) alerts.push('Server errors in the last minute');
  const [a, b, c] = hours;
  if (c && a.hour === c.hour + 2 && a.peakMb > b.peakMb && b.peakMb > c.peakMb && a.peakMb >= c.peakMb * 1.25) {
    alerts.push('Memory peak up at least 25% across three hours');
  }
  for (const [job, state] of Object.entries(jobs)) {
    if (state.lastError || (state.enabled && Date.parse(state.nextRunAt) < Date.now() - 60000)) alerts.push(job + ' failed or overdue');
  }
  return alerts;
}

export function monitor(store) {
  const started = performance.now();
  const rss = () => Math.ceil(process.memoryUsage.rss() / 1048576);
  let requests = 0, errors = 0, lastRequests = 0, lastErrors = 0, last = started;
  let lastError = -Infinity, lastSample = started;
  let lagMs = 0, peakMb = rss(), sampleFailed = false;
  const timer = setInterval(() => {
    const now = performance.now();
    lagMs = Math.max(0, Math.round(now - last - 60000));
    last = now;
    peakMb = Math.max(peakMb, rss());
    try {
      store.saveHealth(Math.floor(Date.now() / 3600000), requests - lastRequests, errors - lastErrors, peakMb, lagMs);
      lastSample = now;
      lastRequests = requests;
      lastErrors = errors;
      peakMb = 0;
      sampleFailed = false;
    } catch { sampleFailed = true; } // Keep counters for the next sample if SQLite was busy.
  }, 60000).unref();
  return {
    track(res) {
      res.once('finish', () => {
        requests++;
        if (res.statusCode >= 500) { errors++; lastError = performance.now(); }
        peakMb = Math.max(peakMb, rss());
      });
    },
    read(jobs, summary = false) {
      const now = performance.now();
      const hours = store.hours();
      const alerts = healthAlerts({ hours, errors: now - lastError < 60000, sampleFailed, elapsed: now - lastSample }, jobs);
      return { uptimeSec: Math.floor((now - started) / 1000), rssMb: rss(), requests, errors, lagMs, sampleFailed, alerts,
        hours: summary ? undefined : hours };
    },
    close: () => clearInterval(timer),
  };
}
