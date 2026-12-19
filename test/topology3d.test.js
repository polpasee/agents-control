import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { layout, verticalReach, logSpeed } from '../public/topology3d.js';

const src = readFileSync(new URL('../public/topology3d.js', import.meta.url), 'utf8');

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

test('layout: the hub at the centre, cards on a sphere around it, each child further out than its parent', () => {
  const nodes = [
    { id: 'hub', kind: 'hub' },
    { id: 't1', kind: 'task', parent: 'hub' }, { id: 't2', kind: 'task', parent: 'hub' }, { id: 't3', kind: 'task', parent: 'hub' },
    { id: 'a1', kind: 'agent', parent: 't1' },
    { id: 's1', kind: 'subagent', parent: 'a1' },
    ...Array.from({ length: 10 }, (_, i) => ({ id: `tool${i}`, kind: 'tool', parent: 'a1' })),
    { id: 'st', kind: 'tool', parent: 's1' },
  ];
  const pos = layout(nodes);
  assert.deepEqual(pos.get('hub'), [0, 0, 0]);
  for (const t of ['t1', 't2', 't3']) assert.ok(Math.abs(dist(pos.get(t), [0, 0, 0]) - 250) < 1e-6);
  assert.ok(dist(pos.get('t1'), pos.get('t2')) > 100); // the cards are spread apart
  assert.ok(dist(pos.get('a1'), [0, 0, 0]) > dist(pos.get('t1'), [0, 0, 0])); // outward
  assert.ok(Math.abs(dist(pos.get('a1'), pos.get('t1')) - 150) < 1e-6);
  assert.ok(dist(pos.get('s1'), [0, 0, 0]) > dist(pos.get('a1'), [0, 0, 0]));
  assert.ok(pos.has('st'));
  assert.equal(pos.size, nodes.length);
  assert.ok(nodes.every((n) => pos.get(n.id).every(Number.isFinite)));
});

test('layout without a hub places nothing', () => {
  assert.equal(layout([{ id: 't', kind: 'task', parent: 'hub' }]).size, 0);
});

test('desktop centring: hub stays at h/2 (no pull toward TOP_GAP) and large graphs scale down to clear the header', () => {
  assert.doesNotMatch(src, /Math\.min\(state\.h \/ 2,\s*TOP_GAP - top\)/);
  assert.match(src, /state\.cy = state\.h \/ 2;/);
  assert.match(src, /availY \/ state\.fitY/);
  assert.match(src, /addEventListener\('dblclick',\s*\(\)\s*=>\s*Object\.assign\(state,\s*HOME\)\)/);

  // 0 cards: verticalReach stays at floor (100), hub centred at h/2 with plenty of room.
  const empty = [{ id: 'hub', kind: 'hub', size: 36 }];
  assert.equal(verticalReach(empty, layout(empty)), 100);

  // Multiple cards + agents + tools: at h=608 (1280x800 desktop), scaling by availY / verticalReach keeps every node >= TOP_GAP across all yaw angles.
  const nodes = [{ id: 'hub', kind: 'hub', size: 36 }];
  for (let i = 0; i < 6; i++) {
    nodes.push({ id: `t${i}`, kind: 'task', parent: 'hub', size: 22 });
    nodes.push({ id: `a${i}`, kind: 'agent', parent: `t${i}`, size: 15 });
    for (let j = 0; j < 6; j++) nodes.push({ id: `tool${i}_${j}`, kind: 'tool', parent: `a${i}`, size: 6 });
  }
  const pos = layout(nodes);
  const reach = verticalReach(nodes, pos);
  assert.ok(reach > 400, `expected large verticalReach, got ${reach}`);

  const w = 900, h = 608, TOP_GAP = 72, f = 900, pitch = -0.62;
  const fitR = Math.max(330, ...[...pos.values()].map((p) => Math.hypot(...p) + 40));
  const base = Math.min(w / (2 * fitR), h / (1.8 * fitR)) * 1.1;
  const scale = Math.min(base, (h / 2 - TOP_GAP) / reach);
  const cx = Math.cos(pitch), sx = Math.sin(pitch);
  for (let yaw = 0; yaw < Math.PI * 2; yaw += 0.25) {
    const cy = Math.cos(yaw), sy = Math.sin(yaw);
    for (const n of nodes) {
      const p = pos.get(n.id);
      const z1 = p[0] * sy + p[2] * cy;
      const y2 = p[1] * cx - z1 * sx, z2 = p[1] * sx + z1 * cx;
      const k = f / (f + z2);
      const topY = h / 2 + y2 * k * scale - n.size * k * scale;
      assert.ok(topY >= TOP_GAP - 0.5, `node ${n.id} topY=${topY} overlapped TOP_GAP=${TOP_GAP}`);
    }
  }
});

test('logSpeed: particle speed tiers by the age of the last log line (edges at 5/15/60/120 min)', () => {
  const m = 60000;
  assert.equal(logSpeed(0), 4);
  assert.equal(logSpeed(5 * m - 1), 4);
  assert.equal(logSpeed(5 * m), 3);
  assert.equal(logSpeed(15 * m - 1), 3);
  assert.equal(logSpeed(15 * m), 2);
  assert.equal(logSpeed(60 * m - 1), 2);
  assert.equal(logSpeed(60 * m), 1);
  assert.equal(logSpeed(120 * m - 1), 1);
  assert.equal(logSpeed(120 * m), 0);
  assert.equal(logSpeed(null), 1); // a card with no log
});
