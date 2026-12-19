import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshBoard } from './helpers.js';

const NAME = 'example/demo-app';
const FULL = { path: '/work/demo-app', gates: { quick: 'npm test', fast: 'npm run ci:fast' }, ciPath: '/work/demo-app-ci', envFile: '.env', migrate: 'npm run migrate' };
const MIN = { path: '/work/demo-app', gates: {}, ciPath: null, envFile: null, migrate: null };
const patch = (board, repositories) => board.call('PATCH', '/settings', { repositories });

test('repositories start empty and PATCH adds, replaces whole, keeps unsent and removes with null', async () => {
  const board = await freshBoard();
  try {
    assert.deepEqual((await board.call('GET', '/settings')).body.repositories, {});
    const added = await patch(board, { [NAME]: FULL, 'a/b': { path: '/x' } });
    assert.equal(added.status, 200);
    assert.deepEqual(added.body.repositories, { [NAME]: FULL, 'a/b': { ...MIN, path: '/x' } });

    // a profile sent replaces that repo's whole profile; the repo not sent stays
    const replaced = await patch(board, { [NAME]: { path: '/other', gates: { full: 'make test' } } });
    assert.deepEqual(replaced.body.repositories[NAME], { ...MIN, path: '/other', gates: { full: 'make test' } });
    assert.deepEqual(replaced.body.repositories['a/b'], { ...MIN, path: '/x' });

    const removed = await patch(board, { [NAME]: null });
    assert.deepEqual(Object.keys(removed.body.repositories), ['a/b']);
    assert.deepEqual((await board.call('GET', '/settings')).body.repositories, { 'a/b': { ...MIN, path: '/x' } });
  } finally { board.close(); }
});

test('a PATCH with only repositories leaves limits, models and queueLimit untouched', async () => {
  const board = await freshBoard();
  try {
    await board.call('PATCH', '/settings', { limits: { coding: 2 }, queueLimit: 3 });
    const before = (await board.call('GET', '/settings')).body;
    const after = (await patch(board, { [NAME]: { path: '/work/demo-app' } })).body;
    assert.deepEqual({ ...after, repositories: {} }, { ...before, repositories: {} });
    assert.equal((await board.call('PATCH', '/settings', {})).status, 400);
  } finally { board.close(); }
});

test('invalid repositories are refused with 400 and store nothing', async () => {
  const board = await freshBoard();
  try {
    const bad = [
      ['bad name', { 'no-slash': { path: '/x' } }],
      ['name with space', { 'a/b c': { path: '/x' } }],
      ['relative path', { [NAME]: { path: 'work/demo-app' } }],
      ['missing path', { [NAME]: { gates: {} } }],
      ['unknown gate', { [NAME]: { path: '/x', gates: { deploy: 'x' } } }],
      ['empty command', { [NAME]: { path: '/x', gates: { quick: '' } } }],
      ['non-string command', { [NAME]: { path: '/x', gates: { quick: 1 } } }],
      ['relative ciPath', { [NAME]: { path: '/x', ciPath: 'ci' } }],
      ['absolute envFile', { [NAME]: { path: '/x', envFile: '/etc/.env' } }],
      ['.. envFile', { [NAME]: { path: '/x', envFile: '../.env' } }],
      ['empty migrate', { [NAME]: { path: '/x', migrate: '' } }],
      ['unknown key', { [NAME]: { path: '/x', extra: 1 } }],
      ['non-object profile', { [NAME]: 'x' }],
      ['repositories not an object', [NAME]],
    ];
    for (const [why, repositories] of bad) {
      assert.equal((await patch(board, repositories)).status, 400, why);
    }
    // one bad entry refuses the whole PATCH
    assert.equal((await patch(board, { [NAME]: { path: '/x' }, 'a/b': { path: 'rel' } })).status, 400);
    assert.deepEqual((await board.call('GET', '/settings')).body.repositories, {});
  } finally { board.close(); }
});
