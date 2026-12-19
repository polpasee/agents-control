import { execFileSync } from 'node:child_process';

// The Runner's recovery rules as pure functions (stalled agents, retries, PR-STALE, main red, pid reuse),
// tested with a fake clock and fake processes. No board state here.

// ---------- pid reuse ----------
// When a process started, as `ps` prints it: a fixed locale and zone, so a server restarted under another TZ reads the same
// string. null = no process at that pid, or ps cannot say.
export function startOf(pid) {
  if (!pid) return null;
  try {
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: 5000,
    }).trim() || null;
  } catch { return null; }
}
// A pid is a reused one only when a process exists there that started at another time than the agent did. Nobody at the pid
// (null) is not a reuse: the group's lingering members must stay reachable. A run saved before start times has none: kill 0 decides.
export const reused = (recorded, current) => Boolean(recorded && current && recorded !== current);

// ---------- stalled agents ----------
export const BUSY_MAX_MS = 3 * 3600 * 1000; // a process younger than 3 h explains a quiet log; an older one is a leftover
// Helpers an agent starts with itself (MCP servers, their npx wrappers) sit idle under it for hours: they explain nothing.
// A process counts only if it started at least this long after the agent did.
export const STARTUP_MS = 120_000;

// ps etime ([[dd-]hh:]mm:ss) in ms.
export function etimeMs(text) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(String(text).trim());
  return m ? ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60_000 + Number(m[4]) * 1000 : null;
}

// `ps -ax -o pid= -o ppid= -o pgid= -o etime=` text -> does the agent have a live member younger than maxAgeMs, started at least
// startupMs after the agent, in its process group or among its descendants (a gate, a suite, a build)? Unparsable lines are skipped.
// A table with no row for the agent says nothing about it: unknown counts as busy, so nothing is stopped on a guess.
export function groupBusy(psText, pid, maxAgeMs = BUSY_MAX_MS, startupMs = STARTUP_MS) {
  const rows = psText.split('\n').map((l) => l.trim().split(/\s+/)).filter((c) => c.length === 4)
    .map(([p, pp, pg, et]) => ({ pid: Number(p), ppid: Number(pp), pgid: Number(pg), age: etimeMs(et) })).filter((r) => r.age != null);
  const agent = rows.find((r) => r.pid === pid);
  if (!agent) return true;
  const tree = new Set([pid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const r of rows) if (tree.has(r.ppid) && !tree.has(r.pid)) { tree.add(r.pid); grew = true; }
  }
  return rows.some((r) => r.pid !== pid && (r.pgid === pid || tree.has(r.pid)) && r.age < maxAgeMs && agent.age - r.age >= startupMs);
}

// The default probe (one -o per column: BSD ps reads the text after a first `=` as that column's header).
export function groupBusyNow(pid, startupMs = STARTUP_MS) {
  try {
    const text = execFileSync('ps', ['-ax', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid=', '-o', 'etime='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 });
    return groupBusy(text, pid, BUSY_MAX_MS, startupMs);
  } catch { return true; }
}

// What the check-up does with one running agent. lastSign = the newest sign of life (ms): its log, its start, its last resume.
// stall = the run's mark ({ at, lastSign }) from the tick that first found it quiet, or null.
//   'ok' nothing to do | 'stalled' mark it (STALLED) | 'keep' marked, still within the hard window | 'hard' stop it (STALLED-HARD)
//   'clear' the episode is over (the log moved, or a process explains the silence)
// stallMs null = detection off; hardMs null = never escalate past STALLED.
export function stallVerdict({ now, lastSign, stall, busy, stallMs, hardMs }) {
  if (stallMs == null) return stall ? 'clear' : 'ok';
  if (stall) {
    if (lastSign > stall.lastSign || busy) return 'clear';
    return hardMs != null && now - stall.at >= hardMs ? 'hard' : 'keep';
  }
  return now - lastSign >= stallMs && !busy ? 'stalled' : 'ok';
}

// ---------- retry ----------
// Why a run was stopped: the owner's button (never retried), the stall watchdog or the quota guard (the board's own decision).
// A quota stop is a retry (an attempt, through todo for a round-1 Coder); a stall stop is not: see stalledStop.
export const AUTO_RETRY_STOPS = ['quota'];
// Codex's own quota refusal (an `error` or `turn.failed` event) in the tail of an agent's log, or null.
// Only those events count: an agent that merely writes about usage limits in its work is not refused.
export function quotaRefusal(logTail) {
  for (const line of String(logTail).split('\n').reverse()) {
    if (!/"type":"(error|turn\.failed)"/.test(line)) continue;
    const m = line.match(/[^"]*usage limit[^"]*/i);
    if (m) return m[0].trim();
  }
  return null;
}
export const retryable = (run) => run?.status === 'failed' || (run?.status === 'stopped' && AUTO_RETRY_STOPS.includes(run.stopReason));
// STALLED-HARD: the agent is stopped and a new one of the same kind starts in place, on every stall, with no attempt
// burnt: the card stays in its state and worktree. attemptsOf does not count these runs and gaveUp never holds for one.
export const stalledStop = (run) => run?.status === 'stopped' && run.stopReason === 'stalled';
// attempts = the card's attemptCount (a round-1 Coder) or how many runs of that kind and round already ended without finishing.
export const mayRetry = (run, attempts, max) => max != null && attempts < max && retryable(run);

// ---------- PR-STALE ----------
// An alert for a pr card, or null: it has held its pr slot for afterMs (null = off) or its newest reviewer run ended without a
// merge and nothing is working on it. since = the ms the card entered the slot (queue wait excluded); agentActive = a run is on it.
export function prStale({ task, now, since, afterMs, reviewer, agentActive }) {
  if (task.status !== 'pr' || task.queuedAt) return null;
  if (!agentActive && reviewer && ['failed', 'stopped'].includes(reviewer.status)) {
    return { kind: 'PR-STALE', taskId: task.id, message: `PR #${task.pullRequestNumber ?? '?'}: the reviewer ${reviewer.status}${reviewer.error ? ` (${reviewer.error})` : ''} and nothing is on the card; the PR is not merged` };
  }
  if (afterMs == null || !(now - since >= afterMs)) return null;
  return { kind: 'PR-STALE', taskId: task.id, message: `PR #${task.pullRequestNumber ?? '?'}: in PR / Merge ${Math.round((now - since) / 60000)}m (limit ${Math.round(afterMs / 60000)}m)${agentActive ? ', reviewer still running' : ', no reviewer running'}` };
}

// ---------- main red ----------
// Main is red when one agent reports a test failing alone on main, or two different agents report the same test.
// entry = { reports: [{ agentId, test, alone, at }], red, since, fixTaskId } of one repository, or undefined. A repeat report by the
// same agent for the same test replaces its earlier one.
export function mainRedAfter(entry, report) {
  const reports = [...(entry?.reports ?? []).filter((r) => !(r.agentId === report.agentId && r.test === report.test)), report];
  const agents = new Set(reports.filter((r) => r.test === report.test).map((r) => r.agentId));
  const red = Boolean(entry?.red) || report.alone === true || agents.size >= 2;
  return { ...entry, reports, red, since: entry?.red ? entry.since : red ? report.at : null };
}
