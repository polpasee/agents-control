import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { createBgTracker } from '../public/bgtasks.js';
import { createServer } from '../server.js';
import { openStore } from '../src/store.js';
import { createRunner, fillBrief, agentEnv, limitEnv, tokensOf } from '../src/runner.js';
import { stubUsage } from './helpers.js';
import { prSize } from '../src/prsize.js';

// A stand-in for `claude`: the first words of the task title (in the brief) say what to do, so no model is ever called.
const FAKE = `#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { getPriority } from 'node:os';
const args = process.argv.slice(2);
const prompt = args[args.indexOf('-p') + 1];
const brief = readFileSync(prompt.split(' ')[1], 'utf8');
console.log(JSON.stringify({ type: 'system', args, cwd: process.cwd(), env: { url: process.env.CT_URL, task: process.env.CT_TASK_ID, agent: process.env.CT_AGENT_ID, workers: process.env.AGENTS_CONTROL_VITEST_MAX_WORKERS, vitestOverride: process.env.VITEST_MAX_WORKERS, omp: process.env.OMP_NUM_THREADS, nice: getPriority() }, brief }));
console.log(JSON.stringify({ type: 'assistant', message: { id: 'm1', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 } } }));
const ct = (...a) => execFileSync(process.execPath, [process.env.CT_BIN, ...a], { encoding: 'utf8' });
const flow = /\\*\\*Task:\\*\\* (pr|rework|holdme|holdstall|incident|finds|revrework|revhold|revask)/.exec(brief)?.[1];
if (brief.includes('# PR Review Agent brief')) {
  if (brief.includes('**Task:** pr reviewed')) ct('finding', 'follow-up', 'old bug', 'src/b.js is wrong');
  if (flow === 'revask') {
    ct('needs-input', 'rebase conflict on schema?');
    process.exit(0);
  }
  if (flow === 'revhold') {
    ct('rework', 'src/c.js: logic is wrong');
    process.exit(0);
  }
  if (flow === 'revrework') {
    const marker = join(dirname(process.argv[1]), 'revrework-' + process.env.CT_TASK_ID);
    if (!existsSync(marker)) {
      writeFileSync(marker, '1');
      ct('rework', 'src/r.js: fix the race condition');
      process.exit(0);
    }
  }
  ct('merge', '1');
  process.exit(0);
}
if (flow && brief.includes('# Verifier brief')) {
  // pr: passes; rework: fails round 1, passes round 2; holdme: always fails.
  const round = Number(/\\*\\*Round:\\*\\* (\\d+)/.exec(brief)[1]);
  const score = ['holdme', 'holdstall'].includes(flow) || (['rework', 'incident'].includes(flow) && round === 1) ? 5 : 9;
  if (flow === 'finds') ct('finding', 'security', 'token logged', 'src/log.js prints the token');
  const out = ct('verdict', String(score), 'src/a.js: the edge case is not tested');
  if (out.startsWith('PASS')) ct('pr', '7', 'done it');
  process.exit(0);
}
if (brief.includes('**Task:** ask')) {
  ct('needs-input', 'which repository?');
  process.exit(0);
}
if (brief.includes('**Task:** noprcommit')) {
  ct('advance'); ct('advance');
  writeFileSync('note.txt', 'local commit');
  execFileSync('git', ['add', 'note.txt']);
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'local note']);
  ct('complete-nopr', 'Duplicate of PR #42');
  process.exit(0);
}
if (brief.includes('**Task:** nopr')) {
  mkdirSync('.context', { recursive: true });
  writeFileSync('.context/plan.md', 'checked main');
  ct('complete-nopr', 'Already fixed in commit abc1234 on main — ' + 'x'.repeat(250));
  process.exit(0);
}
if (flow === 'incident' && brief.includes('## Rework round')) {
  // Rework round 2: the agent runs ct advance at the start (the card is already in implement), then ct verify twice.
  // Each ct may exit non-zero; what it printed and its exit code go to the log for the test.
  const tryCt = (...a) => { try { return { code: 0, out: ct(...a) }; } catch (e) { return { code: e.status, out: String(e.stderr) }; } };
  const advance = tryCt('advance');
  const first = tryCt('verify');
  const again = tryCt('verify');
  console.log(JSON.stringify({ fake: 'incident', advance, first, again }));
  process.exit(0);
}
const quiet = flow === 'holdstall' && brief.includes('## Rework round 3'); // round 3 goes quiet: the board stops it as stalled
if (flow && !quiet) {
  if (!brief.includes('## Rework round')) { ct('advance'); ct('advance'); }
  ct('verify');
  process.exit(0);
}
if (brief.includes('**Task:** quotahit')) {
  console.log(JSON.stringify({ type: 'error', message: 'You’ve hit your usage limit. Try again at 7:56 AM.' }));
  process.exit(1);
}
if (quiet || brief.includes('**Task:** sleep')) setInterval(() => {}, 1000);
else process.exit(brief.includes('**Task:** fail') ? 3 : 0);
`;

// Stand-ins for `codex exec --json` and `agy -p --output-format stream-json`: each prints its CLI's event shapes (a
// command, its output, usage), then hands the card to verification like the Claude fake's "pr" flow.
const FAKE_CODEX = `#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
const args = process.argv.slice(2);
console.log(JSON.stringify({ fake: 'codex', args, env: { task: process.env.CT_TASK_ID, openai: process.env.OPENAI_API_KEY ?? null } }));
console.log(JSON.stringify({ type: 'thread.started', thread_id: 't1' }));
console.log(JSON.stringify({ type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: 'npm test', status: 'in_progress' } }));
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: 'npm test', aggregated_output: 'ok', exit_code: 0 } }));
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: 'done' } }));
const ct = (...a) => execFileSync(process.execPath, [process.env.CT_BIN, ...a], { encoding: 'utf8' });
ct('advance'); ct('advance'); ct('verify');
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 600, cache_write_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 10 } }));
`;
const FAKE_AGY = `#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
const args = process.argv.slice(2);
const step = (o) => console.log(JSON.stringify({ event: 'step_update', step_update: o }));
console.log(JSON.stringify({ fake: 'agy', args }));
console.log(JSON.stringify({ event: 'init', init: { cwd: process.cwd() } }));
step({ step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'npm test' } } });
step({ step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'npm test' } } });
step({ step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'all ' });
step({ step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'done', usage: { input_tokens: 300, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 700 } });
const ct = (...a) => execFileSync(process.execPath, [process.env.CT_BIN, ...a], { encoding: 'utf8' });
ct('advance'); ct('advance'); ct('verify');
console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', duration_seconds: 1 } }));
`;

// A stand-in for `gh`: PR 7 changes a test, a migration and package.json (left-pad added); any other PR does not exist.
// The PR's state and head branch for cleanup: MERGED from the branch written in pr-head beside this script.
const FAKE_GH = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
const [, cmd, pr] = process.argv.slice(2);
if (process.argv[2] === 'api') process.exit(0);
if (cmd === 'comment') {
  appendFileSync(join(dirname(process.argv[1]), 'pr-comments.log'), JSON.stringify({ pr, args: process.argv.slice(2) }) + '\\n');
  process.exit(0);
}
if (pr !== '7') process.exit(1);
const files = ['src/a.js', 'test/a.test.js', 'drizzle/0001_x.sql', 'package.json'];
let headRefName = '';
try { headRefName = readFileSync(join(dirname(process.argv[1]), 'pr-head'), 'utf8'); } catch {}
if (cmd === 'view' && process.argv.includes('number,state,isDraft,headRefOid')) console.log(JSON.stringify({ number: 7, state: 'OPEN', isDraft: false, headRefOid: 'a'.repeat(40) }));
else if (cmd === 'view') console.log(JSON.stringify({ additions: 30, deletions: 2, changedFiles: 4, files: files.map((path) => ({ path })), state: 'MERGED', headRefName }));
else console.log(['diff --git a/package.json b/package.json', '--- a/package.json', '+++ b/package.json', '-    "kleur": "^4.1.0",', '+    "kleur": "^4.1.5",', '+    "left-pad": "^1.3.0",'].join('\\n'));
`;

let dir, repo, store, server, base, port, runner;
const REPO = 'org/app';

before(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'runner-')));
  const bin = join(dir, 'fake-claude.mjs');
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
  for (const [name, src] of [['fake-codex.mjs', FAKE_CODEX], ['fake-agy.mjs', FAKE_AGY]]) {
    writeFileSync(join(dir, name), src);
    chmodSync(join(dir, name), 0o755);
  }
  // Every Runner in this file (and any created without the options) gets the fakes, never the real CLIs.
  process.env.CODEX_BIN = join(dir, 'fake-codex.mjs');
  process.env.AGY_BIN = join(dir, 'fake-agy.mjs');
  writeFileSync(join(dir, 'fake-gh.mjs'), FAKE_GH);
  chmodSync(join(dir, 'fake-gh.mjs'), 0o755);
  process.env.GH_BIN = join(dir, 'fake-gh.mjs');
  repo = join(dir, 'repo');
  const git = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
  store = openStore(':memory:');
  store.updateSettings({ repositories: { [REPO]: { path: repo, gates: { quick: 'npm test' } } } });
  process.env.CT_BIN = join(import.meta.dirname, '..', 'bin', 'ct');
  runner = createRunner(store, { claudeBin: bin, runsDir: join(dir, 'runs'), killGraceMs: 200, intervalMs: 0, usage: stubUsage(), boardUrl: () => `http://localhost:${port}`, probes: { mergeReviewed: async () => {}, load: () => 7.42, freeDiskGb: () => 100, heavyLockAlert: () => null } });
  server = createServer(store, stubUsage(), { get: () => ({}) }, runner);
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  base = `http://localhost:${port}/api`;
});

after(() => {
  server.close();
  // Agents and stampers are detached, so they outlive the test process: kill every one whose command line names this dir.
  for (const line of execFileSync('ps', ['-Ao', 'pid=,args=']).toString().split('\n')) {
    const [, pid, args] = line.match(/^\s*(\d+)\s+(.*)$/) ?? [];
    if (args?.includes(dir) && Number(pid) !== process.pid) try { process.kill(Number(pid), 'SIGKILL'); } catch { /* already gone */ }
  }
  rmSync(dir, { recursive: true, force: true });
});

const call = async (method, path, body) => {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
};
const card = (title, extra = {}) => call('POST', '/tasks', { title, repository: REPO, ...extra }).then((r) => r.body);

async function waitFor(fn, what) {
  for (let i = 0; i < 100; i++) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`timed out waiting for ${what}`);
}

const runStatus = (id) => call('GET', `/runs/${id}`).then((r) => r.body.status);
const firstLine = (run) => JSON.parse(readFileSync(run.logPath, 'utf8').split('\n')[0]);

for (const restart of [false, true]) {
  test(`spool drains an 800 KB result with a lingering child (${restart ? 'restarted' : 'live'} runner)`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'runner-spool-'));
    const db = join(dir, 'board.db');
    const spoolResult = 'é'.repeat(400_000);
    const bin = join(dir, 'restart-agent.mjs');
    const proceed = join(dir, 'restart-proceed');
    const runFile = join(dir, 'restart-run.json');
    writeFileSync(bin, `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
console.log(JSON.stringify({ pid: process.pid }));
for (let i = 0; i < 500 && !existsSync(${JSON.stringify(proceed)}); i++) await delay(20);
console.error('raw diagnostic');
await delay(30);
console.log('{}');
await delay(30);
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: ['ignore', 1, 2] });
child.unref();
console.log(JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 12 } } }));
process.stdout.write(JSON.stringify({ type: 'result', result: 'é'.repeat(400_000) }));
`);
    chmodSync(bin, 0o755);
    const parent = spawn(process.execPath, ['--input-type=module', '-e', `
import { writeFileSync } from 'node:fs';
import { openStore } from './src/store.js';
import { createRunner } from './src/runner.js';
const [repo, dir, bin, runFile, repository, db] = process.argv.slice(1);
const store = openStore(db);
store.updateSettings({ repositories: { [repository]: { path: repo } } });
const task = store.create({ title: 'restart logging', repository });
const runner = createRunner(store, { runsDir: dir, claudeBin: bin });
writeFileSync(runFile, JSON.stringify(runner.run(task.id)));
setInterval(() => {}, 1000);
`, repo, dir, bin, runFile, REPO, db], { stdio: ['ignore', 'ignore', 'inherit'] });
    let run;
    t.after(() => {
      for (const pid of [parent.pid, run?.pid && -run.pid, run?.stamperPid]) {
        if (pid) try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
      }
      rmSync(dir, { recursive: true, force: true });
    });
    const exited = new Promise((resolve) => parent.once('exit', (_, signal) => resolve(signal)));
    run = await waitFor(() => existsSync(runFile) && JSON.parse(readFileSync(runFile, 'utf8')), 'run metadata');
    const read = () => readFileSync(run.logPath, 'utf8');
    await waitFor(() => read().includes('\n'), 'first log line');
    const first = firstLine(run);
    assert.equal(first.pid, run.pid);
    assert.notEqual(run.stamperPid, run.pid);
    assert.ok(Number.isInteger(first._ts));
    const reopened = openStore(db);
    let restarted;
    if (restart) {
      parent.kill('SIGKILL');
      assert.equal(await exited, 'SIGKILL');
      restarted = createRunner(reopened, { runsDir: dir, claudeBin: bin });
      assert.equal(reopened.getRun(run.id).status, 'running');
    }
    const spool = join(dir, `${run.id}.spool`);
    assert.ok(existsSync(spool));
    writeFileSync(proceed, '');
    await waitFor(() => {
      restarted?.tick();
      return reopened.getRun(run.id).status === 'failed';
    }, 'run finalization despite the child retaining stdout');
    const [, raw, empty, usage, final] = read().split('\n');
    assert.equal(raw, 'raw diagnostic');
    assert.deepEqual(Object.keys(JSON.parse(empty)), ['_ts']);
    assert.ok(JSON.parse(usage)._ts >= JSON.parse(empty)._ts);
    assert.equal(JSON.parse(final).result, spoolResult);
    assert.deepEqual(tokensOf(run.logPath), { inputTokens: 12, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0 });
    assert.equal(reopened.getRun(run.id).usedTokens, 12);
    assert.doesNotThrow(() => process.kill(-run.pid, 0));
    assert.equal(existsSync(spool), false);
    await waitFor(() => {
      const state = spawnSync('ps', ['-o', 'stat=', '-p', String(run.stamperPid)], { encoding: 'utf8' });
      return state.status === 1 || state.stdout?.trim().startsWith('Z');
    }, 'stamper exit');
  });
}

// While the board has not reaped the agent yet, the agent's group holds only a zombie and kill(-pgid, 0) is EPERM on macOS.
test('the stamper keeps the log when the agent exits before the board reaps it', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'runner-zombie-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const bin = join(tmp, 'quick-agent.sh');
  writeFileSync(bin, `#!/bin/sh\necho '{"type":"result","result":"kept"}'\n`);
  chmodSync(bin, 0o755);
  const local = openStore(join(tmp, 'board.db'));
  local.updateSettings({ repositories: { [REPO]: { path: repo } } });
  const task = local.create({ title: 'zombie window', repository: REPO });
  const run = createRunner(local, { runsDir: tmp, claudeBin: bin }).run(task.id);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500); // no reaping while the event loop is blocked
  await waitFor(() => local.getRun(run.id).status !== 'running', 'run end');
  assert.equal(JSON.parse(readFileSync(run.logPath, 'utf8')).result, 'kept');
  assert.equal(existsSync(join(tmp, `${run.id}.spool`)), false);
});

test('Log rows show local event time and reserve a blank column for legacy events', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const element = () => ({ children: [], append(...children) { this.children.push(...children); } });
  const term = element();
  const source = app.slice(app.indexOf('const logTerm ='), app.indexOf("// The card dialog's right pane"));
  runInNewContext(source + `
    appendLog(logLines(JSON.stringify({ type: 'system', _ts: 0 })));
    appendLog(logLines(JSON.stringify({ type: 'system' })));
  `, { $: () => term, document: { createElement: element }, createBgTracker });
  const [stamped, legacy] = term.children.map((row) => row.children[0]);
  const local = new Date(0).toTimeString().slice(0, 8);
  assert.equal(stamped.className, 't-time');
  assert.equal(stamped.textContent, local);
  assert.equal(legacy.className, 't-time');
  assert.equal(legacy.textContent, '');
});

test('Control Room live log rows lead with the event time, then the card chip, the direction and the text; newest on top', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const element = () => ({
    children: [], hidden: false, dataset: {}, style: { setProperty() {} }, classList: { toggle() {} },
    append(...children) { this.children.push(...children); },
    prepend(...children) { this.children.unshift(...children); },
    replaceChildren() { this.children = []; },
    addEventListener() {},
    querySelectorAll: () => [],
    get childElementCount() { return this.children.length; },
    get lastElementChild() { return { remove: () => this.children.pop() }; },
  });
  const term = element();
  let source;
  const logFns = app.slice(app.indexOf('const clip ='), app.indexOf('function appendLog'));
  const live = app.slice(app.indexOf('let controlLogSource'), app.indexOf('const cssColor ='));
  runInNewContext(`const KIND_NAME = {}; ${logFns} ${live} showControlLog(true);`, {
    $: () => term, document: { createElement: element }, createBgTracker,
    EventSource: class { constructor() { source = this; } },
    fmtDur: () => '', tasks: [], graphMode: '3d', esc: (x) => x, phaseOf: () => ({ color: '#7dd3fc' }),
    topo3d: { burst() {} }, window: { matchMedia: () => ({ matches: false }) },
  });
  source.onmessage({ data: JSON.stringify({ taskId: 'card-1234abcd', kind: 'verifier', raw: JSON.stringify({ type: 'assistant', _ts: 0, message: { content: [{ type: 'text', text: 'one\ntwo' }] } }) }) });
  const local = new Date(0).toTimeString().slice(0, 8);
  assert.equal(term.children.length, 2);
  for (const row of term.children) {
    assert.equal(row.children[0].className, 't-time');
    assert.equal(row.children[0].textContent, local);
    assert.equal(row.children[1].className, 'lg-chip');
    assert.equal(row.children[1].textContent, 'card-123');
  }
  assert.equal(term.children[0].children[3].textContent, 'one'); // a message's own lines keep their reading order
  assert.equal(term.children[1].children[3].textContent, 'two');
  assert.equal(term.children[1].children[3].title, '[card-123 · verifier] two');
});

test('prSize gives nothing when gh cannot answer, so a run never fails on it', () => {
  assert.deepEqual(prSize(REPO, 8), {});
});

test('limitEnv turns the resource limits into env vars and adds nothing for a limit that is off', () => {
  assert.deepEqual(limitEnv({ testWorkers: 6, mathThreads: 4 }), { AGENTS_CONTROL_VITEST_MAX_WORKERS: '6', OMP_NUM_THREADS: '4', MKL_NUM_THREADS: '4', OPENBLAS_NUM_THREADS: '4' });
  assert.deepEqual(limitEnv({ testWorkers: null, mathThreads: null }), {});
});

test('agentEnv strips inherited credentials, session variables and worker settings, keeps the rest', () => {
  const env = agentEnv({ PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: 'sk-x', CLAUDE_CODE_SESSION_ID: 's', CLAUDE_CODE_CHILD_SESSION: '1', CLAUDE_BIN: 'c', WATCH_REPORT_DEPENDENCIES: '1', VITEST_MAX_WORKERS: '6', AGENTS_CONTROL_VITEST_MAX_WORKERS: '8' }, { CT_TASK_ID: 't' });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h', CLAUDE_BIN: 'c', CT_TASK_ID: 't' });
});

test('fillBrief replaces every placeholder and blanks unknown ones', () => {
  assert.equal(fillBrief('{{a}} and {{b}} {{c}}', { a: 'x', b: 'y' }), 'x and y ');
});

test('run claims the card, makes its worktree, starts the Coder there; ct verify ends it "exited" with the card in verify', async () => {
  const task = await card('pr job', { codingModel: 'claude-sonnet-5-5', codingEffort: 'low', description: 'do the thing' });
  const { status, body: run } = await call('POST', `/tasks/${task.id}/run`);
  assert.equal(status, 201);
  assert.equal(run.status, 'running');
  assert.ok(run.pid > 0);
  assert.equal((await call('GET', `/tasks/${task.id}`)).body.status, 'explore');
  assert.equal((await call('GET', `/tasks/${task.id}`)).body.claimedBy, run.agentId);

  await waitFor(async () => (await runStatus(run.id)) === 'exited', 'exit');
  const line = firstLine(run);
  const worktree = join(repo, '.claude', 'worktrees', `tp-${task.id.slice(0, 8)}`);
  assert.equal(realpathSync(line.cwd), worktree);
  assert.ok(existsSync(worktree));
  assert.ok(line.args.includes('stream-json') && line.args.includes('--dangerously-skip-permissions'));
  assert.equal(line.args[line.args.indexOf('--model') + 1], 'claude-sonnet-5-5');
  assert.equal(line.args[line.args.indexOf('--effort') + 1], 'low');
  assert.deepEqual(line.env, { url: `http://localhost:${port}`, task: task.id, agent: run.agentId, workers: '6', omp: '4', nice: 10 });
  assert.match(line.brief, /\*\*Task:\*\* pr job/);
  assert.match(line.brief, /do the thing/);
  assert.match(line.brief, /quick: npm test/);
  assert.match(line.brief, /fast: none/);
  assert.match(line.brief, /Never lint the whole repository by hand/);
  assert.match(line.brief, /Never re-run a whole suite on a commit it already passed/);
  assert.match(line.brief, /Never create a throwaway file inside the repository/);
  assert.match(line.brief, new RegExp(`branch tp/${task.id.slice(0, 8)}`));
  assert.equal((await call('GET', `/runs?taskId=${task.id}`)).body.length, 1);
  assert.equal(run.agentId, `ct:${task.id.slice(0, 8)}`); // the claim belongs to the card, across its agents
  const handed = (await call('GET', `/tasks/${task.id}`)).body;
  assert.equal(handed.status, 'verify');
  assert.equal((await call('GET', `/runs/${run.id}`)).body.usedTokens, 115);
  // The board wrote Steps 1-3: closed at each advance, the tokens in the step that spent them (all before the first advance here).
  assert.deepEqual(handed.workflowSteps.map((s) => [s.step, s.round, s.model, s.effort, Boolean(s.endedAt)]),
    [[1, 1, 'claude-sonnet-5-5', 'low', true], [2, 1, 'claude-sonnet-5-5', 'low', true], [3, 1, 'claude-sonnet-5-5', 'low', true]]);
  assert.deepEqual([handed.workflowSteps[0].inputTokens, handed.workflowSteps[0].cacheReadTokens, handed.workflowSteps[0].outputTokens], [10, 100, 5]);
  assert.equal(handed.usedTokens, 115);
});

test('Step 4: verify starts the Verifier with the Verification model; PASS opens the PR and moves the card to pr', async () => {
  const task = await card('pr verified', { verificationModel: 'claude-opus-5-5', verificationEffort: 'high' });
  const { body: orch } = await call('POST', `/tasks/${task.id}/run`);
  await waitFor(async () => (await runStatus(orch.id)) === 'exited', 'coder');
  assert.equal((await call('POST', '/tasks/nope/verify', {})).status, 404);
  const { status, body: ver } = await call('POST', `/tasks/${task.id}/verify`, {});
  assert.equal(status, 201);
  assert.deepEqual([ver.kind, ver.model, ver.effort, ver.round], ['verifier', 'claude-opus-5-5', 'high', 1]);
  await waitFor(async () => (await runStatus(ver.id)) === 'exited', 'verifier');
  const ended = (await call('GET', `/runs/${ver.id}`)).body;
  assert.equal(ended.verdict.result, 'PASS');
  assert.equal(ended.verdict.score, 9);
  const t = (await call('GET', `/tasks/${task.id}`)).body;
  assert.equal(t.status, 'pr');
  assert.equal(t.pullRequestNumber, 7);
  assert.equal(t.reviewScore, 9);
  // The PR's size, from gh once the Verifier opened it (the Performance table and pr's queue read it).
  assert.deepEqual([t.filesChanged, t.additions, t.deletions, t.testFilesChanged, t.hasMigration, t.hasNewDependency],
    [4, 30, 2, 1, true, true]);
  assert.deepEqual(t.prFiles, ['src/a.js', 'test/a.test.js', 'drizzle/0001_x.sql', 'package.json']);
  const step4 = t.workflowSteps.find((s) => s.step === 4);
  assert.deepEqual([step4.round, step4.score, step4.model, Boolean(step4.endedAt)], [1, 9, 'claude-opus-5-5', true]);
  assert.equal(t.metrics.reviewRounds.length, 1); // the Performance tab and the card see the score
  assert.equal((await call('POST', `/tasks/${task.id}/verify`, {})).status, 409);
});

test('ct finding: the Verifier files a security card in the same repository; strangers and bad input are refused', async () => {
  const task = await card('finds one');
  const { body: orch } = await call('POST', `/tasks/${task.id}/run`);
  await waitFor(async () => (await runStatus(orch.id)) === 'exited', 'orchestrator');
  assert.equal((await call('POST', `/tasks/${task.id}/findings`, { agentId: 'x', title: 't' })).status, 409); // nobody is running
  const { body: ver } = await call('POST', `/tasks/${task.id}/verify`, {});
  await waitFor(async () => (await runStatus(ver.id)) === 'exited', 'verifier');
  const made = (await call('GET', '/tasks')).body.find((t) => t.title.endsWith('security: token logged'));
  assert.equal(made.title, 'Card ' + task.id.slice(0, 8) + ' security: token logged');
  assert.deepEqual([made.status, made.priority, made.repository], ['todo', 'high', task.repository]);
  assert.match(made.description, /src\/log\.js prints the token[\s\S]*verifier of card/);
  assert.equal((await call('POST', `/tasks/${task.id}/findings`, { agentId: 'x', kind: 'nope', title: 't' })).status, 400);
  assert.equal((await call('POST', '/tasks/nope/findings', { agentId: 'x', title: 't' })).status, 404);
});

test('Step 4: a failing verdict sends the findings back for a rework round; the next round passes', async () => {
  const task = await card('rework job');
  const { body: orch } = await call('POST', `/tasks/${task.id}/run`);
  await waitFor(async () => (await runStatus(orch.id)) === 'exited', 'coder');
  const { body: v1 } = await call('POST', `/tasks/${task.id}/verify`, {});
  await waitFor(async () => (await runStatus(v1.id)) === 'exited', 'verifier round 1');
  assert.equal((await call('GET', `/runs/${v1.id}`)).body.verdict.result, 'REWORK');
  assert.equal((await call('GET', `/tasks/${task.id}`)).body.status, 'implement');

  const { status, body: orch2 } = await call('POST', `/tasks/${task.id}/run`, {});
  assert.equal(status, 201);
  assert.equal(orch2.round, 2);
  await waitFor(() => readFileSync(orch2.logPath, 'utf8').includes('\n'), 'round 2 log');
  const brief = firstLine(orch2).brief;
  assert.match(brief, /## Rework round 2/);
  assert.match(brief, /src\/a\.js: the edge case is not tested/);
  await waitFor(async () => (await runStatus(orch2.id)) === 'exited', 'coder round 2');
  const { body: v2 } = await call('POST', `/tasks/${task.id}/verify`, {});
  assert.equal(v2.round, 2);
  await waitFor(async () => (await runStatus(v2.id)) === 'exited', 'verifier round 2');
  const t = (await call('GET', `/tasks/${task.id}`)).body;
  assert.equal(t.status, 'pr');
  assert.deepEqual(t.workflowSteps.filter((s) => s.step === 4).map((s) => [s.round, s.score]), [[1, 5], [2, 9]]);
  assert.deepEqual(t.workflowSteps.filter((s) => s.step === 3).map((s) => s.round), [1, 2]);
  assert.deepEqual(t.metrics.reviewRounds.map((r) => r.score), [5, 9]);
  assert.ok(t.workflowSteps.every((x) => x.roundModel === x.model && x.roundEffort === x.effort));
  assert.deepEqual(t.workflowSteps.filter((x) => x.step === 4).map((x) => x.roundModel), ['claude-opus-5-6', 'claude-opus-5-6']);
});

test('Step 4: after the last round a failing card goes on HOLD for the owner', async () => {
  await call('PATCH', '/claim-conditions', { maxRounds: 1 });
  try {
    const task = await card('holdme job');
    const { body: orch } = await call('POST', `/tasks/${task.id}/run`);
    await waitFor(async () => (await runStatus(orch.id)) === 'exited', 'coder');
    const { body: ver } = await call('POST', `/tasks/${task.id}/verify`, {});
    await waitFor(async () => (await runStatus(ver.id)) === 'exited', 'verifier');
    assert.equal((await call('GET', `/runs/${ver.id}`)).body.verdict.result, 'HOLD');
    const t = (await call('GET', `/tasks/${task.id}`)).body;
    assert.equal(t.status, 'todo');
    assert.match(t.needsInput.question, /Step 4 failed 1 round\(s\) \(R1 [^)]*5\/10\)/);
    assert.match(t.description, /^HOLD — NEED INPUT: Step 4 failed/);
  } finally {
    await call('PATCH', '/claim-conditions', { maxRounds: 5 });
  }
});

const coderPair = (run) => `${run.model}:${run.effort}`;

test('Step 4: failing rounds 1-4 run the Coder at sonnet:low, medium, high, opus:medium, opus:high; a failing R5 goes on HOLD listing every round', async () => {
  const task = await card('holdme ladder', { codingModel: 'claude-sonnet-5-5', codingEffort: 'low' });
  const pairs = [];
  let ver;
  for (let round = 1; round <= 5; round++) {
    const { body: coder } = await call('POST', `/tasks/${task.id}/run`, {});
    assert.equal(coder.round, round);
    pairs.push(coderPair(coder));
    await waitFor(async () => (await runStatus(coder.id)) === 'exited', `coder round ${round}`);
    ({ body: ver } = await call('POST', `/tasks/${task.id}/verify`, {}));
    await waitFor(async () => (await runStatus(ver.id)) === 'exited', `verifier round ${round}`);
  }
  const ladder = ['claude-sonnet-5-5:low', 'claude-sonnet-5-5:medium', 'claude-sonnet-5-5:high', 'claude-opus-5-6:medium', 'claude-opus-5-6:high'];
  assert.deepEqual(pairs, ladder);
  assert.equal((await call('GET', `/runs/${ver.id}`)).body.verdict.result, 'HOLD');
  const t = (await call('GET', `/tasks/${task.id}`)).body;
  assert.equal(t.status, 'todo');
  assert.deepEqual(t.workflowSteps.filter((s) => s.step === 3).map((s) => `${s.roundModel}:${s.roundEffort}`), ladder);
  assert.equal(t.codingModel + ':' + t.codingEffort, ladder[0], 'the card keeps its own pair');
  const q = t.needsInput.question;
  assert.match(q, /Step 4 failed 5 round\(s\)/);
  ladder.forEach((p, i) => assert.ok(q.includes(`R${i + 1} ${p} 5/10`), `${q} lists R${i + 1} ${p}`));
});

test('a Gemini card that fails at high runs its next round on Opus: another family and CLI, also in the Drain preview', async () => {
  const task = await card('holdme neon', { codingModel: 'gemini-4-neon', codingEffort: 'medium' });
  const runs = [];
  for (let round = 1; round <= 3; round++) {
    if (round === 3) {
      await call('PATCH', '/claim-conditions', { familyCaps: { claude: 1 } });
      const next = await card('ok after neon', { codingModel: 'claude-sonnet-5-6' });
      const preview = runner.previewDrain();
      assert.ok(preview.plan.some((p) => p.id === task.id && p.action === 'rework'));
      assert.ok(!preview.plan.some((p) => p.id === next.id), 'the Opus round takes the one Claude slot');
      await call('PATCH', '/claim-conditions', { familyCaps: { claude: null } });
      await call('DELETE', `/tasks/${next.id}`);
    }
    const { body: coder } = await call('POST', `/tasks/${task.id}/run`, {});
    runs.push(`${coder.family} ${coderPair(coder)}`);
    await waitFor(async () => (await runStatus(coder.id)) === 'exited', `coder round ${round}`);
    if (round === 3) break;
    const { body: ver } = await call('POST', `/tasks/${task.id}/verify`, {});
    await waitFor(async () => (await runStatus(ver.id)) === 'exited', `verifier round ${round}`);
  }
  assert.deepEqual(runs, ['agy-gemini gemini-4-neon:medium', 'agy-gemini gemini-4-neon:high', 'claude claude-opus-5-6:medium']);
});

test('a Coder stopped as stalled in round 3 respawns in place with that round\'s escalated pair, not the card\'s', async () => {
  const task = await card('holdstall ladder', { codingModel: 'claude-sonnet-5-5', codingEffort: 'low' });
  for (let round = 1; round <= 2; round++) {
    const { body: coder } = await call('POST', `/tasks/${task.id}/run`, {});
    await waitFor(async () => (await runStatus(coder.id)) === 'exited', `coder round ${round}`);
    const { body: ver } = await call('POST', `/tasks/${task.id}/verify`, {});
    await waitFor(async () => (await runStatus(ver.id)) === 'exited', `verifier round ${round}`);
  }
  const { body: r3 } = await call('POST', `/tasks/${task.id}/run`, {});
  assert.deepEqual([r3.round, coderPair(r3)], [3, 'claude-sonnet-5-5:high']);
  await waitFor(() => readFileSync(r3.logPath, 'utf8').includes('"system"'), 'round 3 coder to write');
  runner.stop(task.id, { reason: 'stalled', note: 'stalled: no log output for 62 min (STALLED-HARD)' }); // what the check-up does
  await waitFor(async () => (await runStatus(r3.id)) === 'stopped', 'stall stop');
  assert.equal((await call('GET', `/runs/${r3.id}`)).body.stopReason, 'stalled');
  const again = runner.run(task.id);
  assert.deepEqual([again.round, coderPair(again)], [3, 'claude-sonnet-5-5:high']);
  runner.stop(task.id);
});

test('a Coder that asks the owner (ct needs-input) ends "exited", not failed, so Drain can take the card once answered', async () => {
  const task = await card('ask job');
  const { body: run } = await call('POST', `/tasks/${task.id}/run`);
  await waitFor(async () => (await runStatus(run.id)) !== 'running', 'end');
  const ended = (await call('GET', `/runs/${run.id}`)).body;
  assert.deepEqual([ended.status, ended.error, ended.outcome], ['exited', null, 'needs-input']);
  const t = (await call('GET', `/tasks/${task.id}`)).body;
  assert.equal(t.status, 'todo');
  assert.ok(t.needsInput);
  assert.ok(!t.lastError); // no error recorded on the card
});

test('a card whose model the Runner cannot start is refused with 400 and stays in todo, unclaimed', async () => {
  const task = await card('ok llama', { codingModel: 'llama-9-giant', codingEffort: 'low' });
  const res = await call('POST', `/tasks/${task.id}/run`, {});
  assert.equal(res.status, 400);
  assert.match(res.body.error, /llama-9-giant: the Runner starts claude, codex, agy-gemini models only/);
  const after = (await call('GET', `/tasks/${task.id}`)).body;
  assert.deepEqual([after.status, after.claimedBy], ['todo', null]);
  assert.deepEqual(after.statusHistory.map((h) => h.status), ['todo']); // refused before the claim, not claimed and given back
  assert.equal((await call('GET', `/runs?taskId=${task.id}`)).body.length, 0);
});

test('verdict is refused without a running Verifier, and a bad score is 400', async () => {
  const task = await card('no verifier');
  assert.equal((await call('POST', `/tasks/${task.id}/verdict`, { agentId: 'x', score: 9 })).status, 409);
  assert.equal((await call('POST', '/tasks/nope/verdict', { agentId: 'x', score: 9 })).status, 404);
  assert.equal((await call('POST', `/tasks/${task.id}/verdict`, { agentId: 'x', score: 11 })).status, 400);
});

test('exit 0 without a PR is "failed": recorded on the card, which goes back to todo with the tokens spent', async () => {
  const task = await card('ok job');
  const { body: run } = await call('POST', `/tasks/${task.id}/run`);
  await waitFor(async () => (await runStatus(run.id)) === 'failed', 'failure');
  const ended = (await call('GET', `/runs/${run.id}`)).body;
  assert.equal(ended.error, 'agent ended without handing the card to verification (ct verify)');
  const after = (await call('GET', `/tasks/${task.id}`)).body;
  assert.equal(after.status, 'todo');
  assert.equal(after.claimedBy, null);
  assert.equal(after.lastError, 'agent ended without handing the card to verification (ct verify)');
  assert.equal(after.usedTokens, 115);
});

test('a non-zero exit is "failed" with its exit code', async () => {
  const task = await card('fail job');
  const { body: run } = await call('POST', `/tasks/${task.id}/run`);
  await waitFor(async () => (await runStatus(run.id)) === 'failed', 'failure');
  const ended = (await call('GET', `/runs/${run.id}`)).body;
  assert.equal(ended.exitCode, 3);
  assert.equal(ended.error, 'agent exited with code 3');
  assert.equal((await call('GET', `/tasks/${task.id}`)).body.status, 'todo');
});

test('a provider quota refusal in the log is a quota stop, not a failure: the card goes back to todo', async () => {
  const task = await card('quotahit job');
  const { body: run } = await call('POST', `/tasks/${task.id}/run`);
  await waitFor(async () => (await runStatus(run.id)) === 'stopped', 'quota stop');
  const ended = (await call('GET', `/runs/${run.id}`)).body;
  assert.equal(ended.stopReason, 'quota');
  assert.match(ended.error, /^quota refused by provider: You’ve hit your usage limit/);
  assert.equal((await call('GET', `/tasks/${task.id}`)).body.status, 'todo');
});

test('tick heartbeats the card of a running agent and leaves it running', async () => {
  const task = await card('sleep beat');
  const { body: run } = await call('POST', `/tasks/${task.id}/run`);
  await waitFor(() => readFileSync(run.logPath, 'utf8').split('\n').length > 2, 'agent output');
  const before = (await call('GET', `/tasks/${task.id}`)).body;
  await new Promise((r) => setTimeout(r, 20));
  runner.tick();
  const after = (await call('GET', `/tasks/${task.id}`)).body;
  assert.ok(Date.parse(after.leaseUntil) > Date.parse(before.leaseUntil));
  assert.equal(await runStatus(run.id), 'running');
  await call('POST', `/tasks/${task.id}/stop`, { force: true });
  await waitFor(async () => (await runStatus(run.id)) === 'stopped', 'stop');
});

test('tick moves a pr card with no PR number and no agent back to todo on HOLD after 15 minutes', async () => {
  const stuck = await card('stuck pr');
  const withPr = await card('pr open', { pullRequestNumber: 42 });
  store.update(stuck.id, { status: 'pr' });
  store.update(withPr.id, { status: 'pr' });
  const at = Date.parse(store.get(stuck.id).statusHistory.at(-1).at);
  assert.deepEqual(runner.tick(at + 14 * 60 * 1000).stuckPr, [], 'still within the grace time');
  assert.equal(store.get(stuck.id).status, 'pr');
  assert.deepEqual(runner.tick(at + 16 * 60 * 1000).stuckPr, [stuck.id]);
  const held = store.get(stuck.id);
  assert.equal(held.status, 'todo');
  assert.equal(held.needsInput.by, 'checkup');
  assert.match(held.description, /^HOLD — NEED INPUT: Check-up: card sat in PR \/ Merge 16m with no PR number/);
  assert.equal(store.get(withPr.id).status, 'pr', 'a card with a PR number waits for its review');
  store.delete(stuck.id);
  store.delete(withPr.id);
});

test('GET /api/runner shows the running and paused agents and the families it can start', async () => {
  const s = (await call('GET', '/runner')).body;
  assert.equal(s.enabled, true);
  assert.equal(typeof s.running, 'number');
  assert.equal(typeof s.paused, 'number');
  assert.deepEqual(s.supported, ['claude', 'codex', 'agy-gemini']);
  assert.equal(typeof s.runningByFamily, 'object');
  assert.ok(Array.isArray(s.quota));
});

test('GET /api/runner reports the probed load and the current claim limit', async () => {
  const { body: original } = await call('GET', '/claim-conditions');
  try {
    for (const maxLoad of [original.maxLoad, 8.5, null]) {
      if (maxLoad !== original.maxLoad) assert.equal((await call('PATCH', '/claim-conditions', { maxLoad })).status, 200);
      const { status, body } = await call('GET', '/runner');
      assert.equal(status, 200);
      assert.equal(body.load, 7.42);
      assert.equal(body.freeDiskGb, 100);
      assert.equal(body.maxLoad, maxLoad);
    }
  } finally {
    await call('PATCH', '/claim-conditions', { maxLoad: original.maxLoad });
  }
});

test('pause freezes the agent and resume wakes it; both answer 409 when there is nothing to do', async () => {
  const task = await card('sleep pause');
  const { body: run } = await call('POST', `/tasks/${task.id}/run`);
  const paused = await call('POST', `/tasks/${task.id}/pause`, { runId: run.id });
  assert.equal(paused.status, 200);
  assert.equal(paused.body.status, 'paused');
  assert.equal((await call('POST', `/tasks/${task.id}/pause`, { runId: run.id })).status, 409);
  assert.equal((await call('POST', `/tasks/${task.id}/resume`, { runId: 'previous' })).status, 409);
  assert.equal(await runStatus(run.id), 'paused');
  const resumed = await call('POST', `/tasks/${task.id}/resume`, { runId: run.id });
  assert.equal(resumed.body.status, 'running');
  await call('POST', `/tasks/${task.id}/pause`, { runId: run.id });
  await call('POST', `/tasks/${task.id}/stop`, {}); // a paused agent can still be stopped
  await waitFor(async () => (await runStatus(run.id)) === 'stopped', 'stop of a paused agent');
  assert.equal((await call('POST', `/tasks/${task.id}/resume`, { runId: run.id })).status, 409);
});

test('Step 5: review starts the PR Review Agent; its merge moves the card to done and cleans up', async () => {
  // Earlier tests left PRs in review; one PR without prFiles overlaps every other, so this one would only queue.
  for (const t of (await call('GET', '/tasks')).body.filter((x) => x.status === 'pr')) await call('PATCH', `/tasks/${t.id}`, { status: 'done' });
  store.updateSettings({ repositories: { [REPO]: { path: repo, gates: { quick: 'npm test' }, migrate: 'touch migrated' } } });
  const task = await card('pr reviewed', { prEffort: 'low' });
  writeFileSync(join(dir, 'pr-head'), `tp/${task.id.slice(0, 8)}`);
  const { body: orch } = await call('POST', `/tasks/${task.id}/run`);
  await waitFor(async () => (await runStatus(orch.id)) === 'exited', 'coder');
  const { body: ver } = await call('POST', `/tasks/${task.id}/verify`, {});
  await waitFor(async () => (await runStatus(ver.id)) === 'exited', 'verifier');
  assert.equal((await call('POST', '/tasks/nope/review', {})).status, 404);
  const { status, body: rev } = await call('POST', `/tasks/${task.id}/review`, { repository: REPO, pullRequestNumber: 7, head: 'a'.repeat(40) });
  assert.equal(status, 201);
  assert.equal(rev.kind, 'reviewer');
  assert.equal(rev.model, 'claude-opus-5-6'); // an empty prModel is Opus
  assert.equal(rev.effort, 'low');
  await waitFor(async () => (await runStatus(rev.id)) === 'exited', 'reviewer');
  const done = (await call('GET', `/tasks/${task.id}`)).body;
  assert.equal(done.status, 'done');
  assert.equal(done.reviewerDefects, 1);
  const fu = (await call('GET', '/tasks')).body.find((t) => t.title === 'PR#7 follow-up fixes: old bug'); // ct finding by the reviewer
  assert.deepEqual([fu.status, fu.priority, fu.repository], ['todo', 'normal', task.repository]);
  assert.match(fu.description, /src\/b\.js is wrong[\s\S]*reviewer of card/);
  const ended = (await call('GET', `/runs/${rev.id}`)).body;
  assert.ok(ended.cleanup.find((s) => s.step === 'remove worktree').ok);
  assert.ok(ended.cleanup.find((s) => s.step === 'delete branch').ok);
  assert.ok(!existsSync(join(repo, '.claude', 'worktrees', `tp-${task.id.slice(0, 8)}`)));
  assert.ok(ended.cleanup.find((s) => s.step === 'migrate').ok, 'the PR added a migration (gh): migrate runs');
  assert.ok(existsSync(join(repo, 'migrated')));
  assert.equal(done.lastError, '', 'every cleanup step held');
  assert.equal((await call('POST', `/tasks/${task.id}/cleanup`, {})).status, 200); // done: cleanup runs again
  assert.equal((await call('POST', '/tasks/nope/cleanup', {})).status, 404);
  assert.equal((await call('POST', `/tasks/${(await card('not done')).id}/cleanup`, {})).status, 409);
  assert.ok(Array.isArray(runner.sweep()), "the check-up's sweep runs against the store's cards and active runs");
  store.updateSettings({ repositories: { [REPO]: { path: repo, gates: { quick: 'npm test' } } } });
  assert.equal((await call('POST', `/tasks/${task.id}/review`, { repository: REPO, pullRequestNumber: 7, head: 'a'.repeat(40) })).status, 409); // done: nothing to review
});

test('GET /api/runs/:id/log streams the log as Server-Sent Events and ends with the run status', async () => {
  const task = await card('fail log');
  const { body: run } = await call('POST', `/tasks/${task.id}/run`);
  await waitFor(async () => (await runStatus(run.id)) === 'failed', 'failure');
  const res = await fetch(`${base}/runs/${run.id}/log`);
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  const text = await res.text();
  assert.match(text, /^id: \d+\ndata: \{"_ts":\d+,"type":"system"/m);
  assert.match(text, /event: end\ndata: \{"status":"failed"/);
  const offset = Number(/^id: (\d+)/m.exec(text)[1]);
  const rest = await (await fetch(`${base}/runs/${run.id}/log?from=${offset}`)).text();
  assert.doesNotMatch(rest, /"type":"system"/); // resumed after the first line
  assert.equal((await fetch(`${base}/runs/nope/log`)).status, 404);
});

test('a run whose process vanished while the server was down is finished on the next start', async () => {
  const task = await card('orphan');
  const agentId = 'runner:dead0000';
  store.claimById(task.id, { agentId });
  const dead = spawn(process.execPath, ['-e', '']);
  await new Promise((r) => dead.on('exit', r));
  const logPath = join(dir, 'runs', 'orphan.jsonl');
  writeFileSync(logPath, '');
  store.saveRun({ id: 'orphan-run', taskId: task.id, agentId, pid: dead.pid, status: 'running', startedAt: new Date().toISOString(), logPath });
  createRunner(store, { claudeBin: 'unused', runsDir: join(dir, 'runs'), intervalMs: 0 });
  store.setEntryGate(() => true); // a board has one Runner: this second one's machine and quota must not hold later tests' cards
  const run = (await call('GET', '/runs/orphan-run')).body;
  assert.equal(run.status, 'failed');
  assert.equal(run.error, 'agent ended without handing the card to verification (ct verify)');
  assert.equal((await call('GET', `/tasks/${task.id}`)).body.status, 'todo');
});

test('run answers 404 for an unknown card, 409 when it is not todo, 400 when its repository has no profile', async () => {
  assert.equal((await call('POST', '/tasks/nope/run')).status, 404);
  const task = await card('sleep job');
  const first = await call('POST', `/tasks/${task.id}/run`);
  assert.equal(first.status, 201);
  assert.equal((await call('POST', `/tasks/${task.id}/run`)).status, 409);
  await call('POST', `/tasks/${task.id}/stop`, { force: true });
  await waitFor(async () => (await runStatus(first.body.id)) === 'stopped', 'stop');

  const stray = await call('POST', '/tasks', { title: 'ok stray', repository: 'org/unknown' });
  const refused = await call('POST', `/tasks/${stray.body.id}/run`);
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /no profile/);
  assert.equal((await call('GET', `/tasks/${stray.body.id}`)).body.status, 'todo'); // never claimed
});

test('stop ends the agent and gives the card back to todo, unclaimed; a second run reuses the worktree', async () => {
  const task = await card('sleep job');
  const { body: run } = await call('POST', `/tasks/${task.id}/run`);
  const stopped = await call('POST', `/tasks/${task.id}/stop`, {});
  assert.equal(stopped.status, 200);
  await waitFor(async () => (await runStatus(run.id)) === 'stopped', 'stop');
  const after = (await call('GET', `/tasks/${task.id}`)).body;
  assert.equal(after.status, 'todo');
  assert.equal(after.claimedBy, null);
  assert.deepEqual(after.statusHistory.map((h) => h.status), ['todo', 'explore', 'todo']);
  assert.equal((await call('POST', `/tasks/${task.id}/stop`, {})).status, 409);

  const again = await call('POST', `/tasks/${task.id}/run`);
  assert.equal(again.status, 201);
  await waitFor(() => readFileSync(again.body.logPath, 'utf8').includes('\n'), 'first log line');
  assert.equal(realpathSync(firstLine(again.body).cwd), join(repo, '.claude', 'worktrees', `tp-${task.id.slice(0, 8)}`));
  await call('POST', `/tasks/${task.id}/stop`, { force: true });
  await waitFor(async () => (await runStatus(again.body.id)) === 'stopped', 'second stop');
});

test('bin/ct advances the card for the agent that holds it, and shows its state', async () => {
  const task = await card('ct job');
  await call('POST', `/tasks/${task.id}/claim`, { agentId: 'agent-1' });
  // Async: the server runs in this process, so a synchronous spawn would block it and deadlock.
  const ct = (agent, ...args) => new Promise((resolve) => {
    execFile(process.execPath, [join(import.meta.dirname, '..', 'bin', 'ct'), ...args], {
      env: { ...process.env, CT_URL: `http://localhost:${port}`, CT_TASK_ID: task.id, CT_AGENT_ID: agent },
    }, (err, stdout, stderr) => resolve({ status: err ? err.code : 0, stdout, stderr }));
  });
  const adv = await ct('agent-1', 'advance');
  assert.equal(adv.status, 0, adv.stderr);
  assert.match(adv.stdout, /ADVANCE .* -> 200 plan/);
  assert.match((await ct('agent-1', 'show')).stdout, /ACTIVE .* plan/);
  const stranger = await ct('someone-else', 'advance');
  assert.equal(stranger.status, 1);
  assert.match(stranger.stderr, /409/);
  // A ct verify from plan (not implement) is refused: exit 1, and the card stays where it is.
  const early = await ct('agent-1', 'verify');
  assert.equal(early.status, 1);
  assert.match(early.stderr, /409/);
  assert.match((await ct('agent-1', 'show')).stdout, /ACTIVE .* plan/);
  const asked = await ct('agent-1', 'needs-input', 'which database?');
  assert.equal(asked.status, 0, asked.stderr);
  assert.equal((await call('GET', `/tasks/${task.id}`)).body.status, 'todo');
});

test('advance with the Runner: a null body is a 400, and a run-out lease is not answered as a no-op', async () => {
  const task = await card('lease job');
  assert.equal((await call('POST', `/tasks/${task.id}/advance`, null)).status, 400);
  assert.equal((await call('POST', `/tasks/${task.id}/claim`, { agentId: 'agent-2', leaseSeconds: 1 })).status, 200);
  assert.equal((await call('POST', `/tasks/${task.id}/advance`, { agentId: 'agent-2', to: 'plan' })).body.status, 'plan');
  await new Promise((r) => setTimeout(r, 1100));
  // The card is in plan, but the claim ran out: the board frees it (409), it does not answer 200 "already there".
  assert.equal((await call('POST', `/tasks/${task.id}/advance`, { agentId: 'agent-2', to: 'plan' })).status, 409);
  assert.equal((await call('GET', `/tasks/${task.id}`)).body.status, 'todo');
});

test('a card another agent re-claims after a Verifier REWORK reaches pr without a Runner PASS', async () => {
  const task = await card('rework job');
  const agentId = `ct:${task.id.slice(0, 8)}`;
  const { body: orch } = await call('POST', `/tasks/${task.id}/run`);
  await waitFor(async () => (await runStatus(orch.id)) === 'exited', 'coder round 1');
  const { body: v1 } = await call('POST', `/tasks/${task.id}/verify`, {});
  await waitFor(async () => (await runStatus(v1.id)) === 'exited', 'verifier round 1'); // 5/10: REWORK
  assert.equal((await call('GET', `/tasks/${task.id}`)).body.status, 'implement');
  // Check-up gives the card back to todo; another agent claims it again and walks it to pr itself.
  assert.equal((await call('POST', `/tasks/${task.id}/needs-input`, { agentId, question: 'held' })).status, 200);
  await call('PATCH', `/tasks/${task.id}`, { description: 'answered' }); // the owner's answer clears the HOLD
  const picker = 'agent@host';
  assert.equal((await call('POST', `/tasks/${task.id}/claim`, { agentId: picker })).status, 200);
  for (const status of ['plan', 'implement', 'verify', 'pr']) {
    const moved = await call('POST', `/tasks/${task.id}/advance`, { agentId: picker });
    assert.equal(moved.status, 200, moved.body.error);
    assert.equal(moved.body.status, status);
  }
});

test('a rework round that runs ct advance and ct verify twice never moves the card to pr without a PASS', async () => {
  const task = await card('incident job');
  const agentId = `ct:${task.id.slice(0, 8)}`;
  const states = async () => (await call('GET', `/tasks/${task.id}`)).body.statusHistory.map((h) => h.status);
  const { body: orch } = await call('POST', `/tasks/${task.id}/run`);
  await waitFor(async () => (await runStatus(orch.id)) === 'exited', 'coder round 1');
  const { body: v1 } = await call('POST', `/tasks/${task.id}/verify`, {});
  await waitFor(async () => (await runStatus(v1.id)) === 'exited', 'verifier round 1'); // 5/10: REWORK
  assert.deepEqual(await states(), ['todo', 'explore', 'plan', 'implement', 'verify', 'implement']);
  // Round 1's Verifier gave a REWORK, so the card cannot enter pr (and not by a raw advance either).
  assert.equal((await call('POST', `/tasks/${task.id}/advance`, { agentId, to: 'pr' })).status, 409);

  const { body: orch2 } = await call('POST', `/tasks/${task.id}/run`, {});
  assert.equal(orch2.round, 2);
  await waitFor(async () => (await runStatus(orch2.id)) === 'exited', 'coder round 2');
  const log = readFileSync(orch2.logPath, 'utf8').split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((l) => l?.fake === 'incident');
  assert.equal(log.advance.code, 0); // already in implement: nothing moves
  assert.equal(log.first.code, 0); // implement -> verify
  assert.equal(log.again.code, 0); // already in verify: nothing moves, and not on to pr
  assert.deepEqual(await states(), ['todo', 'explore', 'plan', 'implement', 'verify', 'implement', 'verify']);

  // No round 2 verdict yet: verify -> pr is refused whatever the caller asks for, and the card stays in verify.
  for (const body of [{ agentId }, { agentId, to: 'pr' }]) {
    const refused = await call('POST', `/tasks/${task.id}/advance`, body);
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /cannot enter pr: its newest run is coder round 2 with no Verifier verdict/);
  }
  assert.equal((await call('GET', `/tasks/${task.id}`)).body.status, 'verify');
  assert.equal((await call('POST', `/tasks/${task.id}/advance`, { agentId, to: ['plan', 'implement'] })).status, 409);
  assert.equal((await call('POST', `/tasks/${task.id}/advance`, { agentId, to: 'bogus' })).status, 400);
  assert.equal((await call('GET', `/tasks/${task.id}`)).body.status, 'verify');

  // bin/ct exits non-zero for each refused move (the server runs in this process: async spawn).
  const ct = (...args) => new Promise((resolve) => {
    execFile(process.execPath, [join(import.meta.dirname, '..', 'bin', 'ct'), ...args], {
      env: { ...process.env, CT_URL: `http://localhost:${port}`, CT_TASK_ID: task.id, CT_AGENT_ID: agentId },
    }, (err, stdout, stderr) => resolve({ status: err ? err.code : 0, stdout, stderr }));
  });
  const again = await ct('verify');
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /VERIFY .* -> verify/);
  const adv = await ct('advance');
  assert.equal(adv.status, 1);
  assert.match(adv.stderr, /409/);
  const pr = await ct('pr', '7');
  assert.equal(pr.status, 1);
  assert.match(pr.stderr, /409.*cannot enter pr/);
  assert.equal((await call('GET', `/tasks/${task.id}`)).body.status, 'verify');

  // The normal flow goes on: the round 2 Verifier passes it and the card reaches pr (a second ct pr changes nothing).
  const { body: v2 } = await call('POST', `/tasks/${task.id}/verify`, {});
  await waitFor(async () => (await runStatus(v2.id)) === 'exited', 'verifier round 2');
  assert.deepEqual([(await call('GET', `/runs/${v2.id}`)).body.verdict.result, (await states()).at(-1)], ['PASS', 'pr']);
  assert.equal((await ct('pr', '7')).status, 0);
  assert.equal((await states()).filter((s) => s === 'pr').length, 1);
});

test('run refuses a request without a JSON content-type and starts nothing', async () => {
  const task = await card('ok job');
  const res = await fetch(`${base}/tasks/${task.id}/run`, { method: 'POST', headers: { 'content-type': 'text/plain' } });
  assert.equal(res.status, 415);
  assert.equal((await call('GET', `/tasks/${task.id}`)).body.status, 'todo');
  assert.equal((await call('GET', `/runs?taskId=${task.id}`)).body.length, 0);
});

test('without a runner the endpoints answer 501', async () => {
  const bare = createServer(openStore(':memory:'), stubUsage(), { get: () => ({}) });
  await new Promise((resolve) => bare.listen(0, resolve));
  const res = await fetch(`http://localhost:${bare.address().port}/api/tasks/x/run`, { method: 'POST' });
  assert.equal(res.status, 501);
  const status = await fetch(`http://localhost:${bare.address().port}/api/runner`);
  assert.deepEqual(await status.json(), { enabled: false });
  bare.close();
});

test('start runs one todo card under the claim conditions, and says why not when they do not allow it', async () => {
  for (const t of (await call('GET', '/tasks')).body.filter((x) => x.status === 'todo')) await call('DELETE', `/tasks/${t.id}`);
  await call('PATCH', '/claim-conditions', { maxParallel: 1, maxLoad: null, minFreeDiskGb: null });
  try {
    const first = await card('sleep start one');
    const second = await card('sleep start two');
    const started = await call('POST', `/tasks/${first.id}/start`, {});
    assert.equal(started.status, 201);
    assert.equal(started.body.taskId, first.id);

    const refused = await call('POST', `/tasks/${second.id}/start`, {});
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /MAX-PARALLEL 1\/1/);
    assert.equal((await call('GET', `/tasks/${second.id}`)).body.status, 'todo');
    assert.equal((await call('POST', '/tasks/nope/start', {})).status, 404);

    await call('POST', `/tasks/${first.id}/stop`, { force: true });
    await waitFor(async () => (await runStatus(started.body.id)) === 'stopped', 'stop');
    assert.match((await call('POST', `/tasks/${first.id}/start`, {})).body.error, /LAST-RUN-FAILED/, 'a stopped card waits for Retry, as with Drain');
  } finally {
    await call('PATCH', '/claim-conditions', { maxParallel: 2, maxLoad: 20, minFreeDiskGb: 10 });
  }
});

test('quota stop: an agent whose family reaches quotaStopPercent is stopped with its work committed; other families go on', async () => {
  let percent = { claude: 50, codex: 99 };
  const usage = { get: () => ({ cards: Object.entries(percent).map(([id, p]) => ({ id, fiveHour: { percent: p }, sevenDay: { percent: 0 } })) }) };
  const guarded = createRunner(store, { claudeBin: join(dir, 'fake-claude.mjs'), runsDir: join(dir, 'runs-quota'), killGraceMs: 200, intervalMs: 0, usage, boardUrl: () => `http://localhost:${port}` });
  store.setEntryGate(() => true); // a board has one Runner: this second one's machine and quota must not hold later tests' cards
  const task = await card('sleep quota', { codingModel: 'claude-sonnet-5-5' });
  const run = guarded.run(task.id);
  const worktree = join(repo, '.claude', 'worktrees', `tp-${task.id.slice(0, 8)}`);
  execFileSync('git', ['config', 'user.name', 't'], { cwd: worktree });
  execFileSync('git', ['config', 'user.email', 't@t'], { cwd: worktree });
  writeFileSync(join(worktree, 'half-done.txt'), 'work in progress');

  assert.deepEqual(guarded.tick().quotaStops, [], 'codex is over the limit, but this agent is claude');
  assert.equal(await runStatus(run.id), 'running');

  percent = { claude: 96, codex: 99 };
  assert.deepEqual(guarded.tick().quotaStops, [{ taskId: task.id, runId: run.id, family: 'claude', percent: 96, saved: true }]);
  await waitFor(async () => (await runStatus(run.id)) === 'stopped', 'quota stop');
  assert.equal((await call('GET', `/runs/${run.id}`)).body.error, 'quota stop: claude at 96% (limit 95%), work committed');
  const last = execFileSync('git', ['log', '-1', '--format=%s', '--name-only'], { cwd: worktree, encoding: 'utf8' });
  assert.match(last, /wip: quota stop \(claude at 96%\)/);
  assert.match(last, /half-done\.txt/);
});

test('quota stop: Critical cards are never stopped by quotaGuard while non-Critical cards in the same family still are', async () => {
  let percent = { claude: 96 };
  const usage = { get: () => ({ cards: [{ id: 'claude', fiveHour: { percent: percent.claude }, sevenDay: { percent: 0 } }] }) };
  const guarded = createRunner(store, { claudeBin: join(dir, 'fake-claude.mjs'), runsDir: join(dir, 'runs-quota-critical'), killGraceMs: 200, intervalMs: 0, usage, boardUrl: () => `http://localhost:${port}` });
  store.setEntryGate(() => true); // a board has one Runner: this second one's machine and quota must not hold later tests' cards
  const crit = await card('sleep critical quota', { priority: 'critical', codingModel: 'claude-sonnet-5-5' });
  const norm = await card('sleep normal quota', { priority: 'normal', codingModel: 'claude-sonnet-5-5' });
  const critRun = guarded.run(crit.id);
  const normRun = guarded.run(norm.id);
  const critWorktree = join(repo, '.claude', 'worktrees', `tp-${crit.id.slice(0, 8)}`);
  writeFileSync(join(critWorktree, 'keep-dirty.txt'), 'not committed by quotaGuard');

  try {
    assert.deepEqual(guarded.tick().quotaStops.map((q) => q.taskId), [norm.id], 'only the non-Critical card is stopped');
    await waitFor(async () => (await runStatus(normRun.id)) === 'stopped', 'normal quota stop');
    assert.equal(await runStatus(critRun.id), 'running', 'Critical card keeps running at 96%');
    assert.match(execFileSync('git', ['status', '--porcelain'], { cwd: critWorktree, encoding: 'utf8' }), /keep-dirty\.txt/, 'no WIP commit on the Critical card');

    percent = { claude: 100 };
    assert.deepEqual(guarded.tick().quotaStops, [], 'Critical card is still not stopped at 100%');
    assert.equal(await runStatus(critRun.id), 'running');
  } finally {
    guarded.stop(crit.id, { force: true });
    await waitFor(async () => (await runStatus(critRun.id)) === 'stopped', 'critical cleanup');
  }
});

test('a Codex card runs `codex exec --json` with its model and effort; its log reads like Claude\'s', async () => {
  const task = await card('codex job', { codingModel: 'codex-sol', codingEffort: 'high' });
  const { status, body: run } = await call('POST', `/tasks/${task.id}/run`, {});
  assert.equal(status, 201);
  assert.equal(run.family, 'codex');
  await waitFor(async () => (await runStatus(run.id)) === 'exited', 'codex run');
  const first = firstLine(run);
  assert.equal(first.fake, 'codex');
  assert.ok(Number.isInteger(first._ts));
  assert.deepEqual(first.args.slice(0, 4), ['exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox']);
  assert.deepEqual(first.args.slice(4, 8), ['-m', 'gpt-6.1-sol', '-c', 'model_reasoning_effort="high"']);
  assert.equal(first.env.openai, null, 'the OpenAI key is not passed on a subscription family');
  assert.equal((await call('GET', `/tasks/${task.id}`)).body.status, 'verify');
  // cached input is part of codex's input_tokens: 400 fresh + 600 cached + 60 output (reasoning included).
  assert.equal((await call('GET', `/runs/${run.id}`)).body.usedTokens, 1060);
  // codex reports usage only at turn.completed, after ct verify closed Step 3: the run's end puts it on that step (Cost reads it).
  const steps = (await call('GET', `/tasks/${task.id}`)).body.workflowSteps;
  assert.deepEqual(steps.map((s) => [s.step, s.inputTokens, s.cacheReadTokens, s.outputTokens]), [[1, 0, 0, 0], [2, 0, 0, 0], [3, 400, 600, 60]]);
  const log = await (await fetch(`${base}/runs/${run.id}/log`)).text();
  assert.match(log, /"type":"tool_use","id":"codex-item_1","name":"Bash","input":\{"command":"npm test"\}/);
  assert.match(log, /"type":"tool_result","tool_use_id":"codex-item_1","content":"ok","is_error":false/);
  assert.match(log, /"text":"done"[^\n]*"_ts":\d+/);
});

test('an AGY Gemini card runs `agy -p` with its model and effort; tool steps and joined text read like Claude\'s', async () => {
  const task = await card('agy job', { codingModel: 'gemini-4-neon', codingEffort: 'low' });
  const { body: run } = await call('POST', `/tasks/${task.id}/run`, {});
  assert.equal(run.family, 'agy-gemini');
  await waitFor(async () => (await runStatus(run.id)) === 'exited', 'agy run');
  const first = firstLine(run);
  assert.equal(first.fake, 'agy');
  assert.ok(Number.isInteger(first._ts));
  assert.deepEqual(first.args.slice(2), ['--output-format', 'stream-json', '--dangerously-skip-permissions', '--model', 'gemini-4-neon', '--effort', 'low']);
  assert.equal((await call('GET', `/tasks/${task.id}`)).body.status, 'verify');
  // agy's cache reads are not part of input_tokens: 300 + 700 + 25.
  assert.equal((await call('GET', `/runs/${run.id}`)).body.usedTokens, 1025);
  const log = await (await fetch(`${base}/runs/${run.id}/log`)).text();
  assert.match(log, /"name":"run_command","input":\{"command":"npm test"/);
  assert.match(log, /"text":"all done"[^\n]*"_ts":\d+/);
  const tools = (await call('GET', `/runs/${run.id}/tools`)).body;
  assert.deepEqual(tools.tools.map((t) => [t.name, t.count]), [['run_command', 1]], JSON.stringify(tools));
});

test('agentEnv keeps a provider key only for a family that runs on an API key', () => {
  const env = { PATH: '/bin', ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o', GEMINI_API_KEY: 'g' };
  assert.deepEqual(agentEnv(env, {}), { PATH: '/bin' });
  assert.deepEqual(agentEnv(env, {}, ['OPENAI_API_KEY']), { PATH: '/bin', OPENAI_API_KEY: 'o' });
});

test('runs saved as kind "orchestrator" or with no kind read back as Coder runs; removed orchestrator/planning card fields are ignored', () => {
  const store = openStore(':memory:');
  store.saveRun({ id: 'old1', taskId: 't', kind: 'orchestrator', status: 'exited', startedAt: '2026-01-01T00:00:00Z' });
  store.saveRun({ id: 'old2', taskId: 't', status: 'exited', startedAt: '2026-01-02T00:00:00Z' });
  store.saveRun({ id: 'new1', taskId: 't', kind: 'verifier', status: 'exited', startedAt: '2026-01-03T00:00:00Z' });
  assert.deepEqual(store.listRuns('t').map((r) => r.kind), ['verifier', 'coder', 'coder']);
  const card = store.create({ title: 'x', orchestratorModel: 'm', planningEffort: 'low' });
  assert.equal(card.orchestratorModel, undefined);
  assert.equal(card.planningEffort, undefined);
});

test('all three briefs forbid skipping pre-push hooks, and the verifier brief omits gate full and checks the approved SHA is pushed', () => {
  for (const name of ['coder-brief.md', 'verifier-brief.md', 'reviewer-brief.md']) {
    const text = readFileSync(new URL(`../agents/${name}`, import.meta.url), 'utf8');
    assert.match(text, /git push --no-verify/, `${name} must forbid git push --no-verify`);
    assert.match(text, /SKIP_FULL_GATE/, `${name} must forbid SKIP_FULL_GATE`);
    assert.match(text, /Thai.*at most 10 lines/i, `${name} must specify Thai short report <=10 lines`);
    assert.match(text, /SQL.*permission.*transaction/i, `${name} must require full read for SQL/permissions/transactions`);
    assert.doesNotMatch(text, /\b(board\.py|wt\.py|SendMessage)\b/, `${name} must not reference legacy tools`);
  }
  const verifier = readFileSync(new URL('../agents/verifier-brief.md', import.meta.url), 'utf8');
  assert.doesNotMatch(verifier, /gate full/i);
  assert.doesNotMatch(verifier, /\{\{gateFull\}\}/);
  assert.match(verifier, /approved SHA is pushed/);
  // Push before a passing verdict: a pre-push failure is a REWORK finding, not a PASS the board can no longer undo (409).
  assert.match(verifier, /before.*ct\}\} verdict.*\{\{ct\}\} push|\{\{ct\}\} push.*before.*verdict/i);
  assert.match(verifier, /pre-push fails.*finding.*at most 5/i);
  assert.doesNotMatch(verifier, /fix the cause and push again/);
  const ct = readFileSync(new URL('../bin/ct', import.meta.url), 'utf8');
  assert.doesNotMatch(ct, /PASS: 'push the branch/);
  const reviewer = readFileSync(new URL('../agents/reviewer-brief.md', import.meta.url), 'utf8');
  assert.match(reviewer, /\*\*full\*\* mode \(default\)/i, 'reviewer-brief.md must document full mode as default');
  assert.match(reviewer, /\*\*economical\*\* mode.*Critical.*80%/i, 'reviewer-brief.md must restrict economical mode to Critical cards or >80% quota');
});

test('spawnAgent does not pass gateFull to the verifier brief even when the profile sets full', async () => {
  store.updateSettings({ repositories: { [REPO]: { path: repo, gates: { quick: 'npm test', fast: 'npm run ci:fast', full: 'UNIQUE_FULL_CMD_CHECK' } } } });
  try {
    const task = await card('pr nofull');
    const { body: orch } = await call('POST', `/tasks/${task.id}/run`);
    await waitFor(async () => (await runStatus(orch.id)) === 'exited', 'coder');
    const { body: ver } = await call('POST', `/tasks/${task.id}/verify`, {});
    await waitFor(async () => (await runStatus(ver.id)) === 'exited', 'verifier');
    const verBrief = firstLine(ver).brief;
    assert.doesNotMatch(verBrief, /UNIQUE_FULL_CMD_CHECK/);
    assert.match(verBrief, /npm run ci:fast/);
  } finally {
    store.updateSettings({ repositories: { [REPO]: { path: repo, gates: { quick: 'npm test' } } } });
  }
});

test('Step 5: reviewer ct rework sends pr -> implement with findings, Coder round 2 gets them, Verifier PASS reuses the existing PR', async () => {
  for (const t of (await call('GET', '/tasks')).body.filter((x) => x.status === 'pr')) await call('PATCH', `/tasks/${t.id}`, { status: 'done' });
  const task = await card('revrework job');
  writeFileSync(join(dir, 'pr-head'), `tp/${task.id.slice(0, 8)}`);

  // Round 1: Coder -> Verifier (PASS, opens PR #7) -> Reviewer (ct rework)
  const { body: c1 } = await call('POST', `/tasks/${task.id}/run`, {});
  await waitFor(async () => (await runStatus(c1.id)) === 'exited', 'coder round 1');
  const { body: v1 } = await call('POST', `/tasks/${task.id}/verify`, {});
  await waitFor(async () => (await runStatus(v1.id)) === 'exited', 'verifier round 1');
  assert.equal((await call('GET', `/tasks/${task.id}`)).body.pullRequestNumber, 7);

  const { body: r1 } = await call('POST', `/tasks/${task.id}/review`, { repository: REPO, pullRequestNumber: 7, head: 'a'.repeat(40) });
  assert.equal(r1.round, 1);
  await waitFor(async () => (await runStatus(r1.id)) !== 'running', 'reviewer round 1');
  const r1Ended = (await call('GET', `/runs/${r1.id}`)).body;
  assert.equal(r1Ended.status, 'exited', 'reviewer rework is not a failure');
  assert.equal(r1Ended.error, null);
  assert.equal(r1Ended.verdict.result, 'REWORK');
  assert.equal(r1Ended.cleanup, undefined, 'cleanup must not run when reviewer sends card back');

  const afterRework = (await call('GET', `/tasks/${task.id}`)).body;
  assert.equal(afterRework.status, 'implement');
  assert.equal(afterRework.pullRequestNumber, 7, 'existing PR number stays on the card');
  assert.ok(existsSync(join(repo, '.claude', 'worktrees', `tp-${task.id.slice(0, 8)}`)), 'worktree stays intact');
  const comments = readFileSync(join(dir, 'pr-comments.log'), 'utf8');
  assert.match(comments, /src\/r\.js: fix the race condition/);

  // Round 2: Coder gets reviewer findings -> Verifier PASS reuses PR #7 -> Reviewer round 2 merges
  const { status: c2Status, body: c2 } = await call('POST', `/tasks/${task.id}/run`, {});
  assert.equal(c2Status, 201);
  assert.equal(c2.round, 2);
  await waitFor(async () => (await runStatus(c2.id)) === 'exited', 'coder round 2');
  const c2Brief = firstLine(c2).brief;
  assert.match(c2Brief, /## Rework round 2/);
  assert.match(c2Brief, /PR #7/);
  assert.match(c2Brief, /src\/r\.js: fix the race condition/);

  const { body: v2 } = await call('POST', `/tasks/${task.id}/verify`, {});
  assert.equal(v2.round, 2);
  await waitFor(async () => (await runStatus(v2.id)) === 'exited', 'verifier round 2');
  assert.match(firstLine(v2).brief, /\(currently #7\)/, 'verifier brief tells it to reuse existing PR #7');
  const afterV2 = (await call('GET', `/tasks/${task.id}`)).body;
  assert.equal(afterV2.status, 'pr');
  assert.equal(afterV2.pullRequestNumber, 7);

  const { body: r2 } = await call('POST', `/tasks/${task.id}/review`, { repository: REPO, pullRequestNumber: 7, head: 'a'.repeat(40) });
  assert.equal(r2.round, 2);
  await waitFor(async () => (await runStatus(r2.id)) === 'exited', 'reviewer round 2');
  assert.equal((await call('GET', `/tasks/${task.id}`)).body.status, 'done');
});

test('Step 5: reviewer ct rework at maxRounds moves the card to HOLD instead of looping', async () => {
  for (const t of (await call('GET', '/tasks')).body.filter((x) => x.status === 'pr')) await call('PATCH', `/tasks/${t.id}`, { status: 'done' });
  await call('PATCH', '/claim-conditions', { maxRounds: 1 });
  try {
    const task = await card('revhold job');
    const { body: c1 } = await call('POST', `/tasks/${task.id}/run`, {});
    await waitFor(async () => (await runStatus(c1.id)) === 'exited', 'coder');
    const { body: v1 } = await call('POST', `/tasks/${task.id}/verify`, {});
    await waitFor(async () => (await runStatus(v1.id)) === 'exited', 'verifier');
    const { body: r1 } = await call('POST', `/tasks/${task.id}/review`, { repository: REPO, pullRequestNumber: 7, head: 'a'.repeat(40) });
    await waitFor(async () => (await runStatus(r1.id)) !== 'running', 'reviewer');
    const ended = (await call('GET', `/runs/${r1.id}`)).body;
    assert.equal(ended.status, 'exited');
    assert.equal(ended.verdict.result, 'HOLD');
    const held = (await call('GET', `/tasks/${task.id}`)).body;
    assert.equal(held.status, 'todo');
    assert.match(held.needsInput.question, /Step 5 requested rework after 1 round\(s\) \(max 1\): src\/c\.js: logic is wrong/);
    assert.match(held.description, /^HOLD — NEED INPUT: Step 5 requested rework/);
  } finally {
    await call('PATCH', '/claim-conditions', { maxRounds: 5 });
  }
});

test('Step 5: reviewer ct needs-input puts the card on HOLD and exits cleanly; POST /rework validates input', async () => {
  for (const t of (await call('GET', '/tasks')).body.filter((x) => x.status === 'pr')) await call('PATCH', `/tasks/${t.id}`, { status: 'done' });
  const task = await card('revask job');
  assert.equal((await call('POST', '/tasks/nope/rework', { agentId: 'x', findings: 'f' })).status, 404);
  assert.equal((await call('POST', `/tasks/${task.id}/rework`, { agentId: 'x', findings: '' })).status, 400);
  assert.equal((await call('POST', `/tasks/${task.id}/rework`, { agentId: 'x', findings: 'f' })).status, 409);

  const { body: c1 } = await call('POST', `/tasks/${task.id}/run`, {});
  await waitFor(async () => (await runStatus(c1.id)) === 'exited', 'coder');
  const { body: v1 } = await call('POST', `/tasks/${task.id}/verify`, {});
  await waitFor(async () => (await runStatus(v1.id)) === 'exited', 'verifier');
  const { body: r1 } = await call('POST', `/tasks/${task.id}/review`, { repository: REPO, pullRequestNumber: 7, head: 'a'.repeat(40) });
  await waitFor(async () => (await runStatus(r1.id)) !== 'running', 'reviewer');
  const ended = (await call('GET', `/runs/${r1.id}`)).body;
  assert.deepEqual([ended.status, ended.error, ended.outcome], ['exited', null, 'needs-input']);
  const held = (await call('GET', `/tasks/${task.id}`)).body;
  assert.equal(held.status, 'todo');
  assert.equal(held.needsInput.question, 'rebase conflict on schema?');
});

const answerHold = async (id) => {
  const held = (await call('GET', `/tasks/${id}`)).body;
  await call('PATCH', `/tasks/${id}`, { description: held.description.split('\n').slice(1).join('\n') });
};

test('a reviewer HOLD, once answered, resumes at Step 5 on the same PR instead of Step 1', async () => {
  for (const t of (await call('GET', '/tasks')).body.filter((x) => x.status === 'pr')) await call('PATCH', `/tasks/${t.id}`, { status: 'done' });
  const task = await card('revask resume');
  const { body: c1 } = await call('POST', `/tasks/${task.id}/run`, {});
  await waitFor(async () => (await runStatus(c1.id)) === 'exited', 'coder');
  const { body: v1 } = await call('POST', `/tasks/${task.id}/verify`, {});
  await waitFor(async () => (await runStatus(v1.id)) === 'exited', 'verifier');
  const { body: r1 } = await call('POST', `/tasks/${task.id}/review`, { repository: REPO, pullRequestNumber: 7, head: 'a'.repeat(40) });
  await waitFor(async () => (await runStatus(r1.id)) !== 'running', 'reviewer');
  const held = (await call('GET', `/tasks/${task.id}`)).body;
  assert.deepEqual([held.status, held.heldFrom], ['todo', 'pr']);

  await answerHold(task.id);
  const { body: r2 } = await call('POST', `/tasks/${task.id}/run`, {});
  assert.equal(r2.kind, 'reviewer');
  const resumed = (await call('GET', `/tasks/${task.id}`)).body;
  assert.deepEqual([resumed.status, resumed.heldFrom, resumed.attemptCount, resumed.pullRequestNumber], ['pr', null, held.attemptCount, held.pullRequestNumber]);
  await waitFor(async () => (await runStatus(r2.id)) !== 'running', 'reviewer 2');
});

test('an answered reviewer HOLD whose pr state is full is claimed queued in pr, and Drain starts its reviewer once promoted', async () => {
  for (const t of (await call('GET', '/tasks')).body.filter((x) => x.status === 'pr')) await call('PATCH', `/tasks/${t.id}`, { status: 'done' });
  const task = await card('revask queued');
  const { body: c1 } = await call('POST', `/tasks/${task.id}/run`, {});
  await waitFor(async () => (await runStatus(c1.id)) === 'exited', 'coder');
  const { body: v1 } = await call('POST', `/tasks/${task.id}/verify`, {});
  await waitFor(async () => (await runStatus(v1.id)) === 'exited', 'verifier');
  const { body: r1 } = await call('POST', `/tasks/${task.id}/review`, { repository: REPO, pullRequestNumber: 7, head: 'a'.repeat(40) });
  await waitFor(async () => (await runStatus(r1.id)) !== 'running', 'reviewer');
  assert.equal((await call('GET', `/tasks/${task.id}`)).body.heldFrom, 'pr');

  // Drain must not start unrelated Todo fixtures from earlier tests.
  for (const t of store.list()) if (t.status === 'todo' && t.id !== task.id) await call('DELETE', `/tasks/${t.id}`);
  const { maxParallel } = (await call('GET', '/claim-conditions')).body;
  await call('PATCH', '/settings', { limits: { pr: 1 } });
  await call('PATCH', '/claim-conditions', { maxParallel: 50 }); // agents left by earlier tests must not block Drain here
  try {
    const blocker = await card('pr slot holder');
    await call('PATCH', `/tasks/${blocker.id}`, { status: 'pr' });
    await answerHold(task.id);
    const { status, body: queued } = await call('POST', `/tasks/${task.id}/run`, {});
    assert.equal(status, 201);
    assert.deepEqual([queued.status, !!queued.queuedAt, queued.heldFrom], ['pr', true, 'pr']);
    assert.ok(!runner.drain().reworks.includes(task.id), 'still queued: no reviewer yet');

    await call('PATCH', `/tasks/${blocker.id}`, { status: 'done' });
    assert.ok(runner.drain().reworks.includes(task.id));
    const resumed = (await call('GET', `/tasks/${task.id}`)).body;
    assert.deepEqual([resumed.status, resumed.queuedAt, resumed.heldFrom], ['pr', null, null]);
    const r2 = (await call('GET', `/runs?taskId=${task.id}`)).body.find((r) => r.kind === 'reviewer' && r.id !== r1.id);
    assert.ok(r2, 'reviewer started');
    await waitFor(async () => (await runStatus(r2.id)) !== 'running', 'reviewer 2');
  } finally {
    await call('PATCH', '/settings', { limits: { pr: null } });
    await call('PATCH', '/claim-conditions', { maxParallel });
  }
});

test('a Coder HOLD, once answered, resumes the Coder in its state without a new attempt', async () => {
  const task = await card('ask resume');
  const { body: c1 } = await call('POST', `/tasks/${task.id}/run`, {});
  await waitFor(async () => (await runStatus(c1.id)) !== 'running', 'coder');
  assert.equal((await call('GET', `/tasks/${task.id}`)).body.heldFrom, 'explore');

  await answerHold(task.id);
  const { body: c2 } = await call('POST', `/tasks/${task.id}/run`, {});
  assert.equal(c2.kind, 'coder');
  const resumed = (await call('GET', `/tasks/${task.id}`)).body;
  assert.deepEqual([resumed.status, resumed.heldFrom, resumed.attemptCount], ['explore', null, 1]);
  await waitFor(async () => (await runStatus(c2.id)) !== 'running', 'coder 2');
});

test('an answered HOLD whose worktree is gone starts again at Step 1 as a new attempt', async () => {
  const task = await card('ask gone');
  const { body: c1 } = await call('POST', `/tasks/${task.id}/run`, {});
  await waitFor(async () => (await runStatus(c1.id)) !== 'running', 'coder');
  execFileSync('git', ['worktree', 'remove', '--force', join(repo, '.claude', 'worktrees', `tp-${task.id.slice(0, 8)}`)], { cwd: repo });

  await answerHold(task.id);
  const { body: c2 } = await call('POST', `/tasks/${task.id}/run`, {});
  const restarted = (await call('GET', `/tasks/${task.id}`)).body;
  assert.deepEqual([restarted.status, restarted.heldFrom, restarted.attemptCount], ['explore', null, 2]);
  await waitFor(async () => (await runStatus(c2.id)) !== 'running', 'coder 2');
});

test('ct complete-nopr finishes a card as done with evidence, removes clean 0-commit worktree, ends run exited, and skips Step 4/5', async () => {
  const task = await card('nopr job');
  const { body: run } = await call('POST', `/tasks/${task.id}/run`, {});
  await waitFor(async () => (await runStatus(run.id)) !== 'running', 'coder nopr');
  const ended = (await call('GET', `/runs/${run.id}`)).body;
  assert.deepEqual([ended.status, ended.error, ended.outcome], ['exited', null, 'complete-nopr']);
  assert.ok(ended.cleanup.some((s) => s.step === 'remove worktree' && s.ok));
  assert.ok(ended.cleanup.some((s) => s.step === 'delete branch' && s.ok));

  const done = (await call('GET', `/tasks/${task.id}`)).body;
  assert.equal(done.status, 'done');
  assert.equal(done.claimedBy, null);
  assert.equal(done.claimedAt, null);
  assert.equal(done.leaseUntil, null);
  assert.equal(done.lastError, '');
  const fullEvidence = 'Already fixed in commit abc1234 on main — ' + 'x'.repeat(250);
  assert.equal(done.result, `No PR needed: ${fullEvidence.slice(0, 200)}`);
  assert.equal(done.summary, fullEvidence);
  assert.deepEqual(done.statusHistory.map((h) => h.status), ['todo', 'explore', 'done']);
  assert.ok(done.workflowSteps[0].endedAt, 'Step 1 closed on complete-nopr');

  const id8 = task.id.slice(0, 8);
  assert.ok(!existsSync(join(repo, '.claude', 'worktrees', `tp-${id8}`)), 'clean 0-commit worktree removed');
  assert.equal(execFileSync('git', ['branch', '--list', `tp/${id8}`], { cwd: repo, encoding: 'utf8' }).trim(), '', 'branch deleted');

  // Verifier and Reviewer never run on a no-PR completed card.
  const drained = runner.drain();
  for (const list of [drained.verifies, drained.reviews, drained.reworks, drained.started]) {
    assert.ok(!list.includes(task.id));
  }
  assert.equal((await call('GET', `/runs?taskId=${task.id}`)).body.length, 1);
});

test('ct complete-nopr from implement with commits keeps the worktree and branch without error', async () => {
  const task = await card('noprcommit job');
  const { body: run } = await call('POST', `/tasks/${task.id}/run`, {});
  await waitFor(async () => (await runStatus(run.id)) !== 'running', 'coder noprcommit');
  const ended = (await call('GET', `/runs/${run.id}`)).body;
  assert.deepEqual([ended.status, ended.error, ended.outcome], ['exited', null, 'complete-nopr']);
  assert.match(ended.cleanup[0].note, /kept:.*1 commit\(s\) not on main/);

  const done = (await call('GET', `/tasks/${task.id}`)).body;
  assert.equal(done.status, 'done');
  assert.equal(done.claimedBy, null);
  assert.equal(done.result, 'No PR needed: Duplicate of PR #42');
  assert.equal(done.summary, 'Duplicate of PR #42');
  assert.equal(done.lastError, '');

  const id8 = task.id.slice(0, 8);
  assert.ok(existsSync(join(repo, '.claude', 'worktrees', `tp-${id8}`)), 'worktree with commits is kept');
  assert.ok(execFileSync('git', ['branch', '--list', `tp/${id8}`], { cwd: repo, encoding: 'utf8' }).trim() !== '', 'branch with commits is kept');
});

test('complete-nopr refuses non-holder, wrong states, expired lease, bad input; supports plan/implement, CLI, and slot promotion', async () => {
  // 404 & 400
  assert.equal((await call('POST', '/tasks/missing/complete-nopr', { agentId: 'a1', evidence: 'ok' })).status, 404);
  const todo = await card('nopr todo');
  assert.equal((await call('POST', `/tasks/${todo.id}/complete-nopr`, { agentId: 'a1', evidence: 'ok' })).status, 409);

  // Claim in explore: reject wrong holder and bad evidence
  await call('POST', `/tasks/${todo.id}/claim`, { agentId: 'holder-1' });
  assert.equal((await call('POST', `/tasks/${todo.id}/complete-nopr`, { agentId: 'stranger', evidence: 'ok' })).status, 409);
  for (const body of [{ agentId: 'holder-1', evidence: '' }, { agentId: 'holder-1', evidence: '   \n\t ' }, { agentId: 'holder-1' }, null]) {
    assert.equal((await call('POST', `/tasks/${todo.id}/complete-nopr`, body)).status, 400);
  }

  // Advance to verify, pr, done: all refused with 409 even for the holder
  for (let i = 0; i < 3; i++) await call('POST', `/tasks/${todo.id}/advance`, { agentId: 'holder-1' });
  assert.equal((await call('GET', `/tasks/${todo.id}`)).body.status, 'verify');
  assert.equal((await call('POST', `/tasks/${todo.id}/complete-nopr`, { agentId: 'holder-1', evidence: 'ok' })).status, 409);

  await call('POST', `/tasks/${todo.id}/advance`, { agentId: 'holder-1' });
  assert.equal((await call('GET', `/tasks/${todo.id}`)).body.status, 'pr');
  assert.equal((await call('POST', `/tasks/${todo.id}/complete-nopr`, { agentId: 'holder-1', evidence: 'ok' })).status, 409);

  await call('PATCH', `/tasks/${todo.id}`, { status: 'done' });
  assert.equal((await call('POST', `/tasks/${todo.id}/complete-nopr`, { agentId: 'holder-1', evidence: 'ok' })).status, 409);

  // Works from plan and truncates result at 200 chars, summary at 2000 chars
  const inPlan = await card('nopr plan');
  await call('POST', `/tasks/${inPlan.id}/claim`, { agentId: 'holder-2' });
  await call('POST', `/tasks/${inPlan.id}/advance`, { agentId: 'holder-2' });
  const huge = 'e'.repeat(2500);
  const resPlan = await call('POST', `/tasks/${inPlan.id}/complete-nopr`, { agentId: 'holder-2', evidence: huge });
  assert.equal(resPlan.status, 200);
  assert.equal(resPlan.body.status, 'done');
  assert.equal(resPlan.body.claimedBy, null);
  assert.equal(resPlan.body.result, `No PR needed: ${'e'.repeat(200)}`);
  assert.equal(resPlan.body.summary.length, 2000);

  // Expired lease is rejected and releases card to todo
  const expiring = await card('nopr expired');
  const t0 = Date.now();
  store.claimById(expiring.id, { agentId: 'holder-3', leaseSeconds: 1 }, t0);
  assert.equal(store.completeNoPr(expiring.id, { agentId: 'holder-3', evidence: 'ok' }, t0 + 5000), false);
  assert.equal(store.get(expiring.id).status, 'todo');

  // bin/ct CLI: empty -> exit 2; stranger -> exit 1; holder -> exit 0
  const cliCard = await card('nopr cli');
  await call('POST', `/tasks/${cliCard.id}/claim`, { agentId: 'cli-holder' });
  const ct = (agent, ...args) => new Promise((resolve) => {
    execFile(process.execPath, [join(import.meta.dirname, '..', 'bin', 'ct'), ...args], {
      env: { ...process.env, CT_URL: `http://localhost:${port}`, CT_TASK_ID: cliCard.id, CT_AGENT_ID: agent },
    }, (err, stdout, stderr) => resolve({ status: err ? err.code : 0, stdout, stderr }));
  });
  assert.equal((await ct('cli-holder', 'complete-nopr')).status, 2);
  assert.equal((await ct('wrong-agent', 'complete-nopr', 'Already done')).status, 1);
  const okCli = await ct('cli-holder', 'complete-nopr', 'Already in main (commit deadbeef)');
  assert.equal(okCli.status, 0, okCli.stderr);
  assert.match(okCli.stdout, /COMPLETE-NOPR .* -> done/);
  assert.equal((await call('GET', `/tasks/${cliCard.id}`)).body.result, 'No PR needed: Already in main (commit deadbeef)');

  // Frees coding slot and promotes a queued coding card
  for (const t of (await call('GET', '/tasks')).body.filter((x) => ['explore', 'plan', 'implement'].includes(x.status))) {
    // Earlier Drain tests can leave a sleeping agent occupying the slot.
    const run = runner.stop(t.id, { force: true });
    if (run) await waitFor(() => store.getRun(run.id).status === 'stopped', 'coding slot released');
    assert.equal((await call('PATCH', `/tasks/${t.id}`, { status: 'done' })).status, 200);
  }
  await call('PATCH', '/settings', { limits: { coding: 1 } });
  try {
    const active = await card('nopr active slot');
    const queued = await card('nopr queued slot');
    await call('POST', `/tasks/${queued.id}/claim`, { agentId: 'q-agent' });
    for (let i = 0; i < 3; i++) await call('POST', `/tasks/${queued.id}/advance`, { agentId: 'q-agent' }); // verify
    await call('POST', `/tasks/${active.id}/claim`, { agentId: 'a-agent' }); // fills coding 1/1
    store.rework(queued.id, { agentId: 'q-agent' }); // enters implement queued because coding is 1/1
    assert.ok((await call('GET', `/tasks/${queued.id}`)).body.queuedAt);

    assert.equal((await call('POST', `/tasks/${active.id}/complete-nopr`, { agentId: 'a-agent', evidence: 'covered by #1' })).status, 200);
    const promoted = (await call('GET', `/tasks/${queued.id}`)).body;
    assert.equal(promoted.status, 'implement');
    assert.equal(promoted.queuedAt, null);
  } finally {
    await call('PATCH', '/settings', { limits: { coding: null } });
  }

  // Coder brief documents when to use complete-nopr
  const brief = readFileSync(new URL('../agents/coder-brief.md', import.meta.url), 'utf8');
  assert.match(brief, /complete-nopr/);
  assert.match(brief, /concrete evidence/);
});
