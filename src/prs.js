import { execFile } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { RANGE_DAYS } from './metrics.js';

// Merged PRs per day: the real merged pull requests of every registered repository, asked of GitHub through `gh`.
const REFRESH_MS = 30 * 60_000;
const GH_TIMEOUT_MS = 300_000;
const GH_MAX_BUFFER = 64 * 1024 * 1024;
const WINDOW_DAYS = 365;
const MAX_MESSAGE = 200;
// $endCursor is the variable name `gh --paginate` fills in. The order is UPDATED_AT, so there is no early stop: every page is read.
// A PR updated while the pages are read jumps to the front and is missed for that round; the next round picks it up.
const QUERY = 'query($owner:String!,$name:String!,$endCursor:String){repository(owner:$owner,name:$name){pullRequests(states:MERGED,first:100,after:$endCursor,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{mergedAt additions deletions} pageInfo{hasNextPage endCursor}}}}';

const execFileAsync = promisify(execFile);
const pad = (n) => String(n).padStart(2, '0');
// The server's local calendar day, 'YYYY-MM-DD'.
const dayOf = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

function dayNumber(day) {
  const [y, m, d] = day.split('-').map(Number);
  return Date.UTC(y, m - 1, d) / 86_400_000;
}

// Daily peak summed across repositories, and average merged PRs per day from the first merge day to `to` inclusive.
export function prsKpis(days, to) {
  if (!days.length) return { maxPerDay: null, avgPerDay: null };
  const byDay = new Map();
  let total = 0;
  let firstDay = days[0].day;
  for (const { day, count } of days) {
    byDay.set(day, (byDay.get(day) ?? 0) + count);
    total += count;
    if (day < firstDay) firstDay = day;
  }
  let maxPerDay = null;
  for (const [day, count] of byDay) {
    if (!maxPerDay || count > maxPerDay.count) maxPerDay = { day, count };
  }
  const spanDays = Math.max(1, dayNumber(to) - dayNumber(firstDay) + 1);
  return { maxPerDay, avgPerDay: total / spanDays };
}

// Every merged PR of "owner/repo" as { mergedAt, additions, deletions }.
export async function readGh(repository) {
  const [owner, name] = repository.split('/');
  const args = ['api', 'graphql', '--paginate', '-f', `query=${QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '--jq', '.data.repository.pullRequests.nodes[] | "\\(.mergedAt) \\(.additions) \\(.deletions)"'];
  const pending = execFileAsync(process.env.GH_BIN || join(homedir(), '.local', 'bin', 'gh'), args, { cwd: tmpdir(), timeout: GH_TIMEOUT_MS, maxBuffer: GH_MAX_BUFFER });
  pending.child.stdin?.end();
  return (await pending).stdout.split('\n').filter(Boolean).map((line) => {
    const [mergedAt, additions, deletions] = line.split(' ');
    return { mergedAt, additions: Number(additions) || 0, deletions: Number(deletions) || 0 };
  });
}

// The last `days` local days ending today: { from, to } as 'YYYY-MM-DD'.
function window(now, days = WINDOW_DAYS) {
  const today = new Date(now);
  return { from: dayOf(new Date(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1))), to: dayOf(today) };
}

// get() answers the last finished snapshot at once; refresh() reads GitHub in the background and never rejects.
// It never runs twice at once (a call during one returns that one), and schedules the next round REFRESH_MS later.
// A repository whose read fails keeps its last list and is reported in `errors`.
export function createPrs({ read = readGh, repositories = () => [], now = () => Date.now() } = {}) {
  const merged = new Map();
  const failed = new Map();
  let checkedAt = null;
  let running = null;
  let timer;

  async function collect(repository) {
    try {
      merged.set(repository, await read(repository));
      failed.delete(repository);
    } catch (err) {
      const message = String(err?.stderr || err?.message || err).trim().split('\n')[0].slice(0, MAX_MESSAGE);
      failed.set(repository, { repository, message });
    }
  }

  function refresh() {
    if (running) return running;
    clearTimeout(timer);
    running = (async () => {
      try {
        const listed = repositories();
        await Promise.all(listed.map(collect));
        for (const map of [merged, failed]) for (const repository of map.keys()) if (!listed.includes(repository)) map.delete(repository);
        checkedAt = new Date(now()).toISOString();
      } catch {
        // Any failure of the round itself (listing the repositories, the clean-up, the clock): the last snapshot stays and the next round tries again.
      }
    })().finally(() => {
      running = null;
      timer = setTimeout(refresh, REFRESH_MS).unref();
    });
    return running;
  }

  function get(range = 'all') {
    const listed = repositories();
    const { from, to } = window(now(), RANGE_DAYS[range] ?? WINDOW_DAYS);
    // before: PRs merged before `from` per repository, so running totals count from the repository's first merge.
    // additions / deletions: lines added and deleted by the PRs merged in range (LOC per PR).
    // lines / linesBefore: net lines (additions - deletions) summed across repositories, per day in range and before it.
    const before = [];
    const linesByDay = new Map();
    let linesBefore = 0;
    let additionsInRange = 0;
    let deletionsInRange = 0;
    const perRepository = listed.map((repository) => {
      const counts = new Map();
      let earlier = 0;
      for (const { mergedAt, additions, deletions } of merged.get(repository) ?? []) {
        const day = dayOf(new Date(mergedAt));
        const net = additions - deletions;
        if (day < from) {
          earlier += 1;
          linesBefore += net;
        } else if (day <= to) {
          counts.set(day, (counts.get(day) ?? 0) + 1);
          linesByDay.set(day, (linesByDay.get(day) ?? 0) + net);
          additionsInRange += additions;
          deletionsInRange += deletions;
        }
      }
      before.push({ repository, count: earlier });
      return counts;
    });
    const days = [...new Set(perRepository.flatMap((counts) => [...counts.keys()]))].sort()
      .flatMap((day) => listed.flatMap((repository, i) => (perRepository[i].has(day) ? [{ day, repository, count: perRepository[i].get(day) }] : [])));
    const { maxPerDay, avgPerDay } = prsKpis(days, to);
    const lines = [...linesByDay].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, net]) => ({ day, lines: net }));
    return { checkedAt, from, to, repositories: listed, days, before, lines, linesBefore, additions: additionsInRange, deletions: deletionsInRange, maxPerDay, avgPerDay, errors: listed.filter((r) => failed.has(r)).map((r) => failed.get(r)) };
  }

  return { get, refresh };
}
