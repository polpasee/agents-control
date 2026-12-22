import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../public/${p}`, import.meta.url), 'utf8');

test('phone (<=640px): single column, Topology stays above Check-up (no order override)', () => {
  const css = read('style.css');
  const mq = css.match(/@media \(max-width: 640px\) \{ \.cr-graph-wrap[^\n]*/)[0];
  assert.match(mq, /grid-template-columns:\s*minmax\(0, 1fr\)/);
  assert.doesNotMatch(mq, /\.cr-side\s*\{[^}]*order/);
  const html = read('index.html');
  assert.ok(html.indexOf('class="cr-topo') < html.indexOf('class="cr-side'));
});

test('Needs attention sits at the top of .cr-side as a .cr-panel and stays above Topology on phone', () => {
  const html = read('index.html');
  const sideStart = html.indexOf('class="cr-side"');
  const bottomStart = html.indexOf('class="cr-bottom"');
  const side = html.slice(sideStart, bottomStart);
  assert.ok(!html.slice(0, sideStart).includes('id="attention"'), '#attention removed from above Topology');
  assert.match(side, /<section class="cr-panel" id="attention" aria-labelledby="attention-title">/);
  assert.match(side, /<h3 id="attention-title">Needs attention <span id="attention-count"><\/span><\/h3>/);
  assert.match(side, /id="attention-toggle" aria-controls="attention-list" aria-expanded="false" hidden/);
  assert.ok(side.indexOf('id="attention"') < side.indexOf('id="work-title"'), '#attention above Work by stage');
  assert.ok(side.indexOf('id="work-title"') < side.indexOf('id="cr-checkup"'), 'Work by stage above Check-up');

  const topo = html.slice(html.indexOf('id="cr-topo-card"'), sideStart);
  assert.ok(topo.includes('id="control-summary"'), '#control-summary stays inside Topology card');

  const css = read('style.css');
  assert.match(css, /#attention-list\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/);
  assert.match(css, /#attention-info\s*\{[^}]*flex-direction:\s*column[^}]*overflow-wrap:\s*anywhere/);
  const mq = css.match(/@media \(max-width: 640px\) \{ \.cr-graph-wrap[^\n]*/)[0];
  assert.match(mq, /\.cr-side\s*\{[^}]*display:\s*contents/);
  assert.match(mq, /#attention\s*\{[^}]*order:\s*-1/);
});
