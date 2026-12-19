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
