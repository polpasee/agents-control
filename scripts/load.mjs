// Exercise a synthetic in-memory board. Never contact a configured board or launch an agent.
import assert from 'node:assert/strict';
import { freshBoard } from '../test/helpers.js';

const [cards = 10000, clients = 8, rounds = 5] = process.argv.slice(2).map(Number);
for (const value of [cards, clients, rounds]) assert.ok(Number.isSafeInteger(value) && value > 0);
const { store, url, close } = await freshBoard();
try {
  let first;
  store.transaction(() => {
    for (let i = 0; i < cards; i++) {
      const task = store.create({ title: 'Example ' + i, status: i % 2 ? 'done' : 'todo' });
      first ??= task;
    }
  });
  const start = performance.now();
  const response = await fetch(url + '/tasks');
  const tag = response.headers.get('etag');
  assert.ok(tag);
  const bytes = await response.arrayBuffer();
  assert.equal(JSON.parse(Buffer.from(bytes)).length, cards);
  const initialMs = Math.round(performance.now() - start);
  const latencies = [];
  await Promise.all(Array.from({ length: clients }, async () => {
    for (let i = 0; i < rounds; i++) {
      const before = performance.now();
      const r = await fetch(url + '/tasks', { headers: { 'if-none-match': tag } });
      assert.equal(r.status, 304);
      latencies.push(performance.now() - before);
    }
  }));
  const writes = await Promise.all(Array.from({ length: clients }, async (_, i) => {
    const r = await fetch(url + '/tasks/' + first.id, { method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Edit ' + i, expected: { updatedAt: first.updatedAt } }) });
    await r.json();
    return r.status;
  }));
  assert.equal(writes.filter(code => code === 200).length, 1);
  assert.equal(writes.filter(code => code === 409).length, clients - 1);
  const latest = await fetch(url + '/tasks', { headers: { 'if-none-match': tag } });
  assert.equal(latest.status, 200);
  assert.equal((await latest.json()).length, cards);
  store.update(first.id, { status: 'implement' });
  let cursor = latest.headers.get('etag');
  const deltaBytes = [];
  for (let i = 0; i < 2; i++) {
    if (i) store.saveHealth(1, 1, 0, 50, 0);
    const r = await fetch(url + '/tasks', { headers: { 'if-none-match': cursor, 'x-board-delta': '1' } });
    cursor = r.headers.get('etag');
    const data = await r.arrayBuffer();
    assert.deepEqual(JSON.parse(Buffer.from(data)).changed.map(t => t.id), [first.id]);
    if (cards >= 10000) assert.ok(data.byteLength < bytes.byteLength * 0.02);
    deltaBytes.push(data.byteLength);
  }
  latencies.sort((a, b) => a - b);
  console.log({ cards, clients, initialMs, deltaBytes, bytes: bytes.byteLength, conditionalReads: latencies.length,
    p95Ms: Math.ceil(latencies[Math.ceil(latencies.length * 0.95) - 1]), conflicts: clients - 1 });
} finally { close(); }
