import test from 'node:test';
import assert from 'node:assert/strict';
import { BILLING } from '../src/gates.js';
import { lightRefusalOf, mergeReviewed } from '../src/merge.js';

const head = 'a'.repeat(40);
const gate = { head, command: 'check', dirty: false, exit: 0 };
const success = { status: 'COMPLETED', conclusion: 'SUCCESS' };
function fixture() {
  const task = { id: 'demo', repository: 'org/app', status: 'pr', pullRequestNumber: 7, gates: { fast: gate, full: gate, build: gate } };
  const profile = { path: '/demo', gates: { fast: 'check', full: 'check', build: 'check' } };
  const info = { state: 'OPEN', isDraft: false, number: 7, headRefOid: head, statusCheckRollup: [success], mergeStateStatus: 'CLEAN',
    headRefName: 'demo', title: 'Demo', body: 'Summary' };
  const merges = [];
  const run = async (bin, args) => {
    if (bin === 'git') return args[0] === 'rev-parse' ? head : '';
    if (args[1] === 'view') return JSON.stringify(info);
    if (args[1] === 'merge') {
      merges.push(args);
      info.state = 'MERGED';
      return '';
    }
    throw new Error('unexpected command');
  };
  const input = { task, profile, head, stillCurrent: () => true };
  return { input, info, merges, run };
}

test('merge refuses stale, unready, dirty, failed or unverified work before any write', async () => {
  for (const patch of [{ state: 'CLOSED' }, { isDraft: true }, { number: 8 }, { headRefOid: 'b'.repeat(40) },
    { mergeStateStatus: 'BEHIND' }, { statusCheckRollup: [] }, { statusCheckRollup: [{ status: 'PENDING' }] },
    { statusCheckRollup: [{ ...success, conclusion: 'SKIPPED' }] }, { statusCheckRollup: [{ ...success, conclusion: 'FAILURE' }] }]) {
    const { input, info, run, merges } = fixture();
    Object.assign(info, patch);
    await assert.rejects(mergeReviewed(input, run));
    assert.deepEqual(merges, []);
  }
  for (const bad of [null, { ...gate, dirty: true }, { ...gate, exit: 1 }, { ...gate, command: 'obsolete' }, { ...gate, head: 'b'.repeat(40) }]) {
    const { input, run, merges } = fixture();
    input.task.gates.fast = bad;
    await assert.rejects(mergeReviewed(input, run));
    assert.deepEqual(merges, []);
  }
});

test('billing-blocked CI merges on the local gates; a real, unreadable or mixed failure does not', async () => {
  const failed = (job) => ({ name: `job ${job}`, status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: `https://github.com/org/app/actions/runs/9/job/${job}` });
  const note = (message) => JSON.stringify([[{ annotation_level: 'failure', message }]]);
  const attempt = async (notes, { state = 'UNSTABLE', gates = {} } = {}) => {
    const { input, info, run, merges } = fixture();
    Object.assign(info, { mergeStateStatus: state, statusCheckRollup: [...notes.map((_, i) => failed(i)), { ...success, conclusion: 'SKIPPED' }] });
    Object.assign(input.task.gates, gates);
    const error = await mergeReviewed(input, async (bin, args) => {
      if (args[0] !== 'api') return run(bin, args);
      const text = notes[args.at(-1).match(/^repos\/org\/app\/check-runs\/(\d+)\/annotations/)[1]];
      if (text === null) throw new Error('unreadable');
      return text;
    }).then(() => null, (err) => err);
    return { error, merged: merges.length };
  };
  const billing = note(`${BILLING}. Please check the settings`);
  assert.deepEqual(await attempt([billing, billing]), { error: null, merged: 1 });
  for (const [notes, options] of [[[billing, note('expected 1')]], [[billing, null]], [[note('expected 1')]],
    [[billing], { state: 'BLOCKED' }], [[billing], { state: 'BEHIND' }], [[billing], { gates: { full: null } }], [[billing], { gates: { build: null } }]]) {
    const { error, merged } = await attempt(notes, options);
    assert.ok(error);
    assert.equal(merged, 0);
  }
});

test('a light gate replaces full only for a PR the board finds small and low-risk at the merge', async () => {
  const attempt = async ({ patch = {}, input: extra = {}, diff = 'diff --git a/a.ts b/a.ts\n+const a = 1;', light = 'check', behind = '0', gates = { full: null, light: gate } } = {}) => {
    const { input, info, run, merges } = fixture();
    Object.assign(info, { additions: 5, deletions: 1, changedFiles: 1, files: [{ path: 'a.ts' }] }, patch);
    Object.assign(input.task.gates, gates);
    if (light) input.profile.gates.light = light;
    const tiers = [];
    const result = await mergeReviewed({ ...input, beforeMerge: (tier) => tiers.push(tier), ...extra }, async (bin, args) => {
      if (args[1] === 'diff') { if (diff === null) throw new Error('unreadable'); return diff; }
      if (args[0] === 'api') return behind;
      return run(bin, args);
    }).catch((err) => err.message);
    return { result, tiers, merged: merges.length };
  };
  assert.deepEqual(await attempt(), { result: 'light', tiers: ['light'], merged: 1 });
  for (const [options, why] of [[{ patch: { additions: 500 } }, /light is not enough: 501 changed lines/], [{ diff: null }, /could not be read/],
    [{ input: { unverified: 4 } }, /since the last full run/], [{ input: { mainRed: true } }, /main is red/], [{ light: null }, /Missing current gates: full/],
    [{ light: 'another command' }, /Missing current gates: full/], [{ gates: { full: null, light: { ...gate, head: 'b'.repeat(40) } } }, /Missing current gates: full/],
    [{ gates: { full: null, light: gate, build: null } }, /Missing current gates/]]) {
    const { result, merged } = await attempt(options);
    assert.match(result, why);
    assert.equal(merged, 0);
  }
  // A full run clears the light merges before it only when it ran on top of the current main.
  const full = { gates: { light: null } };
  assert.equal((await attempt({ ...full, input: { unverified: 3 } })).result, 'full');
  assert.equal((await attempt({ ...full, input: { unverified: 3 }, behind: '2' })).result, null);
  assert.equal((await attempt(full)).result, null, 'nothing to clear: GitHub is not asked');
  const { input } = fixture();
  assert.match(await lightRefusalOf({ ...input, unverified: 0, mainRed: false }), /no light gate set for org\/app/);
});

test('merge pins the exact SHA and repository and checks the result', async () => {
  const { input, run, merges, info } = fixture();
  await assert.rejects(mergeReviewed({ ...input, stillCurrent: () => false }, run));
  assert.deepEqual(merges, []);
  let recorded = false;
  input.beforeMerge = () => { recorded = true; };
  await mergeReviewed(input, (bin, args) => {
    if (args[1] === 'merge') assert.equal(recorded, true);
    return run(bin, args);
  });
  assert.deepEqual(merges, [['pr', 'merge', '7', '--repo', 'org/app', '--squash', '--match-head-commit', head]]);
  info.state = 'OPEN';
  await assert.rejects(mergeReviewed(input, (bin, args) => args[1] === 'merge' ? '' : run(bin, args)), /confirm/);
});

test('a dirty checkout, uninstalled privacy hooks or blocked PR text prevent a merge', async () => {
  for (const problem of ['dirty', 'hooks', 'text']) {
    const { input, run, merges } = fixture();
    const check = async (bin, args, dir, text) => {
      if (bin === 'git' && args[0] === 'status' && problem === 'dirty') return ' M changed';
      if (bin === 'git' && args[0] === 'ls-tree' && problem !== 'dirty') return '.privacy-hooks';
      if (bin === 'git' && args[0] === 'config' && problem === 'text') return '.privacy-hooks';
      if (bin === process.execPath) {
        assert.equal(text, 'demo\nDemo\nSummary');
        throw new Error('blocked text');
      }
      return run(bin, args);
    };
    await assert.rejects(mergeReviewed(input, check), problem === 'text' ? /blocked text/ : /privacy hooks|worktree/);
    assert.deepEqual(merges, []);
  }
});
