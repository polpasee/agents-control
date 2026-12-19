import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openStore } from '../src/store.js';

test('openStore waits for another process\'s write lock instead of failing with "database is locked"', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'store-busy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'board.db');
  openStore(db);
  const locked = join(dir, 'locked');
  const holder = spawn(process.execPath, ['-e', `
const { DatabaseSync } = require('node:sqlite');
const { writeFileSync } = require('node:fs');
const db = new DatabaseSync(process.argv[1]);
db.exec('BEGIN EXCLUSIVE');
writeFileSync(process.argv[2], '');
setTimeout(() => db.exec('COMMIT'), 300);
`, db, locked], { stdio: 'inherit' });
  const exited = new Promise((resolve) => holder.once('exit', resolve));
  for (let i = 0; i < 500 && !existsSync(locked); i++) await delay(10);
  assert.ok(existsSync(locked), 'the holder process took the lock');
  const task = openStore(db).create({ title: 'written while another process held the lock' });
  assert.equal(openStore(db).get(task.id).title, 'written while another process held the lock');
  assert.equal(await exited, 0);
});
