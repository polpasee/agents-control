import { createServer } from '../server.js';
import { openStore } from '../src/store.js';

// Stands in for the real Token Checkup so tests never run the CLIs. Every family reads 0% and was just read: a claim
// treats an unread or stale quota as a block, so a card of any family can start.
export const FAMILY_IDS = ['codex', 'claude', 'agy-gemini'];
export const freshCards = (percent = 0) => FAMILY_IDS.map((id) => ({ id, fiveHour: { percent }, sevenDay: { percent }, readAt: new Date().toISOString() }));
export const stubUsage = () => ({ refreshes: 0, get: () => ({ checkedAt: null, cards: freshCards() }), refresh() { this.refreshes += 1; } });

// A board of its own: claim takes the next todo from the whole store, so a shared one would not do.
export async function freshBoard(runner) {
  const store = openStore(':memory:');
  const usage = stubUsage();
  const server = createServer(store, usage, { get: () => ({ checkedAt: null, from: '2026-01-01', to: '2026-12-31', repositories: [], days: [], errors: [] }) }, runner);
  await new Promise((resolve) => server.listen(0, resolve));
  const url = `http://localhost:${server.address().port}/api`;
  const call = async (method, path, body) => {
    const res = await fetch(url + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: res.status === 204 ? null : await res.json() };
  };
  return { store, usage, call, url, close: () => server.close() };
}
