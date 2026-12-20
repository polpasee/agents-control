import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import * as board from '../public/board.js';

const tasks = [
  { id: 'abc-123', title: 'Fix badge', description: 'Check header', priority: 'high', repository: 'demo/web', codingModel: 'one', verificationModel: 'two' },
  { id: 'def-456', title: 'Check release', priority: 'low', repository: 'demo/api', prModel: 'two' },
];

test('board search is case insensitive and matches ID, title, description or repository', () => {
  for (const query of [' ABC-1 ', 'BADGE', 'header', 'demo/web']) {
    assert.deepEqual(board.filterTasks(tasks, { query }), [tasks[0]]);
  }
  assert.deepEqual(board.filterTasks(tasks, { query: '  ' }), tasks);
  assert.deepEqual(board.filterTasks(tasks, { query: 'unknown' }), []);
});

test('filters intersect across all three model roles and leave the board intact', () => {
  assert.deepEqual(board.filterTasks(tasks, { model: 'two' }), tasks);
  assert.deepEqual(board.filterTasks(tasks, { model: 'one' }), [tasks[0]]);
  assert.deepEqual(board.filterTasks(tasks, { query: 'check', priority: 'low', model: 'two', repository: 'demo/api' }), [tasks[1]]);
  assert.deepEqual(board.filterTasks(tasks, { priority: 'high', repository: 'demo/api' }), []);
  assert.equal(tasks.length, 2);
});

test('a failed refresh preserves the timestamp, hides the live stream and retries on recovery', async () => {
  const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const elements = {};
  const $ = key => elements[key] ??= { dataset: {} };
  let fail = false, stream = true;
  const context = {
    $, navigator: { onLine: true }, meta: {}, currentView: () => 'control', showControlLog: on => { stream = on; },
    refreshView: async () => { if (fail) throw new Error('Unavailable'); },
  };
  const load = runInNewContext(source.slice(source.indexOf('let refreshId ='), source.indexOf('async function refreshView(')) + '\nload', context);
  await load();
  const stamp = $('#last-updated').textContent;
  assert.ok(stamp);
  fail = true;
  await load();
  assert.equal($('#connection-state').textContent, 'Reconnecting');
  assert.equal($('#last-updated').textContent, stamp);
  assert.equal(stream, false);
  context.navigator.onLine = false;
  await load();
  assert.equal($('#connection-state').textContent, 'Offline');
  fail = false;
  await load();
  assert.equal($('#connection-state').textContent, 'Online');
  assert.equal(stream, true);
  context.meta.runnerEnabled = true;
  context.runnerState = null;
  await load();
  assert.equal($('#connection-state').textContent, 'Degraded');
  assert.equal(stream, false);
  context.runnerState = {};
  await load();
  assert.equal($('#connection-state').textContent, 'Online');
  assert.equal(stream, true);
});

test('polling restores the exact action, with card and search fallbacks', () => {
  const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const focus = [];
  const button = { focus: opts => focus.push(['button', opts.preventScroll]) };
  const card = { focus: () => focus.push('card'), querySelector: q => q === '[data-act="review"]' ? button : null };
  const restore = runInNewContext(source.slice(source.indexOf('function restoreBoardFocus'), source.indexOf('function renderBoard(')) + '\nrestoreBoardFocus', {
    CSS: { escape: String },
    board: { querySelector: q => q === '.card[data-id="demo"]' ? card : null },
    $: q => ({ focus: () => focus.push(q) }),
  });
  restore('demo', 'review');
  restore('demo', 'run');
  restore('gone', 'review');
  assert.deepEqual(focus, [['button', true], 'card', '#task-search']);
});
