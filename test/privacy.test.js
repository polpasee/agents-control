import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'privacy-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (path, body) => writeFileSync(join(cwd, path), body);
  git('init', '-qb', 'main');
  git('config', 'user.email', 'dev@example.com');
  git('config', 'user.name', 'Dev');
  write('.git/privacy-terms', 'HiddenFixture\n');
  mkdirSync(join(cwd, 'scripts'));
  copyFileSync(join(root, 'scripts/privacy.mjs'), join(cwd, 'scripts/privacy.mjs'));
  cpSync(join(root, '.privacy-hooks'), join(cwd, '.privacy-hooks'), { recursive: true });
  const scan = (mode, input) => spawnSync(process.execPath, ['scripts/privacy.mjs', mode], { cwd, input, encoding: 'utf8' });
  return { git, write, scan, cwd };
}

test('privacy checks drafts without printing private values', (t) => {
  const { scan } = fixture(t);
  for (const value of ['hiddenfixture', '/Users/' + 'private-user/src', 'name@' + 'corp.test', '10.' + '22.33.44',
    'https://example.org/?token=' + 'a'.repeat(48), 'ghp_' + 'abC123'.repeat(6)]) {
    const r = scan('text', value);
    assert.equal(r.status, 1, r.stderr);
    assert.ok(!r.stderr.includes(value));
  }
  assert.equal(scan('text', 'Demo dev@example.com on 127.0.0.1, GitHub <noreply@github.com>').status, 0);
});

test('hooks check staged bytes, blocked paths and commit messages independently of the working copy', (t) => {
  const { git, write } = fixture(t);
  git('config', 'core.hooksPath', '.privacy-hooks');
  write('file', 'HiddenFixture');
  git('add', 'file');
  write('file', 'safe');
  assert.throws(() => git('commit', '-m', 'safe'), /private term/i);
  git('add', 'file');
  assert.throws(() => git('commit', '-m', 'HiddenFixture'), /private term/i);
  write('.env.example', 'KEY=');
  git('add', '.env.example');
  git('commit', '-m', 'safe');
  write('.env.production', 'KEY=');
  git('add', '-f', '.env.production');
  assert.throws(() => git('commit', '-m', 'safe'), /private file/i);
});

test('pre-push checks intermediate commits on a new branch and permits a clean update', (t) => {
  const { git, write, cwd } = fixture(t);
  const remote = join(cwd, 'remote.git');
  git('init', '-q', '--bare', remote);
  git('remote', 'add', 'origin', remote);
  write('file', 'safe');
  git('add', 'file');
  git('commit', '-qm', 'first');
  git('config', 'core.hooksPath', '.privacy-hooks');
  git('push', 'origin', 'main');
  git('switch', '-qc', 'feature');
  git('config', '--unset', 'core.hooksPath');
  write('file', 'HiddenFixture');
  git('commit', '-qam', 'temporary');
  write('file', 'safe');
  git('commit', '-qam', 'removed');
  git('config', 'core.hooksPath', '.privacy-hooks');
  assert.throws(() => git('push', 'origin', 'feature'), /private term/i);
  assert.equal(git('ls-remote', 'origin', 'refs/heads/feature'), '');
});

test('drafts must pass before gh receives the exact PR title, body or comment', (t) => {
  const { cwd, write } = fixture(t);
  write('gh', '#!/bin/sh\necho "gh called $*"\ncat\n');
  execFileSync('chmod', ['+x', 'gh'], { cwd });
  const send = (args, input) => spawnSync(process.execPath, ['scripts/privacy.mjs', 'pr', ...args], {
    cwd, encoding: 'utf8', input, env: { ...process.env, PATH: cwd + ':' + process.env.PATH },
  });
  for (const args of [['create'], ['edit', '12'], ['comment', '12']]) {
    const bad = send(args, 'Safe title\nHiddenFixture');
    assert.equal(bad.status, 1);
    assert.doesNotMatch(bad.stdout + bad.stderr, /gh called|HiddenFixture/);
    const ok = send(args, 'Release\nSummary');
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /gh called pr .+ --body-file -\n(Release\n)?Summary$/);
  }
});

test('CI scans PR text and all new commits even when the final tree is clean', (t) => {
  const { git, write, cwd } = fixture(t);
  write('file', 'first');
  git('add', 'file');
  git('commit', '-qm', 'initial');
  const base = git('rev-parse', 'HEAD');
  const ci = (title) => {
    const pr = { title, body: '', base: { sha: base }, head: { ref: 'feature', sha: git('rev-parse', 'HEAD') } };
    write('event.json', JSON.stringify({ pull_request: pr }));
    return spawnSync(process.execPath, ['scripts/privacy.mjs', 'ci'], {
      cwd, encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_PATH: join(cwd, 'event.json') },
    });
  };
  git('-c', 'user.email=noreply@github.com', 'commit', '-qm', 'merged', '--allow-empty');
  assert.equal(ci('Clean').status, 0);
  assert.match(ci('HiddenFixture').stderr, /private term/i);
  git('commit', '-qm', 'HiddenFixture', '--allow-empty');
  git('commit', '-qm', 'clean', '--allow-empty');
  assert.match(ci('Clean').stderr, /private term in commit/i);
});
