import test from 'node:test';
import assert from 'node:assert/strict';
import { nextCoder, coderForRound } from '../src/coder-ladder.js';

const pair = (model, effort) => ({ model, effort });

test('nextCoder raises effort first, then the model with effort back at low', () => {
  assert.deepEqual(nextCoder(pair('claude-sonnet-5-6', 'low')), pair('claude-sonnet-5-6', 'medium'));
  assert.deepEqual(nextCoder(pair('claude-sonnet-5-6', 'medium')), pair('claude-sonnet-5-6', 'high'));
  assert.deepEqual(nextCoder(pair('claude-sonnet-5-6', 'high')), pair('claude-opus-5-6', 'low'));
  assert.deepEqual(nextCoder(pair('gpt-6.2-sol', 'high')), pair('gpt-6.3-astra', 'low'));
  assert.deepEqual(nextCoder(pair('gemini-4-neon', 'high')), pair('gemini-4-hydrogen', 'low'));
});

test('nextCoder stops at the top of the ladder', () => {
  assert.deepEqual(nextCoder(pair('claude-opus-5-6', 'high')), pair('claude-opus-5-6', 'high'));
  assert.deepEqual(nextCoder(pair('gpt-6.3-astra', 'high')), pair('gpt-6.3-astra', 'high'));
  assert.deepEqual(nextCoder(pair('gemini-4-hydrogen', 'high')), pair('gemini-4-hydrogen', 'high'));
  assert.deepEqual(nextCoder(pair('claude-opus-5-6', 'low')), pair('claude-opus-5-6', 'medium'));
});

test('coderForRound: round 1 uses the card, then one step per round (sonnet:low -> R5 opus:medium)', () => {
  const card = { codingModel: 'claude-sonnet-5-6', codingEffort: 'low' };
  assert.deepEqual([1, 2, 3, 4, 5].map((r) => Object.values(coderForRound(card, r)).join(':')),
    ['claude-sonnet-5-6:low', 'claude-sonnet-5-6:medium', 'claude-sonnet-5-6:high', 'claude-opus-5-6:low', 'claude-opus-5-6:medium']);
});
