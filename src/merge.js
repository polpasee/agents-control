import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { annotationsPath, gateCommand, lightRefusal, localGatesPass, ciVerdict } from './gates.js';
import { worktreeOf } from './worktrees.js';

function command(bin, args, cwd, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, { cwd, timeout: 30000, maxBuffer: 8 << 20 }, (err, stdout) => {
      if (err) reject(new Error('Could not verify or execute the merge. Check the worktree, privacy gate and GitHub state.'));
      else resolve(stdout.trim());
    });
    child.stdin.on('error', () => reject(new Error('Could not deliver input to the merge check.')));
    child.stdin.end(input);
  });
}

const ghBin = () => process.env.GH_BIN || join(homedir(), '.local', 'bin', 'gh');

export async function mergeState({ repository, pullRequestNumber }) {
  const raw = await command(ghBin(), ['pr', 'view', String(pullRequestNumber), '--repo', repository, '--json', 'number,state,headRefOid'], homedir());
  return JSON.parse(raw);
}

// Why the card's PR needs the full gate, or null when its light gate is enough; read from GitHub, never from the card.
export async function lightRefusalOf({ task, profile, unverified, mainRed }, run = command) {
  if (!gateCommand(profile, 'light')) return `no light gate set for ${task.repository}`;
  const target = [String(task.pullRequestNumber), '--repo', task.repository];
  let pr = null;
  let diff = null;
  try {
    pr = JSON.parse(await run(ghBin(), ['pr', 'view', ...target, '--json', 'additions,deletions,changedFiles,files'], homedir()));
    diff = await run(ghBin(), ['pr', 'diff', ...target], homedir());
  } catch { /* unread: lightRefusal asks for full */ }
  return lightRefusal({ workType: task.workType, pr, diff, unverified, mainRed });
}

// The server selects the worktree, repository, gates and PR. The caller supplies only the candidate SHA.
// tier (given to beforeMerge and returned): 'light' = merged without full; 'full' = full passed on top of the current main,
// so it tested the `unverified` light merges too; null = neither.
export async function mergeReviewed({ task, profile, head, stillCurrent, beforeMerge, unverified = 0, mainRed = false }, run = command) {
  const { dir } = worktreeOf(profile.path, task.id);
  const git = (...args) => run('git', args, dir);
  const gh = (...args) => run(ghBin(), args, dir);
  const target = [String(task.pullRequestNumber), '--repo', task.repository];
  const view = async fields => {
    const raw = await gh('pr', 'view', ...target, '--json', fields);
    try { return JSON.parse(raw); } catch { throw new Error('Invalid GitHub response. Check the PR before retrying.'); }
  };
  const gates = Object.fromEntries(Object.entries(task.gates ?? {}).filter(([name, record]) =>
    record?.command && record.command === gateCommand(profile, name)));
  const local = localGatesPass(gates, head, profile);
  const light = !local.ok && localGatesPass(gates, head, profile, true).ok;
  if (!local.ok && !light) throw new Error('Missing current gates: ' + local.missing.join(', '));
  const info = await view('number,state,isDraft,mergeStateStatus,headRefOid,statusCheckRollup,headRefName,title,body');
  if (info.number !== task.pullRequestNumber || info.state !== 'OPEN' || info.isDraft !== false ||
      info.headRefOid !== head) throw new Error('PR changed or not ready to merge.');
  let tier = light ? 'light' : null;
  if (light) {
    const refusal = await lightRefusalOf({ task, profile, unverified, mainRed }, run);
    if (refusal) throw new Error(`Missing current gates: full (light is not enough: ${refusal})`);
  } else if (unverified) {
    const behind = await gh('api', `repos/${task.repository}/compare/HEAD...${head}`, '-q', '.behind_by').catch(() => null);
    if (behind === '0') tier = 'full';
  }
  const checks = info.statusCheckRollup;
  const annotations = new Map();
  for (const c of Array.isArray(checks) ? checks : []) {
    const path = c.conclusion === 'FAILURE' && annotationsPath(c, task.repository);
    if (path) annotations.set(c, await gh('api', '--paginate', '--slurp', path).then(raw => JSON.parse(raw).flat()).catch(() => null));
  }
  const { result: ci } = ciVerdict(checks, c => annotations.get(c) ?? null);
  // Billing-blocked CI never started: the local gates checked above decide. GitHub reports such a PR as UNSTABLE.
  const billing = ci === 'BILLING';
  if (info.mergeStateStatus !== 'CLEAN' && !(billing && info.mergeStateStatus === 'UNSTABLE')) throw new Error('PR changed or not ready to merge.');
  if (!billing && (ci !== 'GREEN' ||
      !checks.some(c => c.__typename === 'StatusContext' ? c.state === 'SUCCESS' : c.conclusion === 'SUCCESS'))) {
    throw new Error('Wait for successful CI on the current commit.');
  }
  const hooks = await git('config', '--default', '', '--get', 'core.hooksPath');
  const tracked = await git('ls-tree', '--name-only', 'HEAD', '.privacy-hooks');
  if (hooks === '.privacy-hooks' || tracked) {
    if (hooks !== '.privacy-hooks' || ![info.headRefName, info.title, info.body].every(x => typeof x === 'string')) {
      throw new Error('Check the privacy hooks and PR text.');
    }
    await run(process.execPath, ['scripts/privacy.mjs', 'text'], dir, [info.headRefName, info.title, info.body].join('\n'));
  }
  if (await git('rev-parse', 'HEAD') !== head || await git('status', '--porcelain', '--', '.', ':!.context') || !stillCurrent()) {
    throw new Error('Reviewer, worktree or gates changed during the merge check.');
  }
  beforeMerge?.(tier);
  await gh('pr', 'merge', ...target, '--squash', '--match-head-commit', head);
  const result = await view('number,state,headRefOid');
  if (result.state !== 'MERGED' || result.number !== info.number || result.headRefOid !== head) {
    throw new Error('GitHub did not confirm this merge. Check the PR before retrying.');
  }
  return tier;
}
