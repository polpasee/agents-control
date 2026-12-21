import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fmtMinutes, fmtWholeDollars, formatPrTick, prsStacks, seriesColor, spendSummary } from '../public/format.js';

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

test('fmtWholeDollars formats null as em dash and rounds numbers half-up to whole dollars', () => {
  const cases = [
    [null, '—'],
    [0, '$0'],
    [0.49, '$0'],
    [0.5, '$1'],
    [0.99, '$1'],
    [1.5, '$2'],
    [2.5, '$3'],
    [72.49, '$72'],
    [72.5, '$73'],
    [72.90, '$73'],
    [510.32, '$510'],
    [2187.09, '$2187'],
    [2236.59, '$2237'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(fmtWholeDollars(input), expected, String(input));
  }
});

test('tile3 spend rates use fmtWholeDollars and drop stale PR-step caveats', () => {
  assert.match(app, /<span class="kpi-rate-val">\$\{fmtWholeDollars\(kpis\.costPerDay\)\}<\/span>/);
  assert.match(app, /<span class="kpi-rate-val">\$\{fmtWholeDollars\(kpis\.costPerWeek\)\}<\/span>/);
  assert.match(app, /<span class="kpi-rate-val">\$\{fmtWholeDollars\(kpis\.costPerMonth\)\}<\/span>/);
  assert.doesNotMatch(app, /PR step not priced/);
  assert.doesNotMatch(app, /PR step has no cost field/);
});

test('renderKpis tile2 has no meta option in either branch', () => {
  const tile2Block = app.match(/const tile2 =[\s\S]*?(?=\n\s*const tile3 =)/)?.[0];
  assert.ok(tile2Block, 'expected tile2 block in renderKpis');
  assert.match(tile2Block, /kpiTile\('Avg price per task'/);
  assert.doesNotMatch(tile2Block, /\bmeta\s*[:,}]/);
});

test('formatPrTick formats values >= 1000 with K and leaves smaller values unchanged', () => {
  const cases = [
    [0, '0'],
    [5, '5'],
    [500, '500'],
    [1000, '1K'],
    [1500, '1.5K'],
    [2500, '2.5K'],
    [4000, '4K'],
    [10000, '10K'],
    [15000, '15K'],
    [1000000, '1M'],
    [1500000, '1.5M'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(formatPrTick(input), expected, String(input));
  }
});

test('prsStacks returns running totals when accumulate is true and daily counts when false without mutating input', () => {
  const input = [[2, 0, 1, 0, 3], [0, 4, 0, 2, 0]];
  const snapshot = input.map((r) => [...r]);

  assert.deepEqual(prsStacks(input, true), [[2, 2, 3, 3, 6], [0, 4, 4, 6, 6]]);
  assert.deepEqual(input, snapshot);

  const daily = prsStacks(input, false);
  assert.deepEqual(daily, [[2, 0, 1, 0, 3], [0, 4, 0, 2, 0]]);
  daily[0][0] = 99;
  assert.deepEqual(input, snapshot);

  assert.deepEqual(prsStacks(input, true, [10, 5]), [[12, 12, 13, 13, 16], [5, 9, 9, 11, 11]]);
  assert.deepEqual(prsStacks(input, false, [10, 5]), [[2, 0, 1, 0, 3], [0, 4, 0, 2, 0]]);
});

test('Merged PRs Accumulate toggle defaults ON in index.html and app.js', () => {
  assert.match(html, /<input type="checkbox" id="prs-accumulate" checked>/);
  assert.match(app, /\blet prsAccumulate = true;/);
});

test('renderPrsChart pins Y max and cumulative/daily Y-axis label order', () => {
  const block = app.match(/function renderPrsChart[\s\S]*?(?=\nconst yesNo =)/)?.[0];
  assert.ok(block, 'expected renderPrsChart in app.js');
  assert.ok(block.includes('const maxTotal = Math.max(...totals);'));
  assert.ok(block.includes("prsAccumulate ? 'PRs merged (cumulative)' : 'PRs merged'"));
  assert.ok(block.includes("prsAccumulate ? 'Net lines of code (cumulative)' : 'Net lines of code'"));
  assert.ok(block.includes('prsStacks([dailyLines], prsAccumulate, [data.linesBefore])'));
  assert.match(block, /const locColor = 'var\(--text-primary\)';/);
  assert.match(block, /<polyline[^>]*stroke="var\(--bg-base\)"[^>]*stroke-width="4"/);
  assert.match(block, /<polyline[^>]*stroke="\$\{locColor\}"[^>]*stroke-width="2"/);
  assert.match(block, /<circle[^\n]*fill="\$\{locColor\}"[^>]*stroke="var\(--bg-base\)"/);
  assert.match(block, /<i style="background:\$\{locColor\}"><\/i>Net lines of code/);
  const barPalette = app.match(/const SERIES_COLORS = \[([^\]]+)\];/)?.[1] ?? '';
  assert.ok(!barPalette.includes('--text-primary'), 'the lines-of-code colour must not collide with SERIES_COLORS');
});

test('prs-accumulate change listener updates prsAccumulate from checkbox and re-renders', () => {
  assert.match(
    app,
    /\$\('#prs-accumulate'\)\.addEventListener\('change',\s*\(e\)\s*=>\s*\{\s*prsAccumulate = e\.target\.checked;\s*if \(prsData\) renderPrsChart\(prsData\);\s*\}\);/,
  );
});

test('seriesColor gives a model the same colour whatever series are plotted, and distinct known models differ', () => {
  const known = ['sonnet-5.6', 'opus-5.6', 'astra-6.3', 'sonnet-5.5', 'opus-5.5', 'haiku-5.5', 'fable-5.2', 'sol-6.1', 'sol-6.2', 'neon-4', 'hydrogen-4', 'argon-4', 'gemini-3.8'];
  const colorsA = Object.fromEntries(known.map((n) => [n, seriesColor(n)]));
  const colorsB = Object.fromEntries([...known].reverse().slice(2).map((n) => [n, seriesColor(n)]));
  for (const [n, c] of Object.entries(colorsB)) assert.equal(c, colorsA[n]);
  assert.equal(new Set(Object.values(colorsA)).size, known.length);
  assert.equal(seriesColor('sonnet-5.5'), 'var(--orange)');
  assert.equal(seriesColor('mystery-9'), seriesColor('mystery-9'));
  assert.match(seriesColor('mystery-9'), /^var\(--[a-z]+\)$/);
});

test('the Coding score chart colours legend, lines and dots through seriesColor, not the series index', () => {
  assert.equal(app.match(/seriesColor\(series\[i\]\.name\)/g).length, 2);
  assert.doesNotMatch(app, /SERIES_COLORS\[i % SERIES_COLORS\.length\]/);
});

test('Coding score chart labels try above, below, left then right, kept inside the plot', () => {
  assert.match(app, /\[above, below, toLeft, toRight\]\.find\(\(b\) => !collides\(b\) && b\.x1 >= left && b\.x2 <= right\)/);
  assert.match(app, /anchor: 'end'/);
  assert.match(app, /anchor: 'start'/);
});

test('fmtMinutes shows minutes, hours and days, and an em dash for null', () => {
  const cases = [
    [null, '—'], [0, '0m'], [0.3, '<1m'], [0.6, '1m'], [47.6, '48m'], [59.4, '59m'], [59.6, '1h 00m'],
    [125, '2h 05m'], [1439, '23h 59m'], [1440, '1d 0h'], [4500, '3d 3h'],
  ];
  for (const [min, text] of cases) assert.equal(fmtMinutes(min), text, String(min));
});

test('the Performance tab renders three trend charts from /api/performance trends and no step-time or completed tiles', () => {
  assert.match(app, /renderTrends\(perfData\.trends\)/);
  for (const id of ['trend-rounds', 'trend-steps', 'trend-waits']) assert.match(html, new RegExp(`id="${id}"`));
  assert.doesNotMatch(html, /perf-times/);
  assert.doesNotMatch(app, /kpiTile\('(Completed cards|Review rounds \/ card)'/);
  // A single day (Today range) must have span 0 so the point and label are centred, not on the y-axis.
  assert.match(app, /const span = Math\.round\(/);
  for (const key of ['rounds', 'steps13', 'step4', 'step5', 'queue', 'total']) assert.match(app, new RegExp(`\\['${key}', `));
  assert.doesNotMatch(app, /\['todo', 'Todo wait'|'Average total', '--lime'/);
});

test('task average and cost per acceptance include all priced models and all steps', () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({
    family: i < 5 ? 'one' : 'two', cost: 0.5, allStepsCost: i < 5 ? 1 : 9, score: i < 5 ? 8 : 7,
  }));
  rows.push({ cost: null, allStepsCost: 50, score: 10 });
  assert.deepEqual(spendSummary(rows), { n: 10, total: 50, avg: 5, perOk: 10 });
  assert.deepEqual(spendSummary([]), { n: 0, total: 0, avg: null, perOk: null });
  assert.equal(spendSummary(rows.slice(5)).perOk, null);
});
