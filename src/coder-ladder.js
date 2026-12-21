// Rework escalation: from the 2nd round on, a failing card's Coder moves up one step per round.
// Effort goes low -> medium -> high; at high the model moves up one level and effort restarts at low
// (a provisional rule: the owner tunes it once data is in). At the top of both, the pair stays.
const EFFORT_UP = { low: 'medium', medium: 'high' };
const MODEL_UP = [
  [/^claude-sonnet(-.*)?$/, 'claude-opus-5-6'],
  [/^gpt-[\d.]+-sol$/, 'gpt-6.3-astra'],
  [/^gemini-4-neon$/, 'gemini-4-hydrogen'],
];

export function nextCoder({ model, effort }) {
  if (EFFORT_UP[effort || 'low']) return { model, effort: EFFORT_UP[effort || 'low'] };
  for (const [re, to] of MODEL_UP) if (re.test(model ?? '')) return { model: model.replace(re, to), effort: 'low' };
  return { model, effort };
}

// The Coder a round runs with: round 1 uses the card's pair, each later round one step above the one before.
export function coderForRound(card, round) {
  let pair = { model: card.codingModel, effort: card.codingEffort };
  for (let r = 2; r <= round; r += 1) pair = nextCoder(pair);
  return pair;
}
