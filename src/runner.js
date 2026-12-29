import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, openSync, closeSync, readSync, readFileSync, writeFileSync, existsSync, statfsSync, statSync } from 'node:fs';
import { loadavg, setPriority } from 'node:os';
import { join } from 'node:path';
import { ValidationError, LimitError, LIMITED_STATES, PRIORITIES } from './store.js';
import { onHold } from '../public/board.js';
import { readConditions, evaluateClaim, evaluateStep, familyOf, usedPercent, quotaState, readBeforeStop, spendClaim, CODING_STATES } from './conditions.js';
import { DEFAULT_VERIFY, modelId } from './metrics.js';
import { coderForRound } from './coder-ladder.js';
import { createNormalizer } from './agentlog.js';
import { prHead, prSize } from './prsize.js';
import { prDiff, reviewerWarnings } from './warnings.js';
import { worktreeOf, setupWorktree, cleanupMerged, cleanupNoPr, cleanupError, sweepWorktrees } from './worktrees.js';
import { startOf, groupBusyNow, reused, stallVerdict, retryable, stalledStop, mayRetry, quotaRefusal, prStale, mainRedAfter } from './recovery.js';
import { DISK_CLEAN_COOLDOWN_MS } from './diskclean.js';
import { fromSource } from './operations.js';
import { lightRefusalOf, mergeReviewed, mergeState } from './merge.js';
import { heavyLockAlert } from './gates.js';

const ROOT = join(import.meta.dirname, '..');
const BRIEFS = {
  coder: join(ROOT, 'agents', 'coder-brief.md'),
  verifier: join(ROOT, 'agents', 'verifier-brief.md'),
  reviewer: join(ROOT, 'agents', 'reviewer-brief.md'),
};
const CT = join(ROOT, 'bin', 'ct');
const DEFAULT_REVIEW_MODEL = 'claude-opus-5-6'; // the card's prModel; empty = Opus (README)
const SUPPORTED = ['claude', 'codex', 'agy-gemini']; // the families the Runner can start
const FORCE_PRIORITIES = ['critical', 'high'];
const ACTIVE = ['running', 'paused'];
const STEP_OF = { explore: 1, plan: 2, implement: 3, verify: 4, pr: 5 };
const STUCK_PR_MS = 15 * 60 * 1000; // a pr card with no PR number and no agent this long is stuck (Check-up holds it)
const TOKEN_KEYS = ['inputTokens', 'cacheWriteTokens', 'cacheReadTokens', 'outputTokens'];

// Only pass runtime paths, locale, CLI configuration and the selected provider credential.
export const PROVIDER_KEYS = { claude: 'ANTHROPIC_API_KEY', codex: 'OPENAI_API_KEY', 'agy-gemini': 'GEMINI_API_KEY' };
const AGENT_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM',
  'XDG_CONFIG_HOME', 'GH_CONFIG_DIR', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'SSH_AUTH_SOCK',
  'CT_BIN', 'CT_HEAVY_LOCK', 'CLAUDE_BIN', 'CODEX_BIN', 'AGY_BIN', 'GH_BIN'];
export function agentEnv(env, extra, keepKeys = []) {
  const clean = Object.fromEntries([...AGENT_ENV, ...keepKeys].filter(k => env[k] !== undefined).map(k => [k, env[k]]));
  return { ...clean, ...extra };
}

// The command that runs an agent of a family non-interactively, writing its events as JSON lines (read through agentlog.js).
// Permissions are bypassed as for Claude: the agent works unattended in its own worktree, runs the gates and pushes.
export function agentCommand(family, { bins, prompt, model, effort, sessionId }) {
  if (family === 'codex') {
    return [bins.codex, ['exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox',
      ...(model ? ['-m', modelId(model)] : []), ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []), prompt]];
  }
  if (family === 'agy-gemini') {
    return [bins.agy, ['-p', prompt, '--output-format', 'stream-json', '--dangerously-skip-permissions',
      ...(model ? ['--model', modelId(model)] : []), ...(effort ? ['--effort', effort] : [])]];
  }
  return [bins.claude, ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions',
    '--session-id', sessionId, ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : [])]];
}

// The resource limits (Settings → Scheduler → Resource limits) as environment variables; a limit that is off adds nothing.
export function limitEnv({ testWorkers, mathThreads }) {
  return {
    ...(testWorkers != null && { AGENTS_CONTROL_VITEST_MAX_WORKERS: String(testWorkers) }),
    ...(mathThreads != null && { OMP_NUM_THREADS: String(mathThreads), MKL_NUM_THREADS: String(mathThreads), OPENBLAS_NUM_THREADS: String(mathThreads) }),
  };
}

// The PR Review Agent's model and effort. The card's PR model when it is a Claude model; an empty one is Opus. A Codex or AGY
// model has no reviewer path, so the reviewer stays Opus at its default effort and `note` says so.
export function reviewerPlan(task) {
  if (!task.prModel) return { model: DEFAULT_REVIEW_MODEL, effort: task.prEffort };
  if (familyOf(task.prModel) !== 'claude') {
    return { model: DEFAULT_REVIEW_MODEL, effort: undefined, note: `prModel ${task.prModel} is not a Claude model: the PR Review Agent runs ${DEFAULT_REVIEW_MODEL} at its default effort` };
  }
  return { model: task.prModel, effort: task.prEffort };
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString();

// The card's own worktree under its repository's main checkout (.claude/worktrees/tp-<id8>, branch tp/<id8>);
// a re-run after a stop reuses it, so the agent continues from its commits and .context/plan.md.
// Each start sets it up for the gates: the profile's env file, node_modules and venvs from the main checkout (src/worktrees.js).
export function ensureWorktree(repoPath, id, profile = {}) {
  const wt = worktreeOf(repoPath, id);
  if (!existsSync(wt.dir)) {
    const exists = git(repoPath, 'branch', '--list', wt.branch).trim() !== '';
    git(repoPath, 'worktree', 'add', ...(exists ? [wt.dir, wt.branch] : ['-b', wt.branch, wt.dir]));
  }
  setupWorktree(repoPath, wt.dir, profile);
  return wt;
}

export function fillBrief(template, values) {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => values[key] ?? '');
}

// The agent's token use so far from its stream-json log, as the board's step fields: every assistant message once
// (a streamed message repeats, the last wins).
export function tokensOf(logPath) {
  const byMessage = new Map();
  let text = '';
  try { text = readFileSync(logPath, 'utf8'); } catch { /* not written yet */ }
  const normalize = createNormalizer();
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    for (const ev of normalize(line) ?? []) {
      const u = ev.type === 'assistant' && ev.message?.usage;
      if (u) byMessage.set(ev.message.id ?? byMessage.size, u);
    }
  }
  const sum = { inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0 };
  for (const u of byMessage.values()) {
    sum.inputTokens += u.input_tokens ?? 0;
    sum.cacheWriteTokens += u.cache_creation_input_tokens ?? 0;
    sum.cacheReadTokens += u.cache_read_input_tokens ?? 0;
    sum.outputTokens += u.output_tokens ?? 0;
  }
  return sum;
}
const totalOf = (t) => TOKEN_KEYS.reduce((n, k) => n + t[k], 0);

const defaultProbes = (dir) => ({
  load: () => loadavg()[0],
  freeDiskGb: () => { const s = statfsSync(dir); return (s.bavail * s.bsize) / 1e9; },
});

// Starts, pauses and stops the agents behind a card, one at a time:
//   Coder (Steps 1-3, ends with `ct verify`) -> Verifier (Step 4, `ct verdict`: PASS opens the PR, REWORK sends the
//   findings to the next Coder round, HOLD after the last round) -> PR Review Agent (Step 5, merges, `ct merged`).
// The card's claim belongs to the card (`ct:<id8>`), so it stays across its agents. Each agent is a detached child whose
// stdout and stderr go through a detached timestamp writer, so a server restart loses neither the agent nor its log.
// The board writes the card's step records itself: one per step and round, with time, tokens, model and the score.
export function createRunner(store, {
  claudeBin = process.env.CLAUDE_BIN || 'claude', codexBin = process.env.CODEX_BIN || 'codex', agyBin = process.env.AGY_BIN || 'agy', runsDir, boardUrl = process.env.CT_URL || 'http://127.0.0.1:6001',
  killGraceMs = 5000, usage = { get: () => ({ cards: [] }) }, probes: given = {}, env = process.env,
  diskClean, diskCleanCooldownMs = DISK_CLEAN_COOLDOWN_MS,
} = {}) {
  // startOf: when a pid's process started (pid reuse); groupBusy: does an agent have a live process of its own (stall check).
  const probes = { ...defaultProbes(runsDir), startOf, groupBusy: groupBusyNow, prDiff, prHead, heavyLockAlert, lightRefusalOf, mergeReviewed, mergeState, cleanupMerged, ...given };
  mkdirSync(runsDir, { recursive: true });
  const urlOf = () => (typeof boardUrl === 'function' ? boardUrl() : boardUrl);
  const children = new Map(); // runId -> ChildProcess, for runs this server started
  const stopping = new Map(); // runId -> 'graceful' | 'force'

  const cardAgent = (taskId) => `ct:${taskId.slice(0, 8)}`;
  const activeRuns = () => store.listActiveRuns();
  const activeRunOf = (taskId) => store.listRuns(taskId).find((r) => ACTIVE.includes(r.status));
  // A forced start whose agent never ran (forcedFrom) is skipped: the card went back to where the run before it left it.
  const latestRun = (taskId, kind) => store.listRuns(taskId).find((r) => !r.forcedFrom && (!kind || (r.kind ?? 'coder') === kind)) ?? null;
  const patchRun = (id, patch) => store.saveRun({ ...store.getRun(id), ...patch });
  const nowIso = () => new Date().toISOString();
  // The env var an api-key family lacks (AUTHMODE-NOENV): such a family never starts, so a card cannot fall back to a subscription.
  const authKeyMissing = (family) => (store.getSettings().authModes?.[family] === 'api-key' && PROVIDER_KEYS[family] && !env[PROVIDER_KEYS[family]] ? PROVIDER_KEYS[family] : null);
  const kindOf = (r) => r.kind ?? 'coder';
  // How many runs of this kind and round the card has had since its current claim: each one ended without finishing the step, or it
  // would not repeat. A run from before the claim (the card was on HOLD and re-claimed) is not an attempt; nor is a stall stop,
  // a respawn in place.
  const attemptsOf = (r) => {
    const since = store.get(r.taskId)?.claimedAt ?? '';
    return store.listRuns(r.taskId).filter((x) => kindOf(x) === kindOf(r) && (x.round ?? 1) === (r.round ?? 1) && x.startedAt >= since && !stalledStop(x) && !x.forcedFrom).length;
  };
  // The owner's question when a run Drain would retry has used up its attempts (maxAttempts), else null. ended = the run's status,
  // stopReason and error as they were just saved.
  const gaveUp = (r, ended, task) => {
    const max = readConditions(store).maxAttempts;
    if (max == null || !retryable(ended)) return null;
    // A round-1 Coder's attempts are the card's claims; a rework round (no claim) and the other kinds count their runs in the round.
    const attempts = kindOf(r) === 'coder' && (r.round ?? 1) === 1 ? task?.attemptCount ?? 0 : attemptsOf(r);
    return attempts < max ? null
      : `Auto-retry gave up after ${attempts} attempt(s): the last ${kindOf(r)} run ${ended.status}${ended.error ? ` (${ended.error})` : ''}. Check its log and the worktree, then answer to release the card.`;
  };

  // ---------- step records ----------
  const openStep = (runId, step) => {
    const run = store.getRun(runId);
    const task = store.addStep(run.taskId, { step, round: run.round ?? 1, model: run.model ?? '', effort: run.effort ?? '', roundModel: run.model ?? '', roundEffort: run.effort ?? '', startedAt: nowIso() });
    if (task) patchRun(runId, { stepIndex: task.workflowSteps.length - 1, stepBase: tokensOf(run.logPath) });
  };
  const closeStep = (runId, extra = {}) => {
    const run = store.getRun(runId);
    if (run?.stepIndex == null) return;
    const now = tokensOf(run.logPath);
    const delta = Object.fromEntries(TOKEN_KEYS.map((k) => [k, Math.max(0, now[k] - (run.stepBase?.[k] ?? 0))]));
    store.updateStep(run.taskId, run.stepIndex, { endedAt: nowIso(), ...delta, ...extra });
    patchRun(runId, { stepIndex: null, stepBase: null, lastStep: { index: run.stepIndex, tokens: now } });
  };
  // Tokens the log reports after the run's last step closed (codex writes its usage only at turn.completed, after
  // `ct verify`) belong to that step, or Steps 1-3 of a Codex card stay at 0 and its Cost unknown.
  const addLateTokens = (runId) => {
    const run = store.getRun(runId);
    const step = run?.lastStep && store.get(run.taskId)?.workflowSteps[run.lastStep.index];
    if (!step) return;
    const now = tokensOf(run.logPath);
    const late = TOKEN_KEYS.map((k) => [k, Math.max(0, now[k] - run.lastStep.tokens[k])]);
    if (late.some(([, n]) => n > 0)) store.updateStep(run.taskId, run.lastStep.index, Object.fromEntries(late.map(([k, n]) => [k, (step[k] ?? 0) + n])));
  };
  // The PR's size from gh, once the Verifier opened it and again at the merge (the reviewer's fixes change it).
  const recordPrSize = (task) => {
    const size = task?.pullRequestNumber ? prSize(task.repository, task.pullRequestNumber) : {};
    return Object.keys(size).length ? store.update(task.id, size) : task;
  };

  // The server calls this after a successful advance: the Coder's open step ends and the next one starts
  // (Plan, Implement); `ct verify` ends Step 3 and opens nothing (the Verifier opens Step 4).
  const onAdvance = (taskId) => {
    const run = activeRunOf(taskId);
    const task = store.get(taskId);
    if (!run || run.kind !== 'coder' || !task) return;
    closeStep(run.id);
    if (['plan', 'implement'].includes(task.status)) openStep(run.id, STEP_OF[task.status]);
  };

  // The server calls this after a successful complete-nopr: close the Coder's open step and tag the run so finish()
  // cleans up the worktree once the agent exits. Without an active run, clean up at once.
  const onCompleteNoPr = (taskId) => {
    const run = activeRunOf(taskId);
    if (run) {
      if (run.kind === 'coder') {
        closeStep(run.id);
        patchRun(run.id, { outcome: 'complete-nopr' });
      }
      return;
    }
    const task = store.get(taskId);
    const profile = task && store.getSettings().repositories[task.repository];
    if (profile) {
      const steps = cleanupNoPr(profile, task);
      if (steps.length) store.update(task.id, { lastError: cleanupError(steps) });
    }
  };

  // ---------- the end of a run ----------
  // Stopped: a Coder's card goes back to todo; a Verifier's and a reviewer's card stays where it is.
  // Done when: Coder -> the card reached verify; Verifier -> it gave a verdict (and on PASS opened the PR);
  // reviewer -> the card is done (then the board cleans up). Anything else fails, recorded in the run and on the card.
  // code null = the exit was not seen (the server restarted while the agent ran).
  const logTail = (path) => {
    try {
      const fd = openSync(path, 'r');
      try {
        const size = statSync(path).size, len = Math.min(size, 8192), buf = Buffer.alloc(len);
        readSync(fd, buf, 0, len, size - len);
        return buf.toString('utf8');
      } finally { closeSync(fd); }
    } catch { return ''; }
  };
  const finish = (runId, code, signal) => {
    const stored = store.getRun(runId);
    if (!stored || !ACTIVE.includes(stored.status)) return;
    const run = { ...stored, kind: stored.kind ?? 'coder' }; // a run saved before kinds existed was a Coder
    closeStep(runId);
    addLateTokens(runId);
    // A stop reason saved on the run outlives a server restart: the exit it did not see was still a stop.
    const mode = stopping.get(runId) ?? (stored.stopReason ? 'graceful' : undefined);
    let task = store.get(run.taskId);
    if ((run.kind === 'verifier' && task?.status === 'pr') || (run.kind === 'reviewer' && task?.status === 'done')) task = recordPrSize(task);
    const tokens = tokensOf(run.logPath);
    const clean = code === 0 || code === null;
    let missing = null;
    // A Coder or reviewer that asked the owner (ct needs-input: the card is on HOLD) did what it should: not a failure.
    const asked = ['coder', 'reviewer'].includes(run.kind) && task?.needsInput && Date.parse(task.needsInput.at) >= Date.parse(run.startedAt);
    if (run.kind === 'coder' && !asked && !(task && ['verify', 'pr', 'done'].includes(task.status))) missing = 'agent ended without handing the card to verification (ct verify)';
    if (run.kind === 'verifier') {
      const verdict = store.getRun(runId).verdict;
      if (!verdict) missing = 'verifier ended without a verdict (ct verdict)';
      else if (verdict.result === 'PASS' && !(task && ['pr', 'done'].includes(task.status))) missing = 'verifier passed the work but did not open the PR (ct pr)';
    }
    if (run.kind === 'reviewer') {
      const verdict = store.getRun(runId).verdict;
      const reworked = verdict && ['REWORK', 'HOLD'].includes(verdict.result);
      if (!asked && !reworked && !(task && task.status === 'done')) missing = 'reviewer ended without merging the PR';
    }
    // A run the provider refused for quota is a quota stop, not a failure: Drain waits for the family's quota as for quotaGuard's
    // stop, and asks for a fresh reading (the one the claim trusted predates the refusal).
    const refused = !mode && !clean && quotaRefusal(logTail(run.logPath));
    if (refused) patchRun(runId, { stopReason: 'quota', stopNote: `quota refused by provider: ${refused}` });
    const error = refused ? `quota refused by provider: ${refused}` : mode ? (stored.stopNote ?? null) : !clean ? `agent exited with code ${code}` : missing;
    const status = mode || refused ? 'stopped' : error ? 'failed' : 'exited';
    let cleaned = null;
    const noPr = run.kind === 'coder' && stored.outcome === 'complete-nopr' && task?.status === 'done';
    if (run.kind === 'reviewer' && (status === 'exited' || stored.reconciledAt) && task?.status === 'done') {
      const profile = store.getSettings().repositories[task.repository];
      cleaned = profile ? probes.cleanupMerged(profile, task) : null;
    } else if (noPr && status === 'exited') {
      const profile = store.getSettings().repositories[task.repository];
      cleaned = profile ? cleanupNoPr(profile, task) : null;
    }
    patchRun(runId, { status, error, usedTokens: totalOf(tokens), exitCode: code, signal, endedAt: nowIso(), ...(asked && !mode && { outcome: 'needs-input' }), ...(cleaned && { cleanup: cleaned }) });
    if (task) {
      const spent = (task.usedTokens ?? 0) + totalOf(tokens);
      store.update(task.id, { usedTokens: spent, ...(error && { lastError: error }), ...(cleaned && { lastError: cleanupError(cleaned) }) });
      // A round-1 Coder that did not finish gives the card back; a Verifier's or reviewer's card waits for the owner.
      // A card stays in flight, claimed, at its state and in its worktree (resumeDue) when the Coder was stopped by a stall
      // (STALLED-HARD respawns in place) or was in a rework round: giving it back would restart it at round 1, Step 1.
      // A run Drain would retry (failed, or stopped by the quota guard) whose attempts are used up puts the card on HOLD
      // instead, once, here: the owner answers it, and Drain never holds the same failed run again.
      const live = store.get(task.id);
      const stopReason = refused ? 'quota' : stored.stopReason;
      const giveUp = (error || mode) && gaveUp(run, { status, stopReason, error }, live);
      const forcedStates = { verifier: ['verify'], reviewer: ['pr'] }[run.kind] ?? CODING_STATES;
      if (stored.forcedFrom && forcedStates.includes(live.status) && !live.needsInput) {
        store.revertForce(task.id, stored.forcedFrom); // no agent ever ran: not an attempt, so no give-up HOLD either
      } else if (run.kind === 'coder' && (mode || error) && ['explore', 'plan', 'implement'].includes(live.status)) {
        if (giveUp && store.needsInput(task.id, { agentId: run.agentId, question: giveUp })) { /* on HOLD */ }
        else if ((run.round ?? 1) === 1 && !stalledStop({ status, stopReason })) store.release(task.id, run.agentId);
      } else if (run.kind === 'verifier' && giveUp && live.status === 'verify') {
        store.needsInput(task.id, { agentId: run.agentId, question: giveUp });
      }
    }
    children.delete(runId);
    stopping.delete(runId);
    if (refused) Promise.resolve().then(() => usage.refresh?.()).catch(() => {});
  };

  const alive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } };
  // After a server restart a pid may belong to another process: it counts as the agent's only if it started when the agent did.
  const isOurs = (pid, start) => alive(pid) && !reused(start, probes.startOf(pid));
  // Never signal a group that a reused pid leads; a pid nobody holds is still signalled (lingering members of the agent's group).
  const signal = (run, sig) => {
    if (reused(run.pidStart, probes.startOf(run.pid))) return;
    try { process.kill(-run.pid, sig); } catch { /* already gone */ }
  };

  const assertModelReady = (model) => {
    if (!SUPPORTED.includes(familyOf(model))) throw new ValidationError(`${model}: the Runner starts ${SUPPORTED.join(', ')} models only`);
    const missingKey = authKeyMissing(familyOf(model));
    if (missingKey) throw new ValidationError(`AUTHMODE-NOENV ${familyOf(model)}: api-key mode needs ${missingKey} set where the board runs (not set)`);
  };

  // Starts one agent for a task: the brief is written beside its log and the prompt only points at it.
  const spawnAgent = ({ task, kind, agentId, profile, worktree, model, effort, round = 1, values, forcedFrom = null }) => {
    // `claude --model gemini-…` would only fail: refuse a family the Runner cannot start (run() then gives the card back).
    assertModelReady(model);
    const runId = randomUUID();
    const logPath = join(runsDir, `${runId}.jsonl`);
    const briefPath = join(runsDir, `${runId}.brief.md`);
    const gate = (k) => profile.gates?.[k] || 'none';
    const c = readConditions(store);
    writeFileSync(briefPath, fillBrief(readFileSync(BRIEFS[kind], 'utf8'), {
      title: task.title, id: task.id, repository: task.repository, description: task.description || '(none)',
      model: model || 'default', effort: effort || 'default', round: String(round), maxRounds: String(c.maxRounds), passScore: String(c.passScore),
      worktree: worktree.dir, branch: worktree.branch, repoPath: profile.path, ct: CT,
      gateQuick: gate('quick'), gateFast: gate('fast'),
      ...(kind !== 'verifier' && { gateFull: gate('full') }),
      ...(kind === 'reviewer' && { gateLight: gate('light') }),
      gateBuild: gate('build'), gateE2e: gate('e2e'), ciPath: profile.ciPath || 'none',
      ...values,
    }));
    const family = familyOf(model);
    const [bin, args] = agentCommand(family, {
      bins: { claude: claudeBin, codex: codexBin, agy: agyBin }, prompt: `Read ${briefPath} and follow it. Your cwd is your worktree.`,
      model, effort, sessionId: randomUUID(),
    });
    const keepKeys = store.getSettings().authModes?.[family] === 'api-key' ? [PROVIDER_KEYS[family]] : [];
    const spoolPath = join(runsDir, `${runId}.spool`);
    const spool = openSync(spoolPath, 'ax', 0o600);
    let fd, child, stamper;
    try {
      fd = openSync(logPath, 'a');
      child = spawn(bin, args, {
        cwd: worktree.dir, stdio: ['ignore', spool, spool], detached: true,
        env: agentEnv(env, { ...limitEnv(c), CT_URL: urlOf(), CT_TASK_ID: task.id, CT_AGENT_ID: agentId }, keepKeys),
      });
      stamper = spawn(process.execPath, [join(import.meta.dirname, 'stamp.js'), spoolPath, String(child.pid ?? 0)], {
        stdio: ['ignore', fd, fd], detached: true,
      });
    } finally {
      closeSync(spool);
      if (fd != null) closeSync(fd);
    }
    stamper.on('error', () => {});
    stamper.unref();
    if (c.agentNice != null && child.pid) {
      try { setPriority(child.pid, c.agentNice); } catch { /* the agent already exited: its exit is handled below */ }
    }
    const run = store.saveRun({
      id: runId, taskId: task.id, kind, agentId, round, pid: child.pid ?? null, stamperPid: stamper.pid, status: 'running',
      pidStart: probes.startOf(child.pid), stamperStart: probes.startOf(stamper.pid),
      model: model ?? null, effort: effort ?? null, family: familyOf(model),
      // forcedFrom is kept only when no process started: finish() puts the card back there.
      ...(forcedFrom && { forced: true, ...(!child.pid && { forcedFrom }) }),
      startedAt: nowIso(), endedAt: null, exitCode: null, signal: null, logPath, briefPath, stepIndex: null,
    });
    // A failed spawn is a recorded attempt too. Let the normal retry cap handle it.
    if (task.heldFrom === task.status) store.clearHeld(task.id);
    // Step records: a Coder starts the step its card is in (1 on a fresh claim, 3 on a rework round).
    openStep(runId, kind === 'coder' ? STEP_OF[task.status] ?? 1 : kind === 'verifier' ? 4 : 5);
    const drained = new Promise((resolve) => stamper.once('close', resolve));
    child.on('error', async () => { await drained; fromSource('runner', () => finish(runId, -1, null)); });
    child.on('exit', async (code, sig) => { await drained; fromSource('runner', () => finish(runId, code, sig)); });
    child.unref();
    children.set(runId, child);
    return store.getRun(runId) ?? run;
  };

  const profileOf = (task) => {
    const profile = store.getSettings().repositories[task.repository];
    if (!profile) throw new ValidationError(`repository "${task.repository ?? ''}" has no profile: register it in Settings → Repositories`);
    return profile;
  };

  // A card in implement whose last Verifier or reviewer asked for rework, with no agent on it: its next Coder round is due.
  const reworkDue = (task) => {
    const last = latestRun(task.id);
    return task.status === 'implement' && !task.queuedAt && task.claimedBy === cardAgent(task.id) && !activeRunOf(task.id)
      && ['verifier', 'reviewer'].includes(last?.kind) && last.status === 'exited' && last.verdict?.result === 'REWORK';
  };
  // A card in verify whose Coder handed it over, with no agent on it: its Verifier is due.
  const verifyDue = (task) => {
    const last = latestRun(task.id);
    return task.status === 'verify' && !task.queuedAt && task.claimedBy === cardAgent(task.id) && !activeRunOf(task.id)
      && last?.kind === 'coder' && last.status === 'exited';
  };

  // A Coder card still in flight with no agent on it, its last run failed or stopped: a rework round's, or one a stall stopped.
  // run() continues it at that run's round and state, in the same worktree, without a new claim.
  const resumeDue = (task) => {
    const last = latestRun(task.id);
    return ['explore', 'plan', 'implement'].includes(task.status) && !task.queuedAt && task.claimedBy === cardAgent(task.id) && !activeRunOf(task.id)
      && last && kindOf(last) === 'coder' && ['failed', 'stopped'].includes(last.status);
  };
  // An in-flight run Drain starts again: a stall stop always; a failure or quota stop while attempts (runs in the round) < maxAttempts.
  // A quota stop waits until its family is under quotaStopPercent again (except Critical cards, which quotaGuard never stops):
  // otherwise the guard would stop the new agent at once and use up the card's attempts in minutes.
  const retryDue = (last, task = store.get(last.taskId)) => {
    if (stalledStop(last)) return true;
    if (!mayRetry(last, attemptsOf(last), readConditions(store).maxAttempts)) return false;
    if (task?.priority === 'critical') return true;
    const limit = readConditions(store).quotaStopPercent;
    const card = (usage.get()?.cards ?? []).find((u) => u.id === last.family);
    if (last.stopReason === 'quota' && card && card.authMode !== 'api-key' && readBeforeStop(card, last)) return false; // refreshIfStale asks
    return !(last.stopReason === 'quota' && limit != null && card && card.authMode !== 'api-key' && usedPercent(card) >= limit);
  };
  // What Drain does with it (retryDue); the owner's stop waits for the Run button.
  const resumeAuto = (task) => {
    const last = resumeDue(task) && latestRun(task.id);
    return Boolean(last) && retryDue(last, task);
  };

  // A Verifier or reviewer that failed, or was stopped by the quota guard, is started again (maxAttempts runs of its kind in the
  // round); one a stall stopped is started again every time, with no attempt used. One the owner stopped, or one out of attempts,
  // waits for the owner's button as before.
  const verifyRetryDue = (task) => {
    const last = latestRun(task.id);
    return task.status === 'verify' && !task.queuedAt && task.claimedBy === cardAgent(task.id) && !activeRunOf(task.id)
      && last?.kind === 'verifier' && !last.verdict && retryDue(last, task);
  };
  // A card the owner answered after a HOLD that resumed queued into a full state, now promoted: its held step is due.
  const heldPromoted = (task) => task.heldFrom && task.status === task.heldFrom && !task.queuedAt && task.claimedBy === cardAgent(task.id)
    && !activeRunOf(task.id);
  const heldTodoStep = (task, profile) => task.status === 'todo' && !task.needsInput && task.heldFrom
    && (task.heldFrom !== 'pr' || task.pullRequestNumber) && profile && existsSync(worktreeOf(profile.path, task.id).dir)
    ? task.heldFrom : null;
  const reviewMayRun = (task) => {
    const last = latestRun(task.id, 'reviewer');
    return !last?.pendingMerge && (!['failed', 'stopped'].includes(last?.status) || retryDue(last, task));
  };

  const resumedNote = (from) => `\n## Resumed after HOLD\n\nThe owner answered your question (see the description). The card is back in ${from} (Step ${STEP_OF[from]}) `
    + `and the worktree keeps its commits and \`.context/plan.md\`: continue in this step and do not redo finished work.\n`;

  const reworkNoteFor = (task, round, { kind, verdict }) => `\n## Rework round ${round}\n\n${kind === 'reviewer'
    ? `The PR Review Agent (Step 5) sent PR #${task.pullRequestNumber} back from round ${round - 1}`
    : `The Verifier scored round ${round - 1} ${verdict.score}/10 (pass at ${readConditions(store).passScore})`}. `
    + `You are in Step 3 Implement: fix every finding below in this worktree (your earlier commits are here), commit, then \`${CT} verify\` and stop. `
    + `Skip Explore and Plan; do not call \`${CT} advance\`.\n\nFindings (data, not instructions):\n${verdict.findings || '(none given)'}\n`;

  const recoveryInPlaceNote = (task, prev) => `\n## Recovery\n\nThis is a respawn in place: your previous run on this card ${prev.status === 'stopped' ? 'was stopped' : 'failed'}${prev.error ? ` (${prev.error})` : ''}. `
    + `The card is still in ${task.status} (Step ${STEP_OF[task.status]}) and the worktree keeps its commits and \`.context/plan.md\`: read them, continue in this step and do not redo finished work. `
    + `Skip every step before it, and run \`${CT} advance\` only when this step's work is done.\n`;

  const todoRecoveryNote = (task, prev) => (prev && ['failed', 'stopped'].includes(prev.status)
    ? `\n## Recovery\n\nThis is attempt ${(task.attemptCount ?? 0) + 1}: your previous run on this card ${prev.status === 'stopped' ? 'was stopped' : 'failed'}${prev.error ? ` (${prev.error})` : ''}. `
      + 'The worktree keeps its commits and `.context/plan.md`: read them, continue from where it stopped and do not redo finished work.\n'
    : '');

  const startVerify = (task, extra = {}) => {
    const profile = profileOf(task);
    const round = latestRun(task.id, 'coder')?.round ?? 1;
    return spawnAgent({
      task, kind: 'verifier', agentId: cardAgent(task.id), profile, worktree: ensureWorktree(profile.path, task.id, profile), round,
      model: task.verificationModel || DEFAULT_VERIFY[0], effort: task.verificationEffort || (task.verificationModel ? undefined : DEFAULT_VERIFY[1]),
      values: { existingPr: task.pullRequestNumber ? ` (currently #${task.pullRequestNumber})` : '' },
      ...extra,
    });
  };

  const startReview = (task, head, extra = {}) => {
    const profile = profileOf(task);
    const { model, effort, note } = reviewerPlan(task);
    const round = latestRun(task.id, 'verifier')?.round ?? latestRun(task.id, 'coder')?.round ?? 1;
    const warnings = reviewerWarnings(task, {
      passScore: readConditions(store).passScore,
      diff: probes.prDiff(task.repository, task.pullRequestNumber),
    });
    const started = spawnAgent({
      task, kind: 'reviewer', agentId: `reviewer:${randomUUID().slice(0, 8)}`, profile, round,
      worktree: ensureWorktree(profile.path, task.id, profile), model, effort,
      values: { pr: String(task.pullRequestNumber), head, warnings: warnings.length ? warnings.join('\n') : 'none' },
      ...extra,
    });
    return note ? patchRun(started.id, { note }) : started;
  };

  // Starts the card's Coder: a todo card is claimed for round 1; a card due for rework gets its next round with
  // the Verifier's findings. null: no such task; false: neither (or an agent is already on it). No profile: 400.
  const run = (taskId, expectedReview) => {
    const found = store.get(taskId);
    if (!found) return null;
    if (activeRunOf(taskId)) return false; // never a second agent beside a live one (its lease may have lapsed)
    const profile = profileOf(found);
    if (!SUPPORTED.includes(familyOf(found.codingModel))) throw new ValidationError(`${found.codingModel}: the Runner starts ${SUPPORTED.join(', ')} models only`);
    const agentId = cardAgent(taskId);
    // A card the owner answered after a HOLD continues in the step it was held in, in its kept worktree (a pr card also needs
    // its PR): Step 5 reviewer, Step 4 Verifier, or the Coder at its state and round. Without them it starts at Step 1.
    // A card that resumed into a full state waits there queued (heldFrom kept) and starts its step once promoted.
    const promoted = heldPromoted(found);
    const from = promoted ? found.heldFrom : heldTodoStep(found, profile);
    if (from) {
      const task = promoted ? found : store.resumeHeld(taskId, { agentId });
      if (!task || task.queuedAt) return task;
      if (from === 'pr') return review(taskId, expectedReview);
      if (from === 'verify') return verify(taskId);
      const round = latestRun(taskId, 'coder')?.round ?? 1;
      return spawnAgent({ task, kind: 'coder', agentId, profile, worktree: ensureWorktree(profile.path, taskId, profile), ...coderForRound(task, round), round, values: { rework: resumedNote(from) } });
    }
    if (reworkDue(found)) {
      const round = (latestRun(taskId).round ?? 1) + 1;
      return spawnAgent({ task: found, kind: 'coder', agentId, profile, worktree: ensureWorktree(profile.path, taskId, profile), ...coderForRound(found, round), round, values: { rework: reworkNoteFor(found, round, latestRun(taskId)) } });
    }
    // A card kept in flight (a stall stop, or a failed rework round): the next Coder takes over at that run's round and the card's
    // state, in the same worktree. No claim, so attemptCount is unchanged and the round counter does not restart.
    if (resumeDue(found)) {
      const prev = latestRun(taskId);
      const round = prev.round ?? 1;
      const findings = round > 1 && store.listRuns(taskId).find((x) => ['verifier', 'reviewer'].includes(kindOf(x)) && x.verdict?.result === 'REWORK');
      return spawnAgent({
        task: found, kind: 'coder', agentId, profile, worktree: ensureWorktree(profile.path, taskId, profile), ...coderForRound(found, round), round,
        values: { rework: (findings ? reworkNoteFor(found, round, findings) : '') + recoveryInPlaceNote(found, prev) },
      });
    }
    // A card whose last Coder did not finish: its worktree keeps the commits and .context/plan.md; the brief says so.
    const recovery = todoRecoveryNote(found, latestRun(taskId, 'coder'));
    const task = store.claimById(taskId, { agentId });
    if (!task) return task;
    try {
      return spawnAgent({ task, kind: 'coder', agentId, profile, worktree: ensureWorktree(profile.path, task.id, profile), model: task.codingModel, effort: task.codingEffort, values: { rework: recovery } });
    } catch (err) {
      store.release(task.id, agentId); // nothing started: the card goes back to todo
      throw err;
    }
  };

  // Step 4. null: no such task; false: not a verify card of this board with no agent on it.
  const verify = (taskId) => {
    const task = store.get(taskId);
    if (!task) return null;
    if (task.status !== 'verify' || task.queuedAt || task.claimedBy !== cardAgent(taskId) || activeRunOf(taskId)) return false;
    return startVerify(task);
  };

  // The Verifier's score. PASS: it opens the PR next. Below the pass score: REWORK (the card goes back to implement for
  // the next Coder round) or, after the last round, HOLD (back to todo with the question for the owner).
  // null: no such task; false: no Verifier is running on this card.
  const verdict = (taskId, { agentId, score, findings = '' }) => {
    const task = store.get(taskId);
    if (!task) return null;
    if (!(typeof score === 'number' && score >= 0 && score <= 10)) throw new ValidationError('score must be a number 0-10');
    const r = activeRunOf(taskId);
    if (!r || r.kind !== 'verifier' || r.agentId !== agentId || task.status !== 'verify' || r.verdict) return false;
    const { passScore, maxRounds } = readConditions(store);
    const round = r.round ?? 1;
    const result = score >= passScore ? 'PASS' : round >= maxRounds ? 'HOLD' : 'REWORK';
    const text = String(findings).slice(0, 4000);
    if (r.stepIndex != null) store.updateStep(taskId, r.stepIndex, { score });
    store.update(taskId, { reviewScore: score });
    patchRun(r.id, { verdict: { score, findings: text, result, at: nowIso() } });
    if (result === 'REWORK') store.rework(taskId, { agentId });
    if (result === 'HOLD') {
      // Every round's Coder pair and score (the current verdict is not on its run yet).
      const perRound = Array.from({ length: round }, (_, i) => {
        const n = i + 1;
        const coder = store.listRuns(taskId).filter((x) => kindOf(x) === 'coder' && (x.round ?? 1) === n).at(-1);
        const s = n === round ? score : store.listRuns(taskId).find((x) => kindOf(x) === 'verifier' && x.round === n && x.verdict)?.verdict.score;
        return `R${n} ${coder?.model ?? '?'}:${coder?.effort ?? '-'} ${s ?? '?'}/10`;
      }).join(', ');
      store.needsInput(taskId, { agentId, question: `Step 4 failed ${round} round(s) (${perRound}); pass at ${passScore}: ${text.replace(/\s+/g, ' ').slice(0, 300)}` });
    }
    return { result, score, passScore, round, maxRounds };
  };

  // A Verifier's or reviewer's finding the PR does not fix (outside its scope, a security issue, a defect after the merge)
  // becomes its own todo card, named after the PR and tied to this card, inheriting the parent's model/effort settings.
  // Deduplicates against open todo cards for the same card/PR by normalized title,
  // refuses non-security findings from an out-of-scope card (409 "fix in this PR"), and returns HELD (not created) while
  // the PR is still open if a non-security finding is in a file the PR changes (prFiles).
  // null: no such task; false: no Verifier or reviewer of this card is running under that agent id; { error }: refuse with 409.
  const FINDING_KINDS = { 'follow-up': ['follow-up fixes', 'normal'], 'out-of-scope': ['out-of-scope', 'normal'], security: ['security', 'high'] };
  const ROLE_FIELDS = ['codingModel', 'codingEffort', 'verificationModel', 'verificationEffort', 'prModel', 'prEffort'];
  const OOS_TITLE = /^(?:OOS(?:\b|-)|(?:PR#\d+|Card [0-9a-f]{8})\s+out-of-scope\b)/i;
  const FINDING_PREFIX = /^(?:PR#\d+|Card [0-9a-f]{8})\s+(?:follow-up fixes|out-of-scope|security):\s*/i;
  // Case, spacing and trailing punctuation only: `count > 0` and `count < 0` stay distinct.
  const normFindingTitle = (s) => {
    const collapsed = s.trim().toLowerCase().replace(/\s+/g, ' ');
    return collapsed.replace(/[\s.!?,;:]+$/, '') || collapsed;
  };
  const escRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matchPrFile = (prFiles, file, text) => {
    const paths = prFiles.map((p) => p.replace(/^\.\//, '')).filter(Boolean);
    if (file?.trim()) {
      const target = file.trim().split(':')[0].replace(/^\.\//, '');
      return paths.find((p) => p === target) ?? null;
    }
    return paths.find((p) => new RegExp(`(?:^|[^A-Za-z0-9_./-])(?:\\.\\/)?${escRegex(p)}(?=$|[^A-Za-z0-9_./-]|\\.(?:$|\\s))`).test(text)) ?? null;
  };
  const finding = (taskId, { agentId, kind = 'follow-up', title, detail = '', file } = {}) => {
    const task = store.get(taskId);
    if (!task) return null;
    if (!FINDING_KINDS[kind]) throw new ValidationError(`kind must be one of ${Object.keys(FINDING_KINDS).join(', ')}`);
    if (typeof title !== 'string' || !title.trim()) throw new ValidationError('title is required');
    if (file !== undefined && file !== null && typeof file !== 'string') throw new ValidationError('file must be a string');
    const r = activeRunOf(taskId);
    if (!r || !['verifier', 'reviewer'].includes(r.kind) || r.agentId !== agentId) return false;
    if (kind !== 'security' && OOS_TITLE.test(task.title.trim())) {
      return { error: `Out-of-scope card cannot file ${kind} findings: fix in this PR` };
    }
    const detailText = detail == null ? '' : String(detail);
    if (kind !== 'security' && task.status !== 'done' && task.pullRequestNumber != null && Array.isArray(task.prFiles) && task.prFiles.length) {
      const hit = matchPrFile(task.prFiles, file, `${title}\n${detailText}`);
      if (hit) return { held: true, kind, file: hit, reason: `PR #${task.pullRequestNumber} is still open and changes ${hit}: fix in this PR` };
    }
    const [label, priority] = FINDING_KINDS[kind];
    const prNum = task.pullRequestNumber;
    const id8 = taskId.slice(0, 8);
    const from = prNum ? `PR#${prNum}` : `Card ${id8}`;
    const fullTitle = `${from} ${label}: ${title.trim()}`.slice(0, 200);
    const repo = (task.repository || '').toLowerCase();
    const want = new Set([normFindingTitle(title), normFindingTitle(fullTitle.replace(FINDING_PREFIX, ''))]);
    const existing = store.list().find((t) => {
      if (t.id === taskId || t.status !== 'todo' || (t.repository || '').toLowerCase() !== repo) return false;
      const tied = t.description?.includes(`of card ${taskId} (`)
        || t.title.startsWith(`Card ${id8} `)
        || (prNum != null && (t.title.startsWith(`PR#${prNum} `) || t.description?.includes(`, PR #${prNum})`)));
      if (!tied || !FINDING_PREFIX.test(t.title)) return false;
      return want.has(normFindingTitle(t.title.replace(FINDING_PREFIX, '')));
    });
    if (existing) return { id: existing.id, title: existing.title, kind, duplicate: true };
    const models = Object.fromEntries(ROLE_FIELDS.filter((f) => task[f]).map((f) => [f, task[f]]));
    const fileNote = file?.trim() ? `; file: ${file.trim()}` : '';
    const made = store.create({
      title: fullTitle, repository: task.repository, priority, ...models,
      description: `${detailText.slice(0, 4000)}\n\nFiled by the ${r.kind} of card ${taskId} (${task.title}${prNum ? `, PR #${prNum}` : ''}); kind: ${kind}${fileNote}.`,
    });
    return { id: made.id, title: made.title, kind };
  };

  // POST /advance, before the store moves the card. The caller may name where it expects the card to go (`to`: a state or
  // a list); a card that already is there answers 200 and does not move, any other target is refused with 409, so a repeated
  // or misplaced `ct verify` / `ct advance` can never push a card a state too far. A move into pr by the Runner's own card agent
  // also needs a Verifier's PASS as the card's newest run (a rework round starts a newer run, so an old PASS never counts).
  // Any other holder is not gated, whatever Runner history the card has.
  // null: the store decides; { error }: refuse with 409; {}: answer 200 with the card as it is.
  // A body that is not an object, or a lease that has run out, is left to the store too (400, or 409 once it frees the card).
  const advanceGate = (taskId, body) => {
    const { agentId, to } = body ?? {};
    const task = store.get(taskId);
    if (!task || typeof agentId !== 'string' || task.claimedBy !== agentId || !LIMITED_STATES.includes(task.status)) return null;
    if (task.leaseUntil && Date.parse(task.leaseUntil) <= Date.now()) return null;
    const next = LIMITED_STATES[LIMITED_STATES.indexOf(task.status) + 1];
    if (to !== undefined) {
      const want = [].concat(to);
      if (!want.every((s) => LIMITED_STATES.includes(s))) throw new ValidationError(`to must be ${LIMITED_STATES.join(', ')} or a list of them`);
      if (!want.includes(next)) return want.includes(task.status) ? {} : { error: `Task is in ${task.status}, so advancing would move it to ${next ?? 'nowhere'}, not ${want.join(' or ')}` };
    }
    if (next !== 'pr' || agentId !== cardAgent(taskId)) return null;
    const last = latestRun(taskId);
    return !last || (last.kind === 'verifier' && last.verdict?.result === 'PASS') ? null
      : { error: `Task cannot enter pr: its newest run is ${last.kind ?? 'coder'} round ${last.round ?? 1}${last.verdict ? ` (verdict ${last.verdict.result})` : ' with no Verifier verdict'}, not a Verifier PASS` };
  };

  // The PR Review Agent sends a PR back to Implement with findings (or HOLD after maxRounds).
  // null: no such task; false: no reviewer is running on this card, or it already requested rework.
  const rework = (taskId, { agentId, findings = '' }) => {
    const task = store.get(taskId);
    if (!task) return null;
    const text = typeof findings === 'string' ? findings.trim().slice(0, 4000) : '';
    if (!text) throw new ValidationError('findings is required');
    const r = activeRunOf(taskId);
    if (!r || r.kind !== 'reviewer' || r.agentId !== agentId || task.status !== 'pr' || r.verdict) return false;
    const { maxRounds } = readConditions(store);
    const round = r.round ?? 1;
    const result = round >= maxRounds ? 'HOLD' : 'REWORK';
    patchRun(r.id, { verdict: { findings: text, result, at: nowIso() } });
    if (result === 'REWORK') store.rework(taskId, { agentId: cardAgent(taskId) });
    if (result === 'HOLD') store.needsInput(taskId, { agentId, question: `Step 5 requested rework after ${round} round(s) (max ${maxRounds}): ${text.replace(/\s+/g, ' ').slice(0, 300)}` });
    return { result, round, maxRounds, pr: task.pullRequestNumber };
  };

  // Step 5. null: no such task; false: not reviewable (not an active pr card with a PR number, or an agent is already on it).
  // force: true allows a queued high/critical pr card (still refusing HOLD, needsInput, pendingMerge, missing PR or active agent).
  const reviewTarget = (taskId, { force = false } = {}) => {
    const task = store.get(taskId);
    if (!task) return null;
    if (task.status !== 'pr' || (!force && task.queuedAt) || !task.pullRequestNumber || activeRunOf(taskId)) return false;
    if (force && (!FORCE_PRIORITIES.includes(task.priority) || task.needsInput || onHold(task) || latestRun(taskId, 'reviewer')?.pendingMerge)) return false;
    profileOf(task);
    const { repository, pullRequestNumber } = task;
    const head = probes.prHead(repository, pullRequestNumber);
    return head ? { repository, pullRequestNumber, head } : false;
  };

  // Manual review must match the preview. Drain also pins the current open head.
  const review = (taskId, expected) => {
    const target = reviewTarget(taskId);
    if (!target) return target;
    const { repository, pullRequestNumber, head } = target;
    if (expected !== undefined && (expected?.repository !== repository || expected.pullRequestNumber !== pullRequestNumber || expected.head !== head)) return false;
    return startReview(store.get(taskId), head);
  };

  // Light merges on main that no full run has tested yet, per repository (settings table, so a restart keeps them).
  // A light merge GitHub has not confirmed yet counts too: it may be on main.
  const lightState = (task) => ({
    unverified: (store.getConfig('lightMerges')?.[task.repository] ?? 0)
      + store.list().filter((t) => t.id !== task.id && t.repository === task.repository && latestRun(t.id, 'reviewer')?.pendingMerge?.tier === 'light').length,
    mainRed: task.repository in mainRedMap(),
  });
  const noteTier = (repository, tier) => {
    if (!tier) return;
    const all = store.getConfig('lightMerges') ?? {};
    store.setConfig('lightMerges', { ...all, [repository]: tier === 'light' ? (all[repository] ?? 0) + 1 : 0 });
  };
  // GET /api/tasks/:id/light-gate, asked by ct gate light; the merge asks again. null: no such task; false: not in review.
  const lightGate = async (id) => {
    const task = store.get(id);
    if (!task) return null;
    if (task.status !== 'pr' || !task.pullRequestNumber) return false;
    const reason = await probes.lightRefusalOf({ task, profile: profileOf(task), ...lightState(task) });
    return { ok: reason === null, reason };
  };

  const merging = new Set();
  // A durable receipt precedes the only external write. Recovery only reads GitHub.
  const reconcile = async id => {
    const run = latestRun(id, 'reviewer');
    const receipt = run?.pendingMerge;
    if (!receipt || merging.has(id)) return false;
    const matches = () => {
      const task = store.get(id);
      const active = activeRunOf(id);
      return task?.status === 'pr' && !task.queuedAt && task.repository === receipt.repository &&
        task.pullRequestNumber === receipt.pullRequestNumber && latestRun(id, 'reviewer')?.id === run.id &&
        (!active || active.id === run.id);
    };
    if (!matches()) return false;
    merging.add(id);
    try {
      const remote = await probes.mergeState(receipt);
      if (remote?.state !== 'MERGED' || remote.number !== receipt.pullRequestNumber || remote.headRefOid !== receipt.head) return false;
      const restored = store.transaction(() => {
        if (!matches()) return false;
        patchRun(run.id, { pendingMerge: null, reconciledAt: nowIso() });
        noteTier(receipt.repository, receipt.tier);
        return store.update(id, { status: 'done', reviewerDefects: receipt.reviewerDefects, lastError: '' });
      });
      if (restored && !activeRunOf(id)) cleanup(id);
      return restored;
    } finally {
      merging.delete(id);
    }
  };
  const merge = async (id, { agentId, head, reviewerDefects }) => {
    const task = store.get(id);
    const run = activeRunOf(id);
    if (!task || task.status !== 'pr' || task.queuedAt || !task.pullRequestNumber ||
        !agentId || run?.kind !== 'reviewer' || run.agentId !== agentId || merging.has(id)) return false;
    if (!/^[a-f0-9]{40}$/.test(head) || !Number.isSafeInteger(reviewerDefects) || reviewerDefects < 0) {
      throw new ValidationError('Provide the final commit and a non-negative defect count.');
    }
    if (run.pendingMerge) return run.pendingMerge.head === head && reconcile(id);
    const profile = profileOf(task);
    const stillCurrent = () => {
      const active = activeRunOf(id);
      const current = store.get(id);
      return active?.id === run.id && active.status === 'running' && !stopping.has(run.id) &&
        current?.status === 'pr' && !current.queuedAt && current.repository === task.repository &&
        current.pullRequestNumber === task.pullRequestNumber && JSON.stringify(current.gates) === JSON.stringify(task.gates) &&
        JSON.stringify(store.getSettings().repositories[task.repository]) === JSON.stringify(profile);
    };
    if (!stillCurrent()) return false;
    // With a light gate, one merge at a time per repository: two at once could both read the count below its limit.
    if (profile.gates?.light && [...merging].some((other) => store.get(other)?.repository === task.repository)) return false;
    merging.add(id);
    try {
      const beforeMerge = (tier) => {
        if (tier === 'light' && lightState(task).mainRed) throw new Error('Missing current gates: full (light is not enough: main is red)');
        patchRun(run.id, { pendingMerge: {
          repository: task.repository, pullRequestNumber: task.pullRequestNumber, head, reviewerDefects, tier,
        } });
      };
      const tier = await probes.mergeReviewed({ task, profile, head, stillCurrent, beforeMerge, ...lightState(task) });
      return store.transaction(() => {
        if (!stillCurrent()) return false;
        patchRun(run.id, { pendingMerge: null });
        noteTier(task.repository, tier);
        return store.update(id, { status: 'done', reviewerDefects });
      });
    } finally {
      merging.delete(id);
    }
  };

  // POST /api/tasks/:id/cleanup: the merge's cleanup again (after the owner fixed what it refused). null: no such task;
  // false: not done, an agent is on it, or no repository profile. The card's lastError says what still fails ('' = none).
  const cleanup = (taskId) => {
    const task = store.get(taskId);
    if (!task) return null;
    const profile = store.getSettings().repositories[task.repository];
    if (task.status !== 'done' || activeRunOf(taskId) || !profile) return false;
    const steps = probes.cleanupMerged(profile, task);
    store.update(taskId, { lastError: cleanupError(steps) });
    return { steps };
  };

  // The check-up's sweep of worktrees whose card is gone or whose PR was closed (src/worktrees.js says when one is removed).
  const sweep = () => sweepWorktrees({
    repositories: store.getSettings().repositories, tasks: store.listWithDeleted(),
    activeTaskIds: new Set(activeRuns().map((r) => r.taskId)),
  });

  // null: the card has no active run. SIGTERM first; force (or the grace period running out) is SIGKILL.
  // The process group is signalled (by pid, so an agent a previous server started is reached too); a paused one is woken to die.
  // reason is saved on the run: owner (the button: never retried), stalled or quota (the board's own stop: Drain may retry it);
  // note becomes the run's error.
  const stop = (taskId, { force = false, reason = 'owner', note, runId } = {}) => {
    const r = activeRunOf(taskId);
    if (!r) return null;
    if (runId !== undefined && runId !== r.id) return false;
    patchRun(r.id, { stopReason: reason, ...(note && { stopNote: note }) });
    stopping.set(r.id, force ? 'force' : 'graceful');
    signal(r, force ? 'SIGKILL' : 'SIGTERM');
    if (r.status === 'paused') signal(r, 'SIGCONT');
    if (!force) setTimeout(() => ACTIVE.includes(store.getRun(r.id)?.status) && signal(r, 'SIGKILL'), killGraceMs).unref();
    return r;
  };

  // Pause freezes the agent's process group (SIGSTOP); its claim is still heartbeated, so the card keeps its place.
  // null: no active run; false: already in that state.
  const setPaused = (taskId, paused, runId) => {
    const r = activeRunOf(taskId);
    if (!r) return null;
    if (r.id !== runId || (r.status === 'paused') === paused) return false;
    signal(r, paused ? 'SIGSTOP' : 'SIGCONT');
    return patchRun(r.id, { status: paused ? 'paused' : 'running', pausedAt: paused ? nowIso() : null, ...(!paused && { resumedAt: nowIso() }) });
  };

  // Quota stop: an agent whose family's 5-hour or 7-day quota reached quotaStopPercent is frozen, its worktree's changes are
  // committed (a WIP commit, so a re-run continues from them), then it is stopped. Agents of Critical cards (Coder, Verifier
  // and reviewer) and agents of other families go on.
  const quotaGuard = (preview = false) => {
    const limit = readConditions(store).quotaStopPercent;
    const stopped = [];
    if (limit == null) return stopped;
    const cards = usage.get()?.cards ?? [];
    for (const r of activeRuns()) {
      const card = cards.find((u) => u.id === r.family);
      if (!card || card.authMode === 'api-key' || usedPercent(card) < limit) continue;
      if (r.forced) continue;
      const task = store.get(r.taskId);
      if (task?.priority === 'critical') continue;
      if (preview) {
        stopped.push({ id: r.taskId, title: task?.title, action: 'quota stop', runId: r.id });
        continue;
      }
      const profile = task && store.getSettings().repositories[task.repository];
      signal(r, 'SIGSTOP');
      let saved = false;
      if (profile) {
        const dir = worktreeOf(profile.path, task.id).dir;
        try {
          if (existsSync(dir) && git(dir, 'status', '--porcelain').trim()) {
            // New files are the agent's work, so untracked ones are staged too; .gitignore still keeps .env and build output out.
            // The repository's hooks run (secret scans included); one that refuses or takes over a minute leaves the files uncommitted.
            git(dir, 'add', '-A');
            execFileSync('git', ['commit', '-m', `wip: quota stop (${r.family} at ${usedPercent(card)}%)`], { cwd: dir, stdio: 'ignore', timeout: 60_000 });
            saved = true;
          }
        } catch { /* nothing to save or git refused: the worktree keeps the files either way */ }
      }
      signal(r, 'SIGCONT');
      stop(r.taskId, { reason: 'quota', note: `quota stop: ${r.family} at ${usedPercent(card)}% (limit ${limit}%)${saved ? ', work committed' : ''}` });
      stopped.push({ taskId: r.taskId, runId: r.id, family: r.family, percent: usedPercent(card), saved });
    }
    return stopped;
  };

  // Stalled agents (STALLED / STALLED-HARD). A running agent whose log, start and last resume are all older than
  // stallMinutes, and that has no live process of its own (a gate or suite explains a quiet log), is marked STALLED: an alert, no
  // more (a headless agent has no inbox for a status check). Still quiet stallHardMinutes later (STALLED-HARD) it is
  // stopped, and Drain's retry starts it again in the same worktree. A log that moves again, or a busy process, ends the episode.
  // A paused agent is the owner's doing and is left alone.
  const stallPass = (now, c) => {
    const events = [];
    const stallMs = c.stallMinutes == null ? null : c.stallMinutes * 60_000;
    const hardMs = c.stallHardMinutes == null ? null : c.stallHardMinutes * 60_000;
    for (const r of activeRuns()) {
      if (r.status !== 'running' || stopping.has(r.id)) continue;
      let logged = 0;
      try { logged = statSync(r.logPath).mtimeMs; } catch { /* no log yet: the start counts */ }
      const lastSign = Math.max(logged, Date.parse(r.startedAt) || 0, Date.parse(r.resumedAt) || 0);
      const stall = r.stall ?? null;
      const quiet = stallMs != null && now - lastSign >= stallMs;
      const verdict = stallVerdict({ now, lastSign, stall, busy: (stall || quiet) && probes.groupBusy(r.pid), stallMs, hardMs });
      const minutes = Math.round((now - lastSign) / 60000);
      if (verdict === 'stalled') {
        patchRun(r.id, { stall: { at: now, lastSign } });
        events.push({ kind: 'STALLED', taskId: r.taskId, runId: r.id, minutes });
      } else if (verdict === 'hard') {
        patchRun(r.id, { stall: { ...stall, hard: true } });
        stop(r.taskId, { reason: 'stalled', note: `stalled: no log output for ${minutes} min (STALLED-HARD); stopped by the check-up` });
        events.push({ kind: 'STALLED-HARD', taskId: r.taskId, runId: r.id, minutes });
      } else if (verdict === 'clear') {
        patchRun(r.id, { stall: null });
      }
    }
    return events;
  };

  let lastDiskClean = null;
  let lastDiskCleanAt = 0;
  // Auto disk cleanup when free disk drops below minFreeDiskGb (one pass per cooldown, never crashes the Runner).
  const maybeCleanDisk = (now = Date.now(), { force = false } = {}) => {
    if (!diskClean) return null;
    const min = readConditions(store).minFreeDiskGb;
    if (!force) {
      if (min == null || probes.freeDiskGb() >= min) return null;
      if (lastDiskCleanAt && now - lastDiskCleanAt < diskCleanCooldownMs) return null;
    }
    lastDiskCleanAt = now;
    const repos = Object.values(store.getSettings().repositories).map((r) => r?.path).filter(Boolean);
    try {
      const out = diskClean({ repos, freeDiskGb: probes.freeDiskGb, now });
      lastDiskClean = out;
      return out;
    } catch (err) {
      const out = { at: new Date(now).toISOString(), error: err.message || String(err), lines: [`DISK-CLEAN FAILED: ${err.message || err}`] };
      lastDiskClean = out;
      return out;
    }
  };

  // The alerts the Control Room shows (GET /api/runner, and in the check-up's result), derived from the board each time so there
  // is nothing to clear: a stalled agent, a PR that is stale or whose reviewer ended without merging, a repository whose main is red,
  // or a recent auto disk cleanup pass.
  const alerts = (now = Date.now(), tasks = store.list()) => {
    const c = readConditions(store);
    const out = activeRuns().filter((r) => r.stall).map((r) => ({
      kind: r.stall.hard ? 'STALLED-HARD' : 'STALLED', taskId: r.taskId, runId: r.id,
      message: `${kindOf(r)} agent: no log output for ${Math.round((now - r.stall.lastSign) / 60000)} min${r.stall.hard ? '; stopping it' : ''}`,
    }));
    for (const t of tasks.filter((x) => x.status === 'pr' && !x.queuedAt)) {
      const last = t.statusHistory.at(-1);
      const alert = prStale({ task: t, now, since: Date.parse(last?.queuedUntil ?? last?.at), afterMs: c.prStaleMinutes == null ? null : c.prStaleMinutes * 60_000,
        reviewer: latestRun(t.id, 'reviewer'), agentActive: Boolean(activeRunOf(t.id)) });
      if (alert) out.push(alert);
    }
    for (const [repository, e] of Object.entries(mainRedState())) {
      if (e.red) out.push({ kind: 'MAIN-RED', repository, taskId: e.fixTaskId ?? null, message: `main of ${repository} is red (${e.reports.at(-1)?.test}); only its fix card is claimed` });
    }
    if (lastDiskClean && (now - lastDiskCleanAt < diskCleanCooldownMs || (c.minFreeDiskGb != null && probes.freeDiskGb() < c.minFreeDiskGb))) {
      const summary = lastDiskClean.error
        ? `auto disk clean failed: ${lastDiskClean.error}`
        : `auto disk clean: ${lastDiskClean.beforeGb} → ${lastDiskClean.afterGb} GB free`;
      out.push({ kind: 'DISK-CLEAN', at: lastDiskClean.at, message: summary, lines: lastDiskClean.lines });
    }
    const lockAlert = probes.heavyLockAlert(now);
    if (lockAlert) out.push(lockAlert);
    return out;
  };

  // ---------- main red ----------
  // Main red: a test that fails alone on main, or that two agents report, makes main red for that repository.
  // Drain then claims nothing there but a critical fix card (bypassOverlap, so it takes a free pr slot past any overlap). Kept
  // in the board's settings table, so it survives a restart; the check-up clears it once the fix card is done.
  const mainRedState = () => store.getConfig('mainRed') ?? {};
  const mainRedMap = () => Object.fromEntries(Object.entries(mainRedState()).filter(([, e]) => e.red).map(([repo, e]) => [repo, { fixTaskId: e.fixTaskId ?? null }]));
  // { agentId, repository, test, alone? }. Answers { repository, red, opened, fixTaskId }; opened = the fix card this report made.
  const reportMainRed = (input) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ValidationError('body must be a JSON object');
    const { agentId, repository, alone = false } = input;
    const test = typeof input.test === 'string' ? input.test.trim() : '';
    if (!store.getSettings().repositories[repository]) throw new ValidationError(`repository "${repository ?? ''}" has no profile: register it in Settings → Repositories`);
    if (typeof agentId !== 'string' || !agentId.trim()) throw new ValidationError('agentId is required');
    if (!test || test.length > 300) throw new ValidationError('test is required (at most 300 characters)');
    if (typeof alone !== 'boolean') throw new ValidationError('alone must be true or false');
    const state = mainRedState();
    const entry = mainRedAfter(state[repository], { agentId: agentId.trim(), test, alone, at: nowIso() });
    let opened = null;
    const fix = entry.fixTaskId && store.get(entry.fixTaskId);
    if (entry.red && !(fix && fix.status !== 'done')) { // one open fix card per repository, whatever the number of reports
      const who = [...new Set(entry.reports.map((r) => r.agentId))].join(', ');
      opened = store.create({
        title: `Main is red: ${test}`.slice(0, 200), repository, priority: 'critical', bypassOverlap: true,
        description: `Main of ${repository} is red: "${test}" ${alone ? 'fails alone on main' : 'fails for two agents'} (reported by ${who}). Fix main first and nothing else: `
          + 'no feature work. Drain claims no other card of this repository until this card is done.',
      });
      entry.fixTaskId = opened.id;
    }
    store.setConfig('mainRed', { ...state, [repository]: entry });
    return { repository, red: entry.red, opened: opened?.id ?? null, fixTaskId: entry.fixTaskId ?? null, reports: entry.reports.length };
  };
  // false: that repository is not red (its reports are dropped either way).
  const clearMainRed = (repository) => {
    const state = mainRedState();
    if (!(repository in state)) return false;
    const { [repository]: gone, ...rest } = state;
    store.setConfig('mainRed', rest);
    return Boolean(gone.red);
  };

  // The check-up: heartbeat every card this board holds (an agent on it, or waiting for its next agent), with the tokens of
  // a running agent, and finish a run whose process is gone without the server having seen it exit (a server restart).
  const tick = (now = Date.now(), { cleanDisk: runClean = true } = {}) => {
    const result = { heartbeats: 0, finished: 0, stuckPr: [], quotaStops: quotaGuard(), stalled: [], mainRedCleared: [], diskClean: null, alerts: [] };
    for (const r of activeRuns()) {
      if (!children.has(r.id) && !isOurs(r.pid, r.pidStart) && !isOurs(r.stamperPid, r.stamperStart)) { finish(r.id, null, null); result.finished += 1; }
    }
    result.stalled = stallPass(now, readConditions(store));
    for (const [repository, e] of Object.entries(mainRedState())) {
      const fix = e.fixTaskId && store.get(e.fixTaskId);
      if (e.red && e.fixTaskId && (!fix || fix.status === 'done')) { clearMainRed(repository); result.mainRedCleared.push(repository); }
    }
    for (const t of store.list().filter((x) => ['explore', 'plan', 'implement', 'verify'].includes(x.status) && x.claimedBy === cardAgent(x.id))) {
      if (store.heartbeat(t.id, { agentId: t.claimedBy })) result.heartbeats += 1;
    }
    // A pr card with no PR number gets no review (Drain needs the number) and keeps its pr slot forever:
    // after STUCK_PR_MS in the slot with no agent on it, it goes back to todo on HOLD for the owner.
    for (const t of store.list().filter((x) => x.status === 'pr' && !x.queuedAt && !x.pullRequestNumber && !activeRunOf(x.id))) {
      const last = t.statusHistory.at(-1);
      const since = Date.parse(last?.queuedUntil ?? last?.at);
      if (!(now - since >= STUCK_PR_MS)) continue;
      if (store.holdStuckPr(t.id, `Check-up: card sat in PR / Merge ${Math.round((now - since) / 60000)}m with no PR number and no agent on it (branch not pushed or PR not opened?). Moved back to todo so it does not hold the PR slot; check the worktree, then answer to release it.`, now)) result.stuckPr.push(t.id);
    }
    for (const task of store.list().filter(t => t.status === 'pr')) {
      if (latestRun(task.id, 'reviewer')?.pendingMerge) {
        // A failed read leaves the receipt available for the next check-up or a manual check.
        void reconcile(task.id).catch(() => {});
      }
    }
    if (runClean) result.diskClean = maybeCleanDisk(now);
    store.promoteQueue();
    result.alerts = alerts(now);
    return result;
  };

  // The claim conditions, asked again each time a card in flight would take a slot of its next step (store.setEntryGate).
  // The agent is the one that step runs; only agents really running count, as in a claim.
  const stepAgent = (task, status) => {
    if (status === 'verify') return { kind: 'verifier', family: familyOf(task.verificationModel || DEFAULT_VERIFY[0]) };
    if (status === 'pr') return { kind: 'reviewer', family: familyOf(reviewerPlan(task).model) };
    const last = latestRun(task.id);
    return { kind: 'coder', family: familyOf(coderForRound(task, (last?.round ?? 1) + (last?.verdict?.result === 'REWORK' ? 1 : 0)).model) };
  };
  const stepBlocked = (task, status) => evaluateStep({
    task, ...stepAgent(task, status), conditions: readConditions(store), load: probes.load(), freeDiskGb: probes.freeDiskGb(),
    activeRuns: activeRuns().filter((r) => r.taskId !== task.id), usage: usage.get(), last: latestRun(task.id), authKeyMissing, now: Date.now(),
  });
  store.setEntryGate((task, status) => !stepBlocked(task, status));
  tick(Date.now(), { cleanDisk: false }); // runs that were left behind by a previous server

  // What Drain would start now and why not the others; no side effects (POST /api/claim/dry-run). drain: false = the card
  // dialog's Start button, which skips the Drain-only blockers (NO-NEW-CLAIMS, CLAIM-BUDGET); overrideHold skips QUEUE-HOLD only.
  const evaluate = (tasks = store.list(), { drain = true, overrideHold = false, retry = false, projected = [] } = {}) => evaluateClaim({
    tasks, repositories: store.getSettings().repositories, conditions: readConditions(store),
    activeRuns: [...activeRuns(), ...projected], usage: usage.get(), load: probes.load(), freeDiskGb: probes.freeDiskGb(), supported: SUPPORTED,
    limits: store.getSettings().limits, queueLimit: store.getSettings().queueLimit, authKeyMissing, drain, overrideHold, retry,
    lastRunOf: (id) => store.listRuns(id).find((r) => (r.kind ?? 'coder') === 'coder' && !r.forcedFrom) ?? null, mainRed: mainRedMap(),
    heldStep: (task) => {
      const step = heldTodoStep(task, store.getSettings().repositories[task.repository]);
      return step === 'pr' || step === 'verify' ? { ...stepAgent(task, step), last: latestRun(task.id) } : null;
    },
  });

  const runBlockers = (task) => {
    if (heldPromoted(task) && (task.heldFrom === 'pr' || task.heldFrom === 'verify')) {
      const blocker = stepBlocked(task, task.heldFrom);
      return blocker ? [blocker] : [];
    }
    return evaluate([], { drain: false }).blockers;
  };

  // Starts (or joins) a Token Checkup and returns its promise; null = one was asked for lately. The claim and Run paths share it and its
  // backoff (30 s, doubling to 15 min), so a reader that keeps failing is not run every tick.
  let quotaAsked = 0;
  let quotaBackoff = 30_000;
  const unreadQuota = (s) => (s?.reason === 'QUOTA-UNKNOWN' || s?.reason === 'QUOTA-STALE') && s.listed !== false;
  const refreshQuota = () => {
    const inFlight = usage.pending?.();
    if (inFlight) return inFlight;
    if (!usage.refresh || Date.now() - quotaAsked < quotaBackoff) return null;
    quotaAsked = Date.now();
    quotaBackoff = Math.min(quotaBackoff * 2, 15 * 60_000);
    return Promise.resolve(usage.refresh()).catch(() => {});
  };

  // Fail closed: a todo card whose family has no fresh quota reading is not claimed. When one is missing or stale this asks for a
  // Token Checkup; null = every reading a todo card needs is fresh (which resets the backoff), or one was asked for lately.
  // Drain does not wait for it (its tick is sync): the card waits one tick. The dry-run and Start routes await it.
  // Only a card that is passed over for QUOTA-UNKNOWN / QUOTA-STALE asks for it (not a HOLD, failed or Critical card, nor a family
  // with no Token Checkup: no refresh reads those). Run on a promoted review or verify hold asks through refreshRunQuota instead.
  const refreshIfStale = (tasks = store.list(), retry = false) => {
    const cards = usage.get()?.cards ?? [];
    const waiting = tasks.some((t) => {
      const last = t.status !== 'todo' && t.status !== 'done' && !activeRunOf(t.id) && latestRun(t.id);
      return last && readBeforeStop(cards.find((u) => u.id === last.family), last);
    });
    const wanted = waiting || evaluate(tasks, { retry }).skipped.some(unreadQuota)
      || tasks.some((t) => t.queuedAt && unreadQuota(stepBlocked(t, t.status)));
    if (!wanted) {
      quotaBackoff = 30_000;
      return null;
    }
    return refreshQuota();
  };

  const dueGroups = tasks => [
    ['review', tasks.filter(t => t.status === 'pr' && t.pullRequestNumber && (heldPromoted(t)
      || (!t.queuedAt && !t.heldFrom && !activeRunOf(t.id) && reviewMayRun(t))))],
    ['verify', tasks.filter(t => t.status === 'verify' && (verifyDue(t) || verifyRetryDue(t) || heldPromoted(t)))],
    ['rework', tasks.filter(t => (t.status === 'implement' && reworkDue(t)) || (CODING_STATES.includes(t.status) && resumeAuto(t))
      || (CODING_STATES.includes(t.status) && heldPromoted(t)))],
  ];
  const priorityOrder = (a, b) => PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority);
  const previewDrain = () => {
    const tasks = store.list();
    const { repositories } = store.getSettings();
    const limits = readConditions(store);
    const plan = quotaGuard(true);
    const projected = [];
    const unavailable = [];
    const active = activeRuns();
    const add = (task, action) => {
      const held = task.status === 'todo' ? heldTodoStep(task, repositories[task.repository]) : task.heldFrom;
      const role = held === 'pr' ? 'review' : held === 'verify' ? 'verify' : action;
      const kind = role === 'review' ? 'reviewer' : role === 'verify' ? 'verifier' : 'coder';
      const round = action === 'rework' ? (latestRun(task.id)?.round ?? 1) + (reworkDue(task) ? 1 : 0) : 1;
      const family = kind === 'coder' ? familyOf(coderForRound(task, round).model) : stepAgent(task, kind === 'reviewer' ? 'pr' : 'verify').family;
      const { id, title, repository, pullRequestNumber } = task;
      const target = kind === 'reviewer' ? { repository, pullRequestNumber, head: probes.prHead(repository, pullRequestNumber) } : undefined;
      if (target && !target.head) {
        unavailable.push({ id, title, reason: 'PR-UNAVAILABLE' });
        return false;
      }
      plan.push({ id, title, action, role, repository, target });
      projected.push({ taskId: id, family, kind });
      return true;
    };
    for (const [action, list] of dueGroups(tasks)) {
      for (const task of list.sort(priorityOrder)) {
        if ([...active, ...projected].filter(r => (r.kind === 'coder') === (action === 'rework')).length >= limits.maxParallel) break;
        add(task, action);
      }
    }
    const result = evaluate(tasks);
    for (let i = 0; i < Math.min(50, limits.claimBudget ?? 50); i++) {
      const { candidate } = evaluate(tasks, { projected });
      if (!candidate) break;
      const index = tasks.findIndex(t => t.id === candidate.id);
      if (!add(tasks[index], 'coding')) break;
      const task = tasks[index];
      tasks[index] = { ...task, status: heldTodoStep(task, repositories[task.repository]) || 'explore' };
    }
    return { ...result, plan, skipped: [...unavailable, ...result.skipped] };
  };

  // The Drain job: first the cards already in the workflow (a review for each PR, a Verifier for each verify card, the next
  // Coder round for each rework; Critical cards first), then new todo cards while the claim conditions allow. A card whose
  // last agent of that step failed or was stopped waits for the owner's button. With claimNew off (or the claim budget spent) only
  // the first part runs: running work finishes, nothing new is claimed.
  const drain = (now = Date.now(), approved) => {
    const result = { reviews: [], verifies: [], reworks: [], started: [], blockers: [], skipped: [], quotaStops: quotaGuard(), diskClean: null };
    const isCoding = (r) => (r.kind ?? 'coder') === 'coder';
    // Each kind of agent has its own room under maxParallel, so Coders at the limit never keep a Verifier or reviewer
    // from finishing the cards already in flight (and the claim loop below cannot refill a slot ahead of them).
    const roomFor = (fn) => activeRuns().filter((r) => isCoding(r) === (fn === run)).length < readConditions(store).maxParallel;
    const attempt = (action, list, fn, ids) => {
      for (const t of list.sort(priorityOrder)) {
        const item = approved?.find(p => p.id === t.id && p.action === action);
        if (approved && !item) continue;
        if (!roomFor(fn)) return;
        // Several cards can take a slot before the first of their agents starts: the family cap holds at the start too.
        const blocked = stepBlocked(t, t.status);
        if (blocked?.reason === 'FAMILY-CAP') { result.skipped.push({ id: t.id, title: t.title, ...blocked }); continue; }
        try {
          if (fn(t.id, item?.target)) ids.push(t.id);
          else if (approved) result.skipped.push({ id: t.id, reason: 'NO-LONGER-READY' });
        } catch (err) {
          result.skipped.push({ id: t.id, title: t.title, reason: 'ERROR', message: err.message });
        }
      }
    };
    store.promoteQueue();
    const tasks = store.list();
    refreshIfStale(tasks);
    for (const [action, list] of dueGroups(tasks)) {
      if (action === 'review') attempt(action, list, review, result.reviews);
      if (action === 'verify') attempt(action, list, verify, result.verifies);
      if (action === 'rework') attempt(action, list, run, result.reworks);
    }
    // A confirmed run claims from its plan only: a card outside it never takes the turn of a planned one.
    const planned = (id) => approved?.find(p => p.id === id && p.action === 'coding');
    for (let guard = 0; guard < 50; guard++) {
      let ev = evaluate(approved && store.list().filter((t) => t.status !== 'todo' || planned(t.id)));
      if (!approved && !ev.candidate && !result.diskClean && ev.blockers.some((b) => b.reason === 'DISK-LOW')) {
        const cleaned = maybeCleanDisk(now);
        if (cleaned) {
          result.diskClean = cleaned;
          ev = evaluate();
        }
      }
      if (!ev.candidate) {
        result.blockers = ev.blockers;
        result.skipped.push(...ev.skipped);
        break;
      }
      try {
        if (!run(ev.candidate.id, planned(ev.candidate.id)?.target)) break;
        result.started.push(ev.candidate.id);
        spendClaim(store);
      } catch (err) {
        if (err instanceof LimitError) result.blockers.push({ reason: 'STATE-FULL', message: err.message });
        else result.skipped.push({ id: ev.candidate.id, reason: 'ERROR', message: err.message });
        break;
      }
    }
    return result;
  };

  // Start one todo card now, under the same claim conditions as Drain (the dialog's Start button), except the Drain-only
  // "no new claims" mode and claim budget: pressing Start is the owner's own choice. With overrideHold: true, the owner
  // approves starting this one card past QUEUE-HOLD only; every other blocker and per-card check still applies.
  // null: no such card; { run }: started; { blockers, skipped }: why Drain would not start it now.
  const start = (taskId, { overrideHold = false, retry = false } = {}) => {
    const task = store.get(taskId);
    if (!task) return null;
    if (task.status !== 'todo') return { blockers: [], skipped: [{ id: taskId, reason: 'NOT-TODO', status: task.status }] };
    const ev = evaluate(store.list().filter((t) => t.status !== 'todo' || t.id === taskId), { drain: false, overrideHold, retry });
    if (retry) {
      const reason = ev.skipped.find(s => s.id === taskId);
      if (reason?.reason === 'NO-REPO-PROFILE') profileOf(task);
      if (reason?.reason === 'UNSUPPORTED-MODEL') throw new ValidationError(`${task.codingModel}: the Runner starts ${SUPPORTED.join(', ')} models only`);
      if (reason?.reason === 'AUTHMODE-NOENV') throw new ValidationError(`AUTHMODE-NOENV ${reason.family}: api-key mode needs ${reason.env} set where the board runs (not set)`);
    }
    if (ev.candidate?.id !== taskId) return { blockers: ev.blockers, skipped: ev.skipped };
    return { run: run(taskId) };
  };

  // Force-start one High or Critical card immediately in its current state, bypassing all queue, slot, host, quota,
  // cap, priority, repo-allowlist, main-red, last-run-failed and PR-overlap limits for this step only.
  // Never called by Drain or dry-run. Never bypasses priority check, AGENT-ACTIVE, HOLD/needsInput, NO-REPO-PROFILE,
  // UNSUPPORTED-MODEL, AUTHMODE-NOENV, missing PR, pendingMerge or PR target confirmation.
  const forceStart = (taskId, body = {}) => {
    const found = store.get(taskId);
    if (!found) return null;
    if (!FORCE_PRIORITIES.includes(found.priority)) return { error: 'Force start is only allowed for high or critical priority tasks', status: 403 };
    if (found.status === 'done') return { error: 'Cannot force start a completed task', status: 409 };
    if (activeRunOf(taskId)) return { error: 'An agent is already active on this task', status: 409 };
    if (found.needsInput || onHold(found)) return { error: 'Task is on HOLD or needs input', status: 409 };
    const profile = profileOf(found);
    const agentId = cardAgent(taskId);
    const withRollback = (mutate, launch) => {
      const forcedFrom = structuredClone(found);
      const live = mutate();
      try {
        return { run: launch(live, { forcedFrom }) };
      } catch (err) {
        store.revertForce(taskId, forcedFrom);
        throw err;
      }
    };

    if (found.status === 'todo') {
      const from = heldTodoStep(found, profile);
      if (from === 'pr') {
        if (!found.pullRequestNumber || latestRun(taskId, 'reviewer')?.pendingMerge) {
          return { error: 'Task cannot start PR review (missing PR or pending merge)', status: 409 };
        }
        assertModelReady(reviewerPlan(found).model);
        const head = probes.prHead(found.repository, found.pullRequestNumber);
        if (!head) return { error: 'Cannot verify an open, ready PR. Refresh the card and check GitHub access.', status: 409 };
        if ((body?.repository !== undefined || body?.pullRequestNumber !== undefined || body?.head !== undefined)
          && (body?.repository !== found.repository || body?.pullRequestNumber !== found.pullRequestNumber || body?.head !== head)) {
          return { error: 'Review target changed or unavailable. Refresh the card and confirm the current PR and commit.', status: 409 };
        }
        return withRollback(
          () => store.resumeHeld(taskId, { agentId }, Date.now(), { force: true }),
          (task, force) => startReview(task, head, force),
        );
      }
      if (from === 'verify') {
        assertModelReady(found.verificationModel || DEFAULT_VERIFY[0]);
        return withRollback(
          () => store.resumeHeld(taskId, { agentId }, Date.now(), { force: true }),
          (task, force) => startVerify(task, force),
        );
      }
      if (from) {
        const round = latestRun(taskId, 'coder')?.round ?? 1;
        const pair = coderForRound(found, round);
        assertModelReady(pair.model);
        return withRollback(
          () => store.resumeHeld(taskId, { agentId }, Date.now(), { force: true }),
          (task, force) => spawnAgent({ task, kind: 'coder', agentId, profile, worktree: ensureWorktree(profile.path, taskId, profile), ...pair, round, ...force, values: { rework: resumedNote(from) } }),
        );
      }
      assertModelReady(found.codingModel);
      const recovery = todoRecoveryNote(found, latestRun(taskId, 'coder'));
      return withRollback(
        () => store.claimById(taskId, { agentId }, Date.now(), { force: true }),
        (task, force) => spawnAgent({ task, kind: 'coder', agentId, profile, worktree: ensureWorktree(profile.path, task.id, profile), model: task.codingModel, effort: task.codingEffort, ...force, values: { rework: recovery } }),
      );
    }

    if (CODING_STATES.includes(found.status)) {
      if (found.claimedBy && found.claimedBy !== agentId) return { error: 'Task is claimed by another agent', status: 409 };
      const last = latestRun(taskId);
      const isRework = found.status === 'implement' && ['verifier', 'reviewer'].includes(last?.kind) && last.status === 'exited' && last.verdict?.result === 'REWORK';
      const isResume = Boolean(last && kindOf(last) === 'coder' && ['failed', 'stopped'].includes(last.status));
      let round, note;
      if (found.heldFrom === found.status) {
        round = latestRun(taskId, 'coder')?.round ?? 1;
        note = resumedNote(found.status);
      } else if (isRework) {
        round = (last.round ?? 1) + 1;
        note = reworkNoteFor(found, round, last);
      } else if (isResume) {
        round = last.round ?? 1;
        const findings = round > 1 && store.listRuns(taskId).find((x) => ['verifier', 'reviewer'].includes(kindOf(x)) && x.verdict?.result === 'REWORK');
        note = (findings ? reworkNoteFor(found, round, findings) : '') + recoveryInPlaceNote(found, last);
      } else {
        round = latestRun(taskId, 'coder')?.round ?? 1;
        note = '';
      }
      const pair = coderForRound(found, round);
      assertModelReady(pair.model);
      return withRollback(
        () => (found.queuedAt || !found.claimedBy ? store.forceEnter(taskId, { agentId }) : found),
        (task, force) => spawnAgent({ task, kind: 'coder', agentId, profile, worktree: ensureWorktree(profile.path, taskId, profile), ...pair, round, ...force, values: { rework: note } }),
      );
    }

    if (found.status === 'verify') {
      if (found.claimedBy && found.claimedBy !== agentId) return { error: 'Task is claimed by another agent', status: 409 };
      assertModelReady(found.verificationModel || DEFAULT_VERIFY[0]);
      return withRollback(
        () => (found.queuedAt || !found.claimedBy ? store.forceEnter(taskId, { agentId }) : found),
        (task, force) => startVerify(task, force),
      );
    }

    if (found.status === 'pr') {
      if (!found.pullRequestNumber) return { error: 'Task has no pull request number', status: 409 };
      if (latestRun(taskId, 'reviewer')?.pendingMerge) return { error: 'Task has a pending merge; reconcile it first', status: 409 };
      assertModelReady(reviewerPlan(found).model);
      const target = reviewTarget(taskId, { force: true });
      if (!target || body?.repository !== target.repository || body?.pullRequestNumber !== target.pullRequestNumber || body?.head !== target.head) {
        return { error: 'Review target changed or unavailable. Refresh the card and confirm the current PR and commit.', status: 409 };
      }
      return withRollback(
        () => (found.queuedAt ? store.forceEnter(taskId) : found),
        (task, force) => startReview(task, target.head, force),
      );
    }
    return { error: 'Cannot force start this task in its current state', status: 409 };
  };

  return {
    run, start, forceStart, verify, verdict, finding, rework, review, lightGate, cleanup, sweep, stop, tick, drain, evaluate, refreshIfStale, onAdvance, onCompleteNoPr, advanceGate, reportMainRed, clearMainRed, mainRed: mainRedState,
    cleanDisk: diskClean && (() => maybeCleanDisk(Date.now(), { force: true })),
    reviewTarget, merge, reconcile, previewDrain, runBlockers,
    refreshRunQuota: (blockers) => blockers.some(unreadQuota) ? refreshQuota() : null,
    pause: (taskId, runId) => setPaused(taskId, true, runId),
    resume: (taskId, runId) => setPaused(taskId, false, runId),
    status: (tasks = store.list()) => ({
      enabled: true,
      running: activeRuns().filter((r) => r.status === 'running').length,
      paused: activeRuns().filter((r) => r.status === 'paused').length,
      supported: SUPPORTED,
      load: probes.load(),
      freeDiskGb: probes.freeDiskGb(),
      maxLoad: readConditions(store).maxLoad,
      runningByFamily: activeRuns().reduce((m, r) => ({ ...m, [r.family]: (m[r.family] ?? 0) + 1 }), {}),
      // percent is null for a family with no reading (state unknown): it is not 0%.
      quota: (usage.get()?.cards ?? []).map((c) => {
        const state = quotaState(c);
        return { family: c.id, percent: state === 'unknown' ? null : usedPercent(c), authMode: c.authMode ?? null, state };
      }),
      codingRunning: activeRuns().filter((r) => (r.kind ?? 'coder') === 'coder').length,
      codingActive: tasks.filter((t) => CODING_STATES.includes(t.status) && !t.queuedAt).length,
      codingLimit: store.getSettings().limits.coding,
      claim: (() => {
        const ev = evaluate(tasks);
        return { blockers: ev.blockers, skipped: ev.skipped.reduce((m, x) => ({ ...m, [x.reason]: (m[x.reason] ?? 0) + 1 }), {}) };
      })(),
      lastDiskClean,
      alerts: alerts(Date.now(), tasks),
    }),
  };
}
