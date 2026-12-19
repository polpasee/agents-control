import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createServer } from '../server.js';
import { openStore } from '../src/store.js';
import { stubUsage } from './helpers.js';

test('active log SSE tails and merges runs, discovers new ones and drops finished ones', { timeout: 6000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'active-logs-'));
  const store = openStore(':memory:');
  const server = createServer(store, stubUsage());
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  async function addRun(id, kind, status, log) {
    const logPath = join(dir, id);
    await writeFile(logPath, log);
    const day = { one: '04', two: '03', three: '02', four: '01' }[id];
    return store.saveRun({ id, taskId: `card-${id}`, kind, status, startedAt: `2026-01-${day}T00:00:00Z`, logPath });
  }

  const tail = 'recent first\n';
  const ignored = '{"type":"turn.started"}';
  const padding = ignored.padEnd(64 * 1024 - tail.length - 1);
  const first = await addRun('one', 'coder', 'running', `too old\n${tail}${padding}\n`);
  const second = await addRun('two', 'verifier', 'paused', `${'x'.repeat(64 * 1024)}\n{"type":"thread.started"}\npart`);
  await addRun('three', 'reviewer', 'exited', 'already finished\n');

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/runs/log`, { signal: controller.signal });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  const lines = createInterface({ input: Readable.fromWeb(response.body) });
  async function* messages() {
    for await (const line of lines) {
      if (line.startsWith('data: ')) yield JSON.parse(line.slice(6));
    }
  }
  const events = messages();
  const next = async () => (await events.next()).value;

  assert.deepEqual(await next(), { taskId: first.taskId, kind: first.kind, raw: tail.trim() });
  assert.deepEqual(await next(), { taskId: second.taskId, kind: second.kind, raw: '{"type":"system","subtype":"init","model":"codex"}' });

  await appendFile(second.logPath, 'ial\n');
  assert.deepEqual(await next(), { taskId: second.taskId, kind: second.kind, raw: 'partial' });

  store.saveRun({ ...first, status: 'exited' });
  await appendFile(first.logPath, 'must not be streamed\n');
  const third = await addRun('four', 'reviewer', 'running', 'new run\n');
  assert.deepEqual(await next(), { taskId: third.taskId, kind: third.kind, raw: 'new run' });
});
