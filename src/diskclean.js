import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync, rmSync, statfsSync } from 'node:fs';
import { basename, join } from 'node:path';

export const DOCKER_TIMEOUT_MS = 10_000;
export const NEXT_TMP_MIN_AGE_MS = 30 * 60_000;
export const DISK_CLEAN_COOLDOWN_MS = 15 * 60_000;

const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const VITEST_PROG = /(^|\/)vitest(\.mjs)?$/;
const ANON_VOLUME = /^[0-9a-f]{64}$/;
const VALUE_FLAGS = new Set([
  '--config', '-c', '--configLoader', '--reporter', '--project',
  '--root', '-r', '--dir', '--pool', '--shard', '--mode',
]);

// Whole-directory vitest run: `vitest run tests/unit/[dir/]` with no test file named, or `vitest run` with no path at all
// (e.g. ci:full coverage/integration). Single test files, `vitest related`, npm/npx wrappers, and text in args do not count.
export function isSuite(command) {
  const toks = String(command || '').trim().split(/\s+/).filter(Boolean);
  if (!toks.length) return false;
  if (basename(toks[0]) === 'npm' || toks.slice(0, 2).some((t) => t === 'exec' || /(^|\/)npx$/.test(t))) return false;
  for (let i = 0; i < Math.min(3, toks.length); i++) {
    if (VITEST_PROG.test(toks[i]) && i + 1 < toks.length && toks[i + 1] === 'run') {
      const args = toks.slice(i + 2);
      const paths = [];
      for (let j = 0; j < args.length; j++) {
        if (!args[j].startsWith('-') && !(j > 0 && VALUE_FLAGS.has(args[j - 1]))) paths.push(args[j]);
      }
      if (paths.some((a) => TEST_FILE.test(a))) return false;
      return paths.length === 0 || paths.some((a) => a.startsWith('tests/unit'));
    }
  }
  return false;
}

// Any vitest process: the program itself, a path to it among the first words after `node`, or after `sh|bash ...with-push-lock.sh`.
// Text inside an argument, worker forks, and npm/npx wrappers do not count.
export function isVitest(command) {
  const toks = String(command || '').trim().split(/\s+/).filter(Boolean);
  if (!toks.length) return false;
  if (basename(toks[0]) === 'node') {
    return toks.slice(1, 8).some((t) => t.includes('/') && VITEST_PROG.test(t));
  }
  if (toks.length > 2 && (basename(toks[0]) === 'sh' || basename(toks[0]) === 'bash') && toks[1].endsWith('with-push-lock.sh')) {
    return isVitest(toks.slice(2).join(' '));
  }
  return VITEST_PROG.test(toks[0]);
}

function firstLine(text) {
  const line = String(text || '').trim().split('\n')[0];
  return (line || 'no output').slice(0, 120);
}

function splitPsLine(line) {
  const m = line.trim().match(/^(\S+)\s+(\S+)\s+(.*)$/);
  return m ? [m[1], m[2], m[3]] : null;
}

// Runs a command with a timeout; never throws. Returns { status: number|null, output: string }.
// Never sets DOCKER_HOST or TESTCONTAINERS_*.
export function defaultRun(cmd, args, timeoutMs = DOCKER_TIMEOUT_MS) {
  try {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] });
    if (r.error) {
      if (r.error.code === 'ETIMEDOUT') return { status: null, output: `timed out after ${Math.round(timeoutMs / 1000)} s` };
      return { status: null, output: r.error.message || String(r.error) };
    }
    return { status: r.status, output: (r.stderr || '') + (r.stdout || '') };
  } catch (err) {
    return { status: null, output: err.message || String(err) };
  }
}

export function defaultFreeDiskGb(dir = '/') {
  try {
    const s = statfsSync(dir);
    return (s.bavail * s.bsize) / 1e9;
  } catch {
    return 0;
  }
}

// Fail-safe process scan: if `ps` fails or returns no process lines, counts as running.
export function inspectProcesses(run = defaultRun) {
  const r = run('ps', ['-Ao', 'pid,etime,command'], DOCKER_TIMEOUT_MS);
  const lines = r.status === 0 ? String(r.output || '').split('\n').slice(1).filter((l) => l.trim()) : [];
  if (!lines.length) return { psOk: false, suiteRunning: true, vitestRunning: true };
  let suite = false;
  let vitest = false;
  for (const l of lines) {
    const parts = splitPsLine(l);
    if (!parts) continue;
    const cmd = parts[2];
    if (isSuite(cmd)) suite = true;
    if (isVitest(cmd)) vitest = true;
  }
  return { psOk: true, suiteRunning: suite, vitestRunning: vitest };
}

// 1. Empty contents of <repo>/node_modules/.vitest-cache for each registered repo.
// Skipped if any vitest or suite process is running (or ps failed). Never touches anything else under node_modules.
export function cleanVitestCache({ repos = [], busy, run = defaultRun, freeDiskGb = defaultFreeDiskGb } = {}) {
  const lines = [];
  if (busy) {
    lines.push('VITEST-CACHE SKIPPED suite running');
    return { skipped: 'suite running', cleaned: 0, lines };
  }
  if (!repos.length) {
    lines.push('VITEST-CACHE SKIPPED no registered repository');
    return { skipped: 'no registered repository', cleaned: 0, lines };
  }
  let cleaned = 0;
  for (const repo of repos) {
    const dir = join(repo, 'node_modules', '.vitest-cache');
    const where = repos.length > 1 ? ` [${dir}]` : '';
    let st;
    try { st = lstatSync(dir); } catch { st = null; }
    if (!st || st.isSymbolicLink() || !st.isDirectory()) {
      lines.push(`VITEST-CACHE SKIPPED no cache dir${where}`);
      continue;
    }
    let gb = null;
    const du = run('du', ['-sk', dir], DOCKER_TIMEOUT_MS * 6);
    if (du.status !== null) {
      const m = String(du.output || '').match(/^(\d+)\s/m);
      if (m) gb = Number(m[1]) / 1e6;
    }
    let left = 0;
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        try {
          rmSync(join(dir, entry.name), { recursive: true, force: true });
        } catch {
          left += 1;
        }
      }
      cleaned += 1;
      lines.push(
        `VITEST-CACHE cleaned ${gb !== null ? gb.toFixed(1) : '?'} GB`
        + (left ? ` (${left} entries left: still in use)` : '')
        + `; disk free now ${freeDiskGb().toFixed(1)} GB${where}`,
      );
    } catch (err) {
      lines.push(`VITEST-CACHE FAILED: ${err.message || err}${where}`);
    }
  }
  return { cleaned, lines };
}

// Basenames in tmpDir currently open by any running `next dev` process.
// Returns { ok, used: Set<string> }.
export function inUseByNextDev(tmpDir, run = defaultRun) {
  const roots = new Set([tmpDir.replace(/\/+$/, '')]);
  try { roots.add(realpathSync(tmpDir).replace(/\/+$/, '')); } catch { /* ignore */ }
  const used = new Set();
  const ps = run('ps', ['-Ao', 'pid,command'], DOCKER_TIMEOUT_MS);
  if (ps.status !== 0) return { ok: false, used };
  for (const line of String(ps.output || '').split('\n').slice(1)) {
    if (!/next dev/.test(line)) continue;
    const pid = line.trim().split(/\s+/)[0];
    if (!pid) continue;
    const lsof = run('lsof', ['-p', pid, '-Fn'], DOCKER_TIMEOUT_MS);
    if (lsof.status !== 0) return { ok: false, used };
    for (const l of String(lsof.output || '').split('\n')) {
      for (const root of roots) {
        if (l.startsWith(`n${root}/`)) {
          used.add(l.slice(root.length + 2).split('/')[0]);
        }
      }
    }
  }
  return { ok: true, used };
}

// 2. Delete validated Next.js tmp dirs in $TMPDIR: 21-char name, >30 min old, exact children client/ + ssr/,
// and not in use by any running `next dev`. Other shapes are reported, never deleted.
export function cleanNextTmp({ tmpDir = process.env.TMPDIR || '/tmp', now = Date.now(), run = defaultRun, freeDiskGb = defaultFreeDiskGb } = {}) {
  const lines = [];
  const shapes = new Map();
  const candidates = [];
  let entries;
  try {
    entries = readdirSync(tmpDir);
  } catch (err) {
    lines.push(`NEXT-TMP FAILED: ${err.message || err}`);
    return { cleaned: 0, skippedInUse: 0, reported: {}, lines };
  }
  for (const name of entries) {
    if (name.length !== 21) continue;
    const p = join(tmpDir, name);
    let st;
    try { st = lstatSync(p); } catch { continue; }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    if (now - st.mtimeMs < NEXT_TMP_MIN_AGE_MS) continue;
    let kids;
    try { kids = readdirSync(p).sort(); } catch { continue; }
    const key = kids.join('+') || 'empty';
    if (!shapes.has(key)) shapes.set(key, []);
    shapes.get(key).push(p);
    if (kids.length === 2 && kids[0] === 'client' && kids[1] === 'ssr') candidates.push(p);
  }
  const reported = Object.fromEntries([...shapes.entries()].map(([k, v]) => [k, v.length]));
  const summary = [...shapes.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 6).map(([k, v]) => `${k}=${v.length}`).join(', ');
  if (summary) lines.push(`stale TMPDIR build dirs: ${summary}`);

  if (!candidates.length) {
    lines.push(`cleaned 0 client+ssr dirs (skipped 0 in use by next dev); disk free now ${freeDiskGb().toFixed(1)} GB`);
    return { cleaned: 0, skippedInUse: 0, reported, lines };
  }
  const { ok, used } = inUseByNextDev(tmpDir, run);
  if (!ok) {
    lines.push('NEXT-TMP SKIPPED could not verify next dev processes');
    return { cleaned: 0, skippedInUse: 0, reported, lines };
  }
  let cleaned = 0;
  let skippedInUse = 0;
  for (const p of candidates) {
    if (used.has(basename(p))) {
      skippedInUse += 1;
      continue;
    }
    try {
      rmSync(p, { recursive: true, force: true });
      cleaned += 1;
    } catch { /* ignore individual removal error */ }
  }
  lines.push(`cleaned ${cleaned} client+ssr dirs (skipped ${skippedInUse} in use by next dev); disk free now ${freeDiskGb().toFixed(1)} GB`);
  return { cleaned, skippedInUse, reported, lines };
}

// 3. Docker: remove ONLY 64-hex anonymous dangling volumes (never bare `docker volume prune`),
// `docker image prune -f` (never `-a`), and `colima ssh -- sudo fstrim -av`.
// Skipped entirely while a whole-directory suite runs.
export function cleanDocker({ suiteRunning, run = defaultRun, freeDiskGb = defaultFreeDiskGb } = {}) {
  const lines = [];
  if (suiteRunning) {
    lines.push('DOCKER-CLEAN SKIPPED suite running');
    return { skipped: 'suite running', volumesRemoved: 0, lines };
  }
  const ver = run('docker', ['version', '--format', '{{.Server.Version}}'], DOCKER_TIMEOUT_MS);
  if (ver.status !== 0) {
    lines.push(`DOCKER-CLEAN SKIPPED docker not responding: ${firstLine(ver.output)}`);
    return { skipped: 'docker not responding', volumesRemoved: 0, lines };
  }
  let volumesRemoved = 0;
  const volLs = run('docker', ['volume', 'ls', '-q', '-f', 'dangling=true'], DOCKER_TIMEOUT_MS * 6);
  if (volLs.status !== 0) {
    lines.push(`DOCKER-CLEAN volumes FAILED: ${firstLine(volLs.output)}`);
  } else {
    const names = String(volLs.output || '').trim().split(/\s+/).filter(Boolean);
    const anon = names.filter((n) => ANON_VOLUME.test(n));
    const before = freeDiskGb();
    if (anon.length) {
      const rm = run('docker', ['volume', 'rm', ...anon], DOCKER_TIMEOUT_MS * 6);
      const anonSet = new Set(anon);
      volumesRemoved = String(rm.output || '').trim().split(/\s+/).filter((n) => anonSet.has(n)).length;
      if (rm.status !== 0) lines.push(`DOCKER-CLEAN volume rm exit ${rm.status}: ${firstLine(rm.output)}`);
    }
    const reclaimed = Math.max(0, Math.round((freeDiskGb() - before) * 1e9));
    lines.push(
      `docker volumes: removed ${volumesRemoved} of ${anon.length} anonymous dangling (kept ${names.length - anon.length} named); `
      + `host reclaimed ${reclaimed} bytes (colima: freed after fstrim); disk free now ${freeDiskGb().toFixed(1)} GB`,
    );
  }
  const img = run('docker', ['image', 'prune', '-f'], DOCKER_TIMEOUT_MS * 6);
  if (img.status !== 0) {
    lines.push(`DOCKER-CLEAN images FAILED: ${firstLine(img.output)}`);
  } else {
    const m = String(img.output || '').match(/Total reclaimed space:\s*(\S+)/);
    lines.push(`docker dangling images: reclaimed ${m ? m[1] : '0B'}; disk free now ${freeDiskGb().toFixed(1)} GB`);
  }
  return { volumesRemoved, lines };
}

export function trimColima({ suiteRunning, run = defaultRun, freeDiskGb = defaultFreeDiskGb } = {}) {
  const lines = [];
  if (suiteRunning) {
    lines.push('COLIMA-TRIM SKIPPED suite running');
    return { skipped: 'suite running', trimmedBytes: 0, lines };
  }
  const st = run('colima', ['status'], DOCKER_TIMEOUT_MS);
  if (st.status !== 0) {
    lines.push(`COLIMA-TRIM SKIPPED colima not running: ${firstLine(st.output)}`);
    return { skipped: 'colima not running', trimmedBytes: 0, lines };
  }
  const trim = run('colima', ['ssh', '--', 'sudo', 'fstrim', '-av'], DOCKER_TIMEOUT_MS * 12);
  if (trim.status !== 0) {
    lines.push(`COLIMA-TRIM FAILED: ${firstLine(trim.output)}`);
    return { trimmedBytes: 0, lines };
  }
  let trimmedBytes = 0;
  for (const m of String(trim.output || '').matchAll(/\((\d+) bytes\) trimmed/g)) trimmedBytes += Number(m[1]);
  lines.push(`colima fstrim: reclaimed ${trimmedBytes} bytes; disk free now ${freeDiskGb().toFixed(1)} GB`);
  return { trimmedBytes, lines };
}

// Full disk cleanup pass. Never throws.
export function cleanDisk({ repos = [], tmpDir = process.env.TMPDIR || '/tmp', now = Date.now(), run = defaultRun, freeDiskGb = defaultFreeDiskGb } = {}) {
  const beforeGb = Math.round(freeDiskGb() * 10) / 10;
  const procs = inspectProcesses(run);
  const nextTmp = cleanNextTmp({ tmpDir, now, run, freeDiskGb });
  const vitest = cleanVitestCache({ repos, busy: procs.suiteRunning || procs.vitestRunning, run, freeDiskGb });
  const docker = cleanDocker({ suiteRunning: procs.suiteRunning, run, freeDiskGb });
  const colima = trimColima({ suiteRunning: procs.suiteRunning, run, freeDiskGb });
  const afterGb = Math.round(freeDiskGb() * 10) / 10;
  const reclaimedGb = Math.max(0, Math.round((afterGb - beforeGb) * 10) / 10);
  const lines = [...nextTmp.lines, ...vitest.lines, ...docker.lines, ...colima.lines];
  return {
    at: new Date(now).toISOString(),
    beforeGb,
    afterGb,
    reclaimedGb,
    vitest,
    nextTmp,
    docker,
    colima,
    lines,
  };
}
