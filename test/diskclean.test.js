import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isSuite, isVitest, inspectProcesses, cleanVitestCache, cleanNextTmp, cleanDocker, trimColima, cleanDisk,
} from '../src/diskclean.js';
import { openStore } from '../src/store.js';
import { createRunner } from '../src/runner.js';

const SELF_TEST_SUITE = {
  'node /work/demo/p/node_modules/.bin/vitest run tests/unit/ --configLoader runner': true,
  'node /work/demo/p/node_modules/vitest/vitest.mjs run tests/unit/ --reporter=dot': true,
  'vitest run tests/unit/components/': true,
  'node /usr/local/bin/npx vitest run tests/unit/ --configLoader runner': false,
  'npm exec vitest run tests/unit/ --configLoader runner': false,
  'node /x/vitest.mjs run tests/unit/arch/e2e-vacuous-assertions.test.ts': false,
  'node /x/.bin/vitest run tests/unit/components/ui/inline-date-picker.test.tsx': false,
  'node /x/.bin/vitest related --run lib/a.ts': false,
  'codex exec -C /w -s workspace-write never run vitest run tests/unit/ by hand': false,
  "/bin/zsh -c eval 'npx vitest run tests/unit/'": false,
  'node /work/demo/p/node_modules/.bin/vitest run --coverage --configLoader runner': true,
  'node /work/demo/p/node_modules/vitest/vitest.mjs run --config vitest.integration.config.ts --configLoader runner': true,
  'node /x/.bin/vitest run --reporter=dot': true,
  'node /x/vitest/vitest.mjs run --config vitest.integration.config.ts --configLoader runner tests/integration/q.integration.test.ts': false,
  'node /x/.bin/vitest run lib/a': false,
  '/work/demo/.npm/_npx/123/node_modules/.bin/vitest run tests/unit/': true,
  '/usr/local/bin/npm exec vitest run tests/unit/': false,
};

const SELF_TEST_VITEST = {
  'node /work/demo/p/node_modules/.bin/vitest related --run lib/a.ts': true,
  'node /work/demo/p/node_modules/vitest/vitest.mjs run tests/unit/arch/x.test.ts': true,
  'node /x/.bin/vitest run tests/unit/': true,
  'vitest run --coverage': true,
  'node --max-old-space-size=8192 /x/.bin/vitest run tests/unit/': true,
  'node --conditions development /x/vitest/vitest.mjs run': true,
  'sh scripts/with-push-lock.sh vitest run tests/unit/': true,
  'bash scripts/with-push-lock.sh node /x/.bin/vitest run': true,
  'bash scripts/with-push-lock.sh npm run lint': false,
  'node /x/vitest/dist/workers/forks.js': false,
  'node /usr/local/bin/npx vitest run tests/unit/': false,
  'npm exec vitest run tests/unit/': false,
  'codex exec -C /w -s workspace-write never run vitest run tests/unit/ by hand': false,
  'grep -rn vitest lib': false,
  'python3 /x/references/health.py --clean': false,
  '': false,
};

test('isSuite and isVitest match all process detection cases', () => {
  for (const [cmd, want] of Object.entries(SELF_TEST_SUITE)) {
    assert.equal(isSuite(cmd), want, `isSuite(${cmd})`);
  }
  for (const [cmd, want] of Object.entries(SELF_TEST_VITEST)) {
    assert.equal(isVitest(cmd), want, `isVitest(${cmd})`);
  }
});

test('inspectProcesses fails closed when ps fails or returns empty', () => {
  assert.deepEqual(inspectProcesses(() => ({ status: 1, output: 'ps failed' })), { psOk: false, suiteRunning: true, vitestRunning: true });
  assert.deepEqual(inspectProcesses(() => ({ status: 0, output: '  PID ELAPSED COMMAND\n' })), { psOk: false, suiteRunning: true, vitestRunning: true });
  assert.deepEqual(
    inspectProcesses(() => ({ status: 0, output: '  PID ELAPSED COMMAND\n  100 00:05 node server.js\n' })),
    { psOk: true, suiteRunning: false, vitestRunning: false },
  );
  assert.deepEqual(
    inspectProcesses(() => ({ status: 0, output: '  PID ELAPSED COMMAND\n  101 00:10 node /x/.bin/vitest related --run a.ts\n' })),
    { psOk: true, suiteRunning: false, vitestRunning: true },
  );
  assert.deepEqual(
    inspectProcesses(() => ({ status: 0, output: '  PID ELAPSED COMMAND\n  102 00:10 node /x/.bin/vitest run tests/unit/\n' })),
    { psOk: true, suiteRunning: true, vitestRunning: true },
  );
});

test('cleanVitestCache empties only .vitest-cache contents, respects busy guard and symlinks', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'diskclean-vitest-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repo = join(root, 'repo-a');
  const nm = join(repo, 'node_modules');
  const cache = join(nm, '.vitest-cache');
  const sibling = join(nm, 'keep-pkg');
  mkdirSync(join(cache, 'sub'), { recursive: true });
  writeFileSync(join(cache, 'sub', 'a.json'), '{}');
  writeFileSync(join(cache, 'b.json'), '{}');
  mkdirSync(sibling, { recursive: true });
  writeFileSync(join(sibling, 'index.js'), 'export default 1;');

  // Busy => skipped, nothing deleted
  const skipped = cleanVitestCache({ repos: [repo], busy: true, freeDiskGb: () => 12.3 });
  assert.equal(skipped.skipped, 'suite running');
  assert.ok(existsSync(join(cache, 'b.json')));

  // Symlinked cache dir => skipped, target untouched
  const target = join(root, 'real-target');
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, 'keep.txt'), 'ok');
  const repoSym = join(root, 'repo-sym');
  mkdirSync(join(repoSym, 'node_modules'), { recursive: true });
  symlinkSync(target, join(repoSym, 'node_modules', '.vitest-cache'));

  const fakeRun = (cmd) => (cmd === 'du' ? { status: 0, output: '2048000\t/x\n' } : { status: 0, output: '' });
  const res = cleanVitestCache({ repos: [repo, repoSym], busy: false, run: fakeRun, freeDiskGb: () => 14.5 });
  assert.equal(res.cleaned, 1);
  assert.ok(existsSync(cache), '.vitest-cache directory itself stays');
  assert.ok(!existsSync(join(cache, 'b.json')), 'cache file removed');
  assert.ok(!existsSync(join(cache, 'sub')), 'cache subdir removed');
  assert.ok(existsSync(join(sibling, 'index.js')), 'sibling under node_modules untouched');
  assert.ok(existsSync(join(target, 'keep.txt')), 'symlink target untouched');
  assert.ok(res.lines.some((l) => l.includes('VITEST-CACHE cleaned 2.0 GB')));
  assert.ok(res.lines.some((l) => l.includes('VITEST-CACHE SKIPPED no cache dir')));
});

test('cleanNextTmp deletes only validated 21-char >30m client+ssr dirs not open by next dev', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'diskclean-next-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const now = Date.now();
  const oldTime = new Date(now - 60 * 60_000);
  const freshTime = new Date(now - 5 * 60_000);

  const mk = (name, kids, mtime) => {
    const p = join(tmp, name);
    mkdirSync(p, { recursive: true });
    for (const k of kids) mkdirSync(join(p, k), { recursive: true });
    utimesSync(p, mtime, mtime);
    return p;
  };

  const validOld = mk('aaaaaaaaaaaaaaaaaaaaa', ['client', 'ssr'], oldTime);       // 21 chars, >30m, client+ssr -> DELETE
  const inUseOld = mk('bbbbbbbbbbbbbbbbbbbbb', ['client', 'ssr'], oldTime);       // 21 chars, >30m, client+ssr, open by next dev -> KEEP
  const youngDir = mk('ccccccccccccccccccccc', ['client', 'ssr'], freshTime);     // 21 chars, <30m -> KEEP
  const ssrOnly = mk('ddddddddddddddddddddd', ['ssr'], oldTime);                  // wrong shape -> KEEP & REPORT
  const extraKid = mk('eeeeeeeeeeeeeeeeeeeee', ['client', 'ssr', 'METADATA'], oldTime); // wrong shape -> KEEP & REPORT
  const literalPlus = mk('fffffffffffffffffffff', ['client+ssr'], oldTime);       // single child literally named 'client+ssr' -> KEEP
  const shortName = mk('short-name', ['client', 'ssr'], oldTime);                 // != 21 chars -> KEEP

  const fakeRun = (cmd, args) => {
    if (cmd === 'ps') return { status: 0, output: '  PID COMMAND\n  4242 node /repo/node_modules/.bin/next dev\n' };
    if (cmd === 'lsof' && args.includes('4242')) return { status: 0, output: `p4242\nn${inUseOld}/ssr/chunk.js\n` };
    return { status: 0, output: '' };
  };

  const res = cleanNextTmp({ tmpDir: tmp, now, run: fakeRun, freeDiskGb: () => 15.0 });
  assert.equal(res.cleaned, 1);
  assert.equal(res.skippedInUse, 1);
  assert.ok(!existsSync(validOld), 'validated stale dir deleted');
  assert.ok(existsSync(inUseOld), 'dir open by next dev preserved');
  assert.ok(existsSync(youngDir), 'dir younger than 30 min preserved');
  assert.ok(existsSync(ssrOnly), 'ssr-only shape preserved');
  assert.ok(existsSync(extraKid), 'client+ssr+METADATA shape preserved');
  assert.ok(existsSync(literalPlus), 'single child literally named client+ssr preserved');
  assert.ok(existsSync(shortName), 'non-21-char dir preserved');
  assert.equal(res.reported.ssr, 1);
  assert.equal(res.reported['METADATA+client+ssr'], 1);
});

test('cleanDocker and trimColima guard suiteRunning, 64-hex volumes only, no -a, and survive failures', () => {
  // Skipped when suite running
  const calls = [];
  const rec = (cmd, args) => { calls.push([cmd, args]); return { status: 0, output: '' }; };
  assert.equal(cleanDocker({ suiteRunning: true, run: rec }).skipped, 'suite running');
  assert.equal(trimColima({ suiteRunning: true, run: rec }).skipped, 'suite running');
  assert.equal(calls.length, 0);

  // Normal run: removes only 64-hex volumes, keeps named ones, prunes dangling images only (-f, no -a), trims colima
  const hex1 = 'a'.repeat(64);
  const hex2 = '0123456789abcdef'.repeat(4);
  const named = 'postgres_data';
  const dockerCalls = [];
  const fakeRun = (cmd, args) => {
    dockerCalls.push([cmd, args]);
    if (cmd === 'docker' && args[0] === 'version') return { status: 0, output: '27.0.0\n' };
    if (cmd === 'docker' && args[0] === 'volume' && args[1] === 'ls') return { status: 0, output: `${hex1}\n${named}\n${hex2}\n` };
    if (cmd === 'docker' && args[0] === 'volume' && args[1] === 'rm') return { status: 0, output: `${hex1}\n${hex2}\n` };
    if (cmd === 'docker' && args[0] === 'image') return { status: 0, output: 'Total reclaimed space: 1.2GB\n' };
    if (cmd === 'colima' && args[0] === 'status') return { status: 0, output: 'colima is running\n' };
    if (cmd === 'colima' && args[0] === 'ssh') return { status: 0, output: '/: 512 MiB (536870912 bytes) trimmed on /dev/vda1\n' };
    return { status: 1, output: 'unexpected' };
  };
  const d = cleanDocker({ suiteRunning: false, run: fakeRun, freeDiskGb: () => 20 });
  assert.equal(d.volumesRemoved, 2);
  const rmCall = dockerCalls.find(([c, a]) => c === 'docker' && a[0] === 'volume' && a[1] === 'rm');
  assert.deepEqual(rmCall[1], ['volume', 'rm', hex1, hex2]);
  assert.ok(!dockerCalls.some(([c, a]) => c === 'docker' && a.includes('prune') && a.includes('volume')), 'never bare docker volume prune');
  assert.ok(!dockerCalls.some(([c, a]) => c === 'docker' && a.includes('-a')), 'never docker image prune -a');

  const c = trimColima({ suiteRunning: false, run: fakeRun, freeDiskGb: () => 22 });
  assert.equal(c.trimmedBytes, 536870912);

  // Missing tools / timeout => one-line log, never throws
  const failRun = () => ({ status: null, output: 'timed out after 10 s' });
  const dFail = cleanDocker({ suiteRunning: false, run: failRun, freeDiskGb: () => 8 });
  const cFail = trimColima({ suiteRunning: false, run: failRun, freeDiskGb: () => 8 });
  assert.equal(dFail.lines.length, 1);
  assert.equal(cFail.lines.length, 1);
  assert.ok(dFail.lines[0].includes('DOCKER-CLEAN SKIPPED'));
  assert.ok(cFail.lines[0].includes('COLIMA-TRIM SKIPPED'));
});

test('Runner triggers auto diskClean on DISK-LOW with cooldown, alerts, and error resilience', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'diskclean-runner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = openStore(join(dir, 'board.db'));

  let freeGb = 5;
  let cleanCalls = 0;
  const runner = createRunner(store, {
    runsDir: join(dir, 'runs'),
    probes: { load: () => 1, freeDiskGb: () => freeGb },
    diskCleanCooldownMs: 60_000,
    diskClean: ({ now }) => {
      cleanCalls += 1;
      const beforeGb = freeGb;
      freeGb = 12;
      return { at: new Date(now).toISOString(), beforeGb, afterGb: freeGb, reclaimedGb: 7, lines: ['cleaned'] };
    },
  });

  // First tick on DISK-LOW runs cleanup
  const t0 = 1_000_000;
  const r1 = runner.tick(t0);
  assert.equal(cleanCalls, 1);
  assert.equal(r1.diskClean.reclaimedGb, 7);
  assert.ok(r1.alerts.some((a) => a.kind === 'DISK-CLEAN'));
  assert.equal(runner.status().lastDiskClean.reclaimedGb, 7);

  // Drop disk again within cooldown => skipped
  freeGb = 4;
  const r2 = runner.tick(t0 + 10_000);
  assert.equal(cleanCalls, 1);
  assert.equal(r2.diskClean, null);

  // After cooldown => runs again (via drain)
  const d1 = runner.drain(t0 + 61_000);
  assert.equal(cleanCalls, 2);
  assert.equal(d1.diskClean.afterGb, 12);
  assert.ok(!d1.blockers.some((b) => b.reason === 'DISK-LOW'), 'DISK-LOW cleared after cleanup freed space');

  // Resilience: throwing diskClean does not crash tick
  const runnerThrow = createRunner(store, {
    runsDir: join(dir, 'runs2'),
    probes: { load: () => 1, freeDiskGb: () => 3 },
    diskClean: () => { throw new Error('boom'); },
  });
  const r3 = runnerThrow.tick(t0);
  assert.equal(r3.diskClean.error, 'boom');
  assert.ok(r3.alerts.some((a) => a.kind === 'DISK-CLEAN' && a.message.includes('boom')));
});

test('cleanDisk full pass runs without throwing on empty inputs', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'diskclean-full-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const res = cleanDisk({
    repos: [],
    tmpDir: tmp,
    run: () => ({ status: 1, output: 'unavailable' }),
    freeDiskGb: () => 9.5,
  });
  assert.equal(res.beforeGb, 9.5);
  assert.equal(res.afterGb, 9.5);
  assert.ok(Array.isArray(res.lines) && res.lines.length >= 3);
});
