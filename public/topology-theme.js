// The Control Room Topology card's space theme, in one place: the 3D canvas takes these colours from here and the 2D graph
// / card CSS (public/style.css, `.cr-topo-card`) repeats the same hex values. No purple anywhere (the owner rejected it).

export const SPACE = {
  // The hub is a star: white-gold core, gold glow and ripples.
  sunCore: ['#fffbea', '#ffd677', '#f59e0b'], sunStroke: '#fff1c2', sunGlow: '#ffd27a', sunRipple: '#fcd34d', sunLabel: '#ffe3a3', sunLogo: '#4a2503',
  arc: ['#fff1c2', '#fbbf24', '#7dd3fc'],
  request: '#fff4d6', result: '#bae6fd', // particles: a request leaves the hub bright, its result comes back dim
  agent: '#22d3ee', subagent: '#e2e8f0', tool: '#b7f34a', fail: '#f87171', hint: '#71717a',
  agentCore: '#062a31', subagentCore: '#1e293b',
};

// Card colours by state: ice blue while it works, amber while it is verified, grey dashed while it waits, green when it is a PR.
const ICE = { key: 'ice', color: '#7dd3fc', ring: '#bae6fd', core: ['#0c3554', '#04121f'], label: '#e0f2fe' };
const AMBER = { key: 'amber', color: '#fbbf24', ring: '#fcd34d', core: ['#5a3f0a', '#1d1404'], label: '#fff3c4' };
const QUEUED = { key: 'queued', color: '#71717a', ring: '#a1a1aa', core: ['#16171d', '#0d0e14'], label: '#a1a1aa' };
const DONE = { key: 'done', color: '#4ade80', ring: '#86efac', core: ['#0b3a22', '#04170d'], label: '#dcfce7' };
export const PHASE = { todo: QUEUED, explore: ICE, plan: ICE, implement: ICE, verify: AMBER, pr: DONE };
export const phaseOf = (status) => PHASE[status] ?? ICE;

// The board keeps no per-card percentage: the progress ring shows how far along the workflow the card is.
const PROGRESS = { todo: 0, explore: 0.2, plan: 0.4, implement: 0.6, verify: 0.8, pr: 1 };
export const progressOf = (status) => PROGRESS[status] ?? 0;

// True for a hex colour in the indigo/violet/purple hues.
export function isPurple(hex) {
  const n = parseInt(hex.replace('#', '').slice(0, 6), 16);
  const [r, g, b] = [n >> 16, (n >> 8) & 255, n & 255].map((x) => x / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  if (d < 0.08) return false; // grey
  const h = (max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4) * 60;
  return h >= 220 && h <= 325;
}

// Three layers of stars (white / pale blue / warm tints) as box-shadow lists for 1px dots, from a seeded generator: the same
// sky every time, built once, never redrawn. Each layer twinkles at its own rate in CSS.
export function skyShadows(w, h, seed = 7) {
  let s = seed;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const layer = (count, spread, alpha) => Array.from({ length: count }, () => {
    const r = rnd();
    const tint = r < 0.15 ? '255,228,180' : r < 0.35 ? '186,230,253' : '255,255,255';
    return `${Math.round(rnd() * w)}px ${Math.round(rnd() * h)}px 0 ${spread}px rgba(${tint},${(alpha * (0.45 + rnd() * 0.55)).toFixed(2)})`;
  }).join(',');
  return [layer(220, 0, 0.75), layer(70, 0.5, 0.9), layer(16, 1, 1)];
}
