import { createBgTracker } from './bgtasks.js';
import { stateTimes, shortModel, advanceLate } from './journey.js';
import { attentionTasks, controlModel, graphModel, quotaId, quotaWarnings, topologyTasks } from './control.js';
import { createTopology3D, centreShift } from './topology3d.js';
import { SPACE, PHASE, phaseOf, progressOf, skyShadows } from './topology-theme.js';
import { optionsHtml, keepStoredOption } from './select-options.js';
import { changes, settingsBaseline } from './edits.js';
import { BOARD_COLUMNS, cardsOfColumn, cardTitleHtml, dialogTitleHtml, dropStatus, filterTasks, forceStartInfo, formatForceTooltip, isForceableStartError, isQueueHoldOnly, onHold, queueBadge, activityLabel, reworkBadgeHtml, withReviewerFixes } from './board.js';
import { fmtMinutes, fmtWholeDollars, formatPrTick, prsStacks, seriesColor, spendSummary } from './format.js';

const COLUMNS = {
  todo: ['', 'Todo'],
  explore: ['Step 1', 'Explore'],
  plan: ['Step 2', 'Plan'],
  implement: ['Step 3', 'Implement'],
  verify: ['Step 4', 'Verification'],
  pr: ['Step 5', 'PR / Merge'],
  done: ['', 'Completed'],
  queue: ['', 'Queue wait'],
};
const ROLES = [['coding', 'Coding'], ['verification', 'Verification'], ['pr', 'PR']];

const $ = (sel) => document.querySelector(sel);
const board = $('#board');
const dialog = $('#task-dialog');
const form = $('#task-form');
const deleteBtn = $('#delete-task');

let meta;
let tasks = [];
let tasksLoaded = false;
let settings = { limits: {}, models: {}, authModes: {}, queueLimit: null, repositories: {} };
let usageData = { cards: [] };
let editingId = null;

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function fmtTokens(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
}
const fmtCost = (c, partial) => (c === null ? '—' : `$${c.toFixed(2)}${partial ? '+' : ''}`);
const fmtPct = (x) => (x === null ? '—' : `${Math.round(x * 100)}%`);
function fmtDur(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

const fmtEvery = (sec) => fmtDur(sec * 1000).replace(/ 00[sm]$/, '');

let signedOut = false;
const snapshots = new Map();
async function api(method, path, body, headers) {
  const cacheable = method === 'GET' && ['/tasks', '/runs', '/settings'].includes(path);
  const cached = cacheable && snapshots.get(path);
  if (signedOut) throw new Error('Session ended');
  const res = await fetch(`/api${path}`, {
    method,
    signal: method === 'GET' ? AbortSignal.timeout(12000) : undefined,
    headers: body ? { 'content-type': 'application/json', ...headers } : cacheable ? { ...(cached && { 'if-none-match': cached.tag }), ...(path === '/tasks' && { 'x-board-delta': '1' }) } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && !signedOut) {
    signedOut = true;
    snapshots.clear();
    stopLog();
    showControlLog(false);
    document.body.hidden = true;
    location.replace('/pair?expired');
    throw new Error('Session ended');
  }
  if (res.status === 304 && cached) return cached.data;
  if (res.status === 204) return { deletedAt: res.headers.get('X-Deleted-At') };
  let data = await res.json();
  if (res.status === 403) throw new Error('Access denied. Check the permissions of this link.');
  if (cached && path === '/tasks' && data.changed) {
    const combined = new Map(cached.data.map(t => [t.id, t]));
    for (const id of data.removed) combined.delete(id);
    for (const task of data.changed) combined.set(task.id, task);
    data = [...combined.values()];
  }
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { status: res.status, data });
  if (cacheable) {
    const tag = res.headers.get('etag');
    if (tag) snapshots.set(path, { tag, data });
    else snapshots.delete(path);
  }
  return data;
}

// ---------- Board ----------

function groupLabel(g) {
  return `${g.step} ${g.name}${g.round > 1 ? ` · R${g.round}` : ''}`;
}

// A bar of the time spent in each working state, and a row per state with who worked it.
function journeyHtml(t, now = Date.now()) {
  const parts = stateTimes(t, now);
  // The time is not in the tooltip: it keeps changing on a live card and the row shows it anyway.
  const tip = (p) => esc(`${COLUMNS[p.state][1]}${p.models.length ? ` · ${p.models.join(', ')}` : ''}${p.tokens ? ` · ${fmtTokens(p.tokens)} tokens` : ''}`);
  return parts.length ? `
    <div class="journey-bar">${parts.map((p) => `<span class="seg${p.current ? ' live' : ''}" data-state="${p.state}" style="flex:${segFlex(parts, p)}" title="${tip(p)}"></span>`).join('')}</div>
    <ul class="journey-list">${parts.map((p) => `<li data-state="${p.state}" title="${tip(p)}"><i></i><span class="j-name">${COLUMNS[p.state][1]}</span><span class="j-who">${esc(shortModel(p.models))}</span><span class="j-time">${fmtDur(p.ms)}</span></li>`).join('')}</ul>` : '';
}

const segFlex = (parts, p) => Math.max(p.ms / (parts.reduce((sum, q) => sum + q.ms, 0) || 1), 0.05);

// The time of the state a card is in keeps running. Only the numbers and widths are updated, in
// place: rebuilding the HTML would dismiss a hovered tooltip and restart the pulse every second.
setInterval(() => {
  if (document.hidden || currentView() !== 'kanban') return;
  for (const el of board.querySelectorAll('.card-journey.live')) {
    const task = tasks.find((t) => t.id === el.closest('.card').dataset.id);
    if (!task) continue;
    const parts = stateTimes(task, Date.now());
    el.querySelectorAll('.seg').forEach((seg, i) => { if (parts[i]) seg.style.flex = segFlex(parts, parts[i]); });
    el.querySelectorAll('.j-time').forEach((time, i) => { if (parts[i]) time.textContent = fmtDur(parts[i].ms); });
  }
}, 1000);

const EFFORT_SHORT = { low: 'Low', medium: 'Med', high: 'High', xhigh: 'XHigh', max: 'Max' };

// claude-sonnet-5-5 -> Sonnet; other vendors keep their id.
const badgeModel = (id) => /^claude-([a-z]+)/.exec(id) ? id.replace(/^claude-([a-z]+).*/, (_, f) => f[0].toUpperCase() + f.slice(1)) : shortModel([id]);

const fmtSince = (iso) => new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function cardHtml(t, i, merged) {
  const m = t.metrics;
  const since = t.statusHistory.findLast((h) => h.status === t.status)?.at || t.createdAt;
  const tags = [];
  const extra = [];
  // One pill: the model of the step the card is in (todo: the coder it will start with; done: none), with the agent's
  // state when one is on the card: "Opus:Med-Running". A running agent's own model wins over the card's role model.
  // All three role models are in the dialog.
  const roleNow = { todo: 'coding', explore: 'coding', plan: 'coding', implement: 'coding', verify: 'verification', pr: 'pr' }[t.status];
  const run = runsByTask.get(t.id);
  const live = run && ACTIVE_RUN.includes(run.status) ? run : null;
  const model = live?.model ?? (roleNow && t[`${roleNow}Model`]);
  const effort = live ? live.effort : roleNow && t[`${roleNow}Effort`];
  const text = [model && badgeModel(model), effort && (EFFORT_SHORT[effort] || effort)].filter(Boolean).join(':');
  const state = live ? (live.status === 'paused' ? 'Paused' : 'Running') : '';
  if (text || state) {
    extra.push(`<span class="pill ${state === 'Running' ? 'running' : state === 'Paused' ? 'paused' : 'mode'}" title="${esc(`${{ coding: 'Coding', verification: 'Verification', pr: 'PR' }[roleNow] ?? ''}: ${[model, effort].filter(Boolean).join(' / ') || 'default'}${state ? ` · agent ${state.toLowerCase()}` : ''}`)}">${esc(text || 'Agent')}${state ? `-${state}` : ''}</span>`);
  }
  if (t.pullRequestNumber) extra.push(`<span class="pill pr-badge" title="Pull request">PR #${t.pullRequestNumber}</span>`);
  // The slowest step and the review score are in the card's dialog (Run Detail), not on the card.
  const late = advanceLate(t, Date.now());
  if (late) {
    extra.push(`<span class="pill late" title="${esc(`${COLUMNS[late.long][1]} lasted ${fmtDur(late.longMs)}, then ${COLUMNS[late.short][1]} ${fmtDur(late.shortMs)}: the Coder may have run board.py advance late, so these state times are off`)}">advance late?</span>`);
  }
  const queue = queueBadge(t, tasks, Date.now(), run, meta.runnerEnabled);
  return `
    <article class="card" tabindex="0" aria-label="${esc(t.title)}" draggable="${meta.access !== 'read'}" data-id="${esc(t.id)}" style="animation-delay:${i * 40}ms">
      <div class="card-top">
        <span class="card-lead"><span class="pill ${esc(t.priority)}">${esc(t.priority)}</span>${reworkBadgeHtml(t)}${onHold(t) ? '<span class="pill hold" title="A description line starts with HOLD: automatic claiming skips this card">HOLD</span>' : ''}${t.needsInput ? `<span class="pill need-input" title="${esc(t.needsInput.question)}">NEED INPUT</span>` : ''}${t.status === 'done' && t.lastError?.startsWith('cleanup ') ? `<span class="pill need-input" title="${esc(t.lastError)}">CLEANUP FAILED</span>` : ''}${(runnerState?.runner?.alerts ?? []).filter((a) => a.taskId === t.id).map((a) => `<span class="pill alert" title="${esc(a.message)}">${esc(a.kind)}</span>`).join('')}</span>
        ${merged ? `<span class="pill state-badge" data-state="${esc(t.status)}">${esc(COLUMNS[t.status][1])}</span>` : ''}
        ${t.queuedAt ? `<span class="pill queue" title="Waiting for a free ${esc(COLUMNS[t.status][1])} slot and the claim conditions (load, disk, quota, model cap) since ${esc(t.queuedAt)}; #1 is promoted next (critical, then docs-only PRs, then the longest waiting; in pr a PR sharing a file with one in review is passed over)">${esc(queue)}</span>`
          : queue ? `<span class="pill ${live?.status === 'running' ? 'running' : 'activity'}">${esc(queue)}</span>` : ''}
      </div>
      ${cardTitleHtml(t, esc)}
      <div class="card-journey${t.status === 'todo' || t.status === 'done' ? '' : ' live'}">${journeyHtml(t)}</div>
      ${m.groups.length ? `<div class="card-metrics">
        <span>◆ ${fmtTokens(m.tokens.total)}</span>
        <span>${fmtCost(m.cost, m.costPartial)}</span>
        <span>◷ ${fmtDur(m.wallMs)}</span>
      </div>` : ''}
      ${tags.length ? `<div class="card-tags">${tags.join('')}</div>` : ''}
      ${extra.length ? `<div class="card-tags">${extra.join('')}</div>` : ''}
      <div class="card-since"><span class="pill since" title="Entered ${esc(COLUMNS[t.status][1])} ${esc(since)}">${esc(fmtSince(since))}</span></div>
      ${agentControlsHtml(t)}
    </article>`;
}

// ---------- Agents on a card: Run / Pause / Resume / Stop / Review / Log ----------
// The latest run of each card, from GET /api/runs (newest first), refreshed with the board.
let runsByTask = new Map();
let lastCoderByTask = new Map(); // the run LAST-RUN-FAILED looks at; a forced start that never ran (forcedFrom) is not one
const ACTIVE_RUN = ['running', 'paused'];
// The run that decides a card's buttons, as latestRun in src/runner.js: never a forced start whose agent did not run.
const startedRunOf = (id) => {
  const run = runsByTask.get(id);
  return run?.forcedFrom ? allRuns.find((r) => r.taskId === id && !r.forcedFrom) : run;
};

function agentControlsHtml(t) {
  if (!meta.runnerEnabled || meta.access === 'read') return '';
  const run = startedRunOf(t.id);
  const active = run && ACTIVE_RUN.includes(run.status);
  const btn = (act, label, title, cls = '') => `<button type="button" class="agent-btn ${cls}" data-act="${act}" data-id="${esc(t.id)}" title="${esc(title)}">${label}</button>`;
  const parts = [];
  if (t.status === 'pr' && run?.pendingMerge && meta.diagnosticsEnabled) {
    parts.push(btn('reconcile', 'Reconcile merge', 'Check GitHub for this exact commit. No merge will be sent.'));
  }
  // A running agent's state, Pause, Stop and its log live in the card's dialog (the Log tab); the card only starts agents.
  if (!active) {
    const ours = t.claimedBy === `ct:${t.id.slice(0, 8)}` && !t.queuedAt;
    // A todo card is started by Drain (Settings → Scheduler); a card Drain would skip says why, so the owner does not guess.
    if (t.status === 'todo') {
      const family = t.codingModel ? quotaId(t.codingModel) : 'claude';
      const why = onHold(t) || t.needsInput ? 'On HOLD: remove the HOLD line to run'
        : !t.repository ? 'No repository: open the card and set one to run'
          : !settings.repositories[t.repository] ? `${t.repository} has no profile: add it in Settings → Repositories to run`
            : !(runnerState?.runner?.supported ?? ['claude']).includes(family) ? `${t.codingModel}: the Runner cannot start this model family; set another Coding model to run`
              : null;
      if (why) parts.push(`<span class="pill agent-hint">${esc(why)}</span>`);
      // Drain never retries a card whose last run failed or was stopped (it would fail again every minute): the owner does.
      else if (run && ['failed', 'stopped'].includes(run.status)) {
        parts.push(`<span class="pill agent-hint" title="${esc(run.error ?? '')}">${esc(`Last run ${run.status}${run.error ? `: ${run.error}` : ''}. Drain waits for you`)}</span>`);
        parts.push(btn('run', '↻ Retry', 'Start the Coder again (the worktree and its commits are kept)', 'primary'));
      }
    }
    if (t.status === 'verify' && ours) parts.push(btn('verify', '▶ Verify', 'Start the Verifier (Step 4) with the card\'s Verification model', 'primary'));
    if (t.status === 'implement' && ours && run?.kind === 'verifier' && run.verdict?.result === 'REWORK') {
      parts.push(btn('run', `▶ Rework round ${(run.round ?? 1) + 1}`, `The Verifier scored ${run.verdict.score}/10; start the Coder's next round with its findings`, 'primary'));
    }
    if (t.status === 'pr' && !t.queuedAt && t.pullRequestNumber) parts.push(btn('review', '▶ Review & merge', 'Start the PR Review Agent (Step 5)', 'primary'));
    const force = forceStartInfo(t, { run, lastCoder: lastCoderByTask.get(t.id), tasks, settings, runner: runnerState?.runner, conditions: runnerState?.conditions, familyOf: (m) => (m ? quotaId(m) : 'claude') });
    if (force) parts.push(btn('force-start', '⚡ Force start', force.title, 'warn'));
  }
  return parts.length ? `<div class="card-agent">${parts.join('')}</div>` : '';
}

const reviewDialog = $('#review-dialog');
const reviewConfirm = $('#review-confirm');
const reviewCancel = $('#review-cancel');
reviewCancel.addEventListener('click', () => reviewDialog.close());
reviewDialog.addEventListener('cancel', e => { if (reviewCancel.disabled) e.preventDefault(); });

async function confirmReview(id, { force = false } = {}) {
  const task = tasks.find(t => t.id === id);
  const label = $('#review-target');
  $('#review-title').textContent = force ? 'Force start review & merge' : 'Review & merge';
  $('#review-note').textContent = force
    ? 'Force start bypasses all queue, slot, overlap, host, quota and cap limits for this review (exempt from quota stop). The reviewer can push fixes and merge after checks pass. Confirm the repository, PR and starting commit.'
    : 'The reviewer can push fixes and merge after checks pass. Confirm the repository, PR and starting commit.';
  reviewConfirm.textContent = force ? '⚡ Force start review' : 'Start review';
  reviewConfirm.classList.toggle('warn', force);
  reviewConfirm.classList.toggle('primary', !force);
  label.textContent = 'Checking the PR on GitHub…';
  $('#review-error').textContent = '';
  reviewConfirm.disabled = true;
  reviewDialog.showModal();
  let closed = false;
  reviewDialog.addEventListener('close', () => {
    closed = true;
    if (document.activeElement === document.body) restoreBoardFocus(id, force ? 'force-start' : 'review');
  }, { once: true });
  try {
    const target = await api('GET', `/tasks/${id}/review-target` + (force ? '?force=1' : ''));
    if (closed || !reviewDialog.open) return;
    if (target.repository !== task.repository || target.pullRequestNumber !== task.pullRequestNumber) {
      throw new Error('The PR changed. Close and refresh the card.');
    }
    label.textContent = `${target.repository} #${target.pullRequestNumber}\n${target.head}`;
    reviewConfirm.disabled = false;
    reviewConfirm.onclick = () => agentAction(force ? 'force-start' : 'review', id, target);
  } catch (err) {
    if (!closed) label.textContent = err.message;
  }
}

async function agentAction(act, id, opts = {}) {
  if (act === 'review') {
    if (!opts.head) return confirmReview(id);
    reviewConfirm.disabled = reviewCancel.disabled = true;
  }
  if (act === 'force-start') {
    const task = tasks.find((t) => t.id === id);
    if (opts.head) reviewConfirm.disabled = reviewCancel.disabled = true;
    if (opts.fromDialog) {
      if (!dialog.open || editingId !== id || form.inert || !form.reportValidity()) return;
      form.inert = true;
      $('#form-error').textContent = '';
      $('#start-override').hidden = true;
    }
    if (task?.status === 'pr' && !opts.head) {
      if (opts.fromDialog) {
        // Save first: the review uses the stored model and priority, and the confirmation sends the card's new updatedAt.
        try {
          await saveEdits(false);
          await load();
        } catch (err) {
          $('#form-error').textContent = err.message;
          return;
        } finally {
          form.inert = false;
        }
      }
      return confirmReview(id, { force: true });
    }
  }
  if (act === 'log') return openLog(runsByTask.get(id), tasks.find((t) => t.id === id));
  if (act === 'stop' && (editingId !== id || !activeRunId() || !confirmAction('stop'))) return;
  if (act === 'start') {
    if (!dialog.open || editingId !== id || form.inert || !form.reportValidity() || form.elements.status.value !== 'todo') return;
    form.inert = true;
    $('#form-error').textContent = '';
    $('#start-override').hidden = true;
  }
  // Spelled out per action, so test/drain.test.js can check each one against the API's route list.
  const call = {
    run: () => api('POST', `/tasks/${id}/run`, { expected: { updatedAt: tasks.find(t => t.id === id)?.updatedAt } }),
    start: async () => {
      await saveEdits(true);
      return api('POST', `/tasks/${id}/start`, { ...opts, expected: { ...originalTask, status: 'todo' } });
    },
    'force-start': async () => {
      if (opts.fromDialog) {
        // The displayed fields, not updatedAt: a check-up heartbeat changes that every tick.
        await saveEdits(originalTask.status === 'todo');
        return api('POST', `/tasks/${id}/force-start`, { expected: { ...originalTask } });
      }
      const body = opts.head
        ? { repository: opts.repository, pullRequestNumber: opts.pullRequestNumber, head: opts.head, expected: { updatedAt: tasks.find(t => t.id === id)?.updatedAt } }
        : { expected: { updatedAt: tasks.find(t => t.id === id)?.updatedAt } };
      return api('POST', `/tasks/${id}/force-start`, body);
    },
    verify: () => api('POST', `/tasks/${id}/verify`, {}),
    reconcile: () => api('POST', `/tasks/${id}/reconcile`, {}),
    review: () => api('POST', `/tasks/${id}/review`, opts),
    stop: () => api('POST', `/tasks/${id}/stop`, { runId: activeRunId() }),
    pause: () => api('POST', `/tasks/${id}/pause`, { runId: activeRunId() }),
    resume: () => api('POST', `/tasks/${id}/resume`, { runId: activeRunId() }),
  }[act];
  try {
    await call();
    if (act === 'reconcile') showToast('GitHub confirmed the merge. Task completed.');
    if (act === 'review' || (act === 'force-start' && opts.head)) reviewDialog.close();
    await load();
    if (act === 'force-start') loadRunner();
    if ((act === 'start' || act === 'force-start') && dialog.open && editingId === id) {
      $('#start-task').hidden = true;
      $('#start-override').hidden = true;
      $('#start-force').hidden = true;
      $('#form-error').textContent = '';
    }
    if (['run', 'start', 'force-start', 'verify', 'review'].includes(act)) openLog(runsByTask.get(id), tasks.find((t) => t.id === id));
  } catch (err) {
    if (act === 'start' && dialog.open && editingId === id) {
      $('#form-error').textContent = err.message;
      $('#start-override').hidden = !isQueueHoldOnly(err.data, id);
      const preview = { ...tasks.find((t) => t.id === id), ...taskValues(), status: form.elements.status.value };
      if (isForceableStartError(err.data, preview)) {
        const reasons = [...(err.data.blockers ?? []), ...(err.data.skipped ?? []).filter((s) => s.id === id)].map((b) => b.reason);
        const tip = formatForceTooltip(reasons);
        $('#start-force').hidden = false;
        $('#start-force').title = tip;
        $('#start-force').setAttribute('aria-label', tip);
      }
    } else if (act === 'review' || (act === 'force-start' && opts.head)) {
      $('#review-error').textContent = err.message;
      await load();
    } else if ((act === 'force-start' && opts.fromDialog || ['stop', 'pause', 'resume'].includes(act)) && dialog.open && editingId === id) {
      $('#form-error').textContent = err.message;
      await load();
    } else {
      showToast(`${act}: ${err.message}`);
    }
  } finally {
    if (act === 'review' || (act === 'force-start' && opts.head)) reviewCancel.disabled = false;
    if (act === 'start' || (act === 'force-start' && opts.fromDialog)) form.inert = false;
  }
}
// A Stop or deletion must be confirmed on the same card and run, even across board refreshes.
let pendingAction;
function activeRunId() {
  const run = runsByTask.get(editingId);
  return ACTIVE_RUN.includes(run?.status) ? run.id : null;
}

function renderActions() {
  const runId = activeRunId();
  if (pendingAction && (pendingAction.id !== editingId || pendingAction.runId !== runId)) clearAction();
  $('#log-stop').textContent = pendingAction?.action === 'stop' ? 'Confirm Stop' : '■ Stop';
  const armed = pendingAction?.action === 'delete';
  deleteBtn.classList.toggle('armed', armed);
  deleteBtn.textContent = runId ? (armed ? 'Confirm Stop & Delete' : 'Stop & Delete') : (armed ? 'Confirm delete' : 'Delete');
}

function clearAction() {
  clearTimeout(pendingAction?.timer);
  pendingAction = null;
}

function confirmAction(action) {
  const runId = activeRunId();
  const confirmed = pendingAction?.action === action && pendingAction.id === editingId &&
    pendingAction.runId === runId && Date.now() < pendingAction.until;
  clearAction();
  if (!confirmed) {
    const timer = setTimeout(() => { clearAction(); renderActions(); }, 4000);
    pendingAction = { action, id: editingId, runId, until: Date.now() + 4000, timer };
  }
  renderActions();
  return confirmed;
}

// ---------- The agent log: a view-only terminal fed by Server-Sent Events ----------
const logTerm = $('#log-term');
let logSource = null;
let logRunId = null;

const clip = (s, n = 240) => { const one = String(s ?? '').replace(/\s+/g, ' ').trim(); return one.length > n ? `${one.slice(0, n)}…` : one; };

const logClock = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', numberingSystem: 'latn',
});

const bg = createBgTracker();

// One stream-json event as terminal lines: [css class, text, time]. `key` tells whose background tasks a finish row belongs to.
function logLines(raw, key = 'log') {
  let ev;
  try { ev = JSON.parse(raw); } catch { return [['raw', raw]]; }
  const out = [];
  // System events are bookkeeping (hooks, thinking-token counts, task starts): only the session start and background tasks are shown.
  if (ev.type === 'system') {
    out.push(...bg.rows(key, ev));
    if (ev.subtype === 'init' || !ev.subtype) out.push(['sys', `● ${ev.subtype ?? 'system'}${ev.model ? ` · ${ev.model}` : ''}${ev.cwd ? ` · ${ev.cwd}` : ''}`]);
  } else if (ev.type === 'assistant') {
    for (const c of ev.message?.content ?? []) {
      if (c.type === 'text' && c.text.trim()) out.push(['text', c.text.trim()]);
      else if (c.type === 'tool_use') out.push(['tool', `→ ${c.name} ${clip(c.input?.command ?? c.input?.file_path ?? c.input?.description ?? c.input?.pattern ?? JSON.stringify(c.input), 200)}`]);
      else if (c.type === 'thinking' && c.thinking?.trim()) out.push(['think', `… ${clip(c.thinking, 160)}`]);
    }
  } else if (ev.type === 'user') {
    for (const c of ev.message?.content ?? []) {
      if (c.type !== 'tool_result') continue;
      const text = Array.isArray(c.content) ? c.content.map((x) => x.text ?? '').join(' ') : c.content;
      out.push([c.is_error ? 'err' : 'res', `  ← ${clip(text, 200) || '(no output)'}`]);
    }
  } else if (ev.type === 'result') {
    out.push([ev.is_error ? 'err' : 'done', `■ ${ev.subtype ?? 'result'} · ${fmtDur(ev.duration_ms ?? 0)}${ev.total_cost_usd != null ? ` · $${ev.total_cost_usd.toFixed(2)}` : ''}${ev.result ? `\n${clip(ev.result, 600)}` : ''}`]);
  }
  const date = new Date(ev._ts);
  const time = Number.isFinite(ev._ts) && Number.isFinite(+date) ? logClock.format(date) : '';
  return out.map(([cls, text]) => [cls, text, time]);
}

function appendLog(lines) {
  const atBottom = logTerm.scrollHeight - logTerm.scrollTop - logTerm.clientHeight < 40;
  for (const [cls, text, time = ''] of lines) {
    const div = document.createElement('div');
    div.className = `t-${cls}`;
    const clock = document.createElement('span');
    clock.className = 't-time';
    clock.textContent = time;
    const content = document.createElement('span');
    content.textContent = text;
    div.append(clock, content);
    logTerm.append(div);
  }
  if (atBottom) logTerm.scrollTop = logTerm.scrollHeight;
}

// The card dialog's right pane has two tabs: Run Detail (the step table) and Log (this terminal, for the card's newest run).
let paneTab = 'detail';
const KIND_NAME = { reviewer: 'PR Review Agent', verifier: 'Verifier', coder: 'Coder' };

function showPaneTab(tab) {
  paneTab = tab;
  for (const b of document.querySelectorAll('.pane-tab')) {
    b.setAttribute('aria-selected', String(b.dataset.tab === tab));
    b.tabIndex = b.dataset.tab === tab ? 0 : -1;
  }
  $('#run-detail').hidden = tab !== 'detail';
  $('#run-log').hidden = tab !== 'log';
  if (tab === 'log') streamLog(runsByTask.get(editingId));
  else stopLog();
  updateLogBar(); // the agent's state, Pause and Stop show on both tabs
}

function stopLog() {
  logSource?.close();
  logSource = null;
  logRunId = null;
}

// Streams a run into the Log tab (from its start); the same run already streaming is left alone.
function streamLog(run) {
  if (run?.id === logRunId && logSource) return;
  stopLog();
  logTerm.textContent = '';
  if (!run) {
    appendLog([['sys', 'No agent has run on this card yet.']]);
    return updateLogBar();
  }
  logRunId = run.id;
  appendLog([['sys', `● ${KIND_NAME[run.kind ?? 'coder']} · round ${run.round ?? 1} · ${run.model ?? 'default'}${run.effort ? `:${run.effort}` : ''} · started ${new Date(run.startedAt).toLocaleTimeString()}`]]);
  logSource = new EventSource(`/api/runs/${run.id}/log`);
  logSource.onmessage = (e) => appendLog(logLines(e.data, logRunId));
  logSource.addEventListener('end', (e) => {
    const { status, error } = JSON.parse(e.data);
    appendLog([[status === 'failed' ? 'err' : 'done', `── run ${status}${error ? `: ${error}` : ''} ──`]]);
    logSource.close();
  });
  updateLogBar();
}

// The tab bar's status and Pause/Stop follow the card's newest run.
function updateLogBar() {
  const run = editingId && runsByTask.get(editingId);
  const active = run && ACTIVE_RUN.includes(run.status);
  const verdict = run?.verdict ? ` · ${run.verdict.result} ${run.verdict.score}/10` : '';
  $('#log-status').textContent = run ? `${KIND_NAME[run.kind ?? 'coder']} ${run.status}${verdict}` : '';
  $('#log-status').title = run ? (run.error || (run.verdict ? `Round ${run.round ?? 1}: ${run.verdict.findings}` : '')) : '';
  $('#log-status').dataset.run = run?.status ?? '';
  $('#log-pause').textContent = run?.status === 'paused' ? '▶ Resume' : '❚❚ Pause';
  $('#log-pause').hidden = $('#log-stop').hidden = !active;
  form.elements.status.disabled = form.elements.repository.disabled = !!active || meta.access === 'read';
  renderActions();
}

// Opens the card on its Log tab (the card's Log button, an agent on the Control Room graph).
function openLog(run, task) {
  if (!task) return showToast('Card not found');
  if (!dialog.open || editingId !== task.id) openDialog(task);
  showPaneTab('log');
  streamLog(run ?? runsByTask.get(task.id));
}

$('#run-pane').addEventListener('keydown', e => {
  if (!e.target.matches('.pane-tab') || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
  e.preventDefault();
  const tab = e.key === 'Home' ? 'detail' : e.key === 'End' ? 'log' : paneTab === 'log' ? 'detail' : 'log';
  showPaneTab(tab);
  $(`#${tab}-tab`).focus();
});
$('#run-pane').addEventListener('click', (e) => {
  const tab = e.target.closest('.pane-tab')?.dataset.tab;
  if (tab) showPaneTab(tab);
});
$('#log-stop').addEventListener('click', () => agentAction('stop', editingId));
$('#start-task').addEventListener('click', () => agentAction('start', editingId));
$('#start-override').addEventListener('click', () => agentAction('start', editingId, { overrideHold: true }));
$('#start-force').addEventListener('click', () => agentAction('force-start', editingId, { fromDialog: true }));
$('#log-pause').addEventListener('click', () => {
  const run = runsByTask.get(editingId);
  agentAction(run?.status === 'paused' ? 'resume' : 'pause', editingId);
});

const phoneBoard = matchMedia('(max-width: 620px)');
const search = $('#task-search');
const repoFilter = $('#filter-repo');
const priorityFilter = $('#filter-priority');
const modelFilter = $('#filter-model');
let listView = true;
let selectedColumn = 'all';

// Keep the selection even if the last matching task disappears on a poll.
function syncOptions(select, values) {
  const options = [...new Set([...values, select.value].filter(Boolean))].sort();
  if (select.length === options.length + 1 && options.every((value, i) => select.options[i + 1].value === value)) return;
  const selected = select.value;
  select.length = 1;
  for (const value of options) select.add(new Option(value, value));
  select.value = selected;
}

function renderWelcome() {
  const count = Object.keys(settings.repositories).length;
  $('#repo-setup').textContent = count ? `${count} configured. Choose one when creating a task.` : 'Add a local checkout to let agents work on your code.';
  const drain = runnerState ? ` · Drain ${runnerState.scheduler.jobs.drain.enabled ? 'on' : 'off'}` : '';
  $('#agent-mode').textContent = meta.runnerEnabled ? 'Agents enabled' + drain : 'Manual mode';
  $('#agent-setup').textContent = meta.runnerEnabled
    ? 'Drain can start eligible tasks automatically. Agents can push and merge code.'
    : 'Agents are off. You can manage tasks manually or review how to enable automation.';
}

const stages = ['all', ...BOARD_COLUMNS.map(c => c.key)];
$('#board-states').innerHTML = ['All', 'Todo', 'Coding', 'Verify', 'PR', 'Done'].map((label, i) =>
  `<button data-stage="${stages[i]}"><b></b>${label}</button>`).join('');

function restoreBoardFocus(id, action) {
  const card = board.querySelector(`.card[data-id="${CSS.escape(id)}"]`);
  const button = action && card?.querySelector(`[data-act="${CSS.escape(action)}"]`);
  (button || card || $('#task-search')).focus({ preventScroll: true });
}

const pageSize = 40;
const visibleCards = new Map();
function renderBoard(resetScroll = false) {
  if (resetScroll) visibleCards.clear();
  $('#getting-started').hidden = tasks.length !== 0;
  $('#board-tools').hidden = !tasks.length;
  if (!tasks.length) renderWelcome();
  syncOptions(repoFilter, tasks.map(t => t.repository));
  syncOptions(modelFilter, tasks.flatMap(t => [t.codingModel, t.verificationModel, t.prModel]));
  const filtered = filterTasks(tasks, { query: search.value, repository: repoFilter.value, priority: priorityFilter.value, model: modelFilter.value });
  const filterCount = [repoFilter, priorityFilter, modelFilter].filter(el => el.value).length;
  const filtering = filterCount > 0 || !!search.value.trim();
  $('#toggle-filters').textContent = filterCount ? `Filters (${filterCount})` : 'Filters';
  $('#filter-result').hidden = !filtering;
  const list = phoneBoard.matches && listView;
  $('#view-kanban').classList.toggle('list-view', list);
  const selected = list ? selectedColumn : 'all';
  const groups = BOARD_COLUMNS.map(c => cardsOfColumn(filtered, c));
  const counts = [filtered.length, ...groups.map(items => items.length)];
  for (const [i, button] of [...$('#board-states').children].entries()) {
    button.querySelector('b').textContent = counts[i];
    button.setAttribute('aria-pressed', String(selected === button.dataset.stage));
  }
  const visible = counts[stages.indexOf(selected)];
  $('#result-count').textContent = `${visible} of ${tasks.length} tasks`;
  board.hidden = !visible;
  $('#no-matches').hidden = !tasks.length || !board.hidden;
  const focused = document.activeElement.closest('.card')?.dataset.id;
  const action = document.activeElement.dataset.act;
  const more = document.activeElement.dataset.more;
  // The columns are rebuilt on every poll, so each one's scroll position is put back afterwards.
  const scrolled = Object.fromEntries([...board.querySelectorAll('.column')].map((c) => [c.dataset.col, c.querySelector('.column-cards').scrollTop]));
  board.innerHTML = BOARD_COLUMNS.map((column, index) => {
    const items = groups[index];
    const count = visibleCards.get(column.key) ?? pageSize;
    if (list && (!items.length || (selected !== 'all' && selected !== column.key))) return '';
    const merged = column.states.length > 1;
    const [step, name] = merged ? [column.steps, column.title] : COLUMNS[column.states[0]];
    // The merged column is the coding slot: Steps 1-3 share its one limit.
    const limit = settings.limits[merged ? column.key : column.states[0]];
    // Queued cards wait for a slot and hold none, so the counts are of active cards only.
    const total = tasks.filter(t => column.states.includes(t.status));
    const active = total.filter((t) => !t.queuedAt);
    const queued = total.length - active.length;
    return `
      <section class="column" data-col="${column.key}">
        <div class="column-head">
          ${step ? `<span class="column-step">${step}</span>` : ''}
          <span class="column-name">${name}</span>
          ${filtering ? `<span class="match-count">${items.length} shown</span>` : ''}
          <span class="column-count${limit && active.length >= limit ? ' full' : ''}"${limit ? ` title="Limit ${limit}"` : ''}>${active.length}${limit ? ` / ${limit}` : ''}${queued ? ` +${queued} queued` : ''}</span>
        </div>
        <div class="column-cards">${items.slice(0, count).map((t, i) => cardHtml(t, i, merged)).join('')}
          ${items.length > count ? `<button class="btn show-more" data-more="${column.key}">Show ${Math.min(pageSize, items.length - count)} more · ${items.length - count} left</button>` : ''}
        </div>
      </section>`;
  }).join('');
  if (!resetScroll) {
    for (const col of board.querySelectorAll('.column')) col.querySelector('.column-cards').scrollTop = scrolled[col.dataset.col] ?? 0;
  } else board.scrollTo(0, 0);
  if (focused) restoreBoardFocus(focused, action);
  if (more) board.querySelector(`[data-more="${CSS.escape(more)}"]`)?.focus({ preventScroll: true });
  // The cards fade in once; the rebuild of every poll must not replay it.
  setTimeout(() => board.classList.add('settled'), 2000);
}

function resetFilters() {
  search.value = repoFilter.value = priorityFilter.value = modelFilter.value = '';
  selectedColumn = 'all';
}
for (const button of document.querySelectorAll('.reset-filters')) button.addEventListener('click', () => {
  resetFilters();
  renderBoard(true);
});
$('#board-filters').addEventListener('change', () => {
  if (phoneBoard.matches && $('#board-filters').classList.contains('expanded')) {
    $('#toggle-filters').click();
    $('#toggle-filters').focus({ preventScroll: true });
  }
});
$('#toggle-filters').addEventListener('click', e => {
  const open = $('#board-filters').classList.toggle('expanded');
  e.currentTarget.setAttribute('aria-expanded', String(open));
});
$('#toggle-layout').addEventListener('click', e => {
  listView = !listView;
  const label = listView ? 'Switch to board view' : 'Switch to list view';
  e.currentTarget.title = label;
  e.currentTarget.setAttribute('aria-label', label);
  renderBoard(true);
});
$('#board-states').addEventListener('click', e => {
  const stage = e.target.closest('button')?.dataset.stage;
  if (!stage) return;
  selectedColumn = stage;
  renderBoard(true);
});
phoneBoard.addEventListener('change', () => { if (tasks.length) renderBoard(true); });
$('#board-tools').addEventListener('input', () => renderBoard(true));
board.addEventListener('keydown', e => {
  if (e.target.matches('.card') && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    e.target.click();
  }
});

board.addEventListener('click', (e) => {
  const more = e.target.closest('[data-more]')?.dataset.more;
  if (more) {
    const count = visibleCards.get(more) ?? pageSize;
    visibleCards.set(more, count + pageSize);
    renderBoard();
    board.querySelectorAll(`[data-col="${CSS.escape(more)}"] .card`)[count]?.focus();
    return;
  }
  const action = e.target.closest('[data-act]');
  if (action) return void agentAction(action.dataset.act, action.dataset.id);
  const card = e.target.closest('.card');
  if (card) openDialog(tasks.find((t) => t.id === card.dataset.id));
});
board.addEventListener('dragstart', (e) => {
  const card = e.target.closest('.card');
  if (!card) return;
  e.dataTransfer.setData('text/plain', card.dataset.id);
  card.classList.add('dragging');
});
board.addEventListener('dragend', (e) => e.target.closest('.card')?.classList.remove('dragging'));
board.addEventListener('dragover', (e) => {
  const col = e.target.closest('.column');
  if (!col) return;
  e.preventDefault();
  board.querySelectorAll('.drag-over').forEach((c) => c !== col && c.classList.remove('drag-over'));
  col.classList.add('drag-over');
});
board.addEventListener('drop', async (e) => {
  const col = e.target.closest('.column');
  if (!col) return;
  e.preventDefault();
  col.classList.remove('drag-over');
  const id = e.dataTransfer.getData('text/plain');
  const task = tasks.find((t) => t.id === id);
  const status = task && dropStatus(task, BOARD_COLUMNS.find((c) => c.key === col.dataset.col));
  if (status === 'done' && ACTIVE_RUN.includes(runsByTask.get(id)?.status)) {
    return showToast('Stop the active agent before moving this task to Completed.');
  }
  if (status) {
    try {
      await api('PATCH', `/tasks/${id}`, { status, expected: { status: task.status } });
    } catch (err) {
      showToast(err.message);
    }
    await load();
  }
});

// ---------- Token Checkup ----------

function fmtResetAt(iso) {
  const t = Date.parse(iso);
  if (!(t > Date.now())) return '—';
  return fmtSince(t);
}

function usageRow(label, w) {
  // A window the plan does not have (Codex on a weekly-only plan) gets no donut.
  if (!w) return '';
  // Once the reset time has passed the reported figure belongs to the old window.
  const pct = !(w.resetsAt && Date.parse(w.resetsAt) <= Date.now()) ? w.percent : null;
  return `<div class="usage-donut" title="Limit Type: ${label}&#10;Reset: ${pct === null ? '—' : fmtResetAt(w.resetsAt)}">
      <div class="donut ${pct > 95 ? 'critical' : pct > 80 ? 'high' : ''}">
        <svg viewBox="0 0 36 36"><circle class="track" cx="18" cy="18" r="15.9" pathLength="100"/><circle class="arc" cx="18" cy="18" r="15.9" pathLength="100" stroke-dasharray="${Math.min(pct ?? 0, 100)} 100"/></svg>
        <span class="donut-pct">${pct === null ? '—' : Math.round(pct)}</span>
      </div>
    </div>`;
}

// Simplified vendor marks; the AGY card uses the model vendor's mark.
const VENDOR_ICONS = {
  codex: '<svg viewBox="0 0 24 24" fill="none" stroke="#e8e8ea" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.5l8.2 4.75v9.5L12 21.5l-8.2-4.75v-9.5z"/><path d="M8.5 10l2.5 2-2.5 2M13 14.5h2.5"/></svg>',
  claude: '<svg viewBox="0 0 24 24" fill="none" stroke="#d97757" stroke-width="2.6" stroke-linecap="round"><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4"/></svg>',
  gemini: '<svg viewBox="0 0 24 24"><path d="M12 2c0 6 4 10 10 10-6 0-10 4-10 10 0-6-4-10-10-10 6 0 10-4 10-10z" fill="#5b8def"/></svg>',
};

const MODEL_LABELS = { codex: 'Codex', claude: 'Claude', 'agy-gemini': 'AGY Gemini' };

for (const toggle of ['#toggle-usage', '#toggle-timers']) $(toggle).addEventListener('click', e => {
  const button = e.currentTarget;
  button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') !== 'true'));
});

function renderUsage(usage) {
  const empty = !usage.cards.length;
  $('.usage-title').hidden = empty;
  $('#usage').hidden = empty;
  $('.usage-wrap').hidden = empty;
  $('#usage-checked').textContent = usage.checkedAt ? `checked ${new Date(usage.checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '';
  $('#usage').innerHTML = usage.cards.map((c) => `
    <div class="usage-card">
      <div class="usage-vendor" title="${esc(c.label)}" aria-label="${esc(c.label)}">${VENDOR_ICONS[c.id.replace('agy-', '')] ?? esc(c.label)}</div>
      ${c.authMode === 'api-key'
        ? '<span class="pill api-key" title="Uses API key from environment; no quota check">API key</span>'
        : `<div class="usage-donuts">
        ${usageRow('7d', c.sevenDay)}
        ${usageRow('5h', c.fiveHour)}
      </div>`}
    </div>`).join('');
}

// ---------- Control Room ----------

const crTime = (t) => new Date(t).toLocaleTimeString([], { hour12: false });
const crPct = (p) => (p === null ? '—' : `${Math.round(p)}%`);

const attentionToggle = $('#attention-toggle');
const attentionList = $('#attention-list');
const claimLabels = {
  'MAX-PARALLEL': 'all coding agents busy', 'CODING-FULL': 'coding slots full', 'QUEUE-HOLD': 'queue on hold',
  'NO-NEW-CLAIMS': 'new claims disabled', 'CLAIM-BUDGET': 'claim budget exhausted', 'DISK-LOW': 'low disk space',
  'LOAD-HIGH': 'high system load', 'NO-REPO-PROFILE': 'repository not configured', 'REPO-NOT-ALLOWED': 'repository excluded',
  'BELOW-MIN-PRIORITY': 'below minimum priority', 'FAMILY-CAP': 'model limit reached', 'AUTHMODE-NOENV': 'API key missing',
  'MAIN-RED': 'failing main branch', 'QUOTA-DRAIN': 'quota threshold reached', 'QUOTA': 'quota limit reached',
};
const claimLabel = reason => claimLabels[reason] ?? reason.toLowerCase().replaceAll('-', ' ');
function renderAttention() {
  const runner = runnerState?.runner;
  const rows = attentionTasks(tasks, runsByTask, runner?.alerts);
  const expanded = attentionToggle.getAttribute('aria-expanded') === 'true';
  attentionToggle.hidden = rows.length <= 3;
  attentionToggle.textContent = expanded ? 'Show less' : `Show all ${rows.length}`;
  $('#attention-count').textContent = rows.length;
  const html = rows.slice(0, expanded ? rows.length : 3).map(({ task, rank, label, detail }) => `
    <button type="button" data-task="${esc(task.id)}" class="attention-task">
      <span class="attention-reason ${rank === 1 || rank === 2 ? 'urgent' : ''}">${esc(label)}</span>
      <strong>${esc(task.title)}</strong>
      <span class="attention-detail" title="${esc(detail)}">${esc(detail)}</span>
      <span aria-hidden="true">→</span>
    </button>`).join('');
  const focused = attentionList.contains(document.activeElement) && document.activeElement.dataset.task;
  attentionList.innerHTML = html;
  if (focused) attentionList.querySelector(`[data-task="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });

  const notes = [];
  if (meta.runnerEnabled && !runner) notes.push('Runner data unavailable');
  if (runner) {
    const quota = quotaWarnings(runner.quota ?? [], runnerState.conditions);
    if (quota.length) notes.push(`Quota · ${quota.join(', ')}`);
    if (tasks.some(t => t.status === 'todo')) {
      const blocked = runner.claim?.blockers ?? [];
      if (!runnerState.scheduler.jobs.drain.enabled) notes.push('Automatic claiming is off');
      else if (blocked.length) notes.push(`Claims blocked · ${blocked.map(b => claimLabel(b.reason)).join(', ')}`);
      const skipped = Object.entries(runner.claim?.skipped ?? {}).filter(([reason]) => !['HOLD', 'LAST-RUN-FAILED'].includes(reason));
      if (skipped.length) notes.push(`Skipped · ${skipped.map(([reason, n]) => `${claimLabel(reason)} ×${n}`).join(', ')}`);
    }
  }
  const active = allRuns.filter(r => ACTIVE_RUN.includes(r.status));
  const summary = [
    ['Running', active.filter(r => r.status === 'running').length],
    ['Paused', active.filter(r => r.status === 'paused').length],
    ['Queued', tasks.filter(t => t.queuedAt).length],
    ['Waiting', tasks.filter(t => activityLabel(t, runsByTask.get(t.id), meta.runnerEnabled).startsWith('Waiting for ') &&
      !t.queuedAt && t.status !== 'todo' && t.status !== 'done').length],
  ];
  $('#control-summary').innerHTML = summary.map(([name, count]) => `<span><b>${count}</b>${name}</span>`).join('');
  $('#attention-info').hidden = !notes.length;
  $('#attention-info').innerHTML = notes.map(note => `<span>${esc(note)}</span>`).join('');
}

attentionToggle.addEventListener('click', () => {
  attentionToggle.setAttribute('aria-expanded', String(attentionToggle.getAttribute('aria-expanded') !== 'true'));
  renderAttention();
});
attentionList.addEventListener('click', e => {
  const id = e.target.closest('[data-task]')?.dataset.task;
  const task = tasks.find(t => t.id === id);
  if (task) openDialog(task);
});

function renderControl() {
  renderAttention();
  const m = controlModel(tasks, usageData, Date.now());
  // Top right in the graph's frame: 3D | 2D, and in 3D which tool calls to draw.
  const seg = (attr, value, label, on) => `<button type="button" data-${attr}="${value}" aria-pressed="${on}">${label}</button>`;
  $('#cr-views').innerHTML = `
    ${graphMode === '3d' ? `<span class="cr-mode cr-calls" role="group" aria-label="Tool calls" title="Active shows only running tool calls and hides TODO cards. All calls includes TODO cards and the newest finished calls.">
      ${seg('calls', 'active', 'Active', callFilter === 'active')}${seg('calls', 'all', 'All calls', callFilter === 'all')}</span>` : ''}
    <span class="cr-mode" role="group" aria-label="Graph view">${seg('mode', '3d', '3D', graphMode === '3d')}${seg('mode', '2d', '2D', graphMode === '2d')}</span>`;
  const three = graphMode === '3d';
  $('#cr-graph').hidden = three;
  $('#cr-3d').hidden = !three;
  const cards = graphModel(tasks, allRuns);
  runningAgents = cards.hub.running;
  renderFocus(cards);
  renderStats();
  dimLog();
  renderWaiting();
  if (three) {
    topo3d.setModel(topologyModel());
    topo3d.setFocus(focusId);
    topo3d.start();
  } else {
    topo3d.stop();
    renderGraph();
  }

  $('#cr-log').innerHTML = m.log.map((e) => `
    <div class="cr-line"><span>${crTime(e.at)}</span><b>${COLUMNS[e.from][1]} → ${COLUMNS[e.to][1]}</b><em title="${esc(e.title)}">${esc(e.title)}</em></div>`).join('')
    || '<div class="cr-empty">no moves yet</div>';
  $('#cr-queue').innerHTML = m.queue.next.map((q, i) => `
    <div class="cr-line"><span>#${i + 1}</span><b class="pr-${esc(q.priority)}">${esc(q.priority)}</b><em title="${esc(q.title)}">${esc(q.title)}</em><span>todo</span></div>`).join('')
    + (m.queue.total > m.queue.next.length ? `<div class="cr-empty">+ ${m.queue.total - m.queue.next.length} more</div>` : '')
    || '<div class="cr-empty">queue is empty</div>';
  $('#cr-output').innerHTML = `
    <div class="cr-big">${fmtTokens(m.totals.tokens)}<small>tokens</small></div>
    <div class="cr-row"><span>cost</span><b>${fmtCost(m.totals.cost)}</b></div>
    <div class="cr-row"><span>Running agents</span><b>${runningAgents}</b></div>
    <div class="cr-row"><span>Paused agents</span><b>${cards.hub.agents - runningAgents}</b></div>
    <div class="cr-row"><span>In-progress tasks</span><b>${m.totals.inProgress}</b></div>
    <div class="cr-row"><span>Queued tasks</span><b>${m.totals.queued}</b></div>
    <div class="cr-row"><span>Todo</span><b>${m.totals.todo}</b></div>
    <div class="cr-row"><span>Completed</span><b>${m.totals.done}</b></div>`;
}

// The graph: the board in the centre, its cards on a ring around it, each card's active agents further out on the
// card's own spoke. A spoke with an agent on it carries a moving dot; a running agent ripples. Click a card to open it,
// an agent to watch its log. Laid out in a fixed viewBox, so it scales with the page.
const KIND_LABEL = { coder: 'Coder', verifier: 'Verifier', reviewer: 'PR Review' };
const KIND_SHORT = { coder: 'Coder', verifier: 'Verify', reviewer: 'Review' };
let allRuns = [];

// What a card with no agent on it waits for: the button that starts its next agent (or Drain, when it is on).
function waitingFor(t) {
  if (t.agents.length || t.queued) return '';
  const card = tasks.find((x) => x.id === t.id);
  const last = runsByTask.get(t.id);
  const ours = card?.claimedBy === `ct:${t.id.slice(0, 8)}`;
  if (t.status === 'verify' && ours) return ' · waiting for Verify';
  if (t.status === 'implement' && ours && last?.verdict?.result === 'REWORK') return ' · waiting for Rework';
  if (t.status === 'pr' && card?.pullRequestNumber) return ' · waiting for Review';
  if (t.status === 'todo' && last && ['failed', 'stopped'].includes(last.status)) return ` · last run ${last.status}`;
  return '';
}

// Gradients the 2D graph's shapes point at (ids are the document's, so they live in the svg's own defs).
const graphDefs = () => `<defs>
  <radialGradient id="cr-sun-glow"><stop offset="0" stop-color="${SPACE.sunGlow}" stop-opacity=".5"/><stop offset=".3" stop-color="#ffb347" stop-opacity=".16"/><stop offset="1" stop-color="#ffb347" stop-opacity="0"/></radialGradient>
  <radialGradient id="cr-sun-core" cx=".42" cy=".38"><stop offset="0" stop-color="${SPACE.sunCore[0]}"/><stop offset=".5" stop-color="${SPACE.sunCore[1]}"/><stop offset="1" stop-color="${SPACE.sunCore[2]}"/></radialGradient>
  <linearGradient id="cr-hub-arc" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${SPACE.arc[0]}"/><stop offset=".5" stop-color="${SPACE.arc[1]}"/><stop offset="1" stop-color="${SPACE.arc[2]}"/></linearGradient>
  ${[...new Set(Object.values(PHASE))].map((p) => `
  <radialGradient id="cr-halo-${p.key}"><stop offset="0" stop-color="${p.color}" stop-opacity=".55"/><stop offset="1" stop-color="${p.color}" stop-opacity="0"/></radialGradient>
  <radialGradient id="cr-core-${p.key}" cx=".35" cy=".3"><stop offset="0" stop-color="${p.core[0]}"/><stop offset="1" stop-color="${p.core[1]}"/></radialGradient>`).join('')}
  <radialGradient id="cr-halo-cyan"><stop offset="0" stop-color="${SPACE.agent}" stop-opacity=".5"/><stop offset="1" stop-color="${SPACE.agent}" stop-opacity="0"/></radialGradient>
</defs>`;

function renderGraph() {
  const g = graphModel(tasks, allRuns);
  const W = 1000, H = 720, cx = W / 2, cy = H / 2, R1 = 190, R2 = 290;
  const at = (r, a) => [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const dim = (id) => (focusId && focusId !== id ? ' dim' : '');
  const parts = [graphDefs()];
  // Spokes first, so the nodes sit on top of them. A live card's spoke carries a bright request out and a dim result back.
  g.tasks.forEach((t, i) => {
    const [x, y] = at(R1, t.angle);
    const live = t.agents.length > 0;
    const ph = phaseOf(t.status);
    if (t.queued || t.status === 'todo') parts.push(`<line class="spoke queued${dim(t.id)}" data-task="${esc(t.id)}" x1="${cx}" y1="${cy}" x2="${x}" y2="${y}"/>`);
    else {
      parts.push(`<linearGradient id="cr-sp-${i}" gradientUnits="userSpaceOnUse" x1="${cx}" y1="${cy}" x2="${x}" y2="${y}"><stop offset="0" stop-color="${SPACE.sunRipple}"/><stop offset="1" stop-color="${ph.color}"/></linearGradient>`);
      parts.push(`<g class="${dim(t.id).trim()}" data-task="${esc(t.id)}"><line class="spoke-glow" stroke="${ph.color}" x1="${cx}" y1="${cy}" x2="${x}" y2="${y}"/><line class="spoke" stroke="url(#cr-sp-${i})" x1="${cx}" y1="${cy}" x2="${x}" y2="${y}"/></g>`);
    }
    if (live) {
      parts.push(`<circle class="fx req${dim(t.id)}" r="3.2"><animateMotion dur="1.7s" begin="${(i * 0.4) % 1.7}s" repeatCount="indefinite" path="M${cx},${cy} L${x},${y}"/></circle>`);
      parts.push(`<circle class="fx res${dim(t.id)}" r="2.4"><animateMotion dur="2.3s" begin="${(i * 0.6 + 0.8) % 2.3}s" repeatCount="indefinite" path="M${x},${y} L${cx},${cy}"/></circle>`);
    }
    t.agents.forEach((a, j) => {
      const spread = (j - (t.agents.length - 1) / 2) * 0.22;
      const [ax, ay] = at(R2, t.angle + spread);
      parts.push(`<line class="spoke agent${a.status === 'running' ? ' live' : ''}${dim(t.id)}" data-task="${esc(t.id)}" x1="${x}" y1="${y}" x2="${ax}" y2="${ay}"/>`);
    });
  });
  // The hub: this web, a star.
  parts.push(`
    <g class="hub">
      <circle class="fx hub-glow" cx="${cx}" cy="${cy}" r="190"/>
      <circle class="fx hub-ripple" cx="${cx}" cy="${cy}" r="52"/>
      <circle class="fx hub-ripple b" cx="${cx}" cy="${cy}" r="52"/>
      <circle class="fx hub-orbit" cx="${cx}" cy="${cy}" r="76"/>
      <circle class="fx hub-arc" cx="${cx}" cy="${cy}" r="66"/>
      <circle class="hub-ring" cx="${cx}" cy="${cy}" r="52"/>
      <g transform="translate(${cx - 16} ${cy - 16}) scale(1.35)" class="hub-logo">
        <line x1="6" y1="6" x2="18" y2="8"/><line x1="6" y1="6" x2="18" y2="18"/>
        <circle cx="6" cy="6" r="3.2"/><circle cx="18" cy="8" r="3.2"/><circle cx="18" cy="18" r="3.2"/>
      </g>
      <text class="hub-name" x="${cx}" y="${cy + 86}">Agents Control</text>
      <text class="hub-sub" x="${cx}" y="${cy + 104}">${g.hub.tasks} card${g.hub.tasks === 1 ? '' : 's'} · ${g.hub.running} agent${g.hub.running === 1 ? '' : 's'} running${g.hidden ? ` · +${g.hidden} not shown` : ''}</text>
    </g>`);
  // The cards and their agents.
  // Labels never sit on a spoke: a node near the top or bottom has its label beside it, on its outer side (left of a node
  // on the left half, so two neighbours' labels do not meet), a node at a side has it below.
  const labelAt = (x, y, angle, r) => {
    if (Math.abs(Math.sin(angle)) <= 0.6) return { anchor: 'middle', x, y1: y + r + 18, y2: y + r + 33 };
    const left = Math.cos(angle) < -0.05;
    return { anchor: left ? 'end' : 'start', x: left ? x - r - 10 : x + r + 10, y1: y - 2, y2: y + 14 };
  };
  const RING = 2 * Math.PI * 37; // the progress ring's circumference
  for (const t of g.tasks) {
    const [x, y] = at(R1, t.angle);
    const lab = labelAt(x, y, t.angle, 40);
    const ph = phaseOf(t.status);
    const queued = t.queued || t.status === 'todo';
    parts.push(`
      <g class="task-node${t.agents.length ? ' live' : ''}${queued ? ' queued' : ''}${dim(t.id)}" data-task="${esc(t.id)}" data-status="${esc(t.status)}" style="--c:${ph.color};--r:${ph.ring};--core:url(#cr-core-${ph.key});--halo:url(#cr-halo-${ph.key})">
        <title>${esc(`${t.title}\n${COLUMNS[t.status][1]}${t.queued ? ' (queued)' : ''} · ${t.priority}${t.hold ? ' · needs input' : ''}`)}</title>
        ${queued ? '' : `<circle class="fx halo" cx="${x}" cy="${y}" r="56"/>
        <circle class="fx track" cx="${x}" cy="${y}" r="37"/>
        <circle class="fx prog" cx="${x}" cy="${y}" r="37" stroke-dasharray="${(RING * progressOf(t.status)).toFixed(1)} ${RING.toFixed(1)}"/>`}
        <circle class="ring" cx="${x}" cy="${y}" r="30"/>
        <text class="id" x="${x}" y="${y + 4}">${esc(t.id.slice(0, 8))}</text>
        <circle class="state-dot" cx="${x + 24}" cy="${y - 24}" r="5"/>
        <text class="label" x="${lab.x}" y="${lab.y1}" text-anchor="${lab.anchor}">${esc(clip(t.title, 26))}</text>
        <text class="state" x="${lab.x}" y="${lab.y2}" text-anchor="${lab.anchor}">${esc(COLUMNS[t.status][1])}${t.queued ? ' · queued' : ''}${esc(waitingFor(t))}</text>
      </g>`);
    t.agents.forEach((a, i) => {
      const spread = (i - (t.agents.length - 1) / 2) * 0.22;
      const [ax, ay] = at(R2, t.angle + spread);
      const al = labelAt(ax, ay, t.angle + spread, 22);
      const model = shortModel([`${a.model ?? ''}${a.effort ? `:${a.effort}` : ''}`]) || 'default';
      parts.push(`
        <g class="agent-node${dim(t.id)}" data-run="${esc(a.runId)}" data-task="${esc(t.id)}" data-status="${esc(a.status)}">
          <title>${esc(`${KIND_LABEL[a.kind] ?? a.kind} · round ${a.round}\n${a.model ?? 'default'}${a.effort ? `:${a.effort}` : ''} · ${a.status} since ${new Date(a.startedAt).toLocaleTimeString()}\nClick to watch its log`)}</title>
          ${a.status === 'running' ? `<circle class="fx ripple" cx="${ax}" cy="${ay}" r="22"/>` : ''}
          <circle class="fx halo" cx="${ax}" cy="${ay}" r="34"/>
          <circle class="fx spin" cx="${ax}" cy="${ay}" r="29"/>
          <circle class="ring" cx="${ax}" cy="${ay}" r="22"/>
          <text class="id" x="${ax}" y="${ay + 4}">${esc(KIND_SHORT[a.kind] ?? a.kind.slice(0, 5))}</text>
          <circle class="state-dot" cx="${ax + 16}" cy="${ay - 16}" r="4"/>
          <text class="label" x="${al.x}" y="${al.y1}" text-anchor="${al.anchor}">${esc(KIND_LABEL[a.kind] ?? a.kind)}${a.round > 1 ? ` · round ${a.round}` : ''}</text>
          <text class="state agent-model" x="${al.x}" y="${al.y2}" text-anchor="${al.anchor}">${esc(model)}${a.status === 'paused' ? ' · paused' : ''}</text>
        </g>`);
    });
  }
  const empty = g.tasks.length ? '' : `<text class="hub-sub" x="${cx}" y="${cy + 130}">No card in the workflow: add one on the Kanban</text>`;
  $('#cr-graph').innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Agents Control: cards and their agents">${parts.join('')}${empty}</svg>`;
  syncGraph2d();
}

$('#cr-graph').addEventListener('click', (e) => {
  const agent = e.target.closest('.agent-node');
  if (agent) return openLog(allRuns.find((r) => r.id === agent.dataset.run), tasks.find((t) => t.id === agent.dataset.task));
  const node = e.target.closest('.task-node');
  if (node) openDialog(tasks.find((t) => t.id === node.dataset.task));
});

// ---------- 3D topology: the board, its cards, their agents, the agents' sub-agents and tools ----------
let graphMode = localStorage.getItem('ct-graph-mode') === '2d' ? '2d' : '3d';
let callFilter = localStorage.getItem('ct-call-filter') === 'all' ? 'all' : 'active'; // the 3D view's tool calls
let toolsByRun = new Map(); // runId -> GET /api/runs/:id/tools, for the running agents
let controlLogSource = null;
const CONTROL_LOG_LINES = 10;
let focusId = null; // the card whose branch is spotlighted (a FOCUS chip), or null
const TOOL_WINDOW = 5 * 60 * 1000;
const lastLogAt = new Map(); // task id -> when its newest live-log line was logged (ms), for the topology's particle speed
let toolTimes = []; // when each tool call in the live log happened (the last 5 minutes), for the stat tiles
let runningAgents = 0;
const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const isPhone = () => window.matchMedia('(max-width: 640px)').matches;

// The stat tiles: running agents, tool calls in the last 5 minutes and their rhythm
// (12 buckets of 25 s) from the live log's own timestamps.
function renderStats() {
  const now = Date.now();
  toolTimes = toolTimes.filter((t) => now - t < TOOL_WINDOW);
  const buckets = Array.from({ length: 12 }, () => 0);
  for (const t of toolTimes) buckets[Math.min(11, Math.floor((now - t) / 25000))]++;
  const peak = Math.max(1, ...buckets);
  const pts = buckets.reverse().map((c, i) => `${i * 10},${(22 - (c / peak) * 20).toFixed(1)}`).join(' ');
  $('#cr-stats').innerHTML = `
    <div class="cr-stat"><b>${runningAgents}</b><span>Running agents</span></div>
    <div class="cr-stat calls"><b>${toolTimes.length}</b><span>tool calls · 5m</span></div>
    <div class="cr-stat spark"><svg viewBox="0 0 110 24" aria-hidden="true"><polyline points="${pts}"/></svg><span>activity</span></div>`;
}

// FOCUS chips, one per running card: a click spotlights that card's branch (the others dim) and its log lines.
function renderFocus(g) {
  const live = g.tasks.filter((t) => t.agents.length > 0);
  if (focusId && !live.some((t) => t.id === focusId)) focusId = null;
  $('#cr-focus').innerHTML = live.map((t) => `<button type="button" data-focus="${esc(t.id)}" aria-pressed="${focusId === t.id}" style="--c:${phaseOf(t.status).color}">${esc(t.id.slice(0, 8))}</button>`).join('');
}
$('#cr-focus').addEventListener('click', (e) => {
  const id = e.target.closest('[data-focus]')?.dataset.focus;
  if (!id) return;
  focusId = focusId === id ? null : id;
  renderControl();
});
const dimLog = () => $('#cr-live-lines').querySelectorAll('[data-task]').forEach((r) => r.classList.toggle('dim', !!focusId && r.dataset.task !== focusId));

// A new log line for card X: its tool node (3D) / running agent (2D) fires a burst ring.
function burst2d(taskId) {
  const svg = $('#cr-graph svg');
  if (!svg) return;
  const nodes = svg.querySelectorAll(`.agent-node[data-task="${CSS.escape(taskId)}"][data-status="running"] .ring`);
  for (const ring of nodes.length ? nodes : svg.querySelectorAll(`.task-node[data-task="${CSS.escape(taskId)}"] .ring`)) {
    const c = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    c.setAttribute('class', 'fx burst');
    c.setAttribute('cx', ring.getAttribute('cx'));
    c.setAttribute('cy', ring.getAttribute('cy'));
    c.setAttribute('r', '12');
    c.addEventListener('animationend', () => c.remove());
    svg.append(c);
  }
}

const DIRS = { tool: ['→', 'call'], res: ['←', 'result'], err: ['←', 'result'], think: ['…', 'think'] };

// A pinned row per card whose agent is still waiting on a background task: outside the log lines, so their fading never touches it.
// Rebuilt on every log event and on every board refresh; a card without an agent is dropped.
function renderWaiting() {
  const live = new Set(tasks.map((t) => runsByTask.get(t.id)).filter((r) => ['running', 'paused'].includes(r?.status)).map((r) => `${r.taskId}:${r.kind}`));
  const now = Date.now();
  const rows = [];
  for (const id of bg.keys()) {
    if (!live.has(id)) { if (tasks.length) bg.clear(id); continue; }
    for (const w of bg.waiting(id, now)) {
      const row = document.createElement('div');
      row.dataset.task = id.split(':')[0];
      const elapsed = w.ms === null ? '' : fmtDur(w.ms);
      const what = document.createElement('span');
      what.textContent = `${id.slice(0, 8)} · ⏳ waiting on background: ${w.description}`;
      row.append(what);
      if (elapsed) {
        const time = document.createElement('span');
        time.textContent = ` · ${elapsed}`;
        row.append(time);
      }
      row.title = `${what.textContent}${elapsed ? ` · ${elapsed}` : ''}`;
      rows.push(row);
    }
  }
  $('#cr-live-wait').replaceChildren(...rows);
}

function showControlLog(show) {
  $('#cr-live-log').hidden = !show;
  if (!show) {
    controlLogSource?.close();
    controlLogSource = null;
    $('#cr-live-pill').hidden = true;
    return;
  }
  if (controlLogSource) return;
  const term = $('#cr-live-lines');
  term.replaceChildren();
  let openedAt = 0;
  controlLogSource = new EventSource('/api/runs/log');
  controlLogSource.onopen = () => { // A reconnect starts with a fresh tail (and a fresh count).
    term.replaceChildren();
    toolTimes = [];
    openedAt = Date.now();
    $('#cr-live-pill').hidden = false;
  };
  controlLogSource.onerror = () => { $('#cr-live-pill').hidden = true; };
  controlLogSource.onmessage = (e) => {
    const { taskId, kind, raw } = JSON.parse(e.data);
    let ev = null;
    try { ev = JSON.parse(raw); } catch { /* a raw line */ }
    const ts = Number.isFinite(ev?._ts) ? ev._ts : null;
    // The tail the server replays on connect is history: only a line logged just now animates (no _ts: once the tail has settled).
    const fresh = ts !== null ? Date.now() - ts < 5000 : Date.now() - openedAt > 1000;
    if (ts !== null || fresh) lastLogAt.set(taskId, Math.max(lastLogAt.get(taskId) ?? 0, ts ?? Date.now()));
    const calls = (ev?.message?.content ?? []).filter((c) => c.type === 'tool_use').length;
    for (let i = 0; i < calls; i++) toolTimes.push(ts ?? Date.now());
    if (calls) renderStats();
    const tag = `[${taskId.slice(0, 8)} · ${KIND_NAME[kind] ?? kind}]`;
    const color = phaseOf(tasks.find((t) => t.id === taskId)?.status).color;
    const rows = [];
    for (const [cls, text, time] of logLines(raw, `${taskId}:${kind}`)) {
      const [arrow, dirClass] = DIRS[cls] ?? ['', ''];
      for (const line of text.split('\n').slice(-CONTROL_LOG_LINES)) {
        const row = document.createElement('div');
        row.className = `t-${cls}${fresh ? ' fresh' : ''}${focusId && focusId !== taskId ? ' dim' : ''}`;
        row.dataset.task = taskId;
        const clock = document.createElement('span');
        clock.className = 't-time';
        clock.textContent = time;
        const chip = document.createElement('span');
        chip.className = 'lg-chip';
        chip.style.setProperty('--c', color);
        chip.textContent = taskId.slice(0, 8);
        const dir = document.createElement('span');
        dir.className = `lg-dir ${dirClass}`;
        dir.textContent = arrow;
        const content = document.createElement('span');
        const full = `${tag} ${line}`;
        content.textContent = line.replace(/^\s*[→←…]\s*/, '');
        content.title = full;
        row.append(clock, chip, dir, content);
        rows.push(row);
      }
    }
    renderWaiting();
    if (!rows.length) return;
    // Newest on top: a message goes above the older ones, its own lines in reading order.
    term.prepend(...rows);
    while (term.childElementCount > CONTROL_LOG_LINES) term.lastElementChild.remove();
    if (fresh && !reducedMotion()) (graphMode === '3d' ? topo3d.burst(taskId) : burst2d(taskId));
  };
}

const cssColor = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#888';
const toolColor = () => SPACE.tool; // every tool is lime (a failed call is red)

// Phone (<=640px): the free band inside `el` (the graph's frame) between the stat strip / view switch at the top and the work summary
// (above the FOCUS chips) at the bottom, as [top, bottom] px from el's top; the graph is centred in it. null elsewhere (desktop unchanged).
function topoBand(el) {
  if (!isPhone()) return null;
  const box = el.getBoundingClientRect();
  const head = Math.max($('#cr-stats').getBoundingClientRect().bottom, $('#cr-views').getBoundingClientRect().bottom, $('.cr-calls')?.getBoundingClientRect().bottom ?? 0);
  const foot = $('#control-summary').getBoundingClientRect().top;
  return foot > head ? [head - box.top, foot - box.top] : null;
}
// The 2D graph: the same band, by sizing its svg to it (the viewBox is centred in the svg).
function syncGraph2d() {
  const svg = $('#cr-graph svg');
  if (!svg) return;
  svg.style.cssText = '';
  const b = topoBand($('#cr-graph'));
  if (!b) return;
  svg.style.height = `${b[1] - b[0]}px`;
  svg.style.marginTop = `${b[0]}px`;
  // The viewBox is centred, not the drawn nodes and labels: shift the svg so the content's own box is centred.
  let lo = Infinity, hi = -Infinity;
  svg.querySelectorAll('text, circle:not(.fx)').forEach((n) => {
    const r = n.getBoundingClientRect();
    if (r.height) { lo = Math.min(lo, r.top); hi = Math.max(hi, r.bottom); }
  });
  if (hi < lo) return;
  const g = $('#cr-graph').getBoundingClientRect().top;
  svg.style.transform = `translateY(${centreShift(b, [lo - g, hi - g])}px)`;
}
window.addEventListener('resize', syncGraph2d);
new ResizeObserver(syncGraph2d).observe($('#cr-topo-card'));

const topo3d = createTopology3D($('#cr-3d'), {
  tooltip: $('#cr-tip'),
  band: () => topoBand($('#cr-3d')),
  compact: isPhone,
  // The page's own colours and fonts, so the 3D view looks like the rest of the board.
  palette: {
    surface: cssColor('--surface-1'), ring: cssColor('--border-strong'), text: cssColor('--text-primary'), textSub: cssColor('--text-sub'),
    hint: cssColor('--text-hint'), spoke: cssColor('--blue'), lime: cssColor('--lime'), blue: cssColor('--blue'),
    mono: cssColor('--font-mono'), font: cssColor('--font-body'),
  },
  onPick: (n) => {
    if (n.payload.type === 'task') openDialog(tasks.find((t) => t.id === n.payload.id));
    else openLog(allRuns.find((r) => r.id === n.payload.runId), tasks.find((t) => t.id === n.payload.taskId));
  },
});

// One seeded sky for both views, built once: the CSS twinkles and drifts it.
skyShadows(1560, 1000).forEach((shadow, i) => { $('#cr-sky').children[i].style.boxShadow = shadow; });

// The 3D model, from the same cards and agents as the 2D graph, plus each running agent's tools and sub-agents.
function topologyModel() {
  const g = graphModel(tasks, allRuns);
  const nodes = [{ id: 'hub', kind: 'hub', label: 'Agents Control', sub: `${g.hub.tasks} cards · ${g.hub.running} agents running`, color: SPACE.sunRipple, size: 34 }];
  // One node per tool call (Bash 14 times = 14 nodes). "Active" shows only the calls still running; "All" also the
  // finished ones (the newest the server keeps) and a node counting the older ones. A failed call is red.
  const toolNodes = (ownerId, holder, task) => {
    const calls = holder.history.filter((c) => callFilter === 'all' || c.active);
    const out = calls.map((c) => ({
      id: `${ownerId}|call|${c.id}`, kind: 'tool', parent: ownerId, task, label: c.name, sub: c.detail.slice(0, 28),
      color: c.failed ? SPACE.fail : toolColor(), size: c.active ? 6 : 4.5, live: c.active, recent: c.recent,
      tip: `${c.name} · ${c.active ? (c.background ? 'running in the background' : 'running') : c.failed ? 'failed' : 'done'}\n${c.detail || '(no input)'}`,
    }));
    if (callFilter === 'all' && holder.earlier > 0) {
      out.unshift({ id: `${ownerId}|earlier`, kind: 'tool', parent: ownerId, task, label: `+${holder.earlier} earlier`, color: SPACE.hint, size: 5, tip: `${holder.earlier} older calls, not drawn one by one` });
    }
    return out;
  };
  for (const t of topologyTasks(g.tasks, callFilter)) {
    const state = COLUMNS[t.status][1];
    nodes.push({
      id: t.id, kind: 'task', parent: 'hub', task: t.id, label: t.id.slice(0, 8), sub: `${state}${t.queued ? ' · queued' : ''}`,
      color: phaseOf(t.status).color, phase: phaseOf(t.status), progress: progressOf(t.status), queued: t.queued || t.status === 'todo',
      size: 15, live: t.agents.length > 0, logAt: lastLogAt.get(t.id), payload: { type: 'task', id: t.id }, tip: `${t.title}\n${state}${waitingFor(t)}`,
    });
    for (const a of t.agents) {
      const model = shortModel([`${a.model ?? ''}${a.effort ? `:${a.effort}` : ''}`]) || 'default';
      nodes.push({
        id: a.runId, kind: 'agent', parent: t.id, task: t.id, label: KIND_LABEL[a.kind] ?? a.kind, sub: `${model}${a.round > 1 ? ` · R${a.round}` : ''}`,
        color: a.status === 'paused' ? phaseOf('verify').color : SPACE.agent, size: 10, live: a.status === 'running',
        payload: { type: 'agent', runId: a.runId, taskId: t.id }, tip: `${KIND_LABEL[a.kind] ?? a.kind} · ${model} · ${a.status}\nclick to watch its log`,
      });
      const tr = toolsByRun.get(a.runId);
      if (!tr) continue;
      nodes.push(...toolNodes(a.runId, tr, t.id));
      for (const s of tr.subagents) {
        const sid = `${a.runId}|sub|${s.id}`;
        nodes.push({
          id: sid, kind: 'subagent', parent: a.runId, task: t.id, label: s.type, sub: s.description, color: SPACE.subagent, size: 8,
          live: !s.done, dim: s.done, tip: `sub-agent ${s.type}${s.model ? ` · ${s.model}` : ''}\n${s.description}${s.done ? '\n(done)' : ''}`,
        });
        nodes.push(...toolNodes(sid, s, t.id));
      }
    }
  }
  return { nodes };
}

// Only the running agents' tools are fetched, and only while the 3D view is on screen.
async function loadTools() {
  const live = allRuns.filter((r) => r.status === 'running' || r.status === 'paused');
  const got = await Promise.all(live.map((r) => api('GET', `/runs/${r.id}/tools`).then((x) => [r.id, x]).catch(() => null)));
  toolsByRun = new Map(got.filter(Boolean));
}

$('#cr-views').addEventListener('click', async (e) => {
  const mode = e.target.closest('[data-mode]')?.dataset.mode;
  const calls = e.target.closest('[data-calls]')?.dataset.calls;
  if (mode && mode !== graphMode) {
    graphMode = mode;
    localStorage.setItem('ct-graph-mode', mode);
    if (mode === '3d') await loadTools();
  } else if (calls && calls !== callFilter) {
    callFilter = calls;
    localStorage.setItem('ct-call-filter', calls);
  } else return;
  renderControl();
});
window.addEventListener('hashchange', () => {
  if (currentView() !== 'control') {
    topo3d.stop();
    showControlLog(false);
  }
});

// ---------- Dialog: input (left) ----------

function buildForm() {
  form.elements.status.innerHTML = meta.statuses.map(s => `<option value="${esc(s)}">${esc(COLUMNS[s][1])}</option>`).join('');
  for (const priority of meta.priorities) $('#filter-priority').add(new Option(priority, priority));
  form.priority.innerHTML = meta.priorities.map((p) => `<option value="${p}">${p}</option>`).join('');
  const modelOptions = optionsHtml(meta.models, esc);
  const effortOptions = optionsHtml(meta.efforts, esc);
  $('#role-grid').innerHTML = ROLES.map(([role, label]) => `
    <label>${label} Model<select name="${role}Model">${modelOptions}</select></label>
    <label>Effort<select name="${role}Effort">${effortOptions}</select></label>`).join('');
  for (const [role, label] of ROLES) {
    form.elements[`${role}Model`].options[0].text = role === 'coding' ? 'Claude default' : 'Opus 5.6';
    const effort = form.elements[`${role}Effort`];
    effort.options[0].text = 'Default';
    effort.setAttribute('aria-label', `${label} effort`);
  }
}

const NEW_TASK_DEFAULTS = { priority: 'normal', verificationModel: 'claude-opus-5-6', verificationEffort: 'medium', prModel: 'claude-opus-5-6' };

function renderAgentSummary() {
  const fields = form.elements;
  const pr = fields.prModel.value.toLowerCase().replace(/^.*[/:]/, '');
  const fallback = pr && !/^(claude|opus|sonnet|haiku|fable|agy-(opus|sonnet))\b/.test(pr);
  $('#review-fallback').hidden = !fallback;
  if (!meta.runnerEnabled && !$('#agent-settings').open) {
    $('#agent-summary').textContent = 'Agents off. Settings are saved for later.';
    return;
  }
  $('#agent-summary').innerHTML = ROLES.map(([role, label]) => {
    const useDefault = role === 'pr' && fallback;
    const selected = fields[`${role}Model`].value;
    const model = (!useDefault && selected) || NEW_TASK_DEFAULTS[`${role}Model`] || 'Claude default';
    const effort = useDefault ? '' : fields[`${role}Effort`].value || (role === 'verification' && !selected ? NEW_TASK_DEFAULTS.verificationEffort : '');
    const name = model.replace(/^claude-\w+-(\d+)-(\d+)$/, (_, major, minor) => `${badgeModel(model)} ${major}.${minor}`);
    const level = effort ? ` · ${effort}` : model === 'Claude default' ? '' : ' · default effort';
    return `<span><b>${label}</b> ${esc(name + level)}${useDefault ? ' (fallback)' : ''}</span>`;
  }).join('');
}
$('#role-grid').addEventListener('change', renderAgentSummary);
$('#agent-settings').addEventListener('toggle', renderAgentSummary);
const FORM_FIELDS =['title', 'repository', 'priority', 'description', ...ROLES.flatMap(([r]) => [`${r}Model`, `${r}Effort`])];
const taskValues = () => Object.fromEntries((editingId ? [...FORM_FIELDS, 'status'] : FORM_FIELDS).map(f => [f, form.elements[f].value]));
let originalTask, initialValues, createKey;
const draftDialog = $('#draft-dialog');
const draftKey = () => 'ct-draft-' + (editingId ?? 'new');
const draftStatus = $('#draft-status');

function clearDraft() {
  try { sessionStorage.removeItem(draftKey()); } catch { /* Browser storage disabled. */ }
  draftStatus.hidden = true;
}

function storeDraft() {
  const patch = changes(initialValues, taskValues());
  if (!Object.keys(patch).length) return clearDraft();
  // Retain the original values of edited fields so recovery cannot overwrite a concurrent edit.
  const expected = Object.fromEntries(Object.keys(patch).map(key => [key, originalTask[key]]));
  try {
    sessionStorage.setItem(draftKey(), JSON.stringify({ patch, expected, createKey }));
    return true;
  } catch {
    draftStatus.hidden = false;
    draftStatus.textContent = 'Draft storage unavailable. Keep this window open until you save.';
    return false;
  }
}

function restoreDraft() {
  draftStatus.hidden = true;
  let draft;
  try { draft = JSON.parse(sessionStorage.getItem(draftKey())); } catch { return; }
  if (!draft) return;
  for (const key of Object.keys(initialValues)) {
    if (!Object.hasOwn(draft.patch, key)) continue;
    const field = form.elements[key];
    if (field.tagName === 'SELECT') keepStoredOption(field, draft.patch[key], x => new Option(x, x));
    field.value = draft.patch[key];
    if (editingId) originalTask[key] = draft.expected[key];
  }
  if (!editingId) createKey = draft.createKey;
  draftStatus.hidden = false;
  draftStatus.textContent = 'Draft restored from this tab. Review before saving.';
}

function requestClose() {
  if (form.inert) return;
  clearAction();
  renderActions();
  const kept = storeDraft();
  if (kept === undefined) return dialog.close();
  draftDialog.returnValue = '';
  draftDialog.querySelector('[value=keep]').hidden = !kept;
  $('#draft-note').textContent = kept ? 'A draft stays in this tab until you save, discard it or close the tab.' : 'Storage unavailable. Discarding will lose your changes.';
  draftDialog.showModal();
}
draftDialog.addEventListener('close', () => {
  if (draftDialog.returnValue === 'discard') clearDraft();
  if (['discard', 'keep'].includes(draftDialog.returnValue)) dialog.close();
});
form.addEventListener('input', storeDraft);

function updateStartLabel() {
  const dirty = Object.keys(changes(initialValues, taskValues())).length > 0;
  $('#start-task').textContent = dirty ? '▶ Save & Start' : '▶ Start';
  updateForceStartDialog();
}
function updateForceStartDialog() {
  const btn = $('#start-force');
  const task = editingId && tasks.find((t) => t.id === editingId);
  if (!task || !meta.runnerEnabled || meta.access === 'read' || form.elements.status.value !== task.status) {
    btn.hidden = true;
    return;
  }
  const preview = { ...task, ...taskValues(), status: form.elements.status.value };
  const info = forceStartInfo(preview, {
    run: startedRunOf(task.id), lastCoder: lastCoderByTask.get(task.id), tasks, settings, runner: runnerState?.runner, conditions: runnerState?.conditions,
    familyOf: (m) => (m ? quotaId(m) : 'claude'),
  });
  btn.hidden = !info;
  if (info) {
    const dirty = Object.keys(changes(initialValues, taskValues())).length > 0;
    btn.textContent = dirty ? '⚡ Save & Force start' : '⚡ Force start';
    btn.title = info.title;
    btn.setAttribute('aria-label', info.title);
  }
}
form.addEventListener('input', updateStartLabel);
form.elements.status.addEventListener('change', () => {
  $('#form-error').textContent = '';
  $('#start-task').hidden = !meta.runnerEnabled || originalTask.status !== 'todo' || form.elements.status.value !== 'todo';
  $('#start-override').hidden = true;
  updateForceStartDialog();
});

async function saveEdits(starting) {
  const values = taskValues();
  const patch = changes(initialValues, values);
  if (!Object.keys(patch).length) return;
  // A normal save can merge independent edits. Start needs the whole visible task to match.
  const expected = starting ? { ...originalTask, status: 'todo' }
    : Object.fromEntries(Object.keys(patch).map(key => [key, originalTask[key]]));
  const saved = await api('PATCH', `/tasks/${editingId}`, { ...patch, expected });
  openedAt = saved.updatedAt;
  clearDraft();
  originalTask = { ...originalTask, ...patch };
  initialValues = values;
  updateStartLabel();
  if (starting) showToast('Changes saved');
}

let openedAt;
function openDialog(task) {
  openedAt = task?.updatedAt;
  clearAction();
  editingId = task?.id ?? null;
  createKey = task ? null : crypto.randomUUID();
  $('#dialog-title').innerHTML = dialogTitleHtml(task, esc);
  $('#form-error').textContent = '';
  for (const f of FORM_FIELDS) {
    const v = task ? (task[f] ?? '') : (NEW_TASK_DEFAULTS[f] ?? '');
    // A stored value outside the list (an old alias) gets a temporary option so Save keeps it.
    if (form[f].tagName === 'SELECT') keepStoredOption(form[f], v, (x) => new Option(x, x));
    form[f].value = v;
  }
  $('#move-field').hidden = !task;
  $('#agent-settings').open = false;
  form.elements.status.value = task?.status ?? 'todo';
  originalTask = Object.fromEntries([...FORM_FIELDS, 'status'].map(f => [f, task?.[f] ?? '']));
  initialValues = taskValues();
  restoreDraft();
  renderAgentSummary();
  updateStartLabel();
  deleteBtn.hidden = !task;
  $('#start-task').hidden = !meta.runnerEnabled || task?.status !== 'todo' || form.elements.status.value !== 'todo';
  $('#start-override').hidden = true;
  renderRunDetail(task);
  showPaneTab('detail');
  dialog.showModal();
  if (meta.access === 'read') {
    for (const field of form.querySelectorAll('input, select, textarea')) field.disabled = true;
    $('#close-dialog').focus();
  } else form.title.focus();
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (form.inert || meta.access === 'read') return;
  form.inert = true;
  try {
    const creating = !editingId;
    const saved = await (creating ? api('POST', '/tasks', taskValues(), { 'Idempotency-Key': createKey }) : saveEdits(false));
    if (creating) resetFilters();
    clearDraft();
    dialog.close();
    await load();
    if (creating) {
      const selector = `.card[data-id="${CSS.escape(saved.id)}"]`;
      if (!board.querySelector(selector) && tasks.some(t => t.id === saved.id)) {
        search.value = saved.id;
        renderBoard(true);
      }
      const card = board.querySelector(selector);
      card?.focus();
      card?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      showToast(card ? 'Task created' : 'Task saved. Waiting for board refresh.');
    }
  } catch (err) {
    $('#form-error').textContent = err.message;
  } finally {
    form.inert = false;
  }
});

deleteBtn.addEventListener('click', async () => {
  if (form.inert || !editingId || !confirmAction('delete')) return;
  const runId = activeRunId();
  form.inert = true;
  $('#form-error').textContent = runId ? 'Waiting for agent to stop…' : '';
  try {
    const { deletedAt } = runId
      ? await api('POST', `/tasks/${editingId}/stop`, { runId, deleteAfterStop: true, expected: { ...originalTask, updatedAt: openedAt } })
      : await api('DELETE', `/tasks/${editingId}?updatedAt=${encodeURIComponent(openedAt)}`);
    offerUndo(editingId, deletedAt);
    clearDraft();
    dialog.close();
  } catch (err) {
    $('#form-error').textContent = err.message;
  } finally {
    form.inert = false;
    await load();
  }
});

let undoTimer;
function offerUndo(id, deletedAt) {
  const box = $('#undo-delete');
  const undo = $('#restore-task');
  clearTimeout(undoTimer);
  box.hidden = false;
  undo.disabled = false;
  undoTimer = setTimeout(() => { box.hidden = true; }, 14000);
  undo.onclick = async () => {
    clearTimeout(undoTimer);
    undo.disabled = true;
    try {
      await api('POST', `/tasks/${id}/restore`, { deletedAt });
      await load();
      showToast('Task restored');
    } catch (err) {
      showToast(err.message);
    } finally {
      box.hidden = true;
    }
  };
}

let toastTimer;
function showToast(message) {
  const toast = $('#toast');
  (document.querySelector('dialog[open]') ?? document.body).append(toast);
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4000);
}

// ---------- Settings page (#setting): one tab per section, plus the API docs ----------

const settingsForm = $('#settings-form');
let initialSettings;
const dirtyNotice = $('#settings-dirty');
function markSettings() {
  dirtyNotice.hidden = !initialSettings || (!settingsForm.querySelector(':invalid') &&
    !Object.keys(changes(initialSettings, readSettingsForm())).length);
}
settingsForm.addEventListener('input', markSettings);
settingsForm.addEventListener('change', markSettings);
window.addEventListener('beforeunload', e => {
  if (!dirtyNotice.hidden) {
    e.preventDefault();
    e.returnValue = true;
  }
});

// One block per repository; a stored one has its name read-only. Removing a stored one is remembered until Save.
const GATE_NAMES = ['quick', 'fast', 'light', 'full', 'build', 'e2e'];
let removedRepos = new Set();
const repoBlock = (name = '', p = {}) => `
  <div class="repo-block"${name ? ` data-stored="${esc(name)}"` : ''}>
    <label>Name<input data-f="name" placeholder="owner/repo" value="${esc(name)}"${name ? ' readonly' : ''}></label>
    <label>Path (main checkout)<input data-f="path" placeholder="/work/demo-app" value="${esc(p.path)}"></label>
    ${GATE_NAMES.map((g) => `<label>Gate ${g}<input data-g="${g}" value="${esc(p.gates?.[g])}"></label>`).join('')}
    <label>CI clone path<input data-f="ciPath" value="${esc(p.ciPath)}"></label>
    <label>Env file copied into each worktree<input data-f="envFile" placeholder=".env" value="${esc(p.envFile)}"></label>
    <label>Migrate command<input data-f="migrate" value="${esc(p.migrate)}"></label>
    <button type="button" class="btn" data-remove-repo>Remove</button>
  </div>`;
// One repository per tab: every block stays in the form (Save reads them all); only the chosen one shows.
let repoShown = 0;
function showRepos(index = repoShown) {
  const blocks = [...document.querySelectorAll('#repo-list .repo-block')];
  repoShown = Math.max(0, Math.min(index, blocks.length - 1));
  blocks.forEach((b, i) => { b.hidden = i !== repoShown; });
  $('#repo-tabs').innerHTML = blocks.map((b, i) => {
    const name = b.querySelector('[data-f=name]').value.trim();
    return `<button type="button" class="tab" data-repo-tab="${i}"${i === repoShown ? ' aria-current="page"' : ''}>${esc(name ? name.split('/').at(-1) : 'New repository')}</button>`;
  }).join('') + '<button type="button" class="tab" id="add-repo">+ Add</button>';
}
$('#repo-tabs').addEventListener('click', (e) => {
  if (e.target.closest('#add-repo')) {
    $('#repo-list').insertAdjacentHTML('beforeend', repoBlock());
    showRepos(document.querySelectorAll('#repo-list .repo-block').length - 1);
    markSettings();
    return;
  }
  const tab = e.target.closest('[data-repo-tab]');
  if (tab) showRepos(Number(tab.dataset.repoTab));
});
$('#repo-list').addEventListener('input', (e) => { if (e.target.matches('[data-f=name]')) showRepos(); });
$('#repo-list').addEventListener('click', (e) => {
  const block = e.target.closest('[data-remove-repo]')?.closest('.repo-block');
  if (!block) return;
  if (block.dataset.stored) removedRepos.add(block.dataset.stored);
  block.remove();
  showRepos();
  markSettings();
});

$('#setting-tabs').addEventListener('click', (e) => {
  const tab = e.target.closest('[data-stab]')?.dataset.stab;
  if (!tab) return;
  for (const t of $('#setting-tabs').querySelectorAll('[data-stab]')) {
    if (t.dataset.stab === tab) t.setAttribute('aria-current', 'page');
    else t.removeAttribute('aria-current');
  }
  for (const el of $('#view-setting').querySelectorAll(':scope > [data-stab], #settings-form > [data-stab]')) el.hidden = el.dataset.stab !== tab;
  settingsForm.hidden = tab === 'api';
});

// Fills the form from the stored settings: on entering #setting and on Undo changes.
async function fillSettings() {
  settingsReload = false;
  settingsForm.inert = true;
  try {
    await populateSettings();
    initialSettings = readSettingsForm();
    settingsUnavailable = false;
    const profiles = Object.values(settings.repositories);
    const ready = profiles.filter(p => p.gates?.fast && p.gates?.full).length;
    const missing = Object.entries(settings.repositories).map(([name, p]) => {
      const gates = ['fast', 'full'].filter(key => !p.gates?.[key]);
      return gates.length ? `<li>${esc(name)} · Missing gates: ${gates.join(', ')}</li>` : '';
    }).join('');
    $('#setup-checks').innerHTML = `
      <li>${meta.runnerEnabled ? 'Runner enabled. Agents can push and merge.' : 'Manual mode. Enable the runner only on a trusted machine.'}</li>
      <li><a href="#setting" data-settings="repos">Repositories</a> · ${profiles.length} connected. ${ready} with both fast and full test commands.</li>
      ${missing}
      <li><a href="#setting" data-settings="scheduler">Scheduler</a> · ${initialSettings.scheduler?.drain.enabled ? 'Drain is on. Eligible tasks can start automatically.' : 'Drain is off. Use Preview in Scheduler to check all eligible work before enabling it.'}</li>`;
    dirtyNotice.hidden = true;
  } catch (err) {
    settingsUnavailable = true;
    initialSettings = null;
    $('#settings-error').textContent = `Could not load settings. Retrying automatically. ${err.message}`;
  } finally {
    settingsForm.inert = false;
    $('#retry-settings').hidden = !settingsUnavailable;
    for (const pane of settingsForm.querySelectorAll('.pane')) pane.inert = settingsUnavailable;
    settingsForm.querySelector('[type=submit]').disabled = !initialSettings;
    if (meta.access === 'read') {
      for (const field of settingsForm.querySelectorAll('input, select, textarea, button:not([data-repo-tab])')) field.disabled = true;
    }
  }
}

async function populateSettings() {
  settings = await api('GET', '/settings');
  $('#settings-error').textContent = '';
  removedRepos = new Set();
  $('#repo-list').innerHTML = Object.entries(settings.repositories).map(([name, p]) => repoBlock(name, p)).join('');
  showRepos();
  $('#limit-grid').innerHTML = Object.entries(settings.limits).map(([state, limit]) => {
    const [step, name] = state === 'coding' ? ['Steps 1-3', 'In Coding Progress'] : COLUMNS[state];
    return `
    <label class="limit-row"><span><span class="muted">${step}</span> ${name}</span>
      <input type="number" name="${state}" min="1" step="1" placeholder="No limit" value="${limit ?? ''}"></label>`;
  }).join('') + `
    <label class="limit-row"><span>Total Queue Limit</span>
      <input type="number" name="queueLimit" min="1" step="1" placeholder="No limit" value="${settings.queueLimit ?? ''}"></label>
    <p class="hint">Counts every queued card across Steps 1-5. When it is full, no new task is taken from Todo; tasks already moving on are never refused.</p>`;
  $('#model-grid').innerHTML = Object.entries(settings.models).map(([model, on]) => {
    const mode = settings.authModes?.[model] ?? 'subscription';
    return `
    <div class="limit-row model-row">
      <label class="model-toggle"><input type="checkbox" name="model-${model}"${on ? ' checked' : ''}><span>${esc(MODEL_LABELS[model])}</span></label>
      <div class="segmented" role="radiogroup" aria-label="${esc(MODEL_LABELS[model])} auth mode">
        <label><input type="radio" name="auth-${model}" value="subscription"${mode !== 'api-key' ? ' checked' : ''}><span>Subscription</span></label>
        <label><input type="radio" name="auth-${model}" value="api-key"${mode === 'api-key' ? ' checked' : ''}><span>API key</span></label>
      </div>
    </div>`;
  }).join('');
  await loadAgentSettings();
}

// Scheduler, claim conditions and phone links: their own endpoints, saved with the rest of Settings.
const FAMILIES_UI = ['claude', 'codex', 'agy-gemini'];
const CLAIM_FIELDS = [
  ['maxParallel', 'Coding agents at once', 'min="1" step="1"', 'The most coding agents (Coders) running together, whatever the model; reviewers and Verifiers do not count. The board\'s In Coding Progress limit applies too (CODING-FULL). Drain starts no new card while either is reached.'],
  ['maxLoad', 'Max 1-min load', 'min="0.1" step="0.1"', 'Drain waits while the machine\'s 1-minute load average is above this (LOAD-HIGH). About the number of CPU cores is a busy machine.'],
  ['minFreeDiskGb', 'Min free disk (GB)', 'min="0" step="1"', 'Drain waits while free disk is below this (DISK-LOW): each card gets its own worktree, node_modules and build output.'],
  ['quotaDrainPercent', 'Drain a family over quota %', 'min="1" max="100" step="1"', 'A model family whose 5-hour or 7-day Token Checkup is over this percent gets no new card (QUOTA-DRAIN) while its running agents finish; Critical cards still start. An unread or stale reading blocks a claim too (QUOTA-UNKNOWN / QUOTA-STALE).'],
  ['quotaMaxPercent', 'Skip a family at quota %', 'min="1" max="100" step="1"', 'A model family whose 5-hour or 7-day Token Checkup reaches this percent gets no new card until it drops; Critical cards still start.'],
  ['quotaStopPercent', 'Stop a family\'s agents at quota %', 'min="1" max="100" step="1"', 'A running agent whose model family reaches this percent is stopped; its work is committed in its worktree first, so Retry continues from it. Other families and Critical cards keep running.'],
  ['queueHold', 'Hold claims above queued', 'min="0" step="1"', 'Drain claims no new card while any state has more than this many queued cards (QUEUE-HOLD), Critical too.'],
  ['stallMinutes', 'Agent stalled after (min)', 'min="1" step="1"', 'Check-up: a running agent whose log has not moved this long, and that has no process of its own working (a gate or suite), is marked STALLED on its card. Blank = off.'],
  ['stallHardMinutes', 'Stop a stalled agent after (min)', 'min="1" step="1"', 'Still quiet this long after STALLED (STALLED-HARD): the agent is stopped and Drain starts it again in the same worktree. Blank = never stop it.'],
  ['maxAttempts', 'Attempts before HOLD', 'min="1" step="1"', 'Drain starts a card again while its last run failed (or was stopped by the quota guard; a stalled agent is restarted in place and never counts) and it has had fewer attempts than this (a round-1 Coder counts the card\'s claims; a rework-round Coder, a Verifier or a reviewer counts its runs in the round); after that it goes on HOLD. Blank = only you retry.'],
  ['prStaleMinutes', 'PR stale after (min)', 'min="1" step="1"', 'A card in PR / Merge this long, or whose reviewer ended without merging, gets a PR-STALE alert. Blank = off.'],
];
const RESOURCE_FIELDS = [
  ['testWorkers', 'Test workers (vitest)', 'min="1" step="1"', 'Worker limit for unit tests in repositories that read AGENTS_CONTROL_VITEST_MAX_WORKERS. Suites keep their own file parallelism settings.'],
  ['mathThreads', 'Math threads (OMP / MKL / OpenBLAS)', 'min="1" step="1"', 'Threads each torch / numpy process may use. Without it every process takes every core.'],
  ['agentNice', 'Agent priority (nice 0-19)', 'min="0" max="19" step="1"', 'Higher = lower priority: the agent and the tests and builds it runs give the CPU to your apps (browser, terminal) first. 0 = normal.'],
];
// One settings row: the label, a description under it, and the control on the right.
const settingRow = (label, desc, control) => `<label class="limit-row"><span>${label}<small class="row-desc">${desc}</small></span>${control}</label>`;
async function loadAgentSettings() {
  $('#phone-links').replaceChildren();
  $('#phone-actions').hidden = !meta.phoneEnabled;
  if (meta.phoneEnabled) $('#phone-hint').textContent = 'Single-use links expire in 5 minutes. Generate replaces unused links. Read includes logs. Write can control this machine. Sessions last up to 12 hours.';
  $('#automation-fields').hidden = !meta.runnerEnabled;
  $('#board-only').hidden = meta.runnerEnabled;
  if (!meta.runnerEnabled) return;
  $('#dry-run-result').hidden = true;
  try {
    const [sched, claim] = await Promise.all([api('GET', '/scheduler'), api('GET', '/claim-conditions')]);
    $('#scheduler-grid').innerHTML = Object.entries(sched.jobs).map(([name, j]) => `
      <div class="limit-row model-row">
        <label class="model-toggle"><input type="checkbox" name="job-${name}"${j.enabled ? ' checked' : ''}><span>${name === 'checkup' ? 'Check-up' : 'Drain'}</span></label>
        <label class="inline">every <input type="number" name="every-${name}" min="10" max="86400" required step="1" value="${j.intervalSec}"> s</label>
        <button type="button" class="btn" data-run-job="${name}">Run ${name === 'drain' ? 'Drain once' : 'check-up'}</button>
      </div>`).join('') + settingRow('Keep Mac awake while Drain is on', 'The Mac does not sleep, even with the lid closed, so Drain keeps working. Requires CT_ENABLE_KEEP_AWAKE=1 and the sudoers rule in src/awake.js.',
      `<input type="checkbox" name="keep-awake"${sched.jobs.drain.keepAwake ? ' checked' : ''}>`);
    $('#claim-grid').innerHTML = `
      ${settingRow('Order', 'Which Todo card Drain starts first.', `<select name="claim-order">
        <option value="priority"${claim.order === 'priority' ? ' selected' : ''}>Critical first, then oldest</option>
        <option value="oldest"${claim.order === 'oldest' ? ' selected' : ''}>Oldest first</option></select>`)}
      ${settingRow('Minimum priority', 'Drain claims Todo cards at this priority or higher.', `<select name="claim-minPriority">
        <option value="">Any priority</option>
        ${meta.priorities.map((priority) => `<option value="${priority}"${claim.minPriority === priority ? ' selected' : ''}>${priority}</option>`).join('')}</select>`)}
      ${settingRow('Only these repositories', 'Drain claims cards of these repositories only (owner/repo, comma separated). Blank = every repository with a profile.',
        `<input name="claim-repositories" placeholder="All with a profile" value="${esc((claim.repositories ?? []).join(', '))}">`)}
      ${CLAIM_FIELDS.map(([k, label, attrs, desc]) => settingRow(label, desc, `<input type="number" name="claim-${k}" ${attrs} placeholder="Off" value="${claim[k] ?? ''}">`)).join('')}
      ${settingRow('New claims', 'Off is "no new tasks" mode: Drain still starts the reviews, verifications and rework of cards in flight, but claims no Todo card.', `<select name="claim-claimNew">
        <option value="true"${claim.claimNew !== false ? ' selected' : ''}>Claim Todo cards</option>
        <option value="false"${claim.claimNew === false ? ' selected' : ''}>Finish running work only</option></select>`)}
      ${settingRow('Claims left', 'Drain claims at most this many more cards, then finishes running work only. It counts down by itself; blank = unlimited. Saving leaves it alone unless you change this field.',
        `<input type="number" name="claim-claimBudget" min="0" step="1" placeholder="Unlimited" value="${claim.claimBudget ?? ''}">`)}
      ${FAMILIES_UI.map(f => settingRow(`${MODEL_LABELS[f]} agents at once`, 'Blank = no cap. Zero blocks new claims for this family.',
        `<input type="number" name="cap-${f}" min="0" step="1" placeholder="No cap" value="${claim.familyCaps?.[f] ?? ''}">`)).join('')}
      ${settingRow('Step 4 pass score (0-10)', 'The verifier\'s score a round needs to go on to the PR; below it the card goes back to Implement.',
        `<input type="number" name="claim-passScore" min="0" max="10" step="0.5" required value="${claim.passScore}">`)}
      ${settingRow('Step 4 rounds before HOLD', 'How many verify rounds a card may fail before it stops on HOLD for you.',
        `<input type="number" name="claim-maxRounds" min="1" step="1" required value="${claim.maxRounds}">`)}`;
    $('#resource-grid').innerHTML = RESOURCE_FIELDS.map(([k, label, attrs, desc]) => settingRow(label, desc, `<input type="number" name="claim-${k}" ${attrs} placeholder="Off" value="${claim[k] ?? ''}">`)).join('');
  } catch (err) {
    $('#scheduler-grid').innerHTML = `<p class="error">${esc(err.message)}</p>`;
    throw err;
  }
}

$('#phone-issue').addEventListener('click', async () => {
  try {
    const links = await api('GET', '/auth');
    $('#phone-links').innerHTML = links.lanIps.length
      ? ['read', 'write'].map((k) => links[k].map((u) => `<div><span class="pill">${k}</span> <code>${esc(u)}</code></div>`).join('')).join('')
      : '<p class="hint">No LAN address found.</p>';
  } catch (err) {
    $('#phone-links').textContent = err.message;
  }
});

$('#phone-rotate').addEventListener('click', async () => {
  if (!confirm('Disconnect all phones, invalidate links and replace both API tokens?')) return;
  try {
    await api('POST', '/auth/rotate', {});
    $('#phone-links').textContent = 'All phone access revoked. Generate new links to reconnect.';
  } catch (err) {
    $('#phone-links').textContent = err.message;
  }
});

function readAgentSettings() {
  if (!meta.runnerEnabled) return {};
  const f = settingsForm.elements;
  const numOrNull = (v) => (v === '' ? null : Number(v));
  const jobs = Object.fromEntries(['checkup', 'drain'].filter((n) => f[`job-${n}`]).map((n) => [n, { enabled: f[`job-${n}`].checked, intervalSec: Number(f[`every-${n}`].value) }]));
  if (jobs.drain && f['keep-awake']) jobs.drain.keepAwake = f['keep-awake'].checked;
  const repos = f['claim-repositories'].value.split(',').map((s) => s.trim()).filter(Boolean);
  const claimConditions = {
    order: f['claim-order'].value,
    minPriority: f['claim-minPriority'].value || null,
    repositories: repos.length ? repos : null,
    maxParallel: Number(f['claim-maxParallel'].value) || 1,
    ...Object.fromEntries(CLAIM_FIELDS.slice(1).map(([k]) => [k, numOrNull(f[`claim-${k}`].value)])),
    claimNew: f['claim-claimNew'].value === 'true',
    claimBudget: numOrNull(f['claim-claimBudget'].value),
    familyCaps: Object.fromEntries(FAMILIES_UI.map((fam) => [fam, numOrNull(f[`cap-${fam}`].value)])),
    passScore: Number(f['claim-passScore'].value),
    maxRounds: Number(f['claim-maxRounds'].value),
    ...Object.fromEntries(RESOURCE_FIELDS.map(([k]) => [k, numOrNull(f[`claim-${k}`].value)])),
  };
  return { scheduler: jobs, claimConditions };
}

const onceDialog = $('#run-once');
const runConfirm = $('#run-confirm');
const runCancel = $('#run-cancel');
let previewToken, previewRequest;
function planText(r) {
  const labels = { review: 'Review & merge', verify: 'Verify', rework: 'Rework', coding: 'Coding', 'quota stop': 'Quota stop' };
  const lines = [r.plan.length ? `${r.plan.length} planned actions` : 'No eligible actions'];
  for (const item of r.plan) {
    const pr = item.target ? ` #${item.target.pullRequestNumber} · ${item.target.head || 'unavailable'}` : '';
    lines.push(`${labels[item.role ?? item.action]} · ${item.title} (${item.id.slice(0, 8)}) · ${item.repository ?? ''}${pr}`);
  }
  for (const b of r.blockers) lines.push(`New claims blocked · ${claimLabel(b.reason)}${b.value != null ? ` (${b.value}/${b.limit})` : ''}`);
  for (const skip of r.skipped.slice(0, 20)) lines.push(`Skip ${skip.title} · ${claimLabel(skip.reason)}`);
  if (r.skipped.length > 20) lines.push(`${r.skipped.length - 20} more skipped`);
  return lines.join('\n');
}

async function previewOnce(confirming) {
  const request = Symbol();
  if (confirming) previewRequest = request;
  const out = confirming ? $('#run-plan') : $('#dry-run-result');
  if (confirming) {
    previewToken = null;
    runConfirm.disabled = true;
    $('#run-error').textContent = '';
    onceDialog.showModal();
  }
  out.hidden = false;
  out.textContent = 'Checking eligible work…';
  try {
    const result = await api('POST', '/claim/dry-run', {});
    if (confirming && request !== previewRequest) return;
    out.textContent = planText(result);
    if (confirming && onceDialog.open) {
      previewToken = result.token;
      runConfirm.disabled = !result.plan.length;
    }
  } catch (err) {
    if (!confirming || request === previewRequest) out.textContent = err.message;
  }
}

$('#dry-run').addEventListener('click', () => previewOnce(false));
runCancel.addEventListener('click', () => onceDialog.close());
onceDialog.addEventListener('cancel', e => { if (runCancel.disabled) e.preventDefault(); });
runConfirm.addEventListener('click', async () => {
  if (runConfirm.disabled || !previewToken) return;
  runConfirm.disabled = runCancel.disabled = true;
  try {
    const { jobs } = await api('POST', '/scheduler/drain/run', { token: previewToken });
    const { lastResult: r, lastError } = jobs.drain;
    if (lastError) throw new Error(lastError);
    const out = $('#dry-run-result');
    out.hidden = false;
    out.textContent = `Started · ${r.reviews.length} reviews · ${r.verifies.length} verifications · ${r.reworks.length} reworks · ${r.started.length} claims · ${r.quotaStops.length} quota stops`;
    onceDialog.close();
    await Promise.all([load(), loadRunner()]);
  } catch (err) {
    $('#run-error').textContent = err.message;
  } finally {
    runCancel.disabled = false;
  }
});
$('#scheduler-grid').addEventListener('click', async e => {
  const job = e.target.closest('[data-run-job]')?.dataset.runJob;
  if (!job) return;
  if (job === 'drain') return previewOnce(true);
  try {
    const s = await api('POST', '/scheduler/checkup/run', {});
    showToast(s.jobs.checkup.lastError ?? 'Check-up complete');
    await Promise.all([load(), loadRunner()]);
  } catch (err) {
    showToast(err.message);
  }
});
function readSettingsForm() {
  const numOrNull = (v) => (v === '' ? null : Number(v));
  const limits = Object.fromEntries(Object.keys(settings.limits).map((state) => [state, numOrNull(settingsForm.elements[state].value)]));
  const models = Object.fromEntries(Object.keys(settings.models).map((model) => [model, settingsForm.elements[`model-${model}`].checked]));
  const authModes = Object.fromEntries(Object.keys(settings.models).map((model) => [model, settingsForm.elements[`auth-${model}`].value]));
  const queueLimit = numOrNull(settingsForm.elements.queueLimit.value);
  const repositories = Object.fromEntries([...removedRepos].map((name) => [name, null]));
  for (const block of document.querySelectorAll('#repo-list .repo-block')) {
    const val = (sel) => block.querySelector(sel).value.trim();
    const gates = Object.fromEntries(GATE_NAMES.map((g) => [g, val(`[data-g=${g}]`)]).filter(([, command]) => command));
    repositories[val('[data-f=name]')] = { path: val('[data-f=path]'), gates, ciPath: val('[data-f=ciPath]') || null, envFile: val('[data-f=envFile]') || null, migrate: val('[data-f=migrate]') || null };
  }
  return { limits, models, authModes, queueLimit, repositories, ...readAgentSettings() };
}

function validateSettings() {
  const blocks = [...document.querySelectorAll('#repo-list .repo-block')];
  const names = new Set(blocks.map(b => b.dataset.stored).filter(Boolean));
  for (const block of blocks) {
    const name = block.querySelector('[data-f=name]');
    const key = name.value.trim();
    if (!name.readOnly) {
      name.setCustomValidity(!/^[\w.-]+\/[\w.-]+$/.test(key) ? 'Enter owner/repo.' : names.has(key) ? 'This repository is already listed.' : '');
      names.add(key);
    }
    const path = block.querySelector('[data-f=path]');
    path.setCustomValidity(path.value.trim().startsWith('/') ? '' : 'Enter an absolute checkout path.');
    const ci = block.querySelector('[data-f=ciPath]');
    ci.setCustomValidity(ci.value.trim() && !ci.value.trim().startsWith('/') ? 'Enter an absolute CI path.' : '');
    const env = block.querySelector('[data-f=envFile]');
    env.setCustomValidity(env.value.trim().startsWith('/') || env.value.trim().split('/').includes('..') ? 'Enter a relative path inside the repository.' : '');
  }
  const field = settingsForm.querySelector(':invalid');
  if (!field) return true;
  const tab = field.closest('[data-stab]').dataset.stab;
  document.querySelector(`#setting-tabs [data-stab="${tab}"]`).click();
  if (tab === 'repos') showRepos(blocks.indexOf(field.closest('.repo-block')));
  $('#settings-error').textContent = field.validationMessage;
  const section = field.closest('details');
  if (section) section.open = true;
  field.focus();
  field.reportValidity();
  return false;
}

settingsForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (settingsForm.inert || !initialSettings) return;
  $('#settings-error').textContent = '';
  if (!validateSettings()) return;
  const patch = changes(initialSettings, readSettingsForm());
  if (!Object.keys(patch).length) return showToast('No changes');
  settingsForm.inert = true;
  try {
    const expected = settingsBaseline({ ...initialSettings, repositories: settings.repositories }, patch);
    if (patch.scheduler?.drain?.enabled && !confirm('Enable automatic Drain? It can start coding, verification, rework and PR reviews that can push and merge.')) return;
    await api('PATCH', '/settings', { ...patch, expected });
    dirtyNotice.hidden = true;
    showToast('Settings saved');
    loadRunner();
    await fillSettings();
  } catch (err) {
    $('#settings-error').textContent = err.message;
  } finally {
    settingsForm.inert = false;
  }
});
$('#retry-settings').addEventListener('click', () => load());
$('#cancel-settings').addEventListener('click', () => {
  if (dirtyNotice.hidden || confirm('Discard unsaved settings?')) { dirtyNotice.hidden = true; fillSettings(); }
});

$('#example-task').addEventListener('click', () => {
  openDialog(null);
  if (form.title.value || form.description.value) return;
  form.title.value = 'Make the empty list helpful';
  form.description.value = 'Show a short explanation when there are no results. Verify the message disappears after clearing the filter.';
  form.dispatchEvent(new Event('input'));
  form.title.select();
});
for (const button of document.querySelectorAll('[data-new-task]')) button.addEventListener('click', () => openDialog(null));
document.addEventListener('click', e => {
  const link = e.target.closest('[data-settings]');
  if (link) $(`#setting-tabs [data-stab="${link.dataset.settings}"]`).click();
});
$('#close-dialog').addEventListener('click', requestClose);
$('#cancel-dialog').addEventListener('click', requestClose);
dialog.addEventListener('close', () => {
  if (editingId && document.activeElement === document.body && currentView() === 'kanban') restoreBoardFocus(editingId);
  clearAction();
  editingId = null;
  stopLog();
});
dialog.addEventListener('cancel', e => { e.preventDefault(); requestClose(); });
// A click on the backdrop lands on the <dialog> itself, outside its box. Clicks inside bubble up with another target and are
// ignored even if the box has since shrunk away from the pointer (switching to the shorter Log tab re-centres the dialog).
dialog.addEventListener('click', (e) => {
  if (e.target !== dialog) return;
  const r = dialog.getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) requestClose();
});

// ---------- Dialog: run detail (right) ----------

function stepRow(cls, label, item, extra) {
  const t = item.tokens;
  return `<tr class="${cls}">
    <td>${label}</td>
    <td>${extra.models}</td>
    <td>${fmtTokens(t.input)} / ${fmtTokens(t.output)}</td>
    <td>${fmtTokens(t.cacheWrite)} / ${fmtTokens(t.cacheRead)}</td>
    <td>${fmtTokens(t.total)}</td>
    <td>${fmtCost(item.cost, item.costPartial)}</td>
    <td class="${extra.share !== undefined ? 'share' : ''}" style="--share:${extra.share ?? 0}">${extra.time}</td>
    <td>${fmtPct(extra.cacheHit)}</td>
  </tr>`;
}

function renderRunDetail(task) {
  const pane = $('#run-detail');
  const m = task?.metrics;
  // Nothing reported and no agent ever ran (a new task, or a todo card nobody has claimed): show only the input form.
  const empty = !task || (!m.groups.length && !task.summary && !(m.tokens.total || task.usedTokens) && !runsByTask.has(task.id));
  $('#run-pane').hidden = empty;
  dialog.classList.toggle('input-only', empty);
  if (empty) return;
  const rows = m.groups.map((g) => {
    const tags = [];
    if (g.key === m.bottleneck.time) tags.push('<span class="pill bottleneck">⏱ slowest</span>');
    if (g.key === m.bottleneck.cost) tags.push('<span class="pill bottleneck">$ costliest</span>');
    if (g.running) tags.push('<span class="pill running">running</span>');
    const parallel = g.agents.length > 1;
    const time = `${fmtDur(g.wallMs)}${parallel ? `<span class="muted" title="Sum of agent time across ${g.agents.length} agents">Σ ${fmtDur(g.agentMs)}</span>` : ''}`;
    const cls = `group${g.key === m.bottleneck.time || g.key === m.bottleneck.cost ? ' is-bottleneck' : ''}`;
    if (g.score !== null) tags.push(`<span class="pill score">${g.score.toFixed(1)}</span>`);
    const label = `${esc(groupLabel(g))}${tags.length ? `<div class="row-tags">${tags.join('')}</div>` : ''}`;
    let html = stepRow(cls, label, g, {
      models: g.models.map(esc).join('<br>'),
      time, share: m.wallMs ? g.wallMs / m.wallMs : 0, cacheHit: g.cacheHit,
    });
    if (parallel) {
      html += g.agents.map((a) => stepRow('agent', `Step ${esc(a.label)}`, a, {
        models: esc(`${a.model || '?'}:${a.effort || '-'}`),
        time: `${fmtDur(a.durationMs)}${a.running ? ' <span class="pill running">running</span>' : ''}`,
        cacheHit: a.cacheHit,
      })).join('');
    }
    return html;
  }).join('');

  // The fix count belongs to the task, not to a round, so it gets a chip of its own.
  const fixed = task.reviewerDefects != null;
  pane.innerHTML = `
    <div class="section-title">Summary</div>
    ${task.summary ? `<div class="summary">${esc(task.summary)}</div>` : '<p class="empty">No summary yet.</p>'}
    <div class="totals">
      ${[['Total tokens', fmtTokens(m.tokens.total || task.usedTokens || 0)], ['Cost', fmtCost(m.cost, m.costPartial)], ['Wall time', fmtDur(m.wallMs)], ['Cache hit', fmtPct(m.cacheHit)]]
        .map(([l, v]) => `<div class="total-card"><div class="stat-label">${l}</div><div class="stat-value">${v}</div></div>`).join('')}
    </div>
    <div class="section-title">Workflow Steps</div>
    ${m.groups.length ? `<div class="table-wrap"><table class="steps">
      <thead><tr><th>Step</th><th>Model : Effort</th><th title="Input / Output">Input/Output</th><th title="Cache write / Cache read">Cache Write/Read</th><th>Total</th><th>Cost</th><th>Time</th><th title="Cache read / all prompt tokens">Hit</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>` : '<p class="empty">No steps reported yet.</p>'}
    ${m.reviewRounds.length > 1 || (fixed && m.reviewRounds.length) ? `
      <div class="section-title">Review Score by Round</div>
      <div class="rounds">${m.reviewRounds.map((r) => `
        <div class="round-chip"><div class="stat-label">Round ${r.round}</div>
        <div class="stat-value">${r.score === null ? '—' : `${r.score.toFixed(1)}/10`}</div></div>`).join('')}
        ${fixed ? `<div class="round-chip"><div class="stat-label">Reviewer fixed</div><div class="stat-value">${task.reviewerDefects}</div></div>` : ''}
      </div>` : ''}`;
}

// ---------- Performance ----------

const SERIES_COLORS = ['--lime', '--cyan', '--purple', '--amber', '--green', '--red'];
const EFFORT_LABEL = { medium: 'med' };
const X_TICKS = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200];
const PAGE_SIZES = [5, 10, 20, 50];
const completedFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Bangkok', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
let perfData = null;
let prsData = null;
let perfPage = 0;
let perfSize = 5;
let perfRange = 'month';
let prsAccumulate = true;

const effortLabel = (e) => EFFORT_LABEL[e] ?? e;
const svgText = (x, y, cls, text, attrs = '') => `<text x="${x}" y="${y}" class="${cls}" ${attrs}>${esc(text)}</text>`;

function kpiTile(eyebrow, valueHtml, sub, { meta = '', note = '', noteTitle = '', title = '' } = {}) {
  return `<section class="panel kpi-tile"${title ? ` title="${esc(title)}"` : ''}>
    <div class="eyebrow">${esc(eyebrow)}</div>
    ${valueHtml}
    ${sub ? `<div class="kpi-sub">${sub}</div>` : ''}
    ${meta ? `<div class="kpi-meta">${esc(meta)}</div>` : ''}
    ${note ? `<div class="kpi-note"${noteTitle ? ` title="${esc(noteTitle)}"` : ''}>${esc(note)}</div>` : ''}
  </section>`;
}

function renderKpis(kpis, prs, rows) {
  const el = $('#perf-kpis');
  const best = kpis?.best ?? null;
  const hasPriced = kpis?.costPerDay != null;
  const noPairReason = hasPriced ? 'Need n ≥ 5 and ≥ 1 score ≥ 8' : 'No priced tasks yet';
  const bestTitle = 'Lowest $/ok (all steps 1-5) among pairs with n ≥ 5 and ≥ 1 accepted task (score ≥ 8); ties break on higher mean score';

  const spend = spendSummary(rows);
  const tile2 = kpiTile('Avg price per task',
    `<div class="kpi-value">${fmtCost(spend.avg)}</div>`,
    spend.n ? `${fmtCost(spend.total)} total · ${spend.n} priced · ${fmtCost(spend.perOk)} per accepted (≥ 8)` : 'No priced tasks yet',
    { title: 'All steps across all priced tasks in this range. Cost per accepted task divides the same total by the number scoring at least 8.' });
  const pair = kpiTile('Best pair · avg price',
    `<div class="kpi-value">${fmtCost(best?.avgTotal ?? null)}</div>`,
    best ? `${esc(best.family)} · ${esc(best.effort)} · n=${best.n} · ${fmtCost(best.perOk)} per accepted` : esc(noPairReason),
    { title: bestTitle });

  const tile3 = hasPriced
    ? kpiTile('Cost / day · wk · mo',
      `<div class="kpi-rates">
        <div><span class="kpi-rate-val">${fmtWholeDollars(kpis.costPerDay)}</span><span class="kpi-rate-unit">/day</span></div>
        <div><span class="kpi-rate-val">${fmtWholeDollars(kpis.costPerWeek)}</span><span class="kpi-rate-unit">/wk</span></div>
        <div><span class="kpi-rate-val">${fmtWholeDollars(kpis.costPerMonth)}</span><span class="kpi-rate-unit">/mo</span></div>
      </div>`,
      '',
      { meta: 'Avg rate · all steps', title: 'Average spend rate across all priced tasks from earliest completed local day to today inclusive (week = day × 7, month = day × 30). All steps (1-5). Shown in whole dollars.' })
    : kpiTile('Cost / day · wk · mo', '<div class="kpi-value kpi-empty">—</div>', 'No priced tasks yet',
      { meta: 'Avg rate · all steps' });

  if (!prs) {
    el.innerHTML = tile2 + pair + tile3;
    return;
  }
  const prsReading = prs.checkedAt === null;
  const prsErrorFull = prs.errors.length
    ? `Could not read from GitHub: ${prs.errors.map((e) => `${e.repository}: ${e.message}`).join('; ')}` : '';
  const prsNote = !prsReading && prs.errors.length
    ? `Could not read: ${prs.errors.map((e) => e.repository.split('/').at(-1)).join(', ')}` : '';
  const firstMergeDay = prs.days.length ? prs.days[0].day : null;
  const totalPrs = prs.days.reduce((sum, d) => sum + d.count, 0);

  const tile4 = prsReading
    ? kpiTile('Max merged PRs / day', '<div class="kpi-value kpi-empty">Reading…</div>', 'Reading merged PRs from GitHub…')
    : prs.maxPerDay
      ? kpiTile('Max merged PRs / day',
        `<div class="kpi-value">${prs.maxPerDay.count}</div>`,
        `on ${esc(prs.maxPerDay.day)}`,
        { note: prsNote, noteTitle: prsErrorFull, title: 'Highest daily merged PR total summed across all registered repositories' })
      : kpiTile('Max merged PRs / day', '<div class="kpi-value kpi-empty">—</div>', 'No merged PRs in this range',
        { note: prsNote, noteTitle: prsErrorFull });

  const tile5 = prsReading
    ? kpiTile('Avg merged PRs / day', '<div class="kpi-value kpi-empty">Reading…</div>', 'Reading merged PRs from GitHub…')
    : prs.avgPerDay != null
      ? kpiTile('Avg merged PRs / day',
        `<div class="kpi-value">${prs.avgPerDay.toFixed(1)}</div>`,
        `${totalPrs} PRs since ${esc(firstMergeDay)}`,
        { note: prsNote, noteTitle: prsErrorFull, title: `${totalPrs} merged PRs ÷ calendar days from ${firstMergeDay} to ${prs.to} inclusive` })
      : kpiTile('Avg merged PRs / day', '<div class="kpi-value kpi-empty">—</div>', 'No merged PRs in this range',
        { note: prsNote, noteTitle: prsErrorFull });

  const changed = prs.additions + prs.deletions;
  const locTitle = 'Lines changed (added + deleted) per merged PR in this range, all registered repositories';
  const tileLoc = prsReading
    ? kpiTile('LOC per PR', '<div class="kpi-value kpi-empty">Reading…</div>', 'Reading merged PRs from GitHub…')
    : totalPrs
      ? kpiTile('LOC per PR',
        `<div class="kpi-value">${Math.round(changed / totalPrs).toLocaleString('en-US')}</div>`,
        `+${Math.round(prs.additions / totalPrs).toLocaleString('en-US')} / −${Math.round(prs.deletions / totalPrs).toLocaleString('en-US')} avg · ${totalPrs} PRs`,
        { note: prsNote, noteTitle: prsErrorFull, title: locTitle })
      : kpiTile('LOC per PR', '<div class="kpi-value kpi-empty">—</div>', 'No merged PRs in this range',
        { note: prsNote, noteTitle: prsErrorFull, title: locTitle });

  el.innerHTML = tile2 + pair + tile3 + tileLoc + tile4 + tile5;
}

// Three line charts over data.trends (one point per completed local day, mean per day).
const TREND_CHARTS = [
  ['#trend-rounds', 'Review rounds per card', 'rounds', [['rounds', 'Review rounds / card', '--lime']]],
  ['#trend-steps', 'Average time per step', 'time', [
    ['steps13', 'Steps 1-3', '--lime'], ['step4', 'Step 4', '--cyan'], ['step5', 'Step 5', '--purple']]],
  ['#trend-waits', 'Average wait and total time', 'time', [
    ['queue', 'Queue wait', '--amber'], ['total', 'Total', '--lime']]],
];

function trendTicks(max, unit) {
  const steps = unit === 'time' ? [1, 2, 5, 10, 15, 30, 60, 120, 240, 480, 720, 1440, 2880, 7200, 14400, 43200] : [0.5, 1, 2, 5, 10];
  const step = steps.find((x) => max / x <= 4) ?? steps.at(-1);
  return { step, top: Math.max(1, Math.ceil(max / step)) * step };
}

function renderTrendChart(el, trends, unit, lines) {
  if (!trends.length) {
    el.innerHTML = '<p class="empty">No completed cards in this range.</p>';
    return;
  }
  const fmt = unit === 'time' ? fmtMinutes : (v) => v.toFixed(2);
  const dayMs = (day) => Date.parse(`${day}T00:00:00Z`);
  const first = dayMs(trends[0].day);
  const span = Math.round((dayMs(trends.at(-1).day) - first) / 86_400_000);
  const max = Math.max(0, ...trends.flatMap((t) => lines.map(([key]) => t[key] ?? 0)));
  const { step, top } = trendTicks(max, unit);
  const width = Math.max(220, el.clientWidth - 24);
  const left = unit === 'time' ? 52 : 36;
  const right = width - 12;
  const plotTop = 10;
  const bottom = plotTop + 160;
  const x = (t) => (span ? left + ((dayMs(t.day) - first) / 86_400_000 / span) * (right - left) : (left + right) / 2);
  const y = (v) => bottom - (v / top) * (bottom - plotTop);
  const parts = [];
  for (let n = 0; n <= top + 1e-9; n += step) {
    parts.push(`<line class="grid-line" x1="${left}" x2="${right}" y1="${y(n)}" y2="${y(n)}"/>`);
    parts.push(svgText(left - 6, y(n) + 4, 'axis-text', unit === 'time' ? fmtMinutes(n) : String(+n.toFixed(1)), 'text-anchor="end"'));
  }
  parts.push(`<line class="axis-line" x1="${left}" x2="${right}" y1="${bottom}" y2="${bottom}"/>`);
  const ends = trends.length > 1 ? [trends[0], trends.at(-1)] : [trends[0]];
  ends.forEach((t, i) => {
    const [, m, d] = t.day.split('-').map(Number);
    parts.push(svgText(x(t), bottom + 16, 'axis-text', `${MONTHS[m - 1]} ${d}`, `text-anchor="${ends.length === 1 ? 'middle' : i ? 'end' : 'start'}"`));
  });
  for (const [key, name, color] of lines) {
    const pts = trends.filter((t) => t[key] != null);
    const path = pts.map((t) => `${x(t)},${y(t[key])}`).join(' ');
    parts.push(`<polyline points="${path}" fill="none" stroke="var(${color})" stroke-width="2" stroke-linejoin="round"/>`);
    for (const t of pts) {
      parts.push(`<circle cx="${x(t)}" cy="${y(t[key])}" r="3" fill="var(${color})" stroke="var(--bg-base)"><title>${esc(`${t.day} · ${name} · ${fmt(t[key])} · n=${t.n}`)}</title></circle>`);
    }
  }
  const legend = lines.map(([, name, color]) => `<li><i class="legend-line" style="background:var(${color})"></i>${esc(name)}</li>`).join('');
  const label = `${lines.map(([, name]) => name).join(', ')} per completed day`;
  el.innerHTML = `<svg viewBox="0 0 ${width} ${bottom + 24}" height="${bottom + 24}" role="img" aria-label="${esc(label)}">${parts.join('')}</svg>
    <ul class="chart-legend">${legend}</ul>`;
}

function renderTrends(trends) {
  for (const [sel, , unit, lines] of TREND_CHARTS) renderTrendChart($(sel), trends, unit, lines);
}

function renderChart(series) {
  const el = $('#perf-chart');
  const points = series.flatMap((s) => s.points);
  if (!points.length) {
    el.innerHTML = '<p class="empty">No scored rounds with a known API price yet.</p>';
    return;
  }
  const width = el.clientWidth - 24;
  // Legend rows first: each extra row pushes the plot down 18px so it never overlaps the plot or a score-10 label.
  const itemWidths = series.map((s) => 40 + s.name.length * 7);
  const rowsOf = [[]];
  let rowWidth = 0;
  series.forEach((s, i) => {
    if (rowWidth + itemWidths[i] > width && rowsOf.at(-1).length) { rowsOf.push([]); rowWidth = 0; }
    rowsOf.at(-1).push(i);
    rowWidth += itemWidths[i];
  });
  const plotTop = 52 + (rowsOf.length - 1) * 18;
  const plotHeight = 240;
  const left = 60;
  const right = width - 32;
  const bottom = plotTop + plotHeight;
  const height = bottom + 52;

  // Log x over [min/2, max*2] so every point sits inside the plot; linear y up to 10.
  const costs = points.map((p) => p.cost);
  const lo = Math.log(Math.min(...costs) / 2);
  const hi = Math.log(Math.max(...costs) * 2);
  const x = (c) => left + ((Math.log(c) - lo) / (hi - lo)) * (right - left);
  const yMin = Math.max(0, Math.floor(Math.min(...points.map((p) => p.score))) - 1);
  const y = (s) => plotTop + ((10 - s) / (10 - yMin)) * plotHeight;
  const yStep = 10 - yMin <= 5 ? 1 : 2;

  const parts = [];
  for (let s = 10; s >= yMin; s -= yStep) {
    parts.push(`<line class="grid-line" x1="${left}" x2="${right}" y1="${y(s)}" y2="${y(s)}"/>`);
    parts.push(svgText(left - 8, y(s) + 4, 'axis-text', s, 'text-anchor="end"'));
  }
  let lastTickX = -Infinity;
  for (const t of X_TICKS) {
    const tx = x(t);
    if (tx < left || tx > right || tx - lastTickX < 44) continue;
    lastTickX = tx;
    parts.push(`<line class="axis-line" x1="${tx}" x2="${tx}" y1="${bottom}" y2="${bottom + 6}"/>`);
    parts.push(svgText(tx, bottom + 20, 'axis-text', `$${t}`, 'text-anchor="middle"'));
  }
  parts.push(`<line class="axis-line" x1="${left}" x2="${right}" y1="${bottom}" y2="${bottom}"/>`);
  parts.push(`<line class="axis-line" x1="${left}" x2="${left}" y1="${plotTop}" y2="${bottom}"/>`);
  parts.push(svgText((left + right) / 2, bottom + 44, 'axis-text', 'Average cost per round (USD, log scale)', 'text-anchor="middle"'));
  parts.push(svgText(16, (plotTop + bottom) / 2, 'axis-text', 'Review score (0–10)',
    `text-anchor="middle" transform="rotate(-90 16 ${(plotTop + bottom) / 2})"`));

  // Legend: centred rows (wrapping when too wide), a short line + dot per series.
  rowsOf.forEach((row, r) => {
    const ly = 14 + r * 18;
    let lx = width / 2 - row.reduce((a, i) => a + itemWidths[i], 0) / 2;
    row.forEach((i) => {
      const color = seriesColor(series[i].name);
      parts.push(`<line x1="${lx}" x2="${lx + 22}" y1="${ly}" y2="${ly}" stroke="${color}" stroke-width="2"/>`);
      parts.push(`<circle cx="${lx + 11}" cy="${ly}" r="4" fill="${color}"/>`);
      parts.push(svgText(lx + 30, ly + 4, 'legend-text', series[i].name));
      lx += itemWidths[i];
    });
  });

  // Lines, then dots, then two-line labels placed above (or below) without overlapping.
  const placed = [];
  const collides = (b) => placed.some((p) => b.x1 < p.x2 && b.x2 > p.x1 && b.y1 < p.y2 && b.y2 > p.y1);
  series.forEach((s, i) => {
    const color = seriesColor(series[i].name);
    const path = s.points.map((p) => `${x(p.cost)},${y(p.score)}`).join(' ');
    parts.push(`<polyline points="${path}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round"/>`);
    for (const p of s.points) {
      const px = x(p.cost);
      const py = y(p.score);
      const tip = `${s.name}${p.effort ? `:${effortLabel(p.effort)}` : ''} · avg $${p.cost.toFixed(2)} per round · avg score ${p.score.toFixed(1)} · ${p.n} round${p.n > 1 ? 's' : ''}`;
      parts.push(`<g><title>${esc(tip)}</title>
        <circle cx="${px}" cy="${py}" r="12" fill="transparent"/>
        <circle class="point" cx="${px}" cy="${py}" r="5" fill="${color}" stroke="var(--surface-1)" stroke-width="2"/></g>`);
      const second = `${p.effort ? effortLabel(p.effort) : ''}(${p.n})`;
      const w = Math.max(String(p.score.toFixed(1)).length, second.length) * 7;
      const above = { x1: px - w / 2, x2: px + w / 2, y1: py - 38, y2: py - 8, anchor: 'middle', tx: px };
      const below = { x1: px - w / 2, x2: px + w / 2, y1: py + 8, y2: py + 38, anchor: 'middle', tx: px };
      const toLeft = { x1: px - 10 - w, x2: px - 10, y1: py - 15, y2: py + 15, anchor: 'end', tx: px - 10 };
      const toRight = { x1: px + 10, x2: px + 10 + w, y1: py - 15, y2: py + 15, anchor: 'start', tx: px + 10 };
      const box = [above, below, toLeft, toRight].find((b) => !collides(b) && b.x1 >= left && b.x2 <= right);
      if (!box) continue;
      placed.push(box);
      parts.push(`<text class="point-label" text-anchor="${box.anchor}" fill="${color}">
        <tspan x="${box.tx}" y="${box.y1 + 12}">${p.score.toFixed(1)}</tspan>
        <tspan x="${box.tx}" y="${box.y1 + 27}">${esc(second)}</tspan></text>`);
    }
  });

  el.innerHTML = `<svg viewBox="0 0 ${width} ${height}" height="${height}" role="img"
    aria-label="Review score by average cost per round, one line per coder model">${parts.join('')}</svg>`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const PR_STEPS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000];
const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// One stacked bar per day from data.from to data.to, one segment per repository in data.repositories order (running totals when prsAccumulate is on, daily counts when off).
function renderPrsChart(data) {
  const el = $('#prs-chart');
  $('#prs-accumulate').closest('label').hidden = !data;
  if (!data) {
    el.innerHTML = '<p class="empty">GitHub metrics are unavailable in manual mode. See <a href="#setting" data-settings="scheduler">Scheduler settings</a> for automation setup.</p>';
    return;
  }
  const errors = data.errors.length
    ? `<p class="chart-note">Could not read from GitHub: ${data.errors.map((e) => `${esc(e.repository)}: ${esc(e.message)}`).join('; ')}</p>` : '';
  if (data.checkedAt === null) {
    el.innerHTML = '<p class="empty">Reading merged PRs from GitHub…</p>';
    return;
  }
  if (!data.days.length && !data.before.some((b) => b.count)) {
    el.innerHTML = `<p class="empty">No merged PRs in this range.</p>${errors}`;
    return;
  }
  const [fy, fm, fd] = data.from.split('-').map(Number);
  const dates = [];
  for (let i = 0; i < 400; i++) {
    dates.push(new Date(fy, fm - 1, fd + i));
    if (dayKey(dates[i]) >= data.to) break;
  }
  const slotOf = new Map(dates.map((d, i) => [dayKey(d), i]));
  const rawCounts = data.repositories.map(() => new Array(dates.length).fill(0));
  const repoIdx = new Map(data.repositories.map((r, i) => [r, i]));
  for (const d of data.days) rawCounts[repoIdx.get(d.repository)][slotOf.get(d.day)] += d.count;
  const stacks = prsStacks(rawCounts, prsAccumulate, data.before.map((b) => b.count));
  const dailyLines = new Array(dates.length).fill(0);
  for (const d of data.lines) dailyLines[slotOf.get(d.day)] += d.lines;
  const [loc] = prsStacks([dailyLines], prsAccumulate, [data.linesBefore]);
  const totals = new Array(dates.length).fill(0);
  for (const values of stacks) {
    for (let i = 0; i < dates.length; i++) totals[i] += values[i];
  }
  const maxTotal = Math.max(...totals);
  const step = PR_STEPS.find((s) => maxTotal / s <= 5) ?? PR_STEPS.at(-1);
  const yMax = Math.max(1, Math.ceil(maxTotal / step)) * step;

  const width = el.clientWidth - 24;
  const plotTop = 16;
  const plotHeight = 240;
  const left = 60;
  const right = width - 64;
  const bottom = plotTop + plotHeight;
  const height = bottom + 44;
  const slot = (right - left) / dates.length;
  const y = (n) => bottom - (n / yMax) * plotHeight;
  // Right axis: net lines of code, its own nice step; spans negatives when lines were removed.
  const locMin = Math.min(0, ...loc);
  const locMax = Math.max(0, ...loc);
  const locMag = 10 ** Math.floor(Math.log10(Math.max(1, (locMax - locMin) / 5)));
  const locStep = [1, 2, 5, 10].map((m) => m * locMag).find((s) => (locMax - locMin) / s <= 5);
  const locLo = Math.floor(locMin / locStep) * locStep;
  const locHi = Math.max(locLo + locStep, Math.ceil(locMax / locStep) * locStep);
  const yLoc = (n) => bottom - ((n - locLo) / (locHi - locLo)) * plotHeight;

  const parts = [];
  for (let n = 0; n <= yMax; n += step) {
    parts.push(`<line class="grid-line" x1="${left}" x2="${right}" y1="${y(n)}" y2="${y(n)}"/>`);
    parts.push(svgText(left - 8, y(n) + 4, 'axis-text', formatPrTick(n), 'text-anchor="end"'));
  }
  const shortRange = dates.length <= 31;
  let lastTickX = -Infinity;
  dates.forEach((d, i) => {
    const tx = left + (i + 0.5) * slot;
    if ((!shortRange && d.getDate() !== 1) || tx - lastTickX < 36) return;
    const label = shortRange
      ? `${MONTHS[d.getMonth()]} ${d.getDate()}`
      : (lastTickX === -Infinity || d.getMonth() === 0 ? `${MONTHS[d.getMonth()]} ${String(d.getFullYear()).slice(2)}` : MONTHS[d.getMonth()]);
    lastTickX = tx;
    parts.push(`<line class="axis-line" x1="${tx}" x2="${tx}" y1="${bottom}" y2="${bottom + 6}"/>`);
    parts.push(svgText(tx, bottom + 20, 'axis-text', label, 'text-anchor="middle"'));
  });
  parts.push(`<line class="axis-line" x1="${left}" x2="${right}" y1="${bottom}" y2="${bottom}"/>`);
  parts.push(`<line class="axis-line" x1="${left}" x2="${left}" y1="${plotTop}" y2="${bottom}"/>`);
  parts.push(svgText(14, (plotTop + bottom) / 2, 'axis-text', prsAccumulate ? 'PRs merged (cumulative)' : 'PRs merged',
    `text-anchor="middle" transform="rotate(-90 14 ${(plotTop + bottom) / 2})"`));
  parts.push(`<line class="axis-line" x1="${right}" x2="${right}" y1="${plotTop}" y2="${bottom}"/>`);
  for (let n = locLo; n <= locHi; n += locStep) {
    parts.push(svgText(right + 8, yLoc(n) + 4, 'axis-text', n < 0 ? `−${formatPrTick(-n)}` : formatPrTick(n)));
  }
  const locLabelX = width - 6;
  parts.push(svgText(locLabelX, (plotTop + bottom) / 2, 'axis-text', prsAccumulate ? 'Net lines of code (cumulative)' : 'Net lines of code',
    `text-anchor="middle" transform="rotate(90 ${locLabelX} ${(plotTop + bottom) / 2})"`));

  const colorOf = (repo) => `var(${SERIES_COLORS[data.repositories.indexOf(repo) % SERIES_COLORS.length]})`;
  const stacked = new Array(dates.length).fill(0);
  data.repositories.forEach((repo, r) => {
    stacks[r].forEach((count, i) => {
      if (!count) return;
      const top = y(stacked[i] + count);
      const tip = `${dayKey(dates[i])} · ${repo.split('/').at(-1)} · ${count} PR${count === 1 ? '' : 's'} merged${prsAccumulate ? ' in total' : ''}`;
      parts.push(`<rect x="${left + i * slot}" y="${top}" width="${slot >= 3 ? slot - 1 : slot}" height="${y(stacked[i]) - top}" fill="${colorOf(repo)}"><title>${esc(tip)}</title></rect>`);
      stacked[i] += count;
    });
  });

  const locColor = 'var(--text-primary)';
  const locPoints = loc.map((n, i) => `${left + (i + 0.5) * slot},${yLoc(n)}`).join(' ');
  parts.push(`<polyline points="${locPoints}" fill="none" stroke="var(--bg-base)" stroke-width="4" stroke-linejoin="round"/>`);
  parts.push(`<polyline points="${locPoints}" fill="none" stroke="${locColor}" stroke-width="2" stroke-linejoin="round"/>`);
  loc.forEach((n, i) => {
    const tip = `${dayKey(dates[i])} · ${n.toLocaleString('en-US')} net lines${prsAccumulate ? ' in total' : ' that day'}`;
    parts.push(`<circle cx="${left + (i + 0.5) * slot}" cy="${yLoc(n)}" r="${slot >= 8 ? 3 : 0}" fill="${locColor}" stroke="var(--bg-base)"><title>${esc(tip)}</title></circle>`);
  });

  const ariaLabel = prsAccumulate
    ? `Cumulative merged PRs from ${data.from} to ${data.to}, one stack per repository`
    : `Merged PRs per day from ${data.from} to ${data.to}, one stack per repository`;
  const legend = data.repositories.map((r) => `<li><i style="background:${colorOf(r)}"></i>${esc(r.split('/').at(-1))}</li>`).join('')
    + `<li><i style="background:${locColor}"></i>Net lines of code</li>`;
  el.innerHTML = `<svg viewBox="0 0 ${width} ${height}" height="${height}" role="img"
    aria-label="${esc(ariaLabel)}">${parts.join('')}</svg>
    <ul class="chart-legend">${legend}</ul>${errors}`;
}

const yesNo = (v) => (v === null ? '—' : v ? 'Yes' : 'No');
const dash = (v) => (v === null || v === '' ? '—' : esc(v));

function renderPerfTable(rows) {
  const pages = Math.max(1, Math.ceil(rows.length / perfSize));
  perfPage = Math.min(perfPage, pages - 1);
  const start = perfPage * perfSize;
  const shown = rows.slice(start, start + perfSize);
  const body = shown.map((r) => {
    const model = r.family ? `${r.family.toUpperCase()}${r.effort ? `:${effortLabel(r.effort)[0].toUpperCase()}${effortLabel(r.effort).slice(1)}` : ''}` : '—';
    const diff = r.additions === null && r.deletions === null ? '—' : `+${r.additions ?? 0} / −${r.deletions ?? 0}`;
    return `<tr>
      <td>${r.pullRequestNumber === null ? '—' : `#${r.pullRequestNumber}`}</td>
      <td>${completedFmt.format(new Date(r.completedAt))}</td>
      <td class="task">${esc(r.title)}</td>
      <td>${esc(model)}</td>
      <td>${withReviewerFixes(r.score.toFixed(1), r.reviewerDefects)}</td>
      <td>${fmtCost(r.cost)}</td>
      <td>${dash(r.attempts)}</td>
      <td>${dash(r.workType)}</td>
      <td>${dash(r.filesChanged)}</td>
      <td>${diff}</td>
      <td>${dash(r.testFilesChanged)}</td>
      <td>${yesNo(r.hasMigration)}</td>
      <td>${yesNo(r.hasNewDependency)}</td>
    </tr>`;
  }).join('');
  $('#perf-table').innerHTML = rows.length ? `<table class="perf-table">
    <thead><tr><th>PR</th><th>Completed (GMT+7)</th><th>Task</th><th>Model:Effort</th><th>Score</th><th>Cost</th>
      <th>Attempts</th><th>Type</th><th>Files</th><th>+ / −</th><th>Tests</th><th>Migration</th><th>New dep</th></tr></thead>
    <tbody>${body}</tbody></table>` : '<p class="empty" style="padding:0 18px">No scored tasks yet.</p>';

  $('#perf-pager').innerHTML = rows.length ? `
    <label class="pager-size">Rows per page <select id="perf-size">
      ${PAGE_SIZES.map((n) => `<option value="${n}"${n === perfSize ? ' selected' : ''}>${n}</option>`).join('')}
    </select></label>
    <span>${start + 1}–${start + shown.length} of ${rows.length}</span>
    <button type="button" id="perf-prev"${perfPage === 0 ? ' disabled' : ''}>Previous</button>
    <button type="button" id="perf-next"${perfPage >= pages - 1 ? ' disabled' : ''}>Next</button>` : '';
}

$('#perf-pager').addEventListener('change', (e) => {
  if (e.target.id !== 'perf-size') return;
  perfSize = Number(e.target.value);
  perfPage = 0;
  renderPerfTable(perfData.rows);
});
$('#perf-pager').addEventListener('click', (e) => {
  if (e.target.id === 'perf-prev') perfPage -= 1;
  else if (e.target.id === 'perf-next') perfPage += 1;
  else return;
  renderPerfTable(perfData.rows);
});
$('#perf-range').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-range]');
  if (!btn || btn.dataset.range === perfRange) return;
  perfRange = btn.dataset.range;
  perfPage = 0;
  for (const b of $('#perf-range').querySelectorAll('button[data-range]')) {
    if (b.dataset.range === perfRange) b.setAttribute('aria-current', 'true');
    else b.removeAttribute('aria-current');
  }
  load();
});
$('#prs-accumulate').addEventListener('change', (e) => {
  prsAccumulate = e.target.checked;
  if (prsData) renderPrsChart(prsData);
});
window.addEventListener('resize', () => {
  if (!perfData || $('#view-performance').hidden) return;
  renderChart(perfData.series);
  renderTrends(perfData.trends);
  renderPrsChart(prsData);
});

// ---------- Views ----------

const VIEWS = ['kanban', 'control', 'performance', 'setting'];
const currentView = () => (VIEWS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'kanban');

function showView() {
  const view = currentView();
  document.querySelectorAll('.topbar [data-view]').forEach((t) => {
    if (t.dataset.view === view) t.setAttribute('aria-current', 'page');
    else t.removeAttribute('aria-current');
  });
  for (const v of VIEWS) $(`#view-${v}`).hidden = v !== view;
  $('.usage-wrap').hidden = !usageData.cards.length;
  if (view === 'setting' && dirtyNotice.hidden) settingsReload = true;
  if (view === 'kanban') boardNeedsRedraw = true;
}

// The docs' curl examples point at whatever origin is serving this page.
document.querySelectorAll('.origin').forEach((el) => { el.textContent = location.origin; });

window.addEventListener('hashchange', () => {
  if (currentView() !== 'setting' && !dirtyNotice.hidden) {
    if (!confirm('Leave Settings and discard your unsaved changes?')) {
      history.replaceState(null, '', '#setting');
      return;
    }
    dirtyNotice.hidden = true;
  }
  if (meta) showView();
  load();
});

// ---------- Data ----------

let refreshId = 0;
let refreshing = false;
let viewState = 'Connecting';
let settingsReload = false, settingsUnavailable = false;
function connection(state, refreshed = true) {
  viewState = state;
  if (state === 'Online' && ((meta?.runnerEnabled && !runnerState) || (currentView() === 'setting' && settingsUnavailable))) state = 'Degraded';
  $('#connection').dataset.state = state.toLowerCase();
  if ($('#connection-state').textContent !== state) $('#connection-state').textContent = state;
  if (viewState === 'Online') {
    if (refreshed) {
      const now = new Date();
      $('#last-updated').dateTime = now.toISOString();
      $('#last-updated').textContent = `Updated ${now.toLocaleTimeString()}`;
    }
    if (currentView() === 'control') showControlLog(state === 'Online');
  } else showControlLog(false);
}

async function load() {
  const id = ++refreshId;
  refreshing = true;
  try {
    if (!meta) await initialize();
    if (id !== refreshId) return;
    await refreshView(id);
    if (id === refreshId) connection('Online');
  } catch (err) {
    if (id === refreshId) connection(navigator.onLine ? 'Reconnecting' : 'Offline');
  } finally {
    if (id === refreshId) refreshing = false;
  }
}

async function refreshView(id) {
  if (currentView() === 'setting') {
    if (!settingsForm.inert && dirtyNotice.hidden && (settingsReload || settingsUnavailable)) await fillSettings();
    const [usage, latest] = await Promise.all([api('GET', '/usage'), api('GET', '/tasks')]);
    if (id !== refreshId) return;
    [usageData, tasks, tasksLoaded] = [usage, latest, true];
    if (runnerState) renderRunner();
    renderUsage(usageData);
    return;
  }
  if (currentView() === 'performance') {
    const [perf, prs, usage, latest] = await Promise.all([api('GET', `/performance?range=${perfRange}`), meta.runnerEnabled ? api('GET', `/prs-per-day?range=${perfRange}`) : null, api('GET', '/usage'), api('GET', '/tasks')]);
    if (id !== refreshId) return;
    [perfData, prsData, usageData, tasks, tasksLoaded] = [perf, prs, usage, latest, true];
    if (runnerState) renderRunner();
    renderUsage(usageData);
    renderKpis(perfData.kpis, prsData, perfData.rows);
    renderTrends(perfData.trends);
    renderChart(perfData.series);
    renderPrsChart(prsData);
    renderPerfTable(perfData.rows);
    return;
  }
  const result = await Promise.all([api('GET', '/tasks'), api('GET', '/usage'), api('GET', '/settings'), api('GET', '/runs')]);
  if (id !== refreshId) return;
  const boardChanged = tasks !== result[0] || settings !== result[2] || allRuns !== result[3];
  let runs;
  [tasks, usageData, settings, runs] = result;
  tasksLoaded = true;
  allRuns = runs;
  runsByTask = new Map();
  for (const r of runs) if (!runsByTask.has(r.taskId)) runsByTask.set(r.taskId, r); // newest first
  lastCoderByTask = new Map();
  for (const r of runs) if ((r.kind ?? 'coder') === 'coder' && !r.forcedFrom && !lastCoderByTask.has(r.taskId)) lastCoderByTask.set(r.taskId, r);
  if (dialog.open && editingId) {
    updateLogBar();
    // A new agent started on the card (Verify after the Coder, a rework round): the Log tab follows it.
    if (paneTab === 'log') streamLog(runsByTask.get(editingId));
  }
  $('#repo-names').innerHTML = Object.keys(settings.repositories).map((name) => `<option value="${esc(name)}">`).join('');
  if (boardChanged || boardNeedsRedraw) {
    renderBoard();
    if (runnerState) renderRunner();
    boardNeedsRedraw = false;
  }
  renderUsage(usageData);
  if (currentView() === 'control') {
    if (meta.diagnosticsEnabled) refreshHealth();
    if (graphMode === '3d') await loadTools();
    if (id !== refreshId) return;
    renderControl();
  }
  if (dialog.open && editingId) {
    const task = tasks.find((t) => t.id === editingId);
    if (task) {
      if (form.elements.status.value === initialValues.status && task.status !== initialValues.status) {
        originalTask.status = initialValues.status = form.elements.status.value = task.status;
        $('#start-task').hidden = !meta.runnerEnabled || task.status !== 'todo';
        $('#start-override').hidden = true;
      }
      updateForceStartDialog();
      renderRunDetail(task);
    }
  }
}

// ---------- Runner check-up chip ----------
// Shows the check-up is alive: a countdown to the next one, when the last one ran and what it did. The server's own
// clock (status.now) is the reference, so a browser with a wrong clock still shows the right countdown.
let boardNeedsRedraw = true;
let runnerState = null;
let runnerRefreshId = 0;
let loadingRunner = false;
let runnerUpdated = 'never';

async function loadRunner() {
  if (!meta.runnerEnabled) return;
  loadingRunner = true;
  const request = ++runnerRefreshId;
  try {
    const [scheduler, runner, conditions] = await Promise.all([api('GET', '/scheduler'), api('GET', '/runner'), api('GET', '/claim-conditions')]);
    if (request !== runnerRefreshId) return;
    const snap = (r, c) => JSON.stringify([r.alerts, r.claim, r.quota, r.runningByFamily, r.codingRunning, r.codingActive, c]);
    if (!runnerState || snap(runnerState.runner, runnerState.conditions) !== snap(runner, conditions)) boardNeedsRedraw = true;
    runnerState = { scheduler, runner, conditions, fetchedAt: Date.now() };
    runnerUpdated = new Date().toLocaleTimeString();
  } catch {
    if (request !== runnerRefreshId) return;
    boardNeedsRedraw = true;
    runnerState = null;
  }
  loadingRunner = false;
  if (viewState === 'Online') connection(viewState, false);
  if (!$('#getting-started').hidden) renderWelcome();
  if (tasksLoaded && boardNeedsRedraw && currentView() === 'kanban') {
    renderBoard();
    boardNeedsRedraw = false;
  }
  if (dialog.open && editingId) updateForceStartDialog();
  if (currentView() === 'control') renderAttention();
  renderRunner();
}

const drainButton = 'button[data-job="drain"]';
const drainDialog = $('#drain-dialog');
const drainConfirm = $('#drain-confirm');
const drainCancel = $('#drain-cancel');
const drainError = $('#drain-error');
let enableDrain;

$('#cr-timers').addEventListener('click', (e) => {
  const drain = runnerState?.scheduler.jobs.drain;
  if (!e.target.closest(drainButton) || !drain || drainDialog.open) return;
  enableDrain = !drain.enabled;
  const action = enableDrain ? 'Enable' : 'Disable';
  $('#drain-title').textContent = `${action} Drain?`;
  $('#drain-description').textContent = enableDrain
    ? `Drain can start coding, verification, rework and PR reviews every ${fmtEvery(drain.intervalSec)}. Agents can push and merge. Preview in Scheduler before enabling.`
    : 'Drain will stop automatically claiming Todo cards.';
  drainConfirm.textContent = action;
  drainError.textContent = '';
  drainDialog.showModal();
});

// Activate on keydown so a timer redraw between keydown and keyup cannot swallow Space.
$('#cr-timers').addEventListener('keydown', (e) => {
  const button = e.target.closest(drainButton);
  if (!button || (e.key !== 'Enter' && e.key !== ' ')) return;
  e.preventDefault();
  if (!e.repeat) button.click();
});

drainCancel.addEventListener('click', () => drainDialog.close());
drainDialog.addEventListener('cancel', (e) => {
  if (drainConfirm.disabled) e.preventDefault();
});
drainDialog.addEventListener('close', () => $('#cr-timers').querySelector(drainButton)?.focus());
$('#drain-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (drainConfirm.disabled) return;
  drainConfirm.disabled = drainCancel.disabled = true;
  drainError.textContent = '';
  try {
    await api('PATCH', '/scheduler', { drain: { enabled: enableDrain } });
    const checkbox = settingsForm.elements['job-drain'];
    if (checkbox) checkbox.checked = enableDrain;
    if (initialSettings?.scheduler) initialSettings.scheduler.drain.enabled = enableDrain;
    await loadRunner();
    drainDialog.close();
  } catch (err) {
    drainError.textContent = err.message;
  } finally {
    drainConfirm.disabled = drainCancel.disabled = false;
  }
});

// The scheduler's timers as countdown donuts, top left in the Control Room graph: the ring empties as the next run
// nears; the centre shows the time left. The countdowns use the server's clock (scheduler.now).
const mmss = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
function renderRunner() {
  const box = $('#cr-timers');
  const timers = $('#toggle-timers');
  if (timers) {
    timers.hidden = false;
    const label = runnerState ? `Timers · Drain ${runnerState.scheduler.jobs.drain.enabled ? 'on' : 'off'}` : 'Runner unavailable';
    if (timers.textContent !== label) timers.textContent = label;
  }
  if (!runnerState) {
    box.innerHTML = `<span class="cr-timer-off">Runner unavailable · Last update ${esc(runnerUpdated)}</span>`;
    $('#cr-checkup').innerHTML = '<h3>Check-up: Unknown</h3><p>Runner data unavailable. Retrying automatically…</p>';
    return;
  }
  const { scheduler: s, runner: r, fetchedAt } = runnerState;
  const nowMs = Date.parse(s.now) + (Date.now() - fetchedAt);
  const R = 24, C = 2 * Math.PI * R;
  const donut = (name, label) => {
    const j = s.jobs[name];
    const left = j.enabled && j.nextRunAt ? Math.max(0, Date.parse(j.nextRunAt) - nowMs) : null;
    const frac = left === null ? 0 : Math.min(1, left / (j.intervalSec * 1000));
    const last = j.lastRunAt ? `last ${fmtDur(nowMs - Date.parse(j.lastRunAt))} ago` : 'never run';
    const result = j.lastError ? `error: ${j.lastError}` : name === 'checkup' && j.lastResult ? `${j.lastResult.heartbeats} heartbeats, ${j.lastResult.finished} ended`
      : name === 'drain' && j.lastResult ? `started ${j.lastResult.started.length}, verifies ${j.lastResult.verifies.length}, reviews ${j.lastResult.reviews.length}, skipped ${j.lastResult.skipped.length}` : '';
    const tag = name === 'drain' ? 'button' : 'div';
    const action = name === 'drain' ? ' type="button" aria-haspopup="dialog"' : '';
    const verb = action ? `<span class="sr-only">${j.enabled ? 'Disable' : 'Enable'} </span>` : '';
    return `
      <${tag}${action} class="cr-timer" data-job="${name}" data-on="${j.enabled}" title="${esc(`${label}: every ${fmtEvery(j.intervalSec)} · ${last}${result ? ` · ${result}` : ''}`)}">
        <svg viewBox="0 0 60 60" aria-hidden="true">
          <circle class="track" cx="30" cy="30" r="${R}"/>
          <circle class="arc" cx="30" cy="30" r="${R}" stroke-dasharray="${C}" stroke-dashoffset="${C * (1 - frac)}"/>
          <text x="30" y="34">${j.enabled ? (left === null ? '—' : mmss(left)) : 'off'}</text>
        </svg>
        <span>${verb}${label}<small> every ${fmtEvery(j.intervalSec)}</small></span>
      </${tag}>`;
  };
  let loadDonut = '';
  if (r.enabled) {
    const { load, maxLoad } = r;
    const loadText = load.toFixed(0);
    const frac = maxLoad === null ? 0 : Math.min(1, load / maxLoad);
    const color = maxLoad !== null && load > maxLoad ? 'red' : frac >= 0.8 ? 'amber' : 'green';
    const title = maxLoad === null ? `1-min load ${+load.toFixed(2)} (no limit)` : `1-min load ${+load.toFixed(2)} of max ${maxLoad} (LOAD-HIGH above ${maxLoad})`;
    loadDonut = `
      <div class="cr-timer" data-job="load" data-load-color="${color}" title="${esc(title)}">
        <svg viewBox="0 0 60 60" aria-hidden="true">
          <circle class="track" cx="30" cy="30" r="${R}"/>
          ${frac > 0 ? `<circle class="arc" cx="30" cy="30" r="${R}" stroke-dasharray="${C}" stroke-dashoffset="${C * (1 - frac)}"/>` : ''}
          <text x="30" y="34">${loadText}</text>
        </svg>
        <span>Load-AVG<small>${maxLoad === null ? 'no limit' : `max ${maxLoad}`}</small></span>
      </div>`;
  }
  const activeStates = new Set(['explore', 'plan', 'implement', 'verify', 'pr']);
  let activeTasks = 0, totalTasks = 0;
  for (const t of tasks) {
    if (t.status === 'done') continue;
    totalTasks++;
    if (activeStates.has(t.status) && !t.queuedAt) activeTasks++;
  }
  const taskFrac = totalTasks > 0 ? Math.min(1, activeTasks / totalTasks) : 0;
  const taskTitle = tasksLoaded ? `${activeTasks} active of ${totalTasks} open task${totalTasks === 1 ? '' : 's'}` : 'Tasks not loaded yet';
  const taskDonut = `
      <div class="cr-timer" data-job="task" title="${esc(taskTitle)}">
        <svg viewBox="0 0 60 60" aria-hidden="true">
          <circle class="track" cx="30" cy="30" r="${R}"/>
          ${taskFrac > 0 ? `<circle class="arc" cx="30" cy="30" r="${R}" stroke-dasharray="${C}" stroke-dashoffset="${C * (1 - taskFrac)}"/>` : ''}
          <text x="30" y="34">${tasksLoaded ? activeTasks : '—'}</text>
        </svg>
        <span>Task<small>Total ${tasksLoaded ? totalTasks : '—'}</small></span>
      </div>`;
  const restoreFocus = document.activeElement?.matches(drainButton);
  box.innerHTML = `${loadDonut}${donut('checkup', 'Check-up')}${donut('drain', 'Drain-Task')}${taskDonut}`;
  if (document.body?.classList.contains('read-only')) box.querySelector(drainButton).disabled = true;
  if (restoreFocus) box.querySelector(drainButton)?.focus();
  renderCheckup(s, runnerState.conditions, nowMs, r);
}

// Every claim condition; where the Runner measures a live value (load, free disk, running agents) it is shown beside the limit.
function claimRows(c, runner) {
  if (!c) return [];
  const off = (v, unit = '') => (v == null ? 'off' : `${v}${unit}`);
  const live = runner?.enabled ? runner : null;
  const fin = (v) => v != null && Number.isFinite(Number(v));
  const num = (v) => (fin(v) ? `${+Number(v).toFixed(1)}` : '—');
  const byFam = live?.runningByFamily ?? {};
  const fams = live ? [...new Set([...Object.keys(c.familyCaps ?? {}), ...Object.keys(byFam)])] : Object.keys(c.familyCaps ?? {});
  const capOf = (f) => (c.familyCaps?.[f] != null ? c.familyCaps[f] : null);
  const caps = fams.map((f) => (live ? `${f} ${byFam[f] ?? 0}/${capOf(f) ?? '—'}` : `${f} ${capOf(f)}`)).join(', ');
  const capHit = live && fams.some((f) => capOf(f) != null && (byFam[f] ?? 0) >= capOf(f));
  // A family with no reading (unknown) or an old one (stale) blocks a claim, so it shows beside the figure and turns the row red.
  // The stop never acts on an unread reading, so only the skip and drain rows (what a claim waits for) flag one (unread = false).
  const quotaRow = (label, limit, over = (p, l) => p >= l, unreadCounts = true) => {
    if (!live) return [label, off(limit, '%')];
    const all = (Array.isArray(live.quota) ? live.quota : []).filter((q) => q.authMode !== 'api-key');
    const top = all.filter((q) => fin(q.percent)).reduce((m, q) => (!m || q.percent > m.percent ? q : m), null);
    const unread = unreadCounts ? all.filter((q) => q.state === 'unknown' || q.state === 'stale') : [];
    return [label, `${top ? `${top.family} ${Math.round(top.percent)}%` : '—'} (max ${off(limit, '%')})${unread.length ? `, ${unread.map((q) => `${q.family} ${q.state}`).join(', ')}` : ''}`,
      limit != null && ((top && over(top.percent, limit)) || unread.length > 0)];
  };
  const claim = live?.claim;
  const reasons = (list) => list.map((b) => `${b.reason}${b.state ? ` ${b.state}` : ''}${b.value != null ? ` ${b.value}/${b.limit}` : ''}`).join(', ');
  return [
    ['Order', c.order],
    ['Min priority', c.minPriority ?? 'all'],
    ['Repositories', c.repositories ? c.repositories.join(', ') || 'none' : 'all'],
    ['Coding agents', live ? `${fin(live.codingRunning) ? live.codingRunning : '—'} (max ${c.maxParallel})` : `max ${c.maxParallel}`,
      live && fin(live.codingRunning) && live.codingRunning >= c.maxParallel],
    ['Coding limit', live ? `${fin(live.codingActive) ? live.codingActive : '—'} / ${live.codingLimit ?? 'off'}` : 'board setting',
      live && fin(live.codingActive) && live.codingLimit != null && live.codingActive >= live.codingLimit],
    ['New claims', c.claimNew === false ? 'off: finish running work only' : 'on', c.claimNew === false],
    ['Claims left', c.claimBudget == null ? 'unlimited' : c.claimBudget, c.claimBudget === 0],
    ['Queue hold', c.queueHold == null ? 'off' : `above ${c.queueHold} queued`],
    ['Load', live ? `${num(live.load)} (max ${off(c.maxLoad)})` : `max ${off(c.maxLoad)}`,
      live && fin(live.load) && c.maxLoad != null && live.load > c.maxLoad],
    ['Free disk', live ? `${num(live.freeDiskGb)}${fin(live.freeDiskGb) ? ' GB' : ''} (min ${off(c.minFreeDiskGb, ' GB')})` : `min ${off(c.minFreeDiskGb, ' GB')}`,
      live && fin(live.freeDiskGb) && c.minFreeDiskGb != null && live.freeDiskGb < c.minFreeDiskGb],
    quotaRow('Quota stop at', c.quotaStopPercent, undefined, false),
    quotaRow('Quota skip at', c.quotaMaxPercent),
    quotaRow('Quota drain over', c.quotaDrainPercent, (p, l) => p > l),
    ['Family caps', caps || 'none', capHit],
    ['Pass score', c.passScore],
    ['Max rounds', c.maxRounds],
    ['Stalled after', off(c.stallMinutes, ' min')],
    ['Stop stalled after', off(c.stallHardMinutes, ' min')],
    ['Max attempts', off(c.maxAttempts)],
    ['PR stale after', off(c.prStaleMinutes, ' min')],
    ['Test workers', c.testWorkers == null ? 'off' : `max ${c.testWorkers}`],
    ['Math threads', c.mathThreads == null ? 'off' : `max ${c.mathThreads}`],
    ['Agent nice', off(c.agentNice)],
    ...(claim ? [
      ['Claim blocked by', claim.blockers?.length ? reasons(claim.blockers) : 'nothing', claim.blockers?.length > 0],
      ['Todo skipped', Object.keys(claim.skipped ?? {}).length ? Object.entries(claim.skipped).map(([r, n]) => `${r} \u00d7${n}`).join(', ') : 'none'],
    ] : []),
  ];
}

// The Check-up card's status: Blocking while any claim blocker stands, Clear when none; null without a live runner.
function checkupTitle(runner) {
  if (!runner?.enabled || !runner.claim) return null;
  return runner.claim.blockers?.length ? 'Blocking' : 'Clear';
}

// The Check-up card in the Control Room's left column: every value the check-up job runs on, read-only.
function renderCheckup(s, conditions, nowMs, runner) {
  const j = s.jobs.checkup;
  const res = j.lastResult;
  const stops = res?.quotaStops ?? [];
  const rows = [
    ['Status', j.enabled ? 'on' : 'off'],
    ['Interval', `every ${fmtEvery(j.intervalSec)}`],
    ['Last run', j.lastRunAt ? `${fmtDur(nowMs - Date.parse(j.lastRunAt))} ago` : 'never'],
    ['Next run', j.enabled && j.nextRunAt ? `in ${fmtDur(Math.max(0, Date.parse(j.nextRunAt) - nowMs))}` : '—'],
    ['Runs', j.runs],
    ['Heartbeats', res ? res.heartbeats : '—'],
    ['Ended', res ? res.finished : '—'],
    ...claimRows(conditions, runner),
    ['Alerts', runner?.alerts?.length ? runner.alerts.map((a) => `${a.kind} ${a.taskId ? a.taskId.slice(0, 8) : a.repository ?? (a.holder ? `${a.holder} ${a.ageMinutes}m` : '')}`).join(', ') : '0'],
    ['Quota stops', res ? (stops.length ? `${stops.length}: ${stops.map((q) => `${q.family} ${Math.round(q.percent)}%`).join(', ')}` : '0') : '—'],
  ];
  if (j.lastError) rows.push(['Error', j.lastError]);
  const status = j.lastError ? 'Error' : checkupTitle(runner);
  $('#cr-checkup').innerHTML = `<h3${status === 'Blocking' ? ' class="over"' : ''}>Check-up${status ? `: ${status}` : ''}</h3>${rows.map(([k, v, over]) => `<div class="cr-row${over ? ' over' : ''}"><span>${esc(k)}</span><b>${esc(String(v))}</b></div>`).join('')}`;
}

async function initialize() {
  const info = await api('GET', '/meta');
  if (meta) return;
  meta = info;
  // A board already running during an upgrade predates this flag and always has a Runner.
  meta.runnerEnabled ??= true;
  buildForm();
  $('#operations').hidden = !meta.diagnosticsEnabled;
  $('#readonly').hidden = meta.access !== 'read';
  document.body.classList.toggle('read-only', meta.access === 'read');
  showView();
  if (meta.runnerEnabled) {
    loadRunner();
    setInterval(() => { if (!document.hidden && !loadingRunner) loadRunner(); }, 5000);
    setInterval(() => { if (!document.hidden) renderRunner(); }, 1000);
  } else {
    $('#cr-timers').innerHTML = '<span class="cr-timer-off">Board only · Agents off</span>';
    $('.usage-wrap').hidden = true;
    $('#cr-checkup').textContent = 'Scheduler off. See Setting → Scheduler to enable agents.';
  }
}

window.addEventListener('offline', () => {
  refreshId++;
  refreshing = false;
  connection('Offline');
});
window.addEventListener('online', () => { connection('Reconnecting'); load(); });
// A local board can still be reachable when the browser reports no internet.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return showControlLog(false);
  load();
  if (meta?.runnerEnabled) loadRunner();
});
setInterval(() => { if (!document.hidden && !refreshing) load(); }, 5000);
load();

// Local diagnostics are read on demand so history does not add a polling loop.
let lastHealthRead = 0;
function showHealthWarning(warnings) {
  const warning = $('#health-warning');
  warning.hidden = !warnings.length;
  warning.textContent = warnings.join(' · ');
}
async function refreshHealth() {
  if (Date.now() - lastHealthRead < 15000) return;
  lastHealthRead = Date.now();
  try { showHealthWarning((await api('GET', '/health?summary=1')).alerts); }
  catch { showHealthWarning(['Health information unavailable']); }
}

function drawTrend(hours) {
  const points = hours.slice(0, 24).reverse();
  const peak = Math.max(1, ...points.map(h => h.peakMb));
  $('#health-chart').innerHTML = points.length ? `<p>Peak memory · last ${points.length} samples · high ${peak} MB</p>
    <div class="trend-bars" aria-hidden="true">${points.map(h => `<i style="height:${100 * h.peakMb / peak}%"></i>`).join('')}</div>
    <div class="trend-ends"><span>${points[0].peakMb} MB</span><span>Latest ${points.at(-1).peakMb} MB</span></div>` : '';
}

let auditCursor;
let auditFilter = '';
async function readOperations(before) {
  const status = $('#ops-status');
  const buttons = [$('#ops-refresh'), $('#ops-old'), $('#ops-new')];
  if (buttons[0].disabled) return;
  for (const button of buttons) button.disabled = true;
  status.textContent = 'Reading service counters and history…';
  try {
    const query = new URLSearchParams(auditFilter);
    if (before) query.set('before', before);
    const [health, events] = await Promise.all([
      api('GET', '/health'), api('GET', `/audit?${query}`),
    ]);
    const { uptimeSec, rssMb, requests, errors, lagMs, hours, sampleFailed } = health;
    showHealthWarning(health.alerts);
    drawTrend(hours);
    $('#health-stats').innerHTML = [
      ['Uptime', fmtDur(uptimeSec * 1000)], ['Memory', rssMb + ' MB'], ['Requests', requests],
      ['Server errors', errors], ['Timer delay', lagMs + ' ms'],
    ].map(([name, value]) => `<div>${name}<strong>${value}</strong></div>`).join('');
    const time = ms => new Date(ms).toLocaleString();
    $('#health-hours').innerHTML = hours.length
      ? `<table><thead><tr><th>Hour</th><th>Requests</th><th>5xx</th><th>MB</th><th>Delay (ms)</th></tr></thead>
        <tbody>${hours.map(h => `<tr><td>${esc(time(h.hour * 3600000))}</td><td>${h.requests}</td><td>${h.errors}</td><td>${h.peakMb}</td><td>${h.lagMs}</td></tr>`).join('')}</tbody></table>`
      : 'The first sample is saved after one minute.';
    const list = $('#audit-list');
    list.replaceChildren(...events.map(event => {
      const row = document.createElement('li');
      const change = event.to && event.from !== event.to ? [event.from, event.to].filter(Boolean).join(' → ') : '';
      const changed = Object.entries(event.changes ?? {}).map(([name, [a, b]]) => `${name} ${a ?? 'default'} → ${b ?? 'default'}`);
      const details = [event.taskId?.slice(0, 8), event.kind, event.reason, change, event.fields?.join(', '), ...changed].filter(Boolean);
      row.innerHTML = `<time>${esc(time(event.at))}</time><strong>${esc(event.actor)} · ${esc(event.action)}</strong><span>${esc(details.join(' · '))}</span>`;
      return row;
    }));
    list.scrollTop = 0;
    list.tabIndex = list.scrollHeight > list.clientHeight ? 0 : -1;
    auditCursor = events.at(-1)?.seq;
    $('#ops-old').hidden = events.length < 50;
    $('#ops-new').hidden = !before;
    status.textContent = sampleFailed ? 'Last sample failed. Retrying in one minute.' :
      `Updated ${time(Date.now())} · ${events.length} changes shown · Counters reset on restart.`;
  } catch (err) {
    status.textContent = 'Unable to refresh diagnostics. ' + err.message;
  } finally {
    for (const button of buttons) button.disabled = false;
  }
}
$('#audit-filters').addEventListener('submit', e => {
  e.preventDefault();
  auditFilter = new URLSearchParams({ task: $('#audit-task').value.trim(), action: $('#audit-action').value }).toString();
  readOperations();
});
$('#audit-filters').addEventListener('reset', () => { auditFilter = ''; readOperations(); });
$('#operations').addEventListener('toggle', e => { if (e.target.open) readOperations(); });
$('#ops-refresh').addEventListener('click', () => readOperations());
$('#ops-new').addEventListener('click', () => readOperations());
$('#ops-old').addEventListener('click', () => readOperations(auditCursor));
