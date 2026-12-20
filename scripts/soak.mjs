// Keep the load small enough to leave running on a development machine.
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { freshBoard } from '../test/helpers.js';

const seconds = Number(process.argv[2] ?? 125);
assert.ok(Number.isInteger(seconds) && seconds > 0);
const { store, url, close } = await freshBoard();
try {
  const task = store.create({ title: 'Example' });
  const end = performance.now() + seconds * 1000;
  let reads = 0;
  do {
    const response = await fetch(url + '/tasks', { signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, 200);
    const [current] = await response.json();
    assert.equal(current.id, task.id);
    reads++;
    if (reads % 10 === 0) store.update(task.id, { priority: current.priority === 'normal' ? 'high' : 'normal' });
    await wait(1000);
  } while (performance.now() < end);
  const health = await (await fetch(url + '/health')).json();
  assert.equal(health.errors, 0);
  assert.equal(health.sampleFailed, false);
  if (seconds >= 61) assert.ok(health.hours.length);
  console.log({ reads, uptimeSec: health.uptimeSec, rssMb: health.rssMb, errors: health.errors, hours: health.hours.length });
} finally { close(); }
