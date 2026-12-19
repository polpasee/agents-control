import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
const zOf = (re) => Number(css.match(re)[1].match(/z-index:\s*(\d+)/)[1]);

test('phone (<=640px): the moved 3D|2D switch sits above the 3D canvas so 2D stays tappable', () => {
  const mode = zOf(/\.cr-views:has\(\.cr-calls\) \.cr-mode:not\(\.cr-calls\) \{([^}]*)\}/);
  const canvas = zOf(/\n\.cr-3d \{([^}]*)\}/);
  assert.ok(mode > canvas, `.cr-mode z-index ${mode} must be above .cr-3d z-index ${canvas}`);
});
