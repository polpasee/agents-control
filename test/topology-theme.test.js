import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SPACE, PHASE, phaseOf, progressOf, isPurple, skyShadows } from '../public/topology-theme.js';

const read = (p) => readFileSync(new URL(`../public/${p}`, import.meta.url), 'utf8');
const css = read('style.css');
const hexes = (text) => text.match(/#[0-9a-fA-F]{6}\b/g) ?? [];
const rgbs = (text) => [...text.matchAll(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)/g)].map(([, r, g, b]) => `#${[r, g, b].map((x) => Number(x).toString(16).padStart(2, '0')).join('')}`);

test('isPurple tells indigo and violet from the space palette', () => {
  for (const c of ['#a78bfa', '#8b5cf6', '#7c3aed', '#c084fc', '#4f46e5', '#6366f1', '#2563eb']) assert.ok(isPurple(c), c);
  for (const c of ['#7dd3fc', '#fbbf24', '#22d3ee', '#b7f34a', '#e2e8f0', '#71717a', '#f87171', '#4ade80', '#148caa', '#0d9488']) assert.ok(!isPurple(c), c);
});

test('the Topology theme has no purple: palette, phase colours, the card CSS, the log panel and the app.js colour maps', () => {
  const colours = [...Object.values(SPACE).flat(), ...Object.values(PHASE).flatMap((p) => [p.color, p.ring, ...p.core, p.label])];
  for (const c of colours) assert.ok(!isPurple(c), `palette ${c}`);
  // The CSS that dresses the card, both views and the log (from the 2D graph block to the toolbar block).
  const card = css.slice(css.indexOf('/* ---------- Control Room graph:'), css.indexOf('/* The card dialog'))
    + css.slice(css.indexOf('/* Control Room: the 3D topology'), css.indexOf('/* Toolbar: the Token Checkup'));
  for (const c of [...hexes(card), ...rgbs(card)]) assert.ok(!isPurple(c), `css ${c}`);
  assert.doesNotMatch(card, /var\(--purple\)|oklch\([^)]*\b(29\d|30\d|28\d)(\.\d+)?\)/);
  assert.match(css, /\.cr-live-log \.t-think|\.cr-live-log \.lg-dir\.think/); // the log's "…" lines are pale blue, not --purple
  const app = read('app.js');
  const model = app.slice(app.indexOf('function topologyModel()'), app.indexOf('async function loadTools'));
  assert.doesNotMatch(model, /purple/);
  assert.doesNotMatch(app.slice(app.indexOf('const toolColor'), app.indexOf('function topoBand')), /purple/);
  assert.doesNotMatch(app.slice(app.indexOf('function renderGraph'), app.indexOf("$('#cr-graph').addEventListener")), /purple/);
});

test('phase colours: ice while it works, amber while it is verified, grey when queued', () => {
  assert.equal(phaseOf('implement').color, '#7dd3fc');
  assert.equal(phaseOf('explore').color, '#7dd3fc');
  assert.equal(phaseOf('plan').color, '#7dd3fc');
  assert.equal(phaseOf('verify').color, '#fbbf24');
  assert.equal(phaseOf('todo').color, '#71717a');
  assert.equal(SPACE.agent, '#22d3ee');
  assert.equal(SPACE.subagent, '#e2e8f0');
  assert.equal(SPACE.tool, '#b7f34a');
});

test('progress ring grows along the workflow', () => {
  const order = ['todo', 'explore', 'plan', 'implement', 'verify', 'pr'].map(progressOf);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.equal(progressOf('todo'), 0);
  assert.equal(progressOf('pr'), 1);
});

test('the starfield is seeded: the same sky every time, three layers, built once', () => {
  const a = skyShadows(1560, 1000), b = skyShadows(1560, 1000);
  assert.deepEqual(a, b);
  assert.equal(a.length, 3);
  assert.deepEqual(a.map((l) => l.split('),').length), [220, 70, 16]);
  assert.notDeepEqual(skyShadows(1560, 1000, 8), a);
  assert.match(read('app.js'), /skyShadows\(1560, 1000\)\.forEach/);
});

test('prefers-reduced-motion stops every animation: the sky, the 2D graph, the log rows and the 3D renderer', () => {
  const block = css.match(/@media \(prefers-reduced-motion: reduce\) \{\s*\n\s*\.cr-sky[^}]*\}[\s\S]*?\n\}/)[0];
  for (const sel of ['.cr-sky', '.cr-graph *', '.cr-live-log *']) assert.ok(block.includes(sel), sel);
  assert.match(block, /animation:\s*none\s*!important/);
  assert.match(block, /\.cr-graph \.req, \.cr-graph \.res \{ display: none; \}/); // SMIL particles ignore animation:none
  const js = read('topology3d.js');
  assert.match(js, /matchMedia\('\(prefers-reduced-motion: reduce\)'\)/);
  assert.match(js, /const t = calm \? 0 : now;/);
  assert.match(js, /state\.auto && !calm/);
  assert.match(js, /if \(!reduced\.matches\) \{ bursts\.push/);
  assert.match(read('app.js'), /if \(fresh && !reducedMotion\(\)\)/);
});

test('log -> graph burst: only a fresh line fires it, once per message, on the card named by the line', () => {
  const app = read('app.js');
  assert.match(app, /const fresh = ts !== null \? Date\.now\(\) - ts < 5000/);
  assert.equal((app.match(/topo3d\.burst\(taskId\)/g) ?? []).length, 1);
  assert.match(app, /function burst2d\(taskId\)/);
  assert.match(read('topology3d.js'), /const burstTarget = \(list, task\)/);
});

test('Topology card shares the Control Room panel surface and border with CHECK-UP (.cr-panel)', () => {
  const control = css.match(/\n\.control\s*\{[^}]*\}/)[0];
  const panel = css.match(/\.cr-panel\s*\{[^}]*\}/)[0];
  const topo = css.match(/\n\.cr-topo-card\s*\{[^}]*\}/)[0];
  assert.match(control, /--cr-surface:\s*rgba\(255,\s*255,\s*255,\s*0\.03\)/);
  assert.match(control, /--cr-line:\s*rgba\(255,\s*255,\s*255,\s*0\.07\)/);
  assert.match(panel, /background:\s*var\(--cr-surface\)/);
  assert.match(panel, /border:\s*1px solid var\(--cr-line\)/);
  assert.match(topo, /background:\s*var\(--cr-surface\)/);
  assert.match(topo, /border:\s*1px solid var\(--cr-line\)/);
  assert.match(topo, /backdrop-filter:\s*blur\(12px\)/);
  assert.doesNotMatch(topo, /gradient|box-shadow/);
  // Phone override keeps layout sizing without overriding the shared surface
  const phone = css.slice(css.indexOf('@media (max-width: 640px) {\n  .cr-topo-card'));
  const phoneTopo = phone.match(/\.cr-topo-card\s*\{[^}]*\}/)[0];
  assert.doesNotMatch(phoneTopo, /background|border-color|box-shadow/);
});
