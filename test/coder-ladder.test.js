import test from 'node:test';
import assert from 'node:assert/strict';
import { nextCoder, coderForRound } from '../src/coder-ladder.js';

const pair = (model, effort) => ({ model, effort });

test('nextCoder raises effort first, then moves any model below Opus to Opus at medium', () => {
  assert.deepEqual(nextCoder(pair('claude-sonnet-5-6', 'low')), pair('claude-sonnet-5-6', 'medium'));
  assert.deepEqual(nextCoder(pair('claude-sonnet-5-6', 'medium')), pair('claude-sonnet-5-6', 'high'));
  assert.deepEqual(nextCoder(pair('claude-sonnet-5-6', 'high')), pair('claude-opus-5-6', 'medium'));
  for (const model of ['claude-haiku-5-5', 'gpt-6.2-sol', 'gpt-6.3-astra', 'gemini-4-neon', 'gemini-4-hydrogen']) {
    assert.deepEqual(nextCoder(pair(model, 'high')), pair('claude-opus-5-6', 'medium'));
  }
  assert.deepEqual(nextCoder(pair('gpt-6.2-sol', 'xhigh')), pair('claude-opus-5-6', 'medium'));
});

test('nextCoder stops at the top of the ladder', () => {
  assert.deepEqual(nextCoder(pair('claude-opus-5-6', 'high')), pair('claude-opus-5-6', 'high'));
  assert.deepEqual(nextCoder(pair('claude-opus-5-5', 'max')), pair('claude-opus-5-5', 'max'));
  assert.deepEqual(nextCoder(pair('claude-fable-5-2', 'high')), pair('claude-fable-5-2', 'high'));
  assert.deepEqual(nextCoder(pair('', 'high')), pair('', 'high'));
  assert.deepEqual(nextCoder(pair('claude-opus-5-6', 'low')), pair('claude-opus-5-6', 'medium'));
});

test('coderForRound: round 1 uses the card, then one step per round (sonnet:low -> R5 opus:high, neon:medium -> R3 opus:medium)', () => {
  const card = { codingModel: 'claude-sonnet-5-6', codingEffort: 'low' };
  assert.deepEqual([1, 2, 3, 4, 5].map((r) => Object.values(coderForRound(card, r)).join(':')),
    ['claude-sonnet-5-6:low', 'claude-sonnet-5-6:medium', 'claude-sonnet-5-6:high', 'claude-opus-5-6:medium', 'claude-opus-5-6:high']);
  const neon = { codingModel: 'gemini-4-neon', codingEffort: 'medium' };
  assert.deepEqual([1, 2, 3, 4, 5].map((r) => Object.values(coderForRound(neon, r)).join(':')),
    ['gemini-4-neon:medium', 'gemini-4-neon:high', 'claude-opus-5-6:medium', 'claude-opus-5-6:high', 'claude-opus-5-6:high']);
});
