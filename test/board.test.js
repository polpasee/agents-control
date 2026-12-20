import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BOARD_COLUMNS, cardsOfColumn, cardTitleHtml, dialogTitleHtml, dropStatus, lowestScore, onHold, queueBadge, reworkBadgeHtml, reworkRound, waitText, withReviewerFixes } from '../public/board.js';

const column = (key) => BOARD_COLUMNS.find((c) => c.key === key);
const task = (id, status, priority, createdAt) => ({ id, status, priority, createdAt });

test('the five columns cover every workflow state exactly once, in order', () => {
  assert.deepEqual(BOARD_COLUMNS.map((c) => c.key), ['todo', 'coding', 'verify', 'pr', 'done']);
  assert.deepEqual(BOARD_COLUMNS.flatMap((c) => c.states), ['todo', 'explore', 'plan', 'implement', 'verify', 'pr', 'done']);
});

test('a merged column lists priority first, then state order, then age', () => {
  const tasks = [
    task('plan-old', 'plan', 'normal', '2026-10-01'),
    task('impl-crit', 'implement', 'critical', '2026-10-03'),
    task('explore-new', 'explore', 'normal', '2026-10-05'),
    task('explore-old', 'explore', 'normal', '2026-10-02'),
    task('review-card', 'verify', 'critical', '2026-10-01'),
  ];
  assert.deepEqual(cardsOfColumn(tasks, column('coding')).map((t) => t.id),
    ['impl-crit', 'explore-old', 'explore-new', 'plan-old']);
  assert.deepEqual(cardsOfColumn(tasks, column('verify')).map((t) => t.id), ['review-card']);
});

test('dropping on a merged column asks for its first state unless the card is already in it', () => {
  assert.equal(dropStatus(task('a', 'todo'), column('coding')), 'explore');
  assert.equal(dropStatus(task('a', 'verify'), column('coding')), 'explore');
  assert.equal(dropStatus(task('a', 'implement'), column('coding')), null);
  assert.equal(dropStatus(task('a', 'implement'), column('verify')), 'verify');
  assert.equal(dropStatus(task('a', 'verify'), column('verify')), null);
  assert.equal(dropStatus(task('a', 'verify'), column('pr')), 'pr');
});

test('dropping on todo or done asks for that state, as before', () => {
  assert.equal(dropStatus(task('a', 'plan'), column('todo')), 'todo');
  assert.equal(dropStatus(task('a', 'todo'), column('done')), 'done');
  assert.equal(dropStatus(task('a', 'done'), column('done')), null);
});

const rounds = (...scores) => scores.map((score, i) => ({ round: i + 1, score }));

test('the card shows the lowest scored round, whatever the order', () => {
  assert.equal(lowestScore(rounds(9, 6)), 6);
  assert.equal(lowestScore(rounds(6, 9)), 6);
  assert.equal(lowestScore(rounds(null, 6, 9)), 6);
  assert.equal(lowestScore(rounds(6, null)), 6);
  assert.equal(lowestScore(rounds(0, 7)), 0);
});

test('the card shows no score when no round has one', () => {
  assert.equal(lowestScore([]), null);
  assert.equal(lowestScore(rounds(null, null)), null);
});

test('the reviewer\'s fixes follow the score; zero is reported, null or a missing field is not', () => {
  assert.equal(withReviewerFixes('8.5', 1), '8.5 · reviewer fixed 1');
  assert.equal(withReviewerFixes('8.5', 0), '8.5 · reviewer fixed 0');
  assert.equal(withReviewerFixes('8.5', null), '8.5');
  assert.equal(withReviewerFixes('8.5', undefined), '8.5');
});

test('a column lists its active cards first, then the queued ones by state and queue position', () => {
  const q = (id, status, priority, queuePosition) => ({ ...task(id, status, priority, '2026-10-01'), queuedAt: '2026-11-04T01:00:00Z', queuePosition });
  const tasks = [
    q('pr-q2', 'pr', 'critical', 2),
    task('pr-active', 'pr', 'low', '2026-10-09'),
    q('pr-q1', 'pr', 'normal', 1),
    q('impl-q1', 'implement', 'normal', 1),
    q('plan-q1', 'plan', 'low', 1),
    task('impl-active', 'implement', 'low', '2026-10-01'),
  ];
  assert.deepEqual(cardsOfColumn(tasks, column('pr')).map((t) => t.id), ['pr-active', 'pr-q1', 'pr-q2']);
  assert.deepEqual(cardsOfColumn(tasks, column('coding')).map((t) => t.id), ['impl-active', 'plan-q1', 'impl-q1']);
});

test('queue badge: position and wait on a queued card, actual activity on cards holding slots', () => {
  const now = Date.parse('2026-11-04T02:00:00Z');
  const queued = { status: 'pr', queuedAt: '2026-11-04T01:48:00Z', queuePosition: 1 };
  const second = { status: 'pr', queuedAt: '2026-11-04T00:00:30Z', queuePosition: 2 };
  const active = { status: 'pr', queuedAt: null };
  assert.equal(queueBadge(queued, [active, queued], now), 'Queue #1 · 12m');
  assert.equal(queueBadge(second, [active, second], now), 'Queue #2 · 1h 59m');
  assert.equal(queueBadge(active, [active, queued], now), 'Waiting for review');
  assert.equal(queueBadge(active, [active], now, { kind: 'reviewer', status: 'running' }), 'Reviewer running');
  const verifying = { status: 'verify', queuedAt: null };
  assert.equal(queueBadge(verifying, [verifying], now), 'Waiting for verification');
  assert.equal(queueBadge(verifying, [verifying, { status: 'verify', queuedAt: '2026-11-04T01:00:00Z' }], now, { kind: 'verifier', status: 'paused' }), 'Verifier paused');
  assert.equal(queueBadge({ status: 'verify', queuedAt: '2026-11-04T01:48:00Z', queuePosition: 1 }, [], now), 'Queue #1 · 12m');
  assert.equal(waitText(42_000), '42s');
  assert.equal(waitText(-5), '0s');
});

test('a card is on hold when a description line starts with HOLD', () => {
  for (const d of ['HOLD until the owner says so', 'Intro\n**HOLD** wait', '__HOLD__', '- HOLD', '> HOLD', '## HOLD', '[HOLD] x', 'HOLD: รอ']) {
    assert.equal(onHold({ description: d }), true, d);
  }
  for (const d of ['HOLDING the lock', 'HOLD_ME', 'Do not HOLD', 'hold this', '', null, undefined]) {
    assert.equal(onHold({ description: d }), false, String(d));
  }
});

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

test('card title leads the 8-char id, with full id in title attribute', () => {
  const id = 'abcd1234-1111-2222-3333-444444444444';
  const html = cardTitleHtml({ id, title: 'Fix login', repository: 'demo/web' }, esc);
  assert.match(html, /<div class="card-title">Fix login<\/div>\s*<div class="card-repo"><span>demo\/web<\/span>/);
  assert.match(html, new RegExp(`title="${id}">abcd1234</span>`));
  assert.ok(html.indexOf('Fix login') < html.indexOf('<span class="pill card-id"'));
});

test('card title escapes HTML characters in the id and title', () => {
  const id = '<"a&b>-1111-2222';
  const html = cardTitleHtml({ id, title: '<b>&"', repository: '<demo>' }, esc);
  assert.ok(html.includes('<div class="card-title">&lt;b&gt;&amp;&quot;</div>'));
  assert.ok(html.includes('<span>&lt;demo&gt;</span><span class="pill card-id" title="&lt;&quot;a&amp;b&gt;-1111-2222">&lt;&quot;a&amp;b&gt;-1</span>'));
});

test('dialog title shows the 8-char id pill after Edit Task, with full id in title attribute', () => {
  const id = '1234abcd-1111-2222-3333-444444444444';
  const html = dialogTitleHtml({ id, title: 'Fix login' }, esc);
  assert.equal(html, `Edit Task <span class="pill card-id" title="${id}">1234abcd</span>`);
  assert.ok(html.indexOf('Edit Task') < html.indexOf('<span class="pill card-id"'));
});

test('dialog title omits the id pill for New Task or a task without an id', () => {
  assert.equal(dialogTitleHtml(null, esc), 'New Task');
  assert.equal(dialogTitleHtml(undefined, esc), 'New Task');
  assert.equal(dialogTitleHtml({ title: 'No id yet' }, esc), 'Edit Task');
  assert.equal(dialogTitleHtml({ id: '', title: 'Empty id' }, esc), 'Edit Task');
});

test('dialog title escapes HTML characters in the task id', () => {
  const id = '<"a&b>-1111-2222';
  const html = dialogTitleHtml({ id }, esc);
  assert.equal(html, 'Edit Task <span class="pill card-id" title="&lt;&quot;a&amp;b&gt;-1111-2222">&lt;&quot;a&amp;b&gt;-1</span>');
});

test('openDialog wires #dialog-title to dialogTitleHtml and .pill.card-id is not card-scoped', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  assert.match(app, /\$\('#dialog-title'\)\.innerHTML = dialogTitleHtml\(task, esc\);/);
  assert.match(css, /(?:^|\n)\.pill\.card-id\s*\{/);
  assert.doesNotMatch(css, /\.card\s+\.pill\.card-id\s*\{/);
});

test('reworkRound returns the highest Implement (step 3) round when >= 2, else null', () => {
  assert.equal(reworkRound({}), null);
  assert.equal(reworkRound({ metrics: { groups: [] } }), null);
  assert.equal(reworkRound({ metrics: { groups: [{ step: 1, round: 1 }, { step: 3, round: 1 }, { step: 4, round: 1 }] } }), null);
  assert.equal(reworkRound({ metrics: { groups: [{ step: 3, round: 1 }, { step: 4, round: 2 }] } }), null);
  assert.equal(reworkRound({ metrics: { groups: [{ step: 3, round: 1 }, { step: 3, round: 2 }] } }), 2);
  assert.equal(reworkRound({ metrics: { groups: [{ step: 3, round: 3 }, { step: 3, round: 1 }, { step: 3, round: 2 }] } }), 3);
});

test('reworkBadgeHtml hides round 1 and renders an orange R{round} pill for round >= 2 in every column', () => {
  assert.equal(reworkBadgeHtml({ status: 'implement', metrics: { groups: [{ step: 3, round: 1 }] } }), '');
  for (const status of ['implement', 'verify', 'pr', 'done']) {
    const html = reworkBadgeHtml({ status, metrics: { groups: [{ step: 3, round: 1 }, { step: 3, round: 2 }, { step: 3, round: 3 }] } });
    assert.equal(html, '<span class="pill rework" title="Rework round 3: an earlier verification scored under 8">R3</span>', status);
  }
});
