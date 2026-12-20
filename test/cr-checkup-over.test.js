import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { changes, settingsBaseline } from '../public/edits.js';

const appJs = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
const claimRows = new Function(`${appJs.match(/function claimRows\(c, runner\) \{[\s\S]*?\n\}/)[0]}; return claimRows;`)();

const c = { order: 'priority', maxParallel: 2, maxLoad: 4, minFreeDiskGb: 5, familyCaps: {} };
const run = (runner, cond = c) => Object.fromEntries(claimRows(cond, { enabled: true, running: 0, paused: 0, load: 1, freeDiskGb: 20, ...runner }).map(([k, v, o]) => [k, { v, o: !!o }]));

test('missing live values show a dash, never NaN', () => {
  const r = run({ freeDiskGb: undefined, load: null });
  assert.equal(r['Free disk'].v, '— (min 5 GB)');
  assert.equal(r.Load.v, '— (max 4)');
  assert.equal(r['Free disk'].o, false);
  assert.equal(r.Load.o, false);
  assert.equal(run({ codingRunning: undefined })['Coding agents'].v, '— (max 2)');
});

test('rows over the claim limit are flagged', () => {
  assert.equal(run({ freeDiskGb: 1.9 })['Free disk'].o, true);
  assert.equal(run({ load: 4.5 }).Load.o, true);
  assert.equal(run({ codingRunning: 2 })['Coding agents'].o, true);
  assert.equal(run({ running: 3, paused: 1, codingRunning: 1 })['Coding agents'].o, false, 'reviewers and Verifiers are not coding agents');
  const ok = run({});
  assert.deepEqual([ok['Free disk'].o, ok.Load.o, ok['Coding agents'].o], [false, false, false]);
});

test('limits that are off never flag', () => {
  const r = run({ freeDiskGb: 0.1, load: 99 }, { ...c, maxLoad: null, minFreeDiskGb: null });
  assert.equal(r['Free disk'].o, false);
  assert.equal(r.Load.o, false);
});

const checkupTitle = new Function(`${appJs.match(/function checkupTitle\(runner\) \{[\s\S]*?\n\}/)?.[0] ?? 'function checkupTitle() {}'}; return checkupTitle;`)();

test('the Check-up title says Blocking when a claim blocker stands, Clear when none, and nothing without a live runner', () => {
  assert.equal(checkupTitle({ enabled: true, claim: { blockers: [{ reason: 'QUEUE-FULL', value: 2, limit: 2 }], skipped: {} } }), 'Blocking');
  assert.equal(checkupTitle({ enabled: true, claim: { blockers: [], skipped: {} } }), 'Clear');
  assert.equal(checkupTitle({ enabled: false }), null);
  assert.equal(checkupTitle(null), null);
});

test('over rows use the danger colour', () => {
  assert.match(css, /\.cr-row\.over b/);
  assert.match(appJs, /cr-row\$\{over \? ' over' : ''\}/);
});

test('family caps and quota rows show live usage beside the limit', () => {
  const cond = { ...c, familyCaps: { claude: 2, codex: 4 }, quotaMaxPercent: 85, quotaStopPercent: 95, testWorkers: 6, mathThreads: null };
  const quota = [{ family: 'claude', percent: 62.4, authMode: 'subscription' }, { family: 'codex', percent: 99, authMode: 'api-key' }];
  const r = run({ runningByFamily: { claude: 1, 'agy-gemini': 3 }, quota }, cond);
  assert.equal(r['Family caps'].v, 'claude 1/2, codex 0/4, agy-gemini 3/—');
  assert.equal(r['Family caps'].o, false);
  assert.equal(r['Quota skip at'].v, 'claude 62% (max 85%)');
  assert.equal(r['Quota stop at'].v, 'claude 62% (max 95%)');
  assert.equal(r['Quota skip at'].o, false);
  assert.equal(r['Test workers'].v, 'max 6');
  assert.equal(r['Math threads'].v, 'off');
  assert.equal(run({ runningByFamily: { claude: 2 }, quota }, cond)['Family caps'].o, true);
  assert.equal(run({ quota: [{ family: 'claude', percent: 90 }] }, cond)['Quota skip at'].o, true);
  assert.equal(run({ quota: [{ family: 'claude', percent: 90 }] }, cond)['Quota stop at'].o, false);
});

test('runner off shows the limits only', () => {
  const cond = { ...c, familyCaps: { claude: 2 }, quotaMaxPercent: 85, quotaStopPercent: null };
  const r = Object.fromEntries(claimRows(cond, { enabled: false }).map(([k, v]) => [k, v]));
  assert.equal(r['Family caps'], 'claude 2');
  assert.equal(r['Quota skip at'], '85%');
  assert.equal(r['Quota stop at'], 'off');
});

test('the fail-closed and drain-band rows: an unread quota, the coding limit, no-new-claims and the last claim blockers show and turn red', () => {
  const cond = { ...c, quotaMaxPercent: 95, quotaDrainPercent: 80, claimNew: false, claimBudget: 0, queueHold: 3 };
  const quota = [{ family: 'claude', percent: 80, authMode: 'subscription', state: 'ok' }, { family: 'codex', percent: null, authMode: 'subscription', state: 'unknown' }, { family: 'agy-gemini', percent: 10, authMode: 'subscription', state: 'stale' }];
  const claim = { blockers: [{ reason: 'QUEUE-HOLD', state: 'pr', value: 4, limit: 3 }, { reason: 'NO-NEW-CLAIMS' }], skipped: { 'QUOTA-DRAIN': 2, HOLD: 1 } };
  const r = run({ quota, codingActive: 2, codingLimit: 2, claim }, cond);
  assert.equal(r['Quota drain over'].v, 'claude 80% (max 80%), codex unknown, agy-gemini stale');
  assert.equal(r['Quota drain over'].o, true, 'an unread family is red');
  assert.equal(r['Quota skip at'].o, true);
  assert.deepEqual([r['Coding limit'].v, r['Coding limit'].o], ['2 / 2', true]);
  assert.deepEqual([r['New claims'].v, r['New claims'].o], ['off: finish running work only', true]);
  assert.deepEqual([r['Claims left'].v, r['Claims left'].o, r['Queue hold'].v], [0, true, 'above 3 queued']);
  assert.deepEqual([r['Claim blocked by'].v, r['Claim blocked by'].o], ['QUEUE-HOLD pr 4/3, NO-NEW-CLAIMS', true]);
  assert.equal(r['Todo skipped'].v, 'QUOTA-DRAIN \u00d72, HOLD \u00d71');
  const calm = run({ quota: [{ family: 'claude', percent: 80, state: 'ok' }], codingActive: 1, codingLimit: null, claim: { blockers: [], skipped: {} } }, { ...cond, claimNew: true, claimBudget: null });
  assert.deepEqual([calm['Quota drain over'].o, calm['Coding limit'].v, calm['Coding limit'].o, calm['New claims'].v, calm['Claims left'].v, calm['Claim blocked by'].v], [false, '1 / off', false, 'on', 'unlimited', 'nothing']);
  assert.equal(run({ quota: [{ family: 'claude', percent: null, state: 'unknown' }] }, { ...cond, quotaDrainPercent: null })['Quota drain over'].o, false, 'never red when the limit is off');
});

test('Settings saves the claims-left budget only when you change it, so a stale form never refills what Drain spent', () => {
  const original = { claimConditions: { claimBudget: 3, claimNew: true } };
  const edited = { claimConditions: { claimBudget: 3, claimNew: false } };
  assert.deepEqual(changes(original, edited), { claimConditions: { claimNew: false } });
  edited.claimConditions.claimBudget = null;
  assert.deepEqual(settingsBaseline(original, changes(original, edited)), original);
  assert.match(appJs, /claimBudget: numOrNull\(f\['claim-claimBudget'\]\.value\)/);
  assert.match(appJs, /claimNew: f\['claim-claimNew'\]\.value === 'true'/);
});
