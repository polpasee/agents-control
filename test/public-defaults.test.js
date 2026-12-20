import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { openStore } from '../src/store.js';
import { createRuntime } from '../server.js';
import { agentEnv } from '../src/runner.js';
import { createAuth } from '../src/auth.js';

async function board(t, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'board-safe-'));
  const store = openStore(':memory:');
  store.setConfig('scheduler', { drain: { enabled: true } });
  store.updateSettings({ models: { codex: false, claude: false, 'agy-gemini': false } });
  const server = createRuntime(store, env, join(dir, 'runs'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  const call = (path, body) => fetch('http://127.0.0.1:' + server.address().port + '/api/' + path,
    body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  return { call, store };
}

test('default start leaves stored automation dormant and allows manual cards', async t => {
  const { call, store } = await board(t, { CT_ENABLE_DISK_CLEAN: '1' });
  assert.equal((await (await call('runner')).json()).enabled, false);
  assert.equal((await call('tasks', { title: 'Example' })).status, 201);
  for (const path of ['tasks/example/run', 'scheduler/drain/run', 'disk-clean']) {
    assert.equal((await call(path, {})).status, 501);
  }
  assert.equal(store.getConfig('scheduler').drain.enabled, true);
});

test('runner opt-in does not enable host cleanup', async t => {
  const { call } = await board(t, { CT_ENABLE_RUNNER: '1' });
  assert.equal((await (await call('runner')).json()).enabled, true);
  assert.equal((await call('disk-clean', {})).status, 403);
});

test('agent environment omits unrelated secrets and server controls', () => {
  assert.deepEqual(agentEnv({ PATH: '/bin', DATABASE_URL: 'demo', GH_TOKEN: 'demo', CT_ENABLE_RUNNER: '1', OTHER_SECRET: 'demo' }, {}), { PATH: '/bin' });
});

test('pairing codes expire, are single use and sessions are revoked on rotation', () => {
  let now = 0;
  const store = openStore(':memory:');
  const auth = createAuth(store, () => now);
  const bearer = store.getConfig('tokens').read;
  const req = headers => ({ headers, socket: { remoteAddress: '127.0.0.1', encrypted: true } });
  const links = auth.links(6002, ['192.0.2.1']);
  assert.match(links.read[0], /^https:.*\/pair#/);
  assert.ok(!links.read[0].includes(bearer));
  const code = links.read[0].split('#')[1];
  const cookie = auth.pair(code);
  assert.match(cookie, /HttpOnly; Secure; SameSite=Strict/);
  assert.equal(auth.pair(code), null);
  assert.equal(auth.check(req({ cookie })).level, 'read');
  assert.equal(auth.check(req({})).level, null);
  now += 6 * 60_000;
  assert.equal(auth.pair(links.write[0].split('#')[1]), null);
  const session = auth.pair(auth.links(6002, ['192.0.2.1']).write[0].split('#')[1]);
  assert.equal(auth.check(req({ cookie: session })).level, 'write');
  now += 12 * 3600_000 - 6 * 60_000;
  assert.equal(auth.check(req({ cookie })).level, null);
  assert.equal(auth.check(req({ cookie: session })).level, 'write');
  auth.rotate();
  assert.equal(auth.check(req({ cookie: session })).level, null);
  assert.equal(auth.check(req({ authorization: 'Bearer ' + bearer })).level, null);
  assert.notEqual(store.getConfig('tokens').read, bearer);
});

test('local admin endpoints reject cross-origin requests and rotation replaces tokens', async t => {
  const { call, store } = await board(t);
  const response = await call('auth');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await response.json()).read, []);
  const old = store.getConfig('tokens');
  const cross = await fetch(response.url + '/rotate', {
    method: 'POST', headers: { origin: 'https://example.org', 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(cross.status, 403);
  assert.deepEqual(store.getConfig('tokens'), old);
  assert.equal((await call('auth/rotate', {})).status, 204);
  assert.notEqual(store.getConfig('tokens').write, old.write);
  assert.equal((await call('auth/pair', {})).status, 403);
});

test('HTTPS access requires pairing, enforces read-only grants and revokes existing credentials', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'board-tls-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-days', '1',
    '-keyout', 'key.pem', '-out', 'cert.pem'], { cwd: dir, stdio: 'ignore' });
  const cert = readFileSync(join(dir, 'cert.pem'));
  const server = createRuntime(openStore(':memory:'), {}, dir, { cert, key: readFileSync(join(dir, 'key.pem')) });
  for (const s of [server, server.phone]) {
    await new Promise(resolve => s.listen(0, '127.0.0.1', resolve));
    t.after(() => { s.closeAllConnections(); s.close(); });
  }
  const local = 'http://127.0.0.1:' + server.address().port + '/api/auth';
  const phone = (path, headers = {}, body) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.phone.address().port, agent: false, ca: cert, servername: 'localhost',
      path, method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...headers } }, res => {
      res.resume();
      resolve({ status: res.statusCode, cookie: res.headers['set-cookie']?.[0].split(';')[0] });
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  const { tokens, read } = await (await fetch(local)).json();
  const bearer = { authorization: 'Bearer ' + tokens.write };
  assert.equal((await phone('/api/tasks')).status, 401);
  assert.equal((await phone('/api/tasks', bearer)).status, 200);
  assert.equal((await phone('/api/auth', bearer)).status, 403);
  assert.equal((await phone('/api/health', bearer)).status, 403);
  assert.equal((await phone('/api/audit', bearer)).status, 403);
  assert.equal((await phone('/api/auth/rotate', bearer, {})).status, 403);
  if (read.length) {
    const grant = { code: new URL(read[0]).hash.slice(1) };
    const { cookie } = await phone('/api/auth/pair', {}, grant);
    assert.equal((await phone('/api/auth/pair', {}, grant)).status, 401);
    assert.equal((await phone('/api/tasks', { cookie })).status, 200);
    assert.equal((await phone('/api/tasks', { cookie }, { title: 'Demo' })).status, 403);
  }
  await fetch(local + '/rotate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal((await phone('/api/tasks', bearer)).status, 401);
});
