// Rework escalation: from the 2nd round on, a failing card's Coder moves up one step per round.
// The card's own model goes low -> medium -> high; past high the Coder becomes Opus at medium, then high.
// Opus and Fable have no model above them, and an empty model is the CLI's default: at high these stay.
const EFFORT_UP = { low: 'medium', medium: 'high' };
const TOP_MODEL = /^claude-(opus|fable)/;

export function nextCoder({ model, effort }) {
  if (EFFORT_UP[effort || 'low']) return { model, effort: EFFORT_UP[effort || 'low'] };
  if (!model || TOP_MODEL.test(model)) return { model, effort };
  return { model: 'claude-opus-5-6', effort: 'medium' };
}

// The Coder a round runs with: round 1 uses the card's pair, each later round one step above the one before.
export function coderForRound(card, round) {
  let pair = { model: card.codingModel, effort: card.codingEffort };
  for (let r = 2; r <= round; r += 1) pair = nextCoder(pair);
  return pair;
}
