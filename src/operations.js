import { AsyncLocalStorage } from 'node:async_hooks';

const source = new AsyncLocalStorage();
export const fromSource = (actor, fn) => source.run(actor, fn);

const settings = new Set(['limits', 'repositories', 'models', 'authModes', 'queueLimit', 'scheduler', 'claim', 'mainRed']);
const skipFields = new Set(['updatedAt', 'leaseUntil', 'claimedAt', 'statusHistory', 'usedTokens']);
function event(table, key, before, after) {
  const actor = source.getStore() ?? 'system';
  if (table === 'settings') {
    if (!settings.has(key) || before === after || (!before && ['{}', 'null'].includes(after))) return null;
    return { action: 'settings', actor, fields: [key] };
  }
  const old = before && JSON.parse(before);
  const next = JSON.parse(after);
  const state = { from: old?.status ?? null, to: next.status };
  if (table === 'runs') {
    if (state.from === state.to) return null;
    return { action: 'run', actor, taskId: next.taskId, runId: key, kind: next.kind, ...state };
  }
  const fields = old ? Object.keys({ ...old, ...next }).filter(k => !skipFields.has(k) && JSON.stringify(old[k]) !== JSON.stringify(next[k])) : [];
  if (old && !fields.length) return null;
  const action = !old ? 'created' : next.deletedAt ? 'deleted' : old.deletedAt ? 'restored'
    : old.status !== next.status ? 'moved' : 'edited';
  return { actor, taskId: key, action, fields, ...state };
}

// Connection-local triggers keep each event in the same SQLite statement as its write.
// Only field names and workflow states are persisted, never request bodies or setting values.
export function operations(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY, at TEXT NOT NULL, detail TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS health_hours (hour INTEGER PRIMARY KEY, requests INTEGER, errors INTEGER, peakMb INTEGER, lagMs INTEGER);`);
  db.function('audit_event', (table, key, before, after) => {
    const detail = event(table, key, before, after);
    return detail && JSON.stringify(detail);
  });
  for (const table of ['tasks', 'runs', 'settings']) {
    const [key, value] = table === 'settings' ? ['key', 'value'] : ['id', 'data'];
    for (const op of ['INSERT', 'UPDATE']) {
      const old = op === 'INSERT' ? 'NULL' : 'OLD.' + value;
      db.exec(`CREATE TEMP TRIGGER log_${table}_${op} AFTER ${op} ON ${table} BEGIN
        INSERT INTO audit(at, detail) SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now'), detail
          FROM (SELECT audit_event('${table}',NEW.${key},${old},NEW.${value}) AS detail LIMIT 1)
          WHERE detail IS NOT NULL;
      END;`);
    }
  }
  db.exec(`CREATE TEMP TRIGGER trim_history AFTER INSERT ON audit WHEN NEW.seq % 100 = 0 BEGIN
    DELETE FROM audit WHERE seq <= NEW.seq - 5000;
  END;`);
  const history = db.prepare('SELECT * FROM audit WHERE seq < ? ORDER BY seq DESC LIMIT 50');
  const put = db.prepare(`INSERT INTO health_hours VALUES(?,?,?,?,?) ON CONFLICT(hour) DO UPDATE SET
    requests=requests+excluded.requests, errors=errors+excluded.errors,
    peakMb=max(peakMb,excluded.peakMb), lagMs=max(lagMs,excluded.lagMs)`);
  const trim = db.prepare('DELETE FROM health_hours WHERE hour <= ?');
  const hours = db.prepare('SELECT * FROM health_hours ORDER BY hour DESC LIMIT 720');
  return {
    history: before => history.all(before).map(({ seq, at, detail }) => ({ seq, at, ...JSON.parse(detail) })),
    saveHealth(hour, requests, errors, peakMb, lagMs) {
      put.run(hour, requests, errors, peakMb, lagMs);
      trim.run(hour - 720);
    },
    hours: () => hours.all(),
  };
}

export function monitor(store) {
  const started = performance.now();
  const rss = () => Math.ceil(process.memoryUsage.rss() / 1048576);
  let requests = 0, errors = 0, lastRequests = 0, lastErrors = 0, last = started;
  let lagMs = 0, peakMb = rss(), sampleFailed = false;
  const timer = setInterval(() => {
    const now = performance.now();
    lagMs = Math.max(0, Math.round(now - last - 60000));
    last = now;
    peakMb = Math.max(peakMb, rss());
    try {
      store.saveHealth(Math.floor(Date.now() / 3600000), requests - lastRequests, errors - lastErrors, peakMb, lagMs);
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
        if (res.statusCode >= 500) errors++;
        peakMb = Math.max(peakMb, rss());
      });
    },
    read: () => ({ uptimeSec: Math.floor((performance.now() - started) / 1000), rssMb: rss(), requests, errors, lagMs, sampleFailed, hours: store.hours() }),
    close: () => clearInterval(timer),
  };
}
