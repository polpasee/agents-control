import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const render = app.slice(app.indexOf('const mmss ='), app.indexOf('\nasync function initialize()'));

const { fmtEvery } = runInNewContext(`${app.slice(app.indexOf('function fmtDur'), app.indexOf('async function api'))}({ fmtEvery })`);

test('interval label drops zero seconds and zero minutes', () => {
  assert.equal(fmtEvery(600), '10m');
  assert.equal(fmtEvery(60), '1m');
  assert.equal(fmtEvery(90), '1m 30s');
  assert.equal(fmtEvery(30), '30s');
  assert.equal(fmtEvery(3600), '1h');
  assert.equal(fmtEvery(5400), '1h 30m');
});

function renderTimers(load, maxLoad, enabled = true, tasks = [], tasksLoaded = true) {
  const box = {};
  const checkup = {};
  const scheduler = {
    now: '2026-01-01T00:00:00Z',
    jobs: { checkup: { enabled: true, intervalSec: 600 }, drain: { enabled: false, intervalSec: 60 } },
  };
  runInNewContext(`${render}\nrenderRunner();`, {
    runnerState: { scheduler, runner: { enabled, running: 1, load, maxLoad }, fetchedAt: Date.now() },
    tasks, tasksLoaded,
    drainButton: 'button[data-job="drain"]',
    document: { activeElement: null },
    $: (selector) => (selector === '#cr-timers' ? box : checkup),
    esc: (text) => text,
    fmtDur: (ms) => `${ms / 1000}s`, fmtEvery: (sec) => `${sec}s`,
  });
  return box.innerHTML;
}

test('Control Room shows Load-AVG before Check-up, Drain-Task and Task and scales Load-AVG with the current limit', () => {
  const html = renderTimers(7.42, 10);
  assert.match(html, />Load-AVG<[\s\S]*>Check-up<[\s\S]*>Drain-Task<[\s\S]*>Task</);
  const disabledHtml = renderTimers(7.42, 10, false);
  assert.equal(disabledHtml.includes('Load-AVG'), false);
  assert.match(disabledHtml, />Check-up<[\s\S]*>Drain-Task<[\s\S]*>Task</);
  assert.equal(html.includes('cr-timer-run'), false);
  assert.equal(/running|paused/.test(html), false);
  assert.match(html, /title="1-min load 7\.42 of max 10 \(LOAD-HIGH above 10\)"/);
  assert.match(html, /<text[^>]*>7<\/text>/);
  assert.match(renderTimers(47.7, 20), /<text[^>]*>48<\/text>/);
  assert.match(html, /<small>max 10<\/small>/);

  for (const [load, maxLoad, color, fraction] of [
    [7.42, 10, 'green', 0.742],
    [7.42, 8, 'amber', 0.9275],
    [8, 10, 'amber', 0.8],
    [10, 10, 'amber', 1],
    [10.01, 10, 'red', 1],
  ]) {
    const donut = renderTimers(load, maxLoad).match(/<div class="cr-timer" data-job="load"[\s\S]*?<\/div>/)?.[0];
    assert.ok(donut);
    assert.match(donut, new RegExp(`data-load-color="${color}"`));
    const [, circumference, offset] = donut.match(/stroke-dasharray="([\d.]+)" stroke-dashoffset="([\d.]+)"/);
    assert.ok(Math.abs(1 - offset / circumference - fraction) < 1e-9);
  }
});

test('Control Room shows the measured load on an empty ring when the limit is off', () => {
  const donut = renderTimers(7.42, null).match(/<div class="cr-timer" data-job="load"[\s\S]*?<\/div>/)?.[0];
  assert.ok(donut);
  assert.match(donut, /class="track"/);
  assert.equal(donut.includes('class="arc"'), false);
  assert.match(donut, /<text[^>]*>7<\/text>/);
  assert.match(donut, /<small>no limit<\/small>/);
});

test('Control Room shows the Task ring with active over open tasks across all repositories', () => {
  const sample = [
    { status: 'todo', queuedAt: null, repository: 'acme/alpha' },
    { status: 'todo', queuedAt: null, description: 'HOLD: wait for owner', repository: 'acme/beta' },
    { status: 'explore', queuedAt: null, repository: 'acme/alpha' },
    { status: 'plan', queuedAt: null, repository: 'acme/beta' },
    { status: 'implement', queuedAt: null, repository: 'acme/alpha' },
    { status: 'verify', queuedAt: null, repository: 'acme/beta' },
    { status: 'pr', queuedAt: null, repository: 'acme/alpha' },
    { status: 'implement', queuedAt: '2026-01-01T00:00:00Z', repository: 'acme/alpha' },
    { status: 'pr', queuedAt: '2026-01-01T00:01:00Z', repository: 'acme/beta' },
    { status: 'done', queuedAt: null, repository: 'acme/alpha' },
    { status: 'done', queuedAt: null, repository: 'acme/beta' },
  ];
  // 5 active (explore, plan, implement, verify, pr without queuedAt) out of 9 open (excludes 2 done).
  for (const enabled of [true, false]) {
    const html = renderTimers(4, 10, enabled, sample);
    const donut = html.match(/<div class="cr-timer" data-job="task"[\s\S]*?<\/div>/)?.[0];
    assert.ok(donut);
    assert.match(donut, /title="5 active of 9 open tasks"/);
    assert.match(donut, /<text[^>]*>5<\/text>/);
    assert.match(donut, /<span>Task<small>Total 9<\/small><\/span>/);
    const [, circumference, offset] = donut.match(/stroke-dasharray="([\d.]+)" stroke-dashoffset="([\d.]+)"/);
    assert.ok(Math.abs(1 - offset / circumference - 5 / 9) < 1e-9);
    assert.equal((html.match(/<button\b/g) ?? []).length, 1);
  }
});

test('Control Room shows an empty Task ring when total is 0 or no task is active', () => {
  for (const list of [[], [{ status: 'done', queuedAt: null }]]) {
    const donut = renderTimers(4, 10, true, list).match(/<div class="cr-timer" data-job="task"[\s\S]*?<\/div>/)?.[0];
    assert.ok(donut);
    assert.match(donut, /class="track"/);
    assert.equal(donut.includes('class="arc"'), false);
    assert.match(donut, /title="0 active of 0 open tasks"/);
    assert.match(donut, /<text[^>]*>0<\/text>/);
    assert.match(donut, /<span>Task<small>Total 0<\/small><\/span>/);
  }

  const queuedOnly = renderTimers(4, 10, true, [
    { status: 'todo', queuedAt: null },
    { status: 'verify', queuedAt: '2026-01-01T00:00:00Z' },
  ]).match(/<div class="cr-timer" data-job="task"[\s\S]*?<\/div>/)?.[0];
  assert.ok(queuedOnly);
  assert.equal(queuedOnly.includes('class="arc"'), false);
  assert.match(queuedOnly, /title="0 active of 2 open tasks"/);
  assert.match(queuedOnly, /<text[^>]*>0<\/text>/);
  assert.match(queuedOnly, /<span>Task<small>Total 2<\/small><\/span>/);
});

test('Task ring shows a dash until tasks have loaded', () => {
  const donut = renderTimers(4, 10, true, [], false).match(/<div class="cr-timer" data-job="task"[\s\S]*?<\/div>/)?.[0];
  assert.ok(donut);
  assert.equal(donut.includes('class="arc"'), false);
  assert.match(donut, /title="Tasks not loaded yet"/);
  assert.match(donut, /<text[^>]*>—<\/text>/);
  assert.match(donut, /<span>Task<small>Total —<\/small><\/span>/);
});

for (const view of ['setting', 'performance']) {
  test(`refreshView on ${view} loads tasks and keeps the Task ring current`, async () => {
    const elements = {};
    const requests = [];
    let board = [
      ...['explore', 'plan', 'implement', 'verify', 'todo', 'todo'].map((status) => ({ status, queuedAt: null })),
      { status: 'pr', queuedAt: '2026-01-01T00:00:00Z' },
      { status: 'done', queuedAt: null },
    ];
    const noop = () => {};
    const context = {
      tasks: [], tasksLoaded: false, usageData: null, refreshId: 1, perfRange: 'all', perfData: null, prsData: null,
      meta: { runnerEnabled: true }, currentView: () => view,
      settingsForm: { inert: false }, dirtyNotice: { hidden: true }, settingsReload: false, settingsUnavailable: false,
      renderUsage: noop, renderKpis: noop, renderTrends: noop, renderChart: noop, renderPrsChart: noop, renderPerfTable: noop,
      document: { activeElement: null },
      $: (selector) => (elements[selector] ??= { addEventListener: noop }),
      esc: (text) => text, fmtDur: (ms) => `${ms / 1000}s`, fmtEvery: (sec) => `${sec}s`,
      api: async (method, path) => {
        requests.push(`${method} ${path}`);
        return path === '/tasks' ? board : {};
      },
    };
    // runnerState is declared inside the sliced source, so it is set from there.
    const { refreshView, renderRunner } = runInNewContext(`${app.slice(app.indexOf('async function refreshView('), app.indexOf('\nasync function initialize()'))}
      runnerState = { scheduler: { now: '2026-01-01T00:00:00Z', jobs: { checkup: { intervalSec: 600 }, drain: { intervalSec: 60 } } },
        runner: { enabled: false }, fetchedAt: Date.now() };
      ({ refreshView, renderRunner })`, context);
    const ring = () => elements['#cr-timers'].innerHTML.match(/data-job="task"[\s\S]*?<\/div>/)[0];

    renderRunner();
    assert.match(ring(), /<text[^>]*>—<\/text>/);
    await refreshView(1);
    assert.match(ring(), /title="4 active of 7 open tasks"/);
    assert.match(ring(), /<text[^>]*>4<\/text>[\s\S]*Total 7</);
    assert.equal(requests.filter((r) => r === 'GET /tasks').length, 1);

    board = board.slice(1);
    await refreshView(1);
    assert.match(ring(), /title="3 active of 6 open tasks"/);

    // A response for a refresh that has been replaced is dropped.
    board = [];
    await refreshView(0);
    assert.match(ring(), /title="3 active of 6 open tasks"/);
    assert.equal(context.tasks.length, 7);
  });
}

test('only Drain is a button and advertises the action and dialog', () => {
  const html = renderTimers(7.42, 10);
  assert.match(html, /<button type="button" aria-haspopup="dialog" class="cr-timer" data-job="drain"/);
  assert.match(html, /Enable <\/span>Drain-Task<small> every 60s/);
  assert.equal((html.match(/<button\b/g) ?? []).length, 1);
});

test('Check-up card shows the scheduler job and the quota stop limit', () => {
  const checkup = {};
  const scheduler = {
    now: '2026-01-01T00:10:00Z',
    jobs: {
      checkup: { enabled: true, intervalSec: 600, lastRunAt: '2026-01-01T00:05:00Z', nextRunAt: '2026-01-01T00:15:00Z', runs: 7,
        lastResult: { heartbeats: 3, finished: 2, quotaStops: [{ family: 'claude', percent: 96.2 }] }, lastError: 'boom' },
      drain: { enabled: false, intervalSec: 60 },
    },
  };
  runInNewContext(`${render}\nrenderRunner();`, {
    runnerState: { scheduler, runner: { enabled: true, running: 2, paused: 1, codingRunning: 3, load: 10.44, freeDiskGb: 25.14 },
      conditions: { quotaStopPercent: 95, order: 'priority', minPriority: null, repositories: null, maxParallel: 4, maxLoad: 30, minFreeDiskGb: 5,
        quotaMaxPercent: null, familyCaps: { codex: 2 }, passScore: 8, maxRounds: 5, testWorkers: 6, mathThreads: 4, agentNice: 10 }, fetchedAt: 0 },
    tasks: [], tasksLoaded: true,
    Date: class extends Date { static now() { return 0; } },
    drainButton: 'button[data-job="drain"]', document: { activeElement: null },
    $: (selector) => (selector === '#cr-timers' ? {} : checkup), esc: (t) => t, fmtDur: (ms) => `${ms / 1000}s`, fmtEvery: (sec) => `${sec}s`,
  });
  for (const [k, v] of [['Interval', 'every 600s'], ['Last run', '300s ago'], ['Next run', 'in 300s'], ['Runs', '7'], ['Heartbeats', '3'],
    ['Ended', '2'], ['Quota stop at', '— (max 95%)'], ['Quota stops', '1: claude 96%'], ['Error', 'boom'],
    ['Order', 'priority'], ['Min priority', 'all'], ['Repositories', 'all'], ['Coding agents', '3 (max 4)'], ['Load', '10.4 (max 30)'],
    ['Free disk', '25.1 GB (min 5 GB)'], ['Quota skip at', '— (max off)'], ['Family caps', 'codex 0/2'], ['Pass score', '8'], ['Max rounds', '5'],
    ['Test workers', 'max 6'], ['Math threads', 'max 4'], ['Agent nice', '10']]) {
    assert.ok(checkup.innerHTML.includes(`<span>${k}</span><b>${v}</b>`), `${k}: ${v}`);
  }
});

test('Control Room puts the titled Topology graph (with the Log inside) left of the Check-up column', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.ok(html.indexOf('class="cr-topo"') < html.indexOf('class="cr-side"'));
  const topo = html.slice(html.indexOf('class="cr-topo"'), html.indexOf('class="cr-side"'));
  assert.ok(topo.includes('id="cr-live-log"'), 'Log sits inside the Topology card');
  assert.ok(!html.slice(html.indexOf('class="cr-side"'), html.indexOf('class="cr-bottom"')).includes('cr-live-log'));
  assert.ok(html.includes('<h3 class="cr-topo-title">Topology<'));
});

function setupDrain(patch) {
  const elements = Object.fromEntries([
    'cr-timers', 'cr-checkup', 'drain-dialog', 'drain-confirm', 'drain-cancel', 'drain-error',
    'drain-title', 'drain-description', 'drain-form',
  ].map((id) => [id, {
    open: false,
    events: {},
    addEventListener(type, handler) { this.events[type] = handler; },
    showModal() { this.open = true; },
    close() { this.open = false; this.events.close(); },
  }]));
  const checkbox = { checked: false };
  const savedDrain = { enabled: false };
  const drain = { enabled: false, intervalSec: 60 };
  const requests = [];
  const timers = elements['cr-timers'];
  let focusCount = 0;
  const target = {
    closest: (selector) => selector === 'button[data-job="drain"]' ? target : null,
    click: () => timers.events.click({ target }),
    focus: () => { focusCount++; },
  };
  timers.querySelector = () => target;
  const context = {
    runnerState: {
      scheduler: { now: '2026-01-01T00:00:00Z', jobs: { checkup: { intervalSec: 600 }, drain } },
      runner: { enabled: false, running: 0 },
      fetchedAt: 0,
    },
    tasks: [], tasksLoaded: true,
    Date: class extends Date { static now() { return 0; } },
    document: { activeElement: null },
    $: (selector) => elements[selector.slice(1)],
    settingsForm: { elements: { 'job-drain': checkbox } },
    initialSettings: { scheduler: { drain: savedDrain } },
    esc: (text) => text,
    fmtDur: (ms) => `${ms / 1000}s`, fmtEvery: (sec) => `${sec}s`,
    api: async (method, path, body) => {
      requests.push([method, path, JSON.stringify(body)]);
      await patch?.();
      drain.enabled = body.drain.enabled;
      drain.nextRunAt = '2026-01-01T00:01:00Z';
    },
    loadRunner: async () => redraw(),
  };
  const redraw = runInNewContext(
    app.slice(app.indexOf('const drainButton ='), app.indexOf('\nasync function initialize()')) + '\nrenderRunner;',
    context,
  );
  return {
    elements, checkbox, savedDrain, requests, timers, target, redraw,
    focusCount: () => focusCount,
    focusTimer: () => { context.document.activeElement = { matches: (selector) => !!target.closest(selector) }; },
    blurTimer: () => { context.document.activeElement = null; },
    submit: () => elements['drain-form'].events.submit({ preventDefault() {} }),
  };
}

test('Drain supports keyboard confirmation, redraw, cancellation, and both toggle directions', async () => {
  const { elements, checkbox, savedDrain, requests, timers, target, redraw, focusCount, focusTimer, blurTimer, submit } = setupDrain();
  const modal = elements['drain-dialog'];
  const title = elements['drain-title'];
  const confirm = elements['drain-confirm'];
  const cancel = elements['drain-cancel'];

  focusTimer();
  redraw();
  assert.equal(focusCount(), 1);
  blurTimer();

  for (const key of ['Enter', ' ']) {
    let prevented = false;
    timers.events.keydown({ key, target, preventDefault: () => { prevented = true; } });
    assert.ok(prevented);
    assert.ok(modal.open);
    assert.equal(title.textContent, 'Enable Drain?');
    assert.equal(confirm.textContent, 'Enable');
    assert.match(elements['drain-description'].textContent, /every 60s/);
    redraw();
    assert.ok(modal.open);
    assert.equal(confirm.textContent, 'Enable');
    if (key === 'Enter') cancel.events.click();
  }
  assert.equal(requests.length, 0);
  await submit();
  assert.equal(modal.open, false);
  assert.equal(focusCount(), 3);
  assert.equal(checkbox.checked, true);
  assert.equal(savedDrain.enabled, true);
  assert.match(timers.innerHTML, /<text[^>]*>1:00<\/text>[\s\S]*Disable <\/span>Drain-Task/);
  assert.deepEqual(requests, [['PATCH', '/scheduler', '{"drain":{"enabled":true}}']]);

  target.click();
  assert.equal(title.textContent, 'Disable Drain?');
  assert.equal(confirm.textContent, 'Disable');
  await submit();
  assert.equal(checkbox.checked, false);
  assert.equal(savedDrain.enabled, false);
  assert.match(timers.innerHTML, /<text[^>]*>off<\/text>[\s\S]*Enable <\/span>Drain-Task/);
  assert.deepEqual(requests[1], ['PATCH', '/scheduler', '{"drain":{"enabled":false}}']);
});

test('Drain keeps PATCH errors in the dialog and prevents duplicate submissions', async () => {
  let rejectPatch;
  const patch = new Promise((resolve, reject) => { rejectPatch = reject; });
  const { elements, checkbox, requests, target, submit } = setupDrain(() => patch);
  target.click();
  const pending = submit();
  await submit();
  assert.equal(requests.length, 1);

  rejectPatch(new Error('Scheduler unavailable'));
  await pending;
  assert.equal(elements['drain-dialog'].open, true);
  assert.equal(elements['drain-error'].textContent, 'Scheduler unavailable');
  assert.equal(elements['drain-confirm'].disabled, false);
  assert.equal(elements['drain-cancel'].disabled, false);
  assert.equal(checkbox.checked, false);
});

test('desktop: toolbar timers are equal-width columns so donut spacing is even', () => {
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  assert.match(css, /\.cr-timers \{[^}]*display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; width: max-content/);
  assert.match(css, /\.cr-timer\[data-job="task"\] \.arc \{ stroke: var\(--cyan\); \}/);
});

test('phone media query: 4 timers in one row, one-line Token Checkup title, ~95% Kanban columns', () => {
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  const phone = css.slice(css.lastIndexOf('@media (max-width: 620px)'));
  assert.match(phone, /\.cr-timers \{[^}]*grid-auto-flow: column; grid-auto-columns: minmax\(0, 1fr\)/);
  assert.match(phone, /\.cr-timer, button\.cr-timer \{[^}]*flex-direction: column; text-align: center;/);
  const css0 = css.slice(0, css.lastIndexOf('@media (max-width: 620px)'));
  assert.doesNotMatch(css0, /\.toolbar-left[^{]*\{[^}]*(grid-auto|flex: 1 1 0|width: 100%)/);
  assert.match(phone, /\.usage-title span \{ display: inline;/);
  assert.match(phone, /\.board \{[^}]*repeat\(5, 95%\)[^}]*scroll-snap-type: x mandatory/);
  assert.match(phone, /\.column \{ scroll-snap-align: start;/);
});
