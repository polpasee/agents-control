// Optional Chrome checks. All tasks, agent actions and phone sessions are local fixtures.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../server.js';
import { createScheduler } from '../src/scheduler.js';
import { openStore } from '../src/store.js';
import { stubUsage } from '../test/helpers.js';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');
const axe = require.resolve('axe-core/axe.min.js');
const scratch = mkdtempSync(join(tmpdir(), 'board-check-'));
const store = openStore(':memory:');
const jobs = createScheduler(store, {}, { autoStart: false });
let launches = 0;
const runner = {
  status: () => ({ enabled: true, running: 0, paused: 0, load: 2, maxLoad: 10, alerts: [], quota: [], claim: { blockers: [], skipped: {} } }),
  refreshIfStale: () => null,
  previewDrain: () => ({ plan: [{ action: 'review', title: 'Example review', id: 'sample', target: { pullRequestNumber: 1, head: 'a'.repeat(40) } }], blockers: [], skipped: [] }),
  drain() {
    launches++;
    return { reviews: ['sample'], verifies: [], reworks: [], started: [], quotaStops: [], skipped: [] };
  },
};
const errors = [];
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
let browser, server;
try {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1', '-keyout', 'key.pem', '-out', 'cert.pem'], { cwd: scratch, stdio: 'ignore' });
  const cert = readFileSync(join(scratch, 'cert.pem'));
  const key = readFileSync(join(scratch, 'key.pem'));
  const pin = createHash('sha256').update(new X509Certificate(cert).publicKey.export({ format: 'der', type: 'spki' })).digest('base64');
  server = createServer(store, stubUsage(), { get: () => ({ days: [], errors: [], checkedAt: null }) }, runner, jobs, { cert, key });
  const local = 'http://127.0.0.1:' + await listen(server);
  const phone = 'https://127.0.0.1:' + await listen(server.phone);
  browser = await chromium.launch({ channel: 'chrome', args: ['--ignore-certificate-errors-spki-list=' + pin] });
  async function page(width, mobile = false) {
    const p = await browser.newPage({ viewport: { width, height: 840 }, isMobile: mobile, hasTouch: mobile, reducedMotion: 'reduce' });
    p.setDefaultTimeout(15000);
    p.on('pageerror', e => errors.push(e.name));
    return p;
  }
  const fits = async p => assert.equal(await p.evaluate(() => document.documentElement.scrollWidth), p.viewportSize().width);
  const save = '#task-form [type=submit]';
  const auth = local + '/api/auth';
  const { read, write } = await (await fetch(auth)).json();
  for (const [width, link, viewOnly] of [[390, write[0], false], [320, read[0], true]]) {
    const p = await page(width, true);
    await p.goto(phone + '/pair' + new URL(link).hash);
    await p.waitForSelector('#connection[data-state=online]');
    assert.equal(await p.isVisible('#readonly'), viewOnly);
    if (viewOnly) {
      assert.equal(await p.evaluate(async () => (await fetch('/api/tasks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status), 403);
      await p.waitForSelector('.card');
      await fetch(auth + '/rotate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      await p.getByText(/expired or was revoked/).waitFor();
      assert.equal(await p.locator('.card').count(), 0);
    } else {
      await p.click('#example-task');
      assert.equal(store.list().length, 0);
      assert.ok(await p.inputValue('input[name=title]'));
      await p.fill('input[name=title]', 'Example original');
      await p.click(save);
      await p.waitForSelector('.card');
      assert.equal(store.list().length, 1);
    }
    await fits(p);
    await p.close();
    console.log('HTTPS', width, viewOnly ? 'read-only and revoked' : 'editable example');
  }
  const original = store.list()[0];
  for (let i = 2; i <= 45; i++) store.create({ title: 'Sample ' + i });
  const p = await page(1440);
  const view = name => p.click('[data-view=' + name + ']');
  const tab = name => p.click('button[data-stab=' + name + ']');
  async function scan(name) {
    await fits(p);
    const issues = await p.evaluate(async () => {
      const runOnly = { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] };
      const result = await window.axe.run(document, { runOnly });
      return result.violations.map(v => [v.id, v.nodes.map(n => n.target)]);
    });
    assert.deepEqual(issues, [], name + ' ' + JSON.stringify(issues));
    console.log(name, 'OK');
  }
  await p.goto(local);
  await p.waitForSelector('.card');
  await p.click('[data-new-task]:visible');
  await p.fill('input[name=title]', 'Sample 46');
  await p.click(save);
  await p.locator('.card').filter({ hasText: 'Sample 46' }).first().waitFor();
  assert.equal(store.list().length, 46);
  await p.fill('#task-search', 'Example original');
  await p.waitForSelector('.card[data-id="' + original.id + '"]');
  await p.fill('#task-search', '');
  console.log('Card 46 and search OK');
  store.updateSettings({ repositories: { 'demo/web': { path: '/demo' } } });
  const logPath = join(scratch, 'example.log');
  writeFileSync(logPath, '');
  for (const status of ['running', 'paused', 'failed']) {
    const t = store.create({ title: 'Example ' + status, status: 'verify', repository: 'demo/web' });
    store.saveRun({ id: status, kind: 'verifier', agentId: 'sample', taskId: t.id, status, startedAt: t.updatedAt, logPath });
  }
  store.create({ title: 'Waiting sample', status: 'verify' });
  const labels = ['Waiting for verification', 'Verifier running', 'Verifier paused'];
  const hour = Math.floor(Date.now() / 3600000);
  [100, 120, 150].forEach((peak, i) => store.saveHealth(hour - 2 + i, 10, 0, peak, 0));
  await p.reload();
  await p.addScriptTag({ path: axe });
  await p.waitForSelector('.card');
  assert.equal(await p.evaluate(() => getComputedStyle(document.documentElement).colorScheme), 'dark');
  for (const label of labels) assert.ok((await p.innerText('#board')).includes(label));
  await scan('Kanban');
  for (const status of ['running', 'paused', 'failed']) {
    await p.locator('.card').filter({ hasText: 'Example ' + status }).first().click();
    await p.waitForSelector('#log-status[data-run=' + status + ']');
    await p.focus('#detail-tab');
    await p.keyboard.press('ArrowRight');
    await p.waitForSelector('#log-tab:focus[aria-selected=true]');
    assert.ok(await p.evaluate(() => getComputedStyle(document.activeElement).outlineStyle !== 'none'));
    await p.keyboard.press('ArrowLeft');
    await p.waitForSelector('#detail-tab:focus[aria-selected=true]');
    await scan(status);
    await p.keyboard.press('Escape');
  }
  await view('control');
  await p.waitForSelector('#cr-stats b');
  await p.waitForSelector('#health-warning');
  for (const label of labels) assert.ok((await p.innerText('#work-list')).includes(label));
  await scan('Control Room');
  await p.click('#operations > summary');
  await p.waitForSelector('#audit-list li');
  assert.match(await p.innerText('#health-chart'), /Latest 150 MB/);
  await p.click('#health-chart + details summary');
  await p.keyboard.press('Tab');
  await p.waitForSelector('#health-hours:focus');
  await p.focus('#audit-list');
  await p.waitForSelector('#audit-list:focus');
  await scan('History');
  await p.fill('#audit-task', original.id.slice(0, 8));
  await p.selectOption('#audit-action', 'created');
  await p.click('#audit-filters [type=submit]');
  await p.waitForSelector('#audit-list li:only-child');
  assert.ok((await p.innerText('#audit-list')).includes(original.id.slice(0, 8)));
  await view('performance');
  await p.waitForSelector('.kpi-tile');
  await scan('Performance');
  await p.route('**/api/settings', r => r.fulfill({ status: 503, json: { error: 'Unavailable' } }));
  await view('setting');
  await p.waitForSelector('#connection[data-state=degraded]');
  assert.ok(await p.isDisabled('#settings-form [type=submit]'));
  await p.unroute('**/api/settings');
  await p.waitForSelector('#settings-form [type=submit]:enabled');
  await p.waitForSelector('#connection[data-state=online]');
  assert.match(await p.innerText('.setup-guide'), /manual tracking/);
  assert.match(await p.innerText('#setup-checks'), /Missing gates/);
  await p.click('.glossary summary');
  assert.equal(await p.locator('.glossary dt').count(), 6);
  await scan('Settings');
  await tab('repos');
  await scan('Repositories');
  await tab('scheduler');
  await p.waitForSelector('#scheduler-grid input');
  for (const name of ['Run Drain once', 'Run check-up']) assert.equal(await p.getByRole('button', { name, exact: true }).count(), 1);
  await scan('Scheduler');
  await p.click('#dry-run');
  await p.waitForSelector('#dry-run-result:text("Review & merge")');
  const preview = async () => {
    await p.click('[data-run-job=drain]');
    await p.waitForSelector('#run-confirm:enabled');
    assert.match(await p.innerText('#run-plan'), /Review & merge/);
  };
  await preview();
  await scan('Confirmation');
  await p.click('#run-cancel');
  await preview();
  assert.equal(launches, 0);
  await p.click('#run-confirm');
  await p.waitForSelector('#run-once', { state: 'hidden' });
  assert.equal(launches, 1);
  for (const width of [1280, 390, 320]) {
    await p.setViewportSize({ width, height: 840 });
    await fits(p);
    for (const button of await p.locator('[data-run-job]').all()) {
      const box = await button.boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= width);
    }
    await view('control');
    await p.waitForSelector('#control-summary b');
    assert.ok(await p.evaluate(() => {
      const [card, summary] = ['#cr-topo-card', '#control-summary'].map(s => document.querySelector(s).getBoundingClientRect());
      return summary.left >= card.left && summary.right <= card.right && summary.top >= card.top && summary.bottom <= card.bottom;
    }));
    await fits(p);
    await view('kanban');
    await fits(p);
    await view('setting');
    await tab('scheduler');
    await p.waitForSelector('#scheduler-grid input');
    console.log('Layout', width, 'OK');
  }
  await tab('api');
  await scan('API');
  await p.setViewportSize({ width: 1440, height: 840 });
  await p.locator('button[data-stab]').first().click();
  const field = 'input[name=queueLimit]';
  await p.fill(field, '7');
  await p.waitForResponse(r => r.url().endsWith('/api/usage'));
  assert.equal(await p.inputValue(field), '7');
  assert.deepEqual(errors, []);
  console.log('Settings recovery and unsaved edits OK');
} finally {
  await browser?.close();
  jobs.close();
  for (const s of [server, server?.phone]) {
    s?.closeAllConnections();
    s?.close();
  }
  rmSync(scratch, { recursive: true, force: true });
}
