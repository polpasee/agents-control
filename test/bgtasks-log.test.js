import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createBgTracker } from '../public/bgtasks.js';

const started = { type: 'system', subtype: 'task_started', task_id: 't1', description: 'Re-run ci:full', is_backgrounded: true, task_type: 'local_bash', _ts: 1000 };
const plain = { ...started, task_id: 't2', is_backgrounded: false };
const done = { type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed', summary: 'Background command "Re-run ci:full" completed (exit code 0)' };
const changed = (tasks) => ({ type: 'system', subtype: 'background_tasks_changed', tasks });

test('background start and finish rows; a plain task_started shows nothing', () => {
  const bg = createBgTracker();
  assert.deepEqual(bg.rows('c', plain), []);
  assert.deepEqual(bg.rows('c', started), [['sys', '⏳ background · Re-run ci:full']]);
  assert.deepEqual(bg.rows('c', done), [['sys', `✓ background done · ${done.summary}`]]);
});

test('a failed or non-zero background task is an err row; a notification for a non-background task is ignored', () => {
  const bg = createBgTracker();
  bg.rows('c', started);
  const bad = bg.rows('c', { ...done, summary: 'Background command "x" failed (exit code 2)' });
  assert.equal(bad[0][0], 'err');
  bg.rows('c', started);
  assert.equal(bg.rows('c', { ...done, status: 'failed' })[0][0], 'err');
  assert.deepEqual(bg.rows('c', { ...done, task_id: 'zz', summary: 'Agent finished' }), []);
  assert.equal(bg.rows('c', { type: 'assistant' }).length, 0);
});

test('waiting row: present while background_tasks_changed lists a task, elapsed from task_started, gone on []', () => {
  const bg = createBgTracker();
  bg.rows('c', started);
  bg.rows('c', changed([{ task_id: 't1', description: 'Re-run ci:full', task_type: 'local_bash' }]));
  assert.deepEqual(bg.waiting('c', 751000), [{ description: 'Re-run ci:full', ms: 750000 }]); // 12m 30s
  assert.deepEqual(bg.waiting('other', 751000), []);
  bg.rows('c', changed([]));
  assert.deepEqual(bg.waiting('c', 751000), []);
});

test('app wiring: system rows via the tracker, a pinned waiting container outside the fading log lines', () => {
  const read = (p) => readFileSync(new URL(`../public/${p}`, import.meta.url), 'utf8');
  const app = read('app.js');
  assert.match(app, /out\.push\(\.\.\.bg\.rows\(key, ev\)\)/);
  assert.match(app, /⏳ waiting on background:/);
  const html = read('index.html');
  assert.ok(html.indexOf('id="cr-live-wait"') < html.indexOf('id="cr-live-lines"'));
  assert.doesNotMatch(read('style.css'), /cr-live-wait[^{]*nth-child/);
});

test('waiting row: elapsed time sits in its own span outside the truncating part, full text on hover, phone size', () => {
  const read = (p) => readFileSync(new URL(`../public/${p}`, import.meta.url), 'utf8');
  const app = read('app.js');
  const fn = app.slice(app.indexOf('function renderWaiting'), app.indexOf('function showControlLog'));
  assert.match(fn, /time\.textContent = ` · \$\{elapsed\}`/);
  assert.match(fn, /row\.title = /);
  const css = read('style.css');
  assert.match(css, /\.cr-live-wait > div > span:first-child \{[^}]*min-width: 0;[^}]*text-overflow: ellipsis/);
  assert.match(css, /\.cr-live-wait > div > span \+ span \{[^}]*flex: none/);
  assert.match(css, /\.cr-live-wait \{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
  assert.doesNotMatch(css.match(/\.cr-live-wait > div \{[^}]*\}/)[0], /text-overflow/);
  const phone = css.slice(css.indexOf('@media (max-width: 640px)', css.indexOf('.cr-live-wait')));
  assert.match(phone, /\.cr-live-wait > div \{[^}]*font-size: 11px/);
});
