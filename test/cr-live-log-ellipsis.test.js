import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
const appJs = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

test('Control Room log card truncates content to one line with ellipsis and enables row hover', () => {
  assert.doesNotMatch(css, /\.cr-live-log[^{]*\{[^}]*pointer-events:\s*none/);

  const crLiveContent = css.match(/(?:^|\n)\.cr-live-log\s+\.term\s*>\s*div\s*>\s*span:not\(\.t-time\)\s*\{[^}]*\}/);
  assert.ok(crLiveContent, 'expected .cr-live-log .term > div > span:not(.t-time) rule in public/style.css');
  assert.match(crLiveContent[0], /white-space:\s*nowrap/);
  assert.match(crLiveContent[0], /overflow:\s*hidden/);
  assert.match(crLiveContent[0], /text-overflow:\s*ellipsis/);

  // Ensure .run-log is not given single-line ellipsis truncation
  const runLogEllipsis = css.match(/\.run-log[^{]*\{[^}]*text-overflow:\s*ellipsis/);
  assert.equal(runLogEllipsis, null, '.run-log should not be truncated with ellipsis');
});

test('showControlLog sets full text as title tooltip on each row content span', () => {
  const fnMatch = appJs.match(/function showControlLog\(show\)\s*\{[\s\S]*?\n\}/);
  assert.ok(fnMatch, 'expected showControlLog function in public/app.js');
  const fnBody = fnMatch[0];
  assert.match(fnBody, /const full = `\$\{tag\} \$\{line\}`;/);
  assert.match(fnBody, /content\.textContent = line\.replace/);
  assert.match(fnBody, /content\.title = full;/);
});
