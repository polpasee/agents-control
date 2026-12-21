import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { centreShift } from '../public/topology3d.js';

const read = (p) => readFileSync(new URL(`../public/${p}`, import.meta.url), 'utf8');
const css = read('style.css');

test('Topology log overlay (desktop): bare (no border, fill, blur or shadow), no divider line, no height cap, titled "Log events"', () => {
  const box = css.match(/\n\.cr-live-log\s*\{[^}]*\}/)[0];
  assert.match(box, /border:\s*0;[^}]*background:\s*none;[^}]*backdrop-filter:\s*none;[^}]*box-shadow:\s*none;/); // overrides .cr-panel's glass
  assert.match(box, /position:\s*absolute/);
  const term = css.match(/\.cr-live-log\s+\.term\s*\{[^}]*\}/)[0];
  assert.match(term, /border-top:\s*none/);
  assert.doesNotMatch(term, /max-height/);
  assert.doesNotMatch(css.match(/\.cr-panel\s*\{[^}]*\}/)[0], /transparent/);
  assert.match(read('app.js'), /const CONTROL_LOG_LINES = 10;/);
  assert.match(read('index.html'), /id="cr-live-title">Log events</);
});

test('Phone (<=640px): the log is its own panel under the Topology card, outside the card', () => {
  const html = read('index.html');
  const card = html.slice(html.indexOf('id="cr-topo-card"'), html.indexOf('<section class="cr-panel cr-live-log"'));
  assert.ok(html.indexOf('id="cr-live-log"') > html.indexOf('id="cr-topo-card"'));
  // The slice starts inside the card's own opening tag: one more </div> than <div> means the card is closed before the log.
  assert.equal((card.match(/<\/div>/g) ?? []).length, (card.match(/<div/g) ?? []).length + 1);
  assert.ok(!card.includes('cr-live-log'));
  const phone = css.slice(css.indexOf('@media (max-width: 640px) {\n  .cr-topo-card'));
  assert.match(phone.match(/\.cr-live-log\s*\{[^}]*\}/)[0], /position:\s*static/);
  assert.match(phone, /\.cr-graph \.agent-model\s*\{\s*display:\s*none/);
});

test('Topology card: the work summary replaces the legend and hint; on a phone it stays visible above the FOCUS chips', () => {
  const html = read('index.html');
  const card = html.slice(html.indexOf('id="cr-topo-card"'), html.indexOf('<section class="cr-panel cr-live-log"'));
  assert.match(card, /class="cr-foot" id="control-summary"/);
  assert.equal(html.match(/id="control-summary"/g).length, 1);
  for (const f of ['index.html', 'app.js', 'style.css']) assert.doesNotMatch(read(f), /cr-legend|cr-hint/);
  assert.match(css, /\.cr-focus:not\(:empty\) ~ \.cr-foot\s*\{\s*bottom:/);
});

test('Phone: the graph (3D and 2D) is centred in the band between the stat strip and the work summary', () => {
  const app = read('app.js'), js = read('topology3d.js');
  assert.match(app, /function topoBand\(el\)[\s\S]*if \(!isPhone\(\)\) return null/);
  assert.match(app, /band: \(\) => topoBand\(\$\('#cr-3d'\)\)/);
  assert.match(app, /function syncGraph2d\(\)/);
  assert.match(js, /\(b\[0\] \+ b\[1\]\) \/ 2 - \(top \+ bottom\) \/ 2/);
  assert.match(js, /const TOP_GAP = 72;/);
});

test('2D centring uses the drawn content box, not the viewBox', () => {
  // content 332..523 in a band 284.5..614.2: centre 427.5 -> mid 449.35
  assert.equal(centreShift([284.5, 614.2], [332, 523]), 449.35 - 427.5);
  assert.equal(centreShift([0, 100], [25, 75]), 0);
  assert.match(read('app.js'), /centreShift\(b, \[lo - g, hi - g\]\)/);
  assert.match(read('app.js'), /circle:not\(\.fx\)/); // halos, ripples, particles and bursts are not content
});
