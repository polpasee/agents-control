import { operations } from './operations.js';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { onHold } from '../public/board.js';

export const STATUSES = ['todo', 'explore', 'plan', 'implement', 'verify', 'pr', 'done'];
export const PRIORITIES = ['critical', 'high', 'normal', 'low'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const ROLES = ['coding', 'verification', 'pr'];
const TEXT_FIELDS = ['title', 'repository', 'description', 'summary', 'workType', 'result', 'lastError', ...ROLES.map((r) => `${r}Model`)];
const EFFORT_FIELDS = ROLES.map((r) => `${r}Effort`);
// PR facts an agent reports when it opens the PR. reviewerDefects comes later, from the PR Review Agent.
export const COUNT_FIELDS = ['usedTokens', 'pullRequestNumber', 'filesChanged', 'additions', 'deletions', 'testFilesChanged', 'reviewerDefects'];
export const FLAG_FIELDS =['hasMigration', 'hasNewDependency', 'bypassOverlap'];
const TOKEN_FIELDS = ['inputTokens', 'cacheWriteTokens', 'cacheReadTokens', 'outputTokens'];

export class ValidationError extends Error {}
// A card may not enter a state that already holds as many as its limit.
export class LimitError extends Error {}

// The models Token Checkup can report on; each can be switched off in Settings.
const MODELS = ['codex', 'claude', 'agy-gemini'];
const AUTH_MODES = ['subscription', 'api-key'];
// Todo and done are queues, not work in progress, so they take no limit.
export const LIMITED_STATES = STATUSES.filter((s) => s !== 'todo' && s !== 'done');
// Steps 1-3 (In Coding Progress) share one limit, `coding`; verify and pr each have their own. A slot is what a limit caps.
const CODING_STATES = ['explore', 'plan', 'implement'];
const SLOTS = ['coding', 'verify', 'pr'];
const slotOf = (status) => (CODING_STATES.includes(status) ? 'coding' : status);

// A PR's changed paths (prFiles, from `gh pr view`) decide two things in pr's queue.
// Docs-only: every path is under docs/ or wiki/, or ends in .md. Such a PR is promoted before other non-critical ones.
const DOCS_ONLY = /^(docs|wiki)\/|\.md$/;
const docsOnly = (t) => Array.isArray(t.prFiles) && t.prFiles.length > 0 && t.prFiles.every((p) => DOCS_ONLY.test(p));
// Overlap: two PRs that change the same file never review side by side. Every repo's wiki log (wiki/log.md, wiki/<dir>/log.md) is exempt (append-only; the
// reviewer resolves it at rebase); nothing else is. A card with no file list (null: not sent, or gh listed only part) overlaps every PR.
// A card the owner flagged bypassOverlap (a critical main-red fix) enters past any overlap; a card entering after it still overlaps it.
const OVERLAP_EXEMPT = /^wiki\/(.+\/)?log\.md$/;
function overlaps(a, b) {
  if (a.bypassOverlap === true) return false;
  if (!Array.isArray(a.prFiles) || !Array.isArray(b.prFiles)) return true;
  const files = new Set(a.prFiles);
  return b.prFiles.some((p) => files.has(p) && !OVERLAP_EXEMPT.test(p));
}
// Promotion order of a state's queue: critical first, then docs-only (pr only), then the longest queued.
const queueOrder = (a, b) => (b.priority === 'critical') - (a.priority === 'critical')
  || (b.status === 'pr' && docsOnly(b)) - (a.status === 'pr' && docsOnly(a))
  || a.queuedAt.localeCompare(b.queuedAt);

function check(ok, message) {
  if (!ok) throw new ValidationError(message);
}

const GATES = ['quick', 'fast', 'light', 'full', 'build', 'e2e'];
const PROFILE_KEYS = ['path', 'gates', 'ciPath', 'envFile', 'migrate'];
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isCommand = (v) => typeof v === 'string' && v.trim() !== '';
const isAbsolute = (v) => typeof v === 'string' && v.startsWith('/');

// What an automation needs to work on one repository; every key is stored, a missing optional one as null / {}.
function repositoryProfile(name, p) {
  check(isObject(p), `${name} must be an object or null`);
  for (const key of Object.keys(p)) check(PROFILE_KEYS.includes(key), `${name}: unknown key ${key}`);
  check(isAbsolute(p.path), `${name}: path must be an absolute path`);
  const gates = p.gates ?? {};
  check(isObject(gates), `${name}: gates must be an object`);
  for (const [gate, command] of Object.entries(gates)) {
    check(GATES.includes(gate), `${name}: gates can only be ${GATES.join(', ')}`);
    check(isCommand(command), `${name}: ${gate} must be a non-empty command`);
  }
  const ciPath = p.ciPath ?? null;
  check(ciPath === null || isAbsolute(ciPath), `${name}: ciPath must be an absolute path or null`);
  const envFile = p.envFile ?? null;
  check(envFile === null || (typeof envFile === 'string' && envFile !== '' && !envFile.startsWith('/') && !envFile.split('/').includes('..')),
    `${name}: envFile must be a relative file name without .. or null`);
  const migrate = p.migrate ?? null;
  check(migrate === null || isCommand(migrate), `${name}: migrate must be a non-empty command or null`);
  return { path: p.path, gates, ciPath, envFile, migrate };
}

const isScore = (v) => v === null || (typeof v === 'number' && v >= 0 && v <= 10);

function isIso(v) {
  return typeof v === 'string' && !Number.isNaN(Date.parse(v));
}

// Copies only known task fields from `input`, validating each one present.
function pickTaskFields(input) {
  const out = {};
  for (const f of TEXT_FIELDS) {
    if (f in input) {
      check(typeof input[f] === 'string', `${f} must be a string`);
      out[f] = input[f];
    }
  }
  for (const f of EFFORT_FIELDS) {
    if (f in input) {
      check(input[f] === '' || EFFORTS.includes(input[f]), `${f} must be one of ${EFFORTS.join(', ')}`);
      out[f] = input[f];
    }
  }
  for (const f of COUNT_FIELDS) {
    if (f in input) {
      check(input[f] === null || (Number.isInteger(input[f]) && input[f] >= 0), `${f} must be a non-negative integer or null`);
      out[f] = input[f];
    }
  }
  for (const f of FLAG_FIELDS) {
    if (f in input) {
      check(input[f] === null || typeof input[f] === 'boolean', `${f} must be true, false or null`);
      out[f] = input[f];
    }
  }
  if ('reviewScore' in input) {
    check(isScore(input.reviewScore), 'reviewScore must be a number 0-10 or null');
    out.reviewScore = input.reviewScore;
  }
  if ('prFiles' in input) {
    check(input.prFiles === null || (Array.isArray(input.prFiles) && input.prFiles.length <= 3000
      && input.prFiles.every((p) => typeof p === 'string' && p.length <= 1000)), 'prFiles must be a list of at most 3000 paths, or null');
    out.prFiles = input.prFiles;
  }
  if ('workflowSteps' in input) {
    check(Array.isArray(input.workflowSteps) && input.workflowSteps.length <= 50, 'workflowSteps must be a list of at most 50 steps');
    out.workflowSteps = input.workflowSteps.map(newStep);
  }
  if ('priority' in input) {
    check(PRIORITIES.includes(input.priority), `priority must be one of ${PRIORITIES.join(', ')}`);
    out.priority = input.priority;
  }
  if ('status' in input) {
    check(STATUSES.includes(input.status), `status must be one of ${STATUSES.join(', ')}`);
    out.status = input.status;
  }
  return out;
}

function pickStepFields(input, isNew) {
  const out = {};
  if (isNew || 'step' in input) {
    check(Number.isInteger(input.step) && input.step >= 1 && input.step <= 5, 'step must be an integer 1-5');
    out.step = input.step;
  }
  for (const f of ['sub', 'round']) {
    if (f in input && input[f] !== null) {
      check(Number.isInteger(input[f]) && input[f] >= 1, `${f} must be a positive integer`);
      out[f] = input[f];
    }
  }
  for (const f of ['model', 'effort', 'roundModel', 'roundEffort']) {
    if (f in input) {
      check(typeof input[f] === 'string', `${f} must be a string`);
      out[f] = input[f];
    }
  }
  for (const f of TOKEN_FIELDS) {
    if (f in input) {
      check(Number.isInteger(input[f]) && input[f] >= 0, `${f} must be a non-negative integer`);
      out[f] = input[f];
    }
  }
  if ('startedAt' in input) {
    check(isIso(input.startedAt), 'startedAt must be an ISO date');
    out.startedAt = input.startedAt;
  }
  if ('endedAt' in input) {
    check(input.endedAt === null || isIso(input.endedAt), 'endedAt must be an ISO date or null');
    out.endedAt = input.endedAt;
  }
  if ('score' in input) {
    check(isScore(input.score), 'score must be a number 0-10 or null');
    out.score = input.score;
  }
  return out;
}

function newStep(input) {
  return {
    model: '', effort: '', roundModel: '', roundEffort: '', inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0,
    startedAt: new Date().toISOString(), endedAt: null, score: null, round: 1,
    ...pickStepFields(input, true),
  };
}

const DEFAULT_LEASE_SECONDS = 3600;

function pickClaimFields(input) {
  check(isObject(input), 'body must be a JSON object');
  check(typeof input.agentId === 'string' && input.agentId.trim(), 'agentId is required');
  const leaseSeconds = input.leaseSeconds ?? DEFAULT_LEASE_SECONDS;
  check(Number.isInteger(leaseSeconds) && leaseSeconds > 0, 'leaseSeconds must be a positive integer');
  return { agentId: input.agentId, leaseSeconds };
}

export function openStore(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  // Wait up to 5 s for another connection's write lock (a runner process shares board.db) instead of failing at once.
  const db = new DatabaseSync(path, { timeout: 5000 });
  db.exec('CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS task_creates (key TEXT PRIMARY KEY, digest TEXT NOT NULL, task_id TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  const selectSetting = db.prepare('SELECT value FROM settings WHERE key = ?');
  const upsertSetting = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const readSetting = (key, fallback) => JSON.parse(selectSetting.get(key)?.value ?? fallback);
  const writeSetting = (key, value) => upsertSetting.run(key, JSON.stringify(value));
  const selectAll = db.prepare('SELECT data FROM tasks');
  const selectOne = db.prepare('SELECT data FROM tasks WHERE id = ?');
  const upsert = db.prepare('INSERT INTO tasks (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data');

  // A resume marker belongs to a HOLD in todo or to the step it resumes. Normalize older cards on read too.
  const normalizeHeld = (task) => {
    if (task.heldFrom && task.status !== 'todo' && task.status !== task.heldFrom) task.heldFrom = null;
    return task;
  };
  const readTask = (row) => normalizeHeld(JSON.parse(row.data));
  // Deleting a card only hides it: its scored run still counts on the Performance tab.
  const all = () => selectAll.all().map(readTask);
  const get = (id) => {
    const row = selectOne.get(id);
    const task = row && readTask(row);
    return task && !task.deletedAt ? task : null;
  };
  const save = (task) => {
    normalizeHeld(task);
    task.updatedAt = new Date(Math.max(Date.now(), (Date.parse(task.updatedAt) || 0) + 1)).toISOString();
    upsert.run(task.id, JSON.stringify(task));
    return task;
  };

  // null = no limit. Every slot is listed, so a client can show them all. A board saved before Steps 1-3 shared
  // one limit keeps its implement limit as the coding one.
  const getLimits = () => {
    const stored = readSetting('limits', '{}');
    return Object.fromEntries(SLOTS.map((s) => [s, (s === 'coding' ? stored.coding ?? stored.implement : stored[s]) ?? null]));
  };

  // The most cards that may wait in queues across every slot; null = no limit. A settings key of its own, not a slot.
  const getQueueLimit = () => readSetting('queueLimit', 'null');

  // true = the model's Token Checkup is on. Every model is listed, so a client can show them all.
  const getModels = () => ({
    ...Object.fromEntries(MODELS.map((m) => [m, true])),
    ...readSetting('models', '{}'),
  });

  // 'subscription' (default) or 'api-key'; only the mode is stored, never a key.
  const getAuthModes = () => ({
    ...Object.fromEntries(MODELS.map((m) => [m, 'subscription'])),
    ...readSetting('authModes', '{}'),
  });

  // Repository name (owner/repo) -> profile.
  const getRepositories = () => readSetting('repositories', '{}');

  const getSettings = () => ({ limits: getLimits(), models: getModels(), authModes: getAuthModes(), queueLimit: getQueueLimit(), repositories: getRepositories() });

  // A queued card (queuedAt set) waits in its state without holding a slot: only active cards count.
  const activeCount = (slot) => all().filter((t) => slotOf(t.status) === slot && !t.deletedAt && !t.queuedAt).length;
  const hasRoom = (status) => {
    const limit = getLimits()[slotOf(status)];
    return !limit || activeCount(slotOf(status)) < limit;
  };

  // A card may take a free pr slot only when its PR shares no file with a PR already in review (see overlaps).
  const fits = (task, status) => hasRoom(status) && (status !== 'pr'
    || all().every((o) => o.id === task.id || o.status !== 'pr' || o.deletedAt || o.queuedAt || !overlaps(task, o)));

  // The Runner's claim conditions for a step (setEntryGate): a card in flight takes a free slot only when they pass too.
  // Without a Runner there are none. An owner's own move (update, restore) is not gated.
  let entryGate = () => true;
  const mayEnter = (task, status) => fits(task, status) && entryGate(task, status);
  // For a card that asks to enter now: the cards already waiting go first, so it cannot jump a queue the conditions held back.
  const takesSlot = (task, status, now) => { promote(now); return mayEnter(task, status); };

  // Lowering a limit below the current count moves nothing; it only refuses the next card.
  const assertRoom = (status) => {
    if (hasRoom(status)) return;
    const slot = slotOf(status);
    throw new LimitError(`${slot} is full (${activeCount(slot)}/${getLimits()[slot]})`);
  };

  // Only a card entering from todo is refused when the queues are full; advance and moves of a card in flight never are.
  // Lowering the limit below the current count moves nothing.
  const assertQueueRoom = () => {
    const limit = getQueueLimit();
    const queued = all().filter((t) => t.queuedAt && !t.deletedAt).length;
    if (limit && queued >= limit) throw new LimitError(`queue is full (${queued}/${limit})`);
  };

  const queueOf = (tasks, slot) => tasks.filter((t) => slotOf(t.status) === slot && !t.deletedAt && t.queuedAt).sort(queueOrder);

  // Leaving the queue closes its wait on the history entry, so the Queue wait is not counted as the state's own time.
  const unqueue = (task, now) => {
    if (task.queuedAt) task.statusHistory.at(-1).queuedUntil = new Date(now).toISOString();
    task.queuedAt = null;
  };

  // Fills every free slot from its queue in queueOrder. A pr card that overlaps a PR in review, or a card whose claim
  // conditions do not pass, is skipped, not waited for: it keeps its place while the next card that fits goes first.
  const promote = (now = Date.now()) => {
    for (const slot of SLOTS) {
      for (const task of queueOf(all(), slot)) {
        if (!hasRoom(task.status)) break;
        if (!mayEnter(task, task.status)) continue;
        unqueue(task, now);
        save(task);
      }
    }
  };

  // A lease nobody renewed has lapsed: its task goes back to todo for the next claim. Done and todo
  // cards keep whatever claim fields they had, and a card waiting for review (pr) has no lease to keep,
  // so only a card still being coded can be released.
  const releaseExpired = (now) => {
    let released = false;
    for (const task of all()) {
      if (task.deletedAt || !task.leaseUntil || Date.parse(task.leaseUntil) > now) continue;
      if (task.status === 'todo' || task.status === 'done' || task.status === 'pr') continue;
      unqueue(task, now);
      task.status = 'todo';
      task.claimedBy = task.claimedAt = task.leaseUntil = null;
      task.statusHistory.push({ status: 'todo', at: new Date(now).toISOString() });
      save(task);
      released = true;
    }
    if (released) promote(now);
  };

  const instance = randomUUID();

  db.exec("CREATE INDEX IF NOT EXISTS runs_task ON runs(json_extract(data, '$.taskId'))");
  const taskRuns = db.prepare("SELECT data FROM runs WHERE json_extract(data, '$.taskId') = ?");
  const selectRuns = db.prepare('SELECT data FROM runs');
  const upsertRun = db.prepare('INSERT INTO runs (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data');
  // The log streams poll these every 500ms: filter in SQL rather than parse every run.
  const selectActiveRuns = db.prepare("SELECT data FROM runs WHERE json_extract(data, '$.status') IN ('running', 'paused')");
  const selectRun = db.prepare('SELECT data FROM runs WHERE id = ?');
  const readRun = (r) => { const run = JSON.parse(r.data); return run.kind === undefined || run.kind === 'orchestrator' ? { ...run, kind: 'coder' } : run; }; // runs saved before kinds existed, or as 'orchestrator', are Coder runs
  const newestFirst = (runs) => runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const allRuns = () => newestFirst(selectRuns.all().map(readRun));

  // What a forced start (claimById, resumeHeld, forceEnter, then clearHeld) changes on a card; revertForce puts it back.
  const FORCE_FIELDS = ['status', 'queuedAt', 'heldFrom', 'claimedBy', 'claimedAt', 'leaseUntil', 'attemptCount', 'reviewScore', 'reviewerDefects', 'prFiles', 'statusHistory'];

  const book = (task, agentId, leaseSeconds, now, force = false) => {
    if (!force) {
      assertQueueRoom();
      assertRoom('explore');
    }
    task.status = 'explore';
    task.heldFrom = null;
    task.attemptCount = (task.attemptCount ?? 0) + 1;
    task.reviewScore = null;
    task.reviewerDefects = null;
    task.prFiles = null;
    task.claimedBy = agentId;
    task.claimedAt = new Date(now).toISOString();
    task.leaseUntil = new Date(now + leaseSeconds * 1000).toISOString();
    task.statusHistory.push({ status: 'explore', at: task.claimedAt });
    return save(task);
  };

  const ops = operations(db);
  const version = db.prepare('SELECT n AS writes, data_version AS version FROM board_version, pragma_data_version');
  return {
    ...ops,
    revision() {
      const { writes, version: other } = version.get();
      return `${instance}-${other}-${writes}`;
    },
    // Synchronous only. Reserve the writer before reading values used for a conditional edit.
    transaction(write) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = write();
        db.exec('COMMIT');
        return result;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },

    // queuePosition: 1, 2, ... in the order promote() takes a slot's queue; null for an active card.
    list: () => {
      releaseExpired(Date.now());
      const tasks = all().filter((t) => !t.deletedAt);
      const position = new Map(SLOTS.flatMap((s) => queueOf(tasks, s).map((t, i) => [t.id, i + 1])));
      return tasks.map((t) => ({ ...t, queuePosition: position.get(t.id) ?? null }));
    },
    listWithDeleted: all,
    get,

    getSettings,

    // A stored JSON value of a module of its own (scheduler, claim conditions, tokens); null when never saved.
    // The module validates what it stores.
    getConfig: (key) => readSetting(key, 'null'),
    setConfig: (key, value) => writeSetting(key, value),

    // Only the slots, models, authModes and repositories sent change; null clears a limit or removes a repository.
    updateSettings(input) {
      check(input.limits !== undefined || input.models !== undefined || input.authModes !== undefined || input.queueLimit !== undefined || input.repositories !== undefined,
        'send limits, models, authModes, queueLimit or repositories');
      const { limits = {}, models = {}, authModes = {} } = input;
      check(input.queueLimit === undefined || input.queueLimit === null || (Number.isInteger(input.queueLimit) && input.queueLimit >= 1),
        'queueLimit must be an integer of 1 or more, or null');
      check(limits && typeof limits === 'object' && !Array.isArray(limits), 'limits must be an object');
      check(models && typeof models === 'object' && !Array.isArray(models), 'models must be an object');
      check(isObject(authModes), 'authModes must be an object');
      for (const [state, limit] of Object.entries(limits)) {
        check(SLOTS.includes(state), `limits can only be set for ${SLOTS.join(', ')}`);
        check(limit === null || (Number.isInteger(limit) && limit >= 1), `${state} limit must be an integer of 1 or more, or null`);
      }
      for (const [model, on] of Object.entries(models)) {
        check(MODELS.includes(model), `models can only be set for ${MODELS.join(', ')}`);
        check(typeof on === 'boolean', `${model} must be true or false`);
      }
      for (const [model, mode] of Object.entries(authModes)) {
        check(MODELS.includes(model), `authModes can only be set for ${MODELS.join(', ')}`);
        check(AUTH_MODES.includes(mode), `${model} auth mode must be subscription or api-key`);
      }
      const { repositories = {} } = input;
      check(isObject(repositories), 'repositories must be an object');
      const nextRepositories = { ...getRepositories() };
      for (const [name, profile] of Object.entries(repositories)) {
        check(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name), `repository name must look like owner/repo: ${name}`);
        if (profile === null) delete nextRepositories[name];
        else nextRepositories[name] = repositoryProfile(name, profile);
      }
      if (input.limits) writeSetting('limits', { ...getLimits(), ...limits });
      if (input.repositories) writeSetting('repositories', nextRepositories);
      if (input.models) writeSetting('models', { ...getModels(), ...models });
      if (input.authModes) writeSetting('authModes', { ...getAuthModes(), ...authModes });
      if (input.queueLimit !== undefined) writeSetting('queueLimit', input.queueLimit);
      promote();
      return getSettings();
    },

    // Keep the receipt after edits and soft deletion. A retry must never recreate the card.
    createOnce(input, key) {
      check(typeof key === 'string' && key.length > 0 && key.length <= 128, 'Invalid Idempotency-Key');
      const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
      return this.transaction(() => {
        const prior = db.prepare('SELECT digest, task_id FROM task_creates WHERE key = ?').get(key);
        if (prior) return prior.digest === digest ? get(prior.task_id) : null;
        const task = this.create(input);
        db.prepare('INSERT INTO task_creates VALUES (?, ?, ?)').run(key, digest, task.id);
        return task;
      });
    },

    create(input) {
      const fields = pickTaskFields(input);
      check(fields.title?.trim(), 'title is required');
      const now = new Date().toISOString();
      const task = {
        id: randomUUID(),
        title: '', repository: '', description: '', summary: '', workType: '',
        ...Object.fromEntries(ROLES.flatMap((r) => [[`${r}Model`, ''], [`${r}Effort`, '']])),
        ...Object.fromEntries([...COUNT_FIELDS, ...FLAG_FIELDS].map((f) => [f, null])),
        result: '', lastError: '', reviewScore: null, attemptCount: 0,
        priority: 'normal', status: 'todo',
        claimedBy: null, claimedAt: null, leaseUntil: null, queuedAt: null, prFiles: null, needsInput: null,
        workflowSteps: [], ...fields,
        statusHistory: [], createdAt: now, updatedAt: now,
      };
      if (LIMITED_STATES.includes(task.status)) assertQueueRoom();
      assertRoom(task.status);
      task.statusHistory.push({ status: task.status, at: now });
      return save(task);
    },

    update(id, input) {
      const task = get(id);
      if (!task) return null;
      const fields = pickTaskFields(input);
      if ('title' in fields) check(fields.title.trim(), 'title is required');
      const moved = fields.status && fields.status !== task.status;
      if (moved) {
        // Moving between Steps 1-3 stays in the coding slot, so it takes no new room.
        if (task.status === 'todo' && LIMITED_STATES.includes(fields.status)) assertQueueRoom();
        if (slotOf(fields.status) !== slotOf(task.status)) assertRoom(fields.status);
        unqueue(task, Date.now());
        task.heldFrom = null;
        task.statusHistory.push({ status: fields.status, at: new Date().toISOString() });
      }
      Object.assign(task, fields);
      if (task.needsInput && 'description' in fields && !onHold(task)) task.needsInput = null;
      save(task);
      // New prFiles, or a bypassOverlap flag, can end an overlap that holds a pr card in the queue.
      if (moved || 'prFiles' in fields || 'bypassOverlap' in fields) promote();
      return get(id);
    },

    delete(id) {
      const task = get(id);
      if (!task) return false;
      task.deletedAt = new Date(Math.max(Date.now(), Date.parse(task.updatedAt) + 1)).toISOString();
      save(task);
      promote();
      return task.deletedAt;
    },

    restore(id, deletedAt) {
      const task = JSON.parse(selectOne.get(id)?.data ?? 'null');
      if (!task?.deletedAt || task.deletedAt !== deletedAt || Date.now() - Date.parse(deletedAt) > 15000) return null;
      if (task.queuedAt) assertQueueRoom();
      else if (!fits(task, task.status)) throw new LimitError('No free slot to restore this task.');
      delete task.deletedAt;
      save(task);
      promote();
      return get(id);
    },

    addStep(id, input) {
      const task = get(id);
      if (!task) return null;
      task.workflowSteps.push(newStep(input));
      return save(task);
    },

    updateStep(id, index, input) {
      const task = get(id);
      if (!task || !task.workflowSteps[index]) return null;
      Object.assign(task.workflowSteps[index], pickStepFields(input, false));
      return save(task);
    },

    // Picks and books the next todo (priority, then oldest) in one synchronous run: there is no await
    // between the read and the write, so two callers can never get the same task. Returns null when none is left.
    claim(input, now = Date.now()) {
      const { agentId, leaseSeconds } = pickClaimFields(input);
      const { repositories } = input;
      check(repositories === undefined || (Array.isArray(repositories) && repositories.every((r) => typeof r === 'string')),
        'repositories must be a list of strings');
      releaseExpired(now);
      const [task] = all()
        .filter((t) => t.status === 'todo' && !t.deletedAt && !t.needsInput && (!repositories || repositories.includes(t.repository)))
        .sort((a, b) => PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority) || a.createdAt.localeCompare(b.createdAt));
      return task ? book(task, agentId, leaseSeconds, now) : null;
    },

    // A card the owner answered after a HOLD goes back to the state it was held in (heldFrom), claimed by agentId, keeping
    // its attempts, score and PR. When that state is full the card is claimed queued there (queuedAt).
    // The marker stays until the Runner starts its step. null: no such task; false: not a todo card held from a
    // working state, or still on HOLD.
    resumeHeld(id, input, now = Date.now(), { force = false } = {}) {
      const { agentId, leaseSeconds } = pickClaimFields(input);
      releaseExpired(now);
      const task = get(id);
      if (!task) return null;
      const from = task.heldFrom;
      if (task.status !== 'todo' || task.needsInput || !LIMITED_STATES.includes(from)) return false;
      if (!force) assertQueueRoom();
      const queued = force ? false : !takesSlot(task, from, now);
      task.status = from;
      task.queuedAt = queued ? new Date(now).toISOString() : null;
      task.claimedBy = agentId;
      task.claimedAt = new Date(now).toISOString();
      task.leaseUntil = new Date(now + leaseSeconds * 1000).toISOString();
      task.statusHistory.push({ status: from, at: task.claimedAt });
      return save(task);
    },

    // Force-start helper: take a slot in the card's current working state immediately, bypassing slot limits,
    // entry gate and PR overlap without evicting active cards. Never exposed to Drain.
    forceEnter(id, input = null, now = Date.now()) {
      const task = get(id);
      if (!task) return null;
      unqueue(task, now);
      if (input) {
        const { agentId, leaseSeconds } = pickClaimFields(input);
        if (!task.claimedBy) {
          task.claimedBy = agentId;
          task.claimedAt = new Date(now).toISOString();
        }
        task.leaseUntil = new Date(now + leaseSeconds * 1000).toISOString();
      }
      return save(task);
    },

    // A forced start whose agent never started: put the card back where it was (from = the card before the force).
    // Only the fields a force changes are restored, so the tokens and error recorded since then stay.
    revertForce(id, from) {
      const task = get(id);
      if (!task) return null;
      for (const key of FORCE_FIELDS) task[key] = from[key];
      save(task);
      promote();
      return get(id);
    },

    // Consume the resume marker when the Runner records an attempt at the held step.
    clearHeld(id) {
      const task = get(id);
      if (!task?.heldFrom || task.status !== task.heldFrom || task.queuedAt) return;
      task.heldFrom = null;
      return save(task);
    },

    // entryGate(task, status) -> may the card take a free slot of that step now? promoteQueue asks again for every waiting card:
    // the conditions change without a board event.
    setEntryGate: (gate) => { entryGate = gate; },
    promoteQueue: () => promote(),

    // Books one named todo. null: no such task; false: it is not todo or needs input.
    claimById(id, input, now = Date.now(), { force = false } = {}) {
      const { agentId, leaseSeconds } = pickClaimFields(input);
      releaseExpired(now);
      const task = get(id);
      if (!task) return null;
      return task.status === 'todo' && !task.needsInput ? book(task, agentId, leaseSeconds, now, force) : false;
    },

    // The holder of a claim gives the card back to todo (a stopped or failed run). null: no such task;
    // false: the claim is not the caller's or the card is not in a working state.
    release(id, agentId, now = Date.now()) {
      const task = get(id);
      if (!task) return null;
      if (task.claimedBy !== agentId || !['explore', 'plan', 'implement', 'verify'].includes(task.status)) return false;
      unqueue(task, now);
      task.status = 'todo';
      task.heldFrom = null;
      task.claimedBy = task.claimedAt = task.leaseUntil = null;
      task.statusHistory.push({ status: 'todo', at: new Date(now).toISOString() });
      save(task);
      promote(now);
      return task;
    },

    // Runs: one record per agent process the Runner started. Newest first.
    saveRun: (run) => (upsertRun.run(run.id, JSON.stringify(run)), run),
    getRun: (id) => { const r = selectRun.get(id); return r ? readRun(r) : null; },
    listActiveRuns: () => newestFirst(selectActiveRuns.all().map(readRun)),
    listRuns: taskId => taskId ? newestFirst(taskRuns.all(taskId).map(readRun)) : allRuns(),

    // The holder of a claim asks for the next working state and the board moves the card. When that state is full
    // (or its claim conditions do not pass) the card still moves, queued (queuedAt): it holds no slot until promote() gives it the next free one.
    // null: no such task; false: the claim is not the caller's, or the card is already at the last working state.
    advance(id, input, now = Date.now()) {
      const { agentId } = pickClaimFields(input);
      releaseExpired(now);
      const task = get(id);
      if (!task) return null;
      const next = LIMITED_STATES[LIMITED_STATES.indexOf(task.status) + 1];
      if (task.claimedBy !== agentId || !LIMITED_STATES.includes(task.status) || !next) return false;
      // An active card moving on within Steps 1-3 keeps the coding slot it holds.
      const keepsSlot = !task.queuedAt && slotOf(next) === slotOf(task.status);
      const enters = keepsSlot || takesSlot(task, next, now);
      unqueue(task, now);
      task.status = next;
      task.queuedAt = enters ? null : new Date(now).toISOString();
      task.statusHistory.push({ status: next, at: new Date(now).toISOString() });
      save(task);
      promote();
      return get(id);
    },

    // Step 4 or 5 requested rework: sends the card from verify or pr back to implement for another round. Like advance,
    // a full coding slot queues the card instead of refusing it. null: no such task; false: not the holder or not in verify/pr.
    rework(id, input, now = Date.now()) {
      const { agentId, leaseSeconds } = pickClaimFields(input);
      releaseExpired(now);
      const task = get(id);
      if (!task) return null;
      if (task.status === 'verify') {
        if (task.claimedBy !== agentId) return false;
      } else if (task.status === 'pr') {
        task.claimedBy = agentId;
        task.claimedAt ??= new Date(now).toISOString();
      } else {
        return false;
      }
      const enters = takesSlot(task, 'implement', now);
      unqueue(task, now);
      task.status = 'implement';
      task.leaseUntil = new Date(now + leaseSeconds * 1000).toISOString();
      task.queuedAt = enters ? null : new Date(now).toISOString();
      task.statusHistory.push({ status: 'implement', at: new Date(now).toISOString() });
      save(task);
      promote(now);
      return get(id);
    },

    // Extends the lease of the agent that holds it. null: no such task; false: the claim is not active
    // (someone else's, run out, or the card was moved to todo or done).
    heartbeat(id, input, now = Date.now()) {
      const { agentId, leaseSeconds } = pickClaimFields(input);
      const { usedTokens, workflowSteps } = pickTaskFields(input);
      releaseExpired(now);
      const task = get(id);
      if (!task) return null;
      if (task.claimedBy !== agentId || task.status === 'todo' || task.status === 'done') return false;
      Object.assign(task, { ...(usedTokens !== undefined && { usedTokens }), ...(workflowSteps && { workflowSteps }) });
      task.leaseUntil = new Date(now + leaseSeconds * 1000).toISOString();
      return save(task);
    },

    // Hands a claimed card (or a pr card with a running reviewer) back to todo on HOLD until the owner answers the question.
    // null: no such task; false: not the claim holder (or running reviewer) or not in a working state.
    needsInput(id, input, now = Date.now()) {
      const { agentId } = pickClaimFields(input);
      releaseExpired(now);
      const task = get(id);
      if (!task) return null;
      const question = typeof input.question === 'string' ? input.question.trim().replace(/\s+/g, ' ') : '';
      check(question, 'question is required');
      const runningReviewer = task.status === 'pr' && this.listRuns(id).some((r) => r.agentId === agentId && r.kind === 'reviewer' && ['running', 'paused'].includes(r.status));
      if (!runningReviewer && (task.claimedBy !== agentId || !LIMITED_STATES.includes(task.status) || task.status === 'pr')) return false;
      return hold(task, question, agentId, now);
    },

    // The claim-holding Coder finishes a card that needs no code change (done with evidence, no PR).
    // null: no such task; false: not the holder, not in explore/plan/implement, or a non-coder run is active on the card.
    completeNoPr(id, input, now = Date.now()) {
      const { agentId } = pickClaimFields(input);
      releaseExpired(now);
      const task = get(id);
      if (!task) return null;
      const evidence = typeof input.evidence === 'string' ? input.evidence.trim() : '';
      check(evidence, 'evidence is required');
      const nonCoder = this.listRuns(id).some((r) => ['running', 'paused'].includes(r.status) && r.kind !== 'coder');
      if (nonCoder || task.claimedBy !== agentId || !CODING_STATES.includes(task.status)) return false;
      const at = new Date(now).toISOString();
      unqueue(task, now);
      task.status = 'done';
      task.claimedBy = task.claimedAt = task.leaseUntil = null;
      task.result = `No PR needed: ${evidence.slice(0, 200)}`;
      task.summary = evidence.slice(0, 2000);
      task.statusHistory.push({ status: 'done', at });
      save(task);
      promote(now);
      return get(id);
    },

    // A gate the card's agent ran on a commit (`ct gate`): task.gates[name] is the latest result, tied to its HEAD.
    // null: no such task; false: the caller is neither the claim holder nor a running agent of the card (the PR Review Agent).
    recordGate(id, input) {
      const { agentId } = pickClaimFields(input);
      const task = get(id);
      if (!task) return null;
      check(GATES.includes(input.name), `name must be one of ${GATES.join(', ')}`);
      check(typeof input.head === 'string' && /^[0-9a-f]{40}$/.test(input.head), 'head must be a full commit SHA');
      check(Number.isInteger(input.exit), 'exit must be an integer');
      const sha = (v) => v == null || (typeof v === 'string' && /^[0-9a-f]{40}$/.test(v));
      const ms = (v) => v == null || (Number.isInteger(v) && v >= 0);
      check(sha(input.tree) && sha(input.reusedFrom), 'tree and reusedFrom must be full SHAs');
      check(ms(input.ms) && ms(input.waitMs), 'ms and waitMs must be integers of 0 or more');
      const running = this.listRuns(id).some((r) => r.agentId === agentId && ['running', 'paused'].includes(r.status));
      if (task.claimedBy !== agentId && !running) return false;
      const record = { head: input.head, exit: input.exit, dirty: input.dirty === true, command: String(input.command ?? ''),
        where: typeof input.where === 'string' ? input.where : null,
        // tree: what the gate tested (a pass on the same tree is reused); ms: the run, waitMs: the heavy-lock wait before it.
        tree: input.tree ?? null, ms: input.ms ?? null, waitMs: input.waitMs ?? null, reusedFrom: input.reusedFrom ?? null, at: new Date().toISOString() };
      task.gates = { ...task.gates, [input.name]: record };
      return save(task);
    },

    // Check-up: a pr card with no PR number that nothing is working on goes back to todo on HOLD, so it frees its pr slot
    // (and the queue behind it) until the owner decides. false: the card is not such a card.
    holdStuckPr(id, question, now = Date.now()) {
      const task = get(id);
      if (!task || task.status !== 'pr' || task.queuedAt || task.pullRequestNumber) return false;
      return hold(task, question, 'checkup', now);
    },
  };

  // Hands a card back to todo on HOLD with the question on top of its description; Drain skips it until answered.
  function hold(task, question, by, now) {
    const at = new Date(now).toISOString();
    unqueue(task, now);
    task.heldFrom = task.status;
    task.status = 'todo';
    task.claimedBy = task.claimedAt = task.leaseUntil = null;
    task.statusHistory.push({ status: 'todo', at });
    task.needsInput = { question, at, by };
    const line = `HOLD — NEED INPUT: ${question}`;
    task.description = task.description ? `${line}\n${task.description}` : line;
    save(task);
    promote(now);
    return get(task.id);
  }
}
