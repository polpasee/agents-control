import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { reworkBadgeHtml } from '../public/board.js';
import { summarize } from '../src/metrics.js';

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');

test('cardHtml places the agent row immediately after the date chip and last in the card', () => {
  const cardHtml = app.split('function cardHtml(')[1].split('\n}')[0];
  assert.match(cardHtml, /<div class="card-since"><span[^\n]*<\/span><\/div>\s+\$\{agentControlsHtml\(t\)\}\s+<\/article>/);
});

test('cardHtml places the rework badge right after the priority pill and before HOLD / NEED INPUT', () => {
  const cardHtml = app.split('function cardHtml(')[1].split('\n}')[0];
  assert.match(
    cardHtml,
    /<span class="card-lead"><span class="pill \$\{esc\(t\.priority\)\}">\$\{esc\(t\.priority\)\}<\/span>\$\{reworkBadgeHtml\(t\)\}\$\{onHold\(t\)/,
  );
});

test('rework badge is omitted on round 1 and shows R3 with tooltip on round 3 across columns', () => {
  const mkStep = (step, round, minute, score = null) => ({
    step, round, model: 'claude-opus-5-5', effort: 'high',
    inputTokens: 100, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 50,
    startedAt: `2026-12-01T10:0${minute}:00.000Z`, endedAt: `2026-12-01T10:0${minute + 1}:00.000Z`, score,
  });

  const round1 = { status: 'implement', statusHistory: [], workflowSteps: [mkStep(1, 1, 0), mkStep(2, 1, 1), mkStep(3, 1, 2)] };
  assert.equal(reworkBadgeHtml({ ...round1, metrics: summarize(round1) }), '');

  const round3Steps = [
    mkStep(3, 1, 0), mkStep(4, 1, 1, 5),
    mkStep(3, 2, 2), mkStep(4, 2, 3, 5),
    mkStep(3, 3, 4),
  ];
  for (const status of ['implement', 'verify', 'pr', 'done']) {
    const task = { status, statusHistory: [], workflowSteps: round3Steps };
    const badge = reworkBadgeHtml({ ...task, metrics: summarize(task) });
    assert.equal(badge, '<span class="pill rework" title="Rework round 3: an earlier verification scored under 8">R3</span>', status);
  }
});

test('style.css styles .pill.rework in orange (distinct from .pill.high amber)', () => {
  assert.match(css, /\.pill\.rework\s*\{[^}]*background:\s*color-mix\(in oklch,\s*var\(--orange\)\s*14%,\s*transparent\)[^}]*color:\s*var\(--orange\)/);
  assert.match(css, /\.pill\.high\s*\{[^}]*color:\s*var\(--amber\)/);
});
