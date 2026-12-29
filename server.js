import { fromSource, monitor } from './src/operations.js';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { readFile, stat, open } from 'node:fs/promises';
import { join, normalize, extname } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { settingsBaseline } from './public/edits.js';
import { openStore, ValidationError, LimitError, STATUSES, PRIORITIES, EFFORTS, COUNT_FIELDS, FLAG_FIELDS } from './src/store.js';
import { summarize, performance, PERFORMANCE_RANGES, SUGGESTED_MODELS, STEP_NAMES } from './src/metrics.js';
import { createNormalizer } from './src/agentlog.js';
import { createUsage } from './src/usage.js';
import { createPrs } from './src/prs.js';
import { createRunner } from './src/runner.js';
import { cleanDisk } from './src/diskclean.js';
import { createScheduler } from './src/scheduler.js';
import { keepAwake } from './src/awake.js';
import { readConditions, updateConditions } from './src/conditions.js';
import { openapi } from './src/openapi.js';
import { createAuth } from './src/auth.js';
import { createToolTracker } from './src/tools.js';

const PUBLIC_DIR = join(import.meta.dirname, 'public');
const MAX_BODY = 1_000_000;
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const META = {
  statuses: STATUSES,
  priorities: PRIORITIES,
  efforts: EFFORTS,
  models: SUGGESTED_MODELS,
  stepNames: STEP_NAMES,
};

// A task stored before a count field, a flag field, queuedAt, prFiles or needsInput existed has no such key.
const NULL_DEFAULTS = Object.fromEntries([...COUNT_FIELDS, ...FLAG_FIELDS, 'queuedAt', 'prFiles', 'needsInput'].map((f) => [f, null]));
const withMetrics = (task) => ({ ...NULL_DEFAULTS, ...task, metrics: summarize(task) });

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function deleteTask(store, id, expected, stoppedRunId) {
  return store.transaction(() => {
    checkExpected(store.get(id), expected);
    if (store.listActiveRuns().some(r => r.taskId === id)) throw new HttpError(409, 'Stop the active agent before deleting this task.');
    if (stoppedRunId) {
      const latest = store.listRuns(id)[0];
      if (latest?.id !== stoppedRunId || latest.status !== 'stopped') throw new HttpError(409, 'Run changed. Task kept.');
    }
    return store.delete(id);
  });
}

function checkExpected(task, expected) {
  if (expected === undefined || !task) return;
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) throw new ValidationError('expected must be an object');
  for (const [field, value] of Object.entries(expected)) {
    if ((task[field] ?? '') !== value) {
      throw new HttpError(409, 'This task changed elsewhere. Copy your edits and reopen the card to review the latest version.');
    }
  }
}

// Requiring a JSON content type means a cross-origin page cannot write without a CORS
// preflight, which this server never approves.
async function readJson(req) {
  if (!req.headers['content-type']?.startsWith('application/json')) {
    throw new HttpError(415, 'content-type must be application/json');
  }
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > MAX_BODY) throw new HttpError(413, 'body too large');
  }
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw new ValidationError('body must be valid JSON');
  }
}

async function serveStatic(res, pathname) {
  const file = normalize(join(PUBLIC_DIR, pathname === '/' ? 'index.html' : pathname));
  if (!file.startsWith(PUBLIC_DIR)) return send(res, 404, { error: 'not found' });
  try {
    const content = await readFile(file);
    // no-cache: a browser left open across an update picks up the new page on the next load.
    res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(content);
  } catch {
    send(res, 404, { error: 'not found' });
  }
}

// Only loopback Host names are served, so a DNS-rebinding page (evil.example -> 127.0.0.1)
// cannot reach the API as a same-origin caller. HOST adds the name the server is bound to.
// Private-network IPv4 literals are also served (HOST=0.0.0.0 for phones on the LAN): rebinding
// needs a DNS name, so an IP-literal Host cannot come from a rebinding page.
const ALLOWED_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', process.env.HOST].filter(Boolean));
const PRIVATE_IPV4 = /^(10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}$/;

// An agent's log as Server-Sent Events: what the file holds from byte `from`, then each new chunk as it is written.
// Every event carries its end offset as id (a reconnect resumes there); `end` is sent once the run is over and read out.
function streamLog(req, res, store, runId, from) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  let offset = Number.isInteger(from) && from > 0 ? from : 0;
  let pending = '';
  const normalize = createNormalizer(); // Codex and agy logs are sent as Claude-shaped events
  const send = (id, line) => {
    const events = normalize(line);
    if (events === null) res.write(`id: ${id}\ndata: ${line}\n\n`);
    else for (const ev of events) res.write(`id: ${id}\ndata: ${JSON.stringify(ev)}\n\n`);
  };
  const pump = async () => {
    const run = store.getRun(runId);
    let size = 0;
    try { size = (await stat(run.logPath)).size; } catch { /* not written yet */ }
    if (size > offset) {
      const fh = await open(run.logPath, 'r');
      try {
        const { buffer, bytesRead } = await fh.read(Buffer.alloc(size - offset), 0, size - offset, offset);
        offset += bytesRead;
        pending += buffer.subarray(0, bytesRead).toString('utf8');
      } finally {
        await fh.close();
      }
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) if (line) send(offset - Buffer.byteLength(pending), line);
    }
    if (!['running', 'paused'].includes(run.status) && size <= offset) {
      if (pending) send(offset, pending);
      res.write(`event: end\ndata: ${JSON.stringify({ status: run.status, error: run.error ?? null })}\n\n`);
      return stopPump();
    }
  };
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await pump(); } catch { stopPump(); } finally { busy = false; }
  }, 500);
  const stopPump = () => { clearInterval(timer); res.end(); };
  req.on('close', () => clearInterval(timer));
  busy = true;
  pump().catch(stopPump).finally(() => { busy = false; });
}

const LOG_TAIL_BYTES = 64 * 1024;

function streamActiveLogs(res, store) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  res.flushHeaders();
  const readers = new Map();
  let busy = false;
  const pump = async () => {
    if (busy || res.writableNeedDrain) return;
    busy = true;
    try {
      const runs = store.listActiveRuns();
      const active = new Set(runs.map((run) => run.id));
      for (const id of readers.keys()) if (!active.has(id)) readers.delete(id);
      for (const run of runs) {
        if (res.destroyed || res.writableNeedDrain) break;
        const file = await open(run.logPath, 'r').catch((error) => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (!file) continue;
        let reader = readers.get(run.id);
        let lines;
        try {
          const { size } = await file.stat();
          if (!reader) {
            const offset = Math.max(0, size - LOG_TAIL_BYTES);
            // Read the preceding byte so a tail starting exactly at a line boundary keeps that line.
            reader = { offset: Math.max(0, offset - 1), skipFirst: offset > 0, pending: '', decoder: new StringDecoder('utf8'), normalize: createNormalizer() };
            readers.set(run.id, reader);
          }
          const length = Math.min(size - reader.offset, LOG_TAIL_BYTES + 1);
          if (length <= 0) continue;
          const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, reader.offset);
          reader.offset += bytesRead;
          lines = (reader.pending + reader.decoder.write(buffer.subarray(0, bytesRead))).split('\n');
          reader.pending = lines.pop();
        } finally {
          await file.close();
        }
        if (res.destroyed) break;
        if (reader.skipFirst && lines.length) {
          lines.shift();
          reader.skipFirst = false;
        }
        const { taskId, kind = 'coder' } = run;
        for (const line of lines) {
          if (!line) continue;
          for (const raw of reader.normalize(line)?.map((event) => JSON.stringify(event)) ?? [line]) {
            res.write(`data: ${JSON.stringify({ taskId, kind, raw })}\n\n`);
          }
        }
      }
    } catch {
      res.end();
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(pump, 500);
  res.on('close', () => clearInterval(timer));
  void pump();
}

export function createServer(store, usage, prs, runner, scheduler, lan) {
  const auth = createAuth(store);
  const tools = createToolTracker();
  const health = monitor(store);
  const previews = new Map();
  let idleVersion;
  const handle = (req, res) => {
    health.track(res);
    const actor = req.socket.encrypted ? 'phone' : req.headers['x-ct-client'] === 'agent' ? 'agent' : 'local';
    return fromSource(actor, () => serve(req, res));
  };
  const serve = async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('x-content-type-options', 'nosniff');
    // Check the Host header itself; an absolute-form request target must not stand in for it.
    const host = URL.parse(`http://${req.headers.host}`);
    if (!host || host.pathname !== '/' || host.username || !(ALLOWED_HOSTS.has(host.hostname) || PRIVATE_IPV4.test(host.hostname))) {
      return send(res, 403, { error: 'host not allowed' });
    }
    if (!req.url.startsWith('/') || req.url.startsWith('//')) return send(res, 400, { error: 'bad request target' });
    const url = URL.parse(req.url, 'http://localhost');
    if (!url) return send(res, 400, { error: 'invalid URL' });
    const { pathname, searchParams } = url;
    const [, api, resource, id, sub, index] = pathname.split('/');
    if (req.headers.origin && req.headers.origin !== `${req.socket.encrypted ? 'https' : 'http'}://${host.host}`) {
      return send(res, 403, { error: 'cross-origin request denied' });
    }
    try {
      if (req.socket.encrypted && pathname === '/pair' && req.method === 'GET') return serveStatic(res, '/pair.html');
      if (req.socket.encrypted && pathname === '/api/auth/pair' && req.method === 'POST') {
        const cookie = auth.pair((await readJson(req))?.code);
        if (!cookie) return send(res, 401, { error: 'invalid or expired link' });
        res.setHeader('set-cookie', cookie);
        return send(res, 204);
      }
      const access = auth.check(req);
      if (!access.level && req.socket.encrypted && pathname === '/' && req.method === 'GET') {
        res.writeHead(302, { location: '/pair?expired' });
        return res.end();
      }
      if (!access.level) return send(res, 401, { error: 'token required: open a link from Settings → Phone access on the server machine' });
      if (access.level === 'read' && req.method !== 'GET') return send(res, 403, { error: 'read-only token' });
      if (access.until) {
        const timer = setTimeout(() => res.destroy(), access.until - Date.now());
        res.once('close', () => clearTimeout(timer));
      }
      if (api !== 'api') return serveStatic(res, pathname);
      if ((resource === 'audit' || resource === 'health') && req.method === 'GET') {
        if (!auth.isLoopback(req)) return send(res, 403, { error: 'Local diagnostics only' });
        if (resource === 'health') return send(res, 200, health.read(scheduler?.status().jobs, searchParams.has('summary')));
        const before = Number(searchParams.get('before') ?? Number.MAX_SAFE_INTEGER);
        if (!Number.isSafeInteger(before) || before <= 0) throw new ValidationError('Invalid history cursor');
        return send(res, 200, store.history(before, searchParams.get('task')?.trim(), searchParams.get('action') ?? ''));
      }
      if (resource === 'auth') {
        if (!auth.isLoopback(req)) return send(res, 403, { error: 'only from the server machine' });
        if (id === 'rotate' && req.method === 'POST') {
          await readJson(req);
          auth.rotate();
          server.phone?.closeAllConnections();
          return send(res, 204);
        }
        if (!id && req.method === 'GET') return send(res, 200, auth.links(server.phone?.address()?.port));
        return send(res, 403, { error: 'pairing requires the HTTPS listener' });
      }
      // Active cards need live durations and lease expiry. Only reuse an idle board.
      if (req.method === 'GET' && ['/api/tasks', '/api/runs', '/api/settings'].includes(pathname) && !url.search) {
        const tag = `"${resource}-${store.revision()}"`;
        if (resource !== 'tasks' || tag === idleVersion) {
          res.setHeader('etag', tag);
          if (req.headers['if-none-match'] === tag) return send(res, 304);
        }
        if (resource === 'tasks') {
          const tasks = store.list();
          if (req.headers['x-board-delta'] === '1') {
            const current = `"tasks-${store.revision()}"`;
            res.setHeader('etag', current);
            const prefix = current.slice(0, current.lastIndexOf('-') + 1);
            const prev = req.headers['if-none-match'];
            const cursor = prev?.startsWith(prefix) ? Number(prev.slice(prefix.length, -1)) : NaN;
            if (Number.isSafeInteger(cursor) && cursor >= 0 && cursor <= Number(current.slice(prefix.length, -1))) {
              const ids = store.changedSince(cursor);
              const changed = tasks.filter(t => ids.delete(t.id) || (t.status !== 'todo' && t.status !== 'done'));
              if (!changed.length && !ids.size) return send(res, 304);
              return send(res, 200, { changed: changed.map(withMetrics), removed: [...ids] });
            }
          }
          if (tasks.every(t => t.status === 'todo' || t.status === 'done')) {
            idleVersion = tag;
            res.setHeader('etag', tag);
          }
          return send(res, 200, tasks.map(withMetrics));
        }
      }
      if (resource === 'meta' && req.method === 'GET') return send(res, 200, { ...META, diagnosticsEnabled: auth.isLoopback(req), access: access.level, runnerEnabled: Boolean(runner), phoneEnabled: Boolean(lan) && auth.isLoopback(req) });
      if ((resource === 'performance' || resource === 'prs-per-day') && req.method === 'GET') {
        const range = searchParams.has('range') ? searchParams.get('range') : 'all';
        if (!PERFORMANCE_RANGES.includes(range)) {
          return send(res, 400, { error: `range must be one of ${PERFORMANCE_RANGES.join(', ')}` });
        }
        return send(res, 200, resource === 'performance' ? performance(store.listWithDeleted(), Date.now(), range) : prs.get(range));
      }
      if (resource === 'usage' && req.method === 'GET') return send(res, 200, usage.get());
      if (resource === 'settings') {
        if (req.method === 'GET') return send(res, 200, store.getSettings());
        if (req.method === 'PATCH') {
          const { expected, ...patch } = await readJson(req);
          const { scheduler: jobs, claimConditions, ...changes } = patch;
          if (jobs !== undefined && !scheduler) throw new HttpError(501, 'scheduler is not enabled');
          const applySchedule = store.transaction(() => {
            if (expected !== undefined) {
              const current = { ...store.getSettings(), scheduler: scheduler?.status().jobs, claimConditions: readConditions(store) };
              if (!isDeepStrictEqual(expected, settingsBaseline(current, patch))) {
                throw new HttpError(409, 'Settings changed elsewhere. Copy your edits, then choose Undo changes to load the latest settings.');
              }
            }
            if (Object.keys(changes).length || (jobs === undefined && claimConditions === undefined)) store.updateSettings(changes);
            const apply = jobs === undefined ? null : scheduler.persist(jobs);
            if (claimConditions !== undefined) updateConditions(store, claimConditions);
            return apply;
          });
          applySchedule?.();
          usage.refresh();
          return send(res, 200, store.getSettings());
        }
        return send(res, 405, { error: 'method not allowed' });
      }
      if (resource === 'openapi.json' && req.method === 'GET') return send(res, 200, openapi());
      if (resource === 'runner' && req.method === 'GET') return send(res, 200, runner ? runner.status() : { enabled: false });
      if (resource === 'disk-clean' && !id && req.method === 'POST') {
        if (!runner) return send(res, 501, { error: 'runner is not enabled' });
        if (!auth.isLoopback(req) || !runner.cleanDisk) return send(res, 403, { error: 'local disk cleanup requires CT_ENABLE_DISK_CLEAN=1' });
        await readJson(req);
        return send(res, 200, runner.cleanDisk());
      }
      if (resource === 'runs' && req.method === 'GET') {
        if (!id) return send(res, 200, store.listRuns(searchParams.get('taskId')));
        if (id === 'log' && !sub) return streamActiveLogs(res, store);
        const run = store.getRun(id);
        if (!run) return send(res, 404, { error: 'not found' });
        if (sub === 'log') return streamLog(req, res, store, run.id, Number(searchParams.get('from') ?? 0));
        if (sub === 'tools') return send(res, 200, tools.summary(run.logPath));
        return sub ? send(res, 404, { error: 'not found' }) : send(res, 200, run);
      }
      if (resource === 'claim-conditions') {
        if (req.method === 'GET') return send(res, 200, readConditions(store));
        if (req.method === 'PATCH') return send(res, 200, updateConditions(store, await readJson(req)));
        return send(res, 405, { error: 'method not allowed' });
      }
      if (resource === 'main-red') {
        if (!runner) return send(res, 501, { error: 'runner is not enabled' });
        if (!id && req.method === 'GET') return send(res, 200, runner.mainRed());
        if (!id && req.method === 'POST') return send(res, 200, runner.reportMainRed(await readJson(req)));
        if (id === 'clear' && !sub && req.method === 'POST') {
          const body = await readJson(req);
          return runner.clearMainRed(body?.repository) ? send(res, 200, { cleared: body.repository }) : send(res, 404, { error: 'that repository is not red' });
        }
        return send(res, 405, { error: 'method not allowed' });
      }
      if (resource === 'claim' && id === 'dry-run' && req.method === 'POST') {
        if (!runner) return send(res, 501, { error: 'runner is not enabled' });
        await readJson(req);
        await runner.refreshIfStale(); // an unread or stale quota blocks a claim: read it first
        const preview = runner.previewDrain();
        const token = randomUUID();
        for (const [id, value] of previews) if (value.expires <= Date.now()) previews.delete(id);
        if (previews.size >= 64) previews.delete(previews.keys().next().value);
        previews.set(token, { expires: Date.now() + 60000, revision: store.revision(), plan: preview.plan });
        return send(res, 200, { ...preview, token });
      }
      if (resource === 'scheduler') {
        if (!scheduler) return send(res, 501, { error: 'scheduler is not enabled' });
        if (!id && req.method === 'GET') return send(res, 200, scheduler.status());
        if (!id && req.method === 'PATCH') return send(res, 200, scheduler.update(await readJson(req)));
        if (id && ['start', 'stop', 'run'].includes(sub) && req.method === 'POST') {
          if (!scheduler.known(id)) return send(res, 404, { error: `unknown job: ${id}` });
          const request = await readJson(req);
          if (id === 'drain' && sub === 'run') {
            const preview = previews.get(request?.token);
            previews.delete(request?.token);
            if (!preview || !preview.plan.length || preview.expires <= Date.now() ||
                preview.revision !== store.revision() || !isDeepStrictEqual(preview.plan, runner.previewDrain().plan)) {
              throw new HttpError(409, 'Drain preview expired or changed. Preview again before running.');
            }
            return send(res, 200, scheduler.runNow(id, () => runner.drain(Date.now(), preview.plan)));
          }
          return send(res, 200, sub === 'start' ? scheduler.start(id) : sub === 'stop' ? scheduler.stop(id) : scheduler.runNow(id));
        }
        return send(res, 405, { error: 'method not allowed' });
      }
      if (resource === 'tasks' && sub === 'reconcile' && req.method === 'POST') {
        if (!runner) return send(res, 501, { error: 'runner is not enabled' });
        if (!auth.isLoopback(req)) return send(res, 403, { error: 'Local confirmation only.' });
        await readJson(req);
        const task = await runner.reconcile(id).catch(() => null);
        if (!task) return send(res, 409, { error: 'No matching merged commit confirmed. Check the PR and try again.' });
        return send(res, 200, withMetrics(task));
      }
      if (resource === 'tasks' && sub === 'merge' && req.method === 'POST') {
        if (!runner) return send(res, 501, { error: 'runner is not enabled' });
        if (!auth.isLoopback(req)) return send(res, 403, { error: 'Merge requires a local reviewer.' });
        const body = await readJson(req);
        try {
          const merged = await runner.merge(id, body ?? {});
          if (merged) return send(res, 200, withMetrics(merged));
          return send(res, 409, { error: 'No matching active reviewer or merge already in progress.' });
        } catch (err) {
          if (err instanceof ValidationError) throw err;
          return send(res, 409, { error: err.message });
        }
      }
      if (resource === 'tasks' && sub === 'light-gate' && req.method === 'GET') {
        if (!runner) return send(res, 501, { error: 'runner is not enabled' });
        const out = await runner.lightGate(id);
        if (out === null) return send(res, 404, { error: 'not found' });
        return out ? send(res, 200, out) : send(res, 409, { error: 'The card has no PR in review' });
      }
      if (resource === 'tasks' && sub === 'review-target' && req.method === 'GET') {
        if (!runner) return send(res, 501, { error: 'runner is not enabled' });
        const target = runner.reviewTarget(id, { force: searchParams.get('force') === '1' });
        if (target === null) return send(res, 404, { error: 'not found' });
        res.setHeader('Cache-Control', 'no-store');
        return target ? send(res, 200, target) : send(res, 409, { error: 'Cannot verify an open, ready PR. Refresh the card and check GitHub access.' });
      }
      if (resource === 'tasks' && ['run', 'start', 'force-start', 'verify', 'verdict', 'findings', 'rework', 'stop', 'pause', 'resume', 'review', 'cleanup'].includes(sub) && req.method === 'POST') {
        if (!runner) return send(res, 501, { error: 'runner is not enabled' });
        // The JSON content-type gate: a cross-origin page cannot send it without a preflight.
        const body = await readJson(req);
        if (sub === 'force-start') {
          checkExpected(store.get(id), body?.expected);
          const out = runner.forceStart(id, body);
          if (out === null) return send(res, 404, { error: 'not found' });
          if (out.error) return send(res, out.status ?? 409, { error: out.error });
          return send(res, 201, out.run);
        }
        let requested = sub === 'run' && store.get(id);
        if (requested) checkExpected(requested, body?.expected);
        if (requested && requested.status !== 'todo') {
          let blockers = runner.runBlockers(requested);
          const refresh = runner.refreshRunQuota(blockers);
          if (refresh) {
            await refresh;
            requested = store.get(id);
            checkExpected(requested, body?.expected);
            blockers = requested && requested.status !== 'todo' ? runner.runBlockers(requested) : [];
          }
          if (blockers.length) return send(res, 409, { error: blockers.map(b => b.reason).join(', '), blockers });
        }
        const retry = !!requested && requested.status === 'todo';
        if (sub === 'start' || retry) {
          if (body?.overrideHold !== undefined && typeof body.overrideHold !== 'boolean') {
            throw new ValidationError('overrideHold must be true or false');
          }
          await runner.refreshIfStale(store.list().filter((t) => t.id === id), retry);
          checkExpected(store.get(id), body?.expected);
          const out = runner.start(id, { overrideHold: !retry && body?.overrideHold === true, retry });
          if (out === null) return send(res, 404, { error: 'not found' });
          if (out.run) return send(res, 201, out.run);
          const why = [...out.blockers, ...out.skipped.filter((s) => s.id === id)]
            .map((b) => [b.reason, b.family ?? b.repository ?? b.status ?? b.state, b.env, b.value != null ? `${b.value}/${b.limit}` : null, b.message && `(${b.message})`].filter(Boolean).join(' ')).join(', ');
          return send(res, 409, { error: `Drain's claim conditions do not allow this card now: ${why || 'unknown'}`, blockers: out.blockers, skipped: out.skipped });
        }
        if (sub === 'cleanup') {
          const out = runner.cleanup(id);
          if (out === null) return send(res, 404, { error: 'not found' });
          return out === false ? send(res, 409, { error: 'Task is not done, an agent is on it, or its repository has no profile' }) : send(res, 200, out);
        }
        if (sub === 'verdict') {
          const out = runner.verdict(id, body);
          if (out === null) return send(res, 404, { error: 'not found' });
          return out === false ? send(res, 409, { error: 'No Verifier is running on this card, or it already gave its verdict' }) : send(res, 200, out);
        }
        if (sub === 'rework') {
          const out = runner.rework(id, body);
          if (out === null) return send(res, 404, { error: 'not found' });
          return out === false ? send(res, 409, { error: 'No reviewer is running on this card, or it already requested rework' }) : send(res, 200, out);
        }
        if (sub === 'findings') {
          const out = runner.finding(id, body);
          if (out === null) return send(res, 404, { error: 'not found' });
          if (out === false) return send(res, 409, { error: 'No Verifier or reviewer of this card is running under that agentId' });
          if (out.error) return send(res, 409, { error: out.error });
          return send(res, out.duplicate || out.held ? 200 : 201, out);
        }
        if (sub === 'run' || sub === 'verify' || sub === 'review') {
          const run = sub === 'review' ? runner.review(id, body) : runner[sub](id);
          if (run === null) return send(res, 404, { error: 'not found' });
          if (run === false) {
            return send(res, 409, { error: {
              run: 'Task is not todo (or due for rework or a respawn), needs input, or an agent is already on it',
              verify: 'Task is not a verify card of this board with no agent on it',
              review: 'Review target changed or unavailable. Refresh the card and confirm the current PR and commit.',
            }[sub] });
          }
          return send(res, 201, run);
        }
        const deleting = sub === 'stop' && body.deleteAfterStop === true;
        if (deleting && !body.runId) throw new ValidationError('runId is required to stop and delete');
        if (deleting) checkExpected(store.get(id), body.expected);
        const run = sub === 'stop' ? runner.stop(id, { force: body.force === true, runId: body.runId }) : runner[sub](id, body.runId);
        if (run === null) return send(res, 409, { error: 'Task has no running agent' });
        if (sub === 'stop' && run === false) return send(res, 409, { error: 'The active run changed. Review the new run before stopping it.' });
        if (deleting) {
          // Sending a signal is not confirmation of exit. Wait outside the write transaction.
          const until = Date.now() + 10000;
          while (store.getRun(run.id)?.status !== 'stopped') {
            if (Date.now() >= until) throw new HttpError(409, 'Stop not confirmed. Task kept.');
            await delay(100);
          }
          // The stop itself can change status, tokens, timestamps and the lease.
          const { status, updatedAt, ...fields } = body.expected ?? {};
          const deletedAt = deleteTask(store, id, fields, run.id);
          if (!deletedAt) return send(res, 404, { error: 'not found' });
          res.setHeader('X-Deleted-At', deletedAt);
          usage.refresh();
          return send(res, 204);
        }
        if (run === false) return send(res, 409, { error: 'The run or its state changed. Refresh before trying again.' });
        return send(res, 200, run);
      }
      if (resource !== 'tasks') return send(res, 404, { error: 'not found' });
      // Every successful add, edit, move, delete, claim or step report re-runs the Token Checkup in the
      // background. A heartbeat reports nothing new, so it does not.
      if (req.method !== 'GET' && sub !== 'heartbeat') res.on('finish', () => res.statusCode < 400 && usage.refresh());

      let task;
      if (!id) {
        if (req.method === 'GET') return send(res, 200, store.list().map(withMetrics));
        if (req.method === 'POST') {
          const body = await readJson(req);
          const key = req.headers['idempotency-key'];
          const created = key === undefined ? store.create(body) : store.createOnce(body, key);
          if (!created) throw new HttpError(409, 'This request already created a task. Check the board before creating another.');
          return send(res, 201, withMetrics(created));
        }
      } else if (id === 'claim' && !sub) {
        if (req.method === 'POST') {
          task = store.claim(await readJson(req));
          return task ? send(res, 200, withMetrics(task)) : send(res, 204);
        }
      } else if (sub === 'restore' && req.method === 'POST') {
        const { deletedAt } = await readJson(req);
        task = store.transaction(() => store.restore(id, deletedAt));
        if (!task) throw new HttpError(409, 'Undo expired or the task has changed.');
      } else if (!sub) {
        if (req.method === 'GET') task = store.get(id);
        else if (req.method === 'PATCH') {
          const body = await readJson(req);
          task = store.transaction(() => {
            const current = store.get(id);
            checkExpected(current, body.expected);
            const active = store.listActiveRuns().find(r => r.taskId === id);
            if (active && current) {
              const moved = body.status && body.status !== current.status && body.status !== 'done';
              const changedRepo = body.repository !== undefined && body.repository !== current.repository;
              const changedPr = body.pullRequestNumber !== undefined && body.pullRequestNumber !== current.pullRequestNumber;
              if (moved || changedRepo || (changedPr && active.kind === 'reviewer')) {
                throw new HttpError(409, 'Stop the active agent before moving this task or changing its target.');
              }
            }
            if (current && body.status === 'done' && current.status !== 'done') {
              if (body.agentId !== undefined) throw new HttpError(409, 'Use ct merge to check CI and complete a review.');
              if (active) throw new HttpError(409, 'Stop the active agent before moving this task to Completed.');
            }
            return store.update(id, body);
          });
        }
        else if (req.method === 'DELETE') {
          const updatedAt = searchParams.get('updatedAt');
          const deletedAt = deleteTask(store, id, updatedAt === null ? undefined : { updatedAt });
          if (!deletedAt) return send(res, 404, { error: 'not found' });
          res.setHeader('X-Deleted-At', deletedAt);
          return send(res, 204);
        }
      } else if (sub === 'steps') {
        if (!index && req.method === 'POST') {
          task = store.addStep(id, await readJson(req));
          if (task) return send(res, 201, withMetrics(task));
        } else if (index && req.method === 'PATCH') {
          task = store.updateStep(id, Number(index), await readJson(req));
        }
      } else if (sub === 'claim' || sub === 'advance') {
        if (req.method === 'POST') {
          const body = await readJson(req);
          // With a Runner, an advance may be refused or answered without moving the card (see runner.advanceGate).
          const gate = sub === 'advance' ? runner?.advanceGate(id, body) : null;
          if (gate?.error) return send(res, 409, { error: gate.error });
          if (gate) return send(res, 200, withMetrics(store.get(id)));
          task = sub === 'claim' ? store.claimById(id, body) : store.advance(id, body);
          if (task === false) return send(res, 409, { error: sub === 'claim' ? 'Task is not todo or needs input' : 'Task claim is not active or has no next state' });
          // The board's step records: the agent's open step ends here and its next one starts.
          if (task && sub === 'advance') task = (runner?.onAdvance(id), store.get(id));
        }
      } else if (sub === 'heartbeat') {
        if (req.method === 'POST') {
          task = store.heartbeat(id, await readJson(req));
          if (task === false) return send(res, 409, { error: 'Task claim is not active' });
        }
      } else if (sub === 'gates') {
        if (req.method === 'POST') {
          task = store.recordGate(id, await readJson(req));
          if (task === false) return send(res, 409, { error: 'Only the claim holder or a running agent of the card records its gates' });
        }
      } else if (sub === 'needs-input') {
        if (req.method === 'POST') {
          task = store.needsInput(id, await readJson(req));
          if (task === false) return send(res, 409, { error: 'Task claim is not active or not in explore, plan, implement or verify' });
        }
      } else if (sub === 'complete-nopr') {
        if (req.method === 'POST') {
          task = store.completeNoPr(id, await readJson(req));
          if (task === false) return send(res, 409, { error: 'Task claim is not active or not in explore, plan or implement' });
          if (task) task = (runner?.onCompleteNoPr(id), store.get(id));
        }
      }
      if (task === undefined) return send(res, 405, { error: 'method not allowed' });
      return task ? send(res, 200, withMetrics(task)) : send(res, 404, { error: 'not found' });
    } catch (err) {
      if (err instanceof ValidationError) return send(res, 400, { error: err.message });
      if (err instanceof LimitError) return send(res, 409, { error: err.message });
      if (err instanceof HttpError) {
        res.setHeader('connection', 'close');
        return send(res, err.status, { error: err.message });
      }
      console.error(err);
      return send(res, 500, { error: 'internal error' });
    }
  };
  const server = http.createServer(handle);
  server.once('close', health.close);
  if (lan) server.phone = https.createServer(lan, handle);
  return server;
}

// Token Checkup follows Settings → Models: a model switched off is hidden, one on API key is not checked.
export const usageFor = (store, readers) => createUsage(readers, (id) => store.getSettings().models[id], (id) => store.getSettings().authModes[id] === 'api-key');

export function createRuntime(store, env, runsDir, lan) {
  if (env.CT_ENABLE_RUNNER !== '1') {
    return createServer(store, createUsage({}, () => false), createPrs(), null, null, lan);
  }
  const usage = usageFor(store);
  usage.refresh();
  const prs = createPrs({ repositories: () => Object.keys(store.getSettings().repositories) });
  prs.refresh();
  const boardUrl = env.CT_URL || `http://127.0.0.1:${env.PORT || 6001}`;
  const runner = createRunner(store, { runsDir, usage, boardUrl, env, diskClean: env.CT_ENABLE_DISK_CLEAN === '1' ? cleanDisk : null });
  const awake = env.CT_ENABLE_KEEP_AWAKE === '1';
  const scheduler = createScheduler(store, { checkup: () => ({ ...runner.tick(), swept: runner.sweep() }), drain: () => runner.drain() }, { onDrain: awake ? keepAwake : undefined });
  if (awake) {
    const syncRun = (cmd, args, done) => { try { execFileSync(cmd, args, { stdio: 'ignore' }); done(null); } catch (err) { done(err); } };
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { keepAwake(false, syncRun); process.exit(0); });
  }
  const server = createServer(store, usage, prs, runner, scheduler, lan);
  server.on('close', () => scheduler.close());
  return server;
}

if (import.meta.main) {
  const port = Number(process.env.PORT || 6001);
  const host = process.env.HOST || '127.0.0.1';
  const remote = !['127.0.0.1', 'localhost', '::1'].includes(host);
  const { CT_TLS_CERT, CT_TLS_KEY, CT_ENABLE_RUNNER, CT_ENABLE_DISK_CLEAN } = process.env;
  if (remote && (!CT_TLS_CERT || !CT_TLS_KEY)) throw new Error('LAN access requires CT_TLS_CERT and CT_TLS_KEY. Unset HOST for local access only.');
  const lan = remote ? { cert: await readFile(CT_TLS_CERT), key: await readFile(CT_TLS_KEY) } : null;
  process.umask(0o077);
  const store = openStore(process.env.DB_PATH || join(import.meta.dirname, 'data', 'board.db'));
  if (CT_ENABLE_RUNNER === '1') {
    console.warn('Runner enabled: agents bypass approvals and can modify files, push and merge PRs.');
    if (CT_ENABLE_DISK_CLEAN === '1') console.warn('Disk cleanup enabled: low disk space may trigger host-wide Docker cleanup.');
  } else console.log('Board only. Set CT_ENABLE_RUNNER=1 to enable unattended agents on a trusted machine.');
  const server = createRuntime(store, process.env, join(import.meta.dirname, 'data', 'runs'), lan);
  server.listen(port, '127.0.0.1', () => {
    console.log(`Kanban board on http://127.0.0.1:${server.address().port}`);
    server.phone?.listen(port + 1, host, () => console.log(`HTTPS phone access on port ${port + 1}`));
  });
}
