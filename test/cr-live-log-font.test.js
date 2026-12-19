import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');

test('Control Room log card uses page body font while keeping .term monospace and .t-time tabular-nums', () => {
  const crLiveLogTerm = css.match(/\.cr-live-log\s+\.term\s*\{[^}]*\}/);
  assert.ok(crLiveLogTerm, 'expected .cr-live-log .term rule in public/style.css');
  assert.match(crLiveLogTerm[0], /font-family:\s*var\(--font-body\)/);

  const term = css.match(/(?:^|\n)\.term\s*\{[^}]*\}/);
  assert.ok(term, 'expected .term rule in public/style.css');
  assert.match(term[0], /var\(--font-mono\)/);

  const tTime = css.match(/\.term\s+\.t-time\s*\{[^}]*\}/);
  assert.ok(tTime, 'expected .term .t-time rule in public/style.css');
  assert.match(tTime[0], /font-variant-numeric:\s*tabular-nums/);
});
