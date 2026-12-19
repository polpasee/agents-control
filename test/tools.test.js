import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createToolTracker, toolName, CALLS_SHOWN } from '../src/tools.js';

const use = (name, id, input = {}, parent = null) => JSON.stringify({ type: 'assistant', parent_tool_use_id: parent, message: { content: [{ type: 'tool_use', id, name, input }] } });
const result = (id) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });

test('toolName shortens MCP tools and keeps the rest', () => {
  assert.equal(toolName('Bash'), 'Bash');
  assert.equal(toolName('mcp__plugin_playwright_playwright__browser_click'), 'playwright:browser_click');
  assert.equal(toolName('mcp__github__create_pr'), 'github:create_pr');
});

test('the tracker counts tools, groups a sub-agent and its own tools, and reads only what was added', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tools-'));
  const log = join(dir, 'run.jsonl');
  try {
    writeFileSync(log, [
      JSON.stringify({ type: 'system', subtype: 'init' }),
      use('Bash', 't1'), use('Read', 't2'), use('Bash', 't3'),
      use('Agent', 'sa1', { subagent_type: 'tp-worker-low', description: 'implement the fix', model: 'sonnet' }),
      use('Edit', 't4', {}, 'sa1'), use('Grep', 't5', {}, 'sa1'),
      '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t6","name":"Ba', // a partial line, finished below
    ].join('\n'));
    const tracker = createToolTracker();
    let s = tracker.summary(log);
    assert.deepEqual(s.tools.map((t) => [t.name, t.count]), [['Bash', 2], ['Read', 1]]);
    assert.equal(s.subagents.length, 1);
    assert.deepEqual([s.subagents[0].type, s.subagents[0].description, s.subagents[0].done], ['tp-worker-low', 'implement the fix', false]);
    assert.deepEqual(s.subagents[0].tools.map((t) => [t.name, t.count, t.recent]), [['Edit', 1, true], ['Grep', 1, true]]);
    assert.equal(s.last, 'Grep');

    appendFileSync(log, `sh","input":{}}]}}\n${result('sa1')}\n${use('mcp__github__create_pr', 't7')}\n`);
    s = tracker.summary(log);
    assert.deepEqual(s.tools.map((t) => [t.name, t.count]), [['Bash', 3], ['Read', 1], ['github:create_pr', 1]]);
    assert.equal(s.subagents[0].done, true);
    assert.equal(s.last, 'github:create_pr');
    assert.equal(s.tools.find((t) => t.name === 'Read').recent, false); // older than the last three calls
    assert.equal(s.calls, 8);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing log is an empty summary', () => {
  const s = createToolTracker().summary('/nonexistent/run.jsonl');
  assert.deepEqual(s, { calls: 0, last: null, tools: [], history: [], earlier: 0, subagents: [] });
});

test('each call is kept with what it worked on and whether it is still running, backgrounded calls included', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tools-'));
  const log = join(dir, 'run.jsonl');
  const sys = (subtype, id, extra = {}) => JSON.stringify({ type: 'system', subtype, tool_use_id: id, ...extra });
  const err = (id) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: 'boom' }] } });
  try {
    writeFileSync(log, [
      use('Bash', 'b1', { command: 'npm test' }), result('b1'),                   // done
      use('Bash', 'b2', { command: 'sleep 600' }), result('b2'), sys('task_started', 'b2'), // backgrounded, still running
      use('Read', 'r1', { file_path: '/x/a.js' }),                                // running: no result yet
      use('Bash', 'b3', { command: 'false' }), err('b3'),                         // failed
      '',
    ].join('\n'));
    const tracker = createToolTracker();
    let h = tracker.summary(log).history;
    const pick = (id) => { const c = h.find((x) => x.id === id); return [c.name, c.detail, c.active, c.failed, c.background]; };
    assert.deepEqual(pick('b1'), ['Bash', 'npm test', false, false, false]);
    assert.deepEqual(pick('b2'), ['Bash', 'sleep 600', true, false, true]);
    assert.deepEqual(pick('r1'), ['Read', '/x/a.js', true, false, false]);
    assert.deepEqual(pick('b3'), ['Bash', 'false', false, true, false]);

    appendFileSync(log, `${result('r1')}\n${sys('task_notification', 'b2', { status: 'completed' })}\n`);
    h = tracker.summary(log).history;
    assert.deepEqual(h.filter((c) => c.active), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('only the newest CALLS_SHOWN calls are kept one by one; the older ones are counted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tools-'));
  const log = join(dir, 'run.jsonl');
  try {
    writeFileSync(log, `${Array.from({ length: CALLS_SHOWN + 5 }, (_, i) => use('Bash', `c${i}`, { command: `echo ${i}` })).join('\n')}\n`);
    const s = createToolTracker().summary(log);
    assert.equal(s.history.length, CALLS_SHOWN);
    assert.equal(s.earlier, 5);
    assert.equal(s.history[0].detail, 'echo 5');
    assert.equal(s.tools[0].count, CALLS_SHOWN + 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
