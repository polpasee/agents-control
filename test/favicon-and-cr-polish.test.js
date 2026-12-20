import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { freshBoard } from './helpers.js';

const read = (p) => readFileSync(new URL(`../public/${p}`, import.meta.url), 'utf8');
const rule = (css, sel) => css.match(new RegExp(`(?:^|\\n)\\s*${sel.replace(/[.[\]"=()]/g, '\\$&')}\\s*\\{[^}]*\\}`))?.[0];

test('index.html links a real favicon and the server serves it as SVG', async () => {
  const href = read('index.html').match(/<link rel="icon"[^>]*href="([^"]+)"/)?.[1];
  assert.ok(href && !href.startsWith('data:'), 'favicon must be a file, not data:,');
  const { url, close } = await freshBoard();
  try {
    const res = await fetch(url.replace(/\/api$/, `/${href}`));
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /image\/svg\+xml/);
    assert.match(await res.text(), /<svg[\s\S]*<circle/);
  } finally { close(); }
});

test('pressed Control Room mode button is the flat lime of the logo, with a soft glow', () => {
  const r = rule(read('style.css'), '.cr-mode button[aria-pressed="true"]');
  assert.ok(r);
  assert.match(r, /background:\s*var\(--lime\)/);
  assert.doesNotMatch(r, /gradient|0 0 18px/);
});

test('Log events panel has no border, fill, blur or shadow on desktop and phone', () => {
  const css = read('style.css');
  const phone = css.slice(css.indexOf('@media (max-width: 640px) {\n  .cr-topo-card'));
  for (const r of [rule(css, '.cr-live-log'), phone.match(/\.cr-live-log\s*\{[^}]*\}/)[0]]) {
    // .cr-panel (same element) sets border/fill/blur: the rule must reset each explicitly
    assert.match(r, /border:\s*0;/);
    assert.match(r, /background:\s*none;/);
    assert.match(r, /backdrop-filter:\s*none;/);
    assert.match(r, /box-shadow:\s*none;/);
  }
});

test('stat cards use 19px numbers on desktop and 14px numbers on phones', () => {
  const css = read('style.css');
  assert.match(rule(css, '.cr-stat b'), /700 19px/);
  assert.match(rule(css, '.cr-stat'), /min-width:\s*62px/);
  assert.match(css, /\.cr-stat b \{ font-size: 14px/);
});
