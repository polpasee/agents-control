// The Control Room's 3D agent topology, drawn on a canvas with no library: the board in the centre, its cards on a sphere
// around it, each card's agents further out, each agent's sub-agents and tools around the agent. It turns by itself;
// drag to turn it, scroll to zoom, double-click to reset. A live spoke carries a moving spark; a tool called in the
// last few calls glows. Nodes glide to their new place when the model changes.
//
// setModel({ nodes: [{ id, kind: 'hub'|'task'|'agent'|'subagent'|'tool', parent, label, sub, color, size, live, recent, payload }] })

import { SPACE } from './topology-theme.js';

const DIST = { task: 250, agent: 150, subagent: 115, tool: 85 };
const SPREAD = { agent: 0.6, subagent: 0.95, tool: 1.25 };
const HOME = { yaw: 0.6, pitch: -0.62, zoom: 1 }; // the camera's start: looking down on the orbit of cards

// '#rrggbb' -> 'rgba(r,g,b,a)' (every colour the model carries is a hex).
const hexA = (hex, a) => {
  if (hex[0] !== '#') return hex;
  const n = parseInt(hex.slice(1, 7), 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
};

const v = {
  add: (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]],
  sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
  mul: (a, k) => [a[0] * k, a[1] * k, a[2] * k],
  len: (a) => Math.hypot(a[0], a[1], a[2]) || 1,
  norm: (a) => v.mul(a, 1 / v.len(a)),
  cross: (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
};

// Particle speed from the age (ms) of a card's last log line: 0-5 min 4x, 5-15 3x, 15-60 2x, 60-120 1x, over 120 stopped. No log (null): 1x.
export function logSpeed(ageMs) {
  if (ageMs === null || ageMs === undefined) return 1;
  const min = ageMs / 60000;
  return min < 5 ? 4 : min < 15 ? 3 : min < 60 ? 2 : min < 120 ? 1 : 0;
}

// How far (px) to move content spanning [top, bottom] so its centre sits at the middle of band [b0, b1].
export function centreShift([b0, b1], [top, bottom]) {
  return (b0 + b1) / 2 - (top + bottom) / 2;
}

// Worst-case upward reach (in world-scaled units, independent of yaw) at a given pitch, so a centred hub
// never pushes a node into the card's header row as the orbit turns.
export function verticalReach(nodes, pos, pitch = HOME.pitch, f = 900) {
  const cx = Math.cos(pitch), sx = Math.sin(pitch);
  let maxUp = 100;
  for (const n of nodes) {
    const p = pos.get(n.id);
    if (!p) continue;
    const r = Math.hypot(p[0], p[2]);
    const z1 = sx < 0 ? -r : r;
    const y2 = p[1] * cx - z1 * sx, z2 = p[1] * sx + z1 * cx;
    const k = f / Math.max(150, f + z2);
    maxUp = Math.max(maxUp, (-y2 + (n.size ?? 0)) * k);
  }
  return maxUp;
}

// Where every node sits: cards evenly on a flat orbit round the centre, every other node in a cone around its parent,
// opening outward from the centre.
export function layout(nodes) {
  const byParent = new Map();
  for (const n of nodes) if (n.parent) (byParent.get(n.parent) ?? byParent.set(n.parent, []).get(n.parent)).push(n);
  const pos = new Map();
  const hub = nodes.find((n) => n.kind === 'hub');
  if (!hub) return pos;
  pos.set(hub.id, [0, 0, 0]);
  const tasks = byParent.get(hub.id) ?? [];
  tasks.forEach((t, i) => {
    // A flat orbit (a little up and down), seen from above: the cards never line up behind the centre.
    const y = tasks.length === 1 ? 0 : 0.22 * (1 - (2 * (i + 0.5)) / tasks.length);
    const r = Math.sqrt(1 - y * y);
    const a = (2 * Math.PI * i) / tasks.length - Math.PI / 2; // evenly round the orbit
    pos.set(t.id, v.mul([Math.cos(a) * r, y, Math.sin(a) * r], DIST.task));
  });
  const place = (parent) => {
    const kids = byParent.get(parent.id) ?? [];
    const p = pos.get(parent.id);
    const w = v.norm(p);
    const u = v.norm(v.cross(Math.abs(w[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0], w));
    const uu = v.cross(w, u);
    const tools = kids.filter((k) => k.kind === 'tool');
    kids.forEach((k, i) => {
      let spread, a, reach = DIST[k.kind] ?? 60;
      if (k.kind === 'tool' && tools.length > 6) {
        // Many calls: a bush round the owner, spread evenly over a cap (sunflower pattern), the newest outermost.
        const j = tools.indexOf(k);
        spread = 1.35 * Math.sqrt((j + 0.5) / tools.length);
        a = j * 2.39996;
        reach *= 0.8 + 0.35 * (j / tools.length);
      } else {
        spread = kids.length === 1 ? 0.15 : SPREAD[k.kind] ?? 0.8;
        a = (2 * Math.PI * i) / kids.length + (k.kind === 'tool' ? 0.4 : 0);
      }
      const dir = v.norm(v.add(v.mul(w, Math.cos(spread)), v.mul(v.add(v.mul(u, Math.cos(a)), v.mul(uu, Math.sin(a))), Math.sin(spread))));
      pos.set(k.id, v.add(p, v.mul(dir, reach)));
      place(k);
    });
  };
  for (const t of tasks) place(t);
  return pos;
}

// The web's own look (public/style.css): dark glass discs with a ring in the node's colour, like the 2D graph and the
// cards, lime accents, mono ids. The page passes its CSS colours in (a canvas cannot read var()).
const PALETTE = { surface: '#1c1d22', ring: '#3a3b44', text: '#f5f5f7', textSub: '#a1a1aa', hint: '#71717a', spoke: '#4b6fae', lime: '#b7f34a', blue: '#5fa0ff', mono: 'ui-monospace, Menlo, monospace', font: 'Inter, -apple-system, sans-serif' };

export function createTopology3D(canvas, { onPick, tooltip, palette = {}, band = () => null, compact = () => false } = {}) {
  const ctx = canvas.getContext('2d');
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const bursts = []; // { task, t0 }: a log line for a card is a ring on its current tool
  const pal = { ...PALETTE, ...palette };
  const state = { ...HOME, fitR: 330, fitTarget: 330, fitY: 100, fitYTarget: 100, inBand: false, auto: true, idleSince: 0, hover: null, running: false, w: 0, h: 0, cy: 0, cy0: 0, focus: null };
  let nodes = new Map(); // id -> node with cur (current position) and target

  const resize = () => {
    const dpr = window.devicePixelRatio || 1;
    const { width, height } = canvas.getBoundingClientRect();
    state.w = width;
    state.h = height;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  new ResizeObserver(resize).observe(canvas);

  // Camera: turn the world by yaw (around y) then pitch (around x), then perspective.
  const TOP_GAP = 72; // clears .cr-views / .cr-topo-title
  const project = (p) => {
    const cy = Math.cos(state.yaw), sy = Math.sin(state.yaw), cx = Math.cos(state.pitch), sx = Math.sin(state.pitch);
    const x1 = p[0] * cy - p[2] * sy, z1 = p[0] * sy + p[2] * cy;
    const y2 = p[1] * cx - z1 * sx, z2 = p[1] * sx + z1 * cx;
    // Fit: the farthest node (fitR, eased toward the model's extent) stays inside the frame at zoom 1.
    // On desktop (no band), the hub stays at h/2 and large graphs scale down via fitY to stay below TOP_GAP.
    const f = 900, base = Math.min(state.w / (2 * state.fitR), state.h / (1.8 * state.fitR)) * 1.1;
    const availY = Math.max(80, state.h / 2 - TOP_GAP);
    const scale = (state.inBand ? base : Math.min(base, availY / state.fitY)) * state.zoom;
    const k = f / (f + z2);
    return { x: state.w / 2 + x1 * k * scale, y: state.cy + y2 * k * scale, z: z2, k: k * scale };
  };

  // With a band (phone): centre the drawn graph (nodes + labels) between the band's top and bottom.
  // Without a band (desktop/tablet): keep the hub centred at h/2 (large graphs shrink via fitY instead of pushing the hub up).
  const fitCentre = (list) => {
    state.cy = 0;
    const b = band(); // [top, bottom] in canvas px, or null
    state.inBand = !!b;
    if (b) {
      let top = Infinity, bottom = -Infinity;
      for (const n of list) {
        const p = project(n.cur), r = n.size * p.k;
        top = Math.min(top, p.y - r);
        bottom = Math.max(bottom, p.y + r + (n.kind !== 'tool' || n.live ? 34 * Math.min(1.25, p.k) : 0));
      }
      const want = (b[0] + b[1]) / 2 - (top + bottom) / 2;
      state.cy = state.cy0 + (want - state.cy0) * (Math.abs(want - state.cy0) < 0.5 ? 1 : 0.2);
      state.cy0 = state.cy;
      return;
    }
    state.cy = state.h / 2;
    state.cy0 = state.cy;
  };

  const setModel = (model) => {
    const pos = layout(model.nodes);
    const next = new Map();
    for (const n of model.nodes) {
      const old = nodes.get(n.id);
      const target = pos.get(n.id) ?? [0, 0, 0];
      // A new node grows out of its parent.
      const start = old?.cur ?? (n.parent && nodes.get(n.parent)?.cur) ?? target;
      next.set(n.id, { ...n, target, cur: [...start], born: old?.born ?? performance.now() });
    }
    const first = nodes.size === 0;
    nodes = next;
    state.fitTarget = Math.max(330, ...[...next.values()].map((n) => v.len(n.target) + 40));
    state.fitYTarget = verticalReach([...next.values()], pos);
    if (first) { state.fitR = state.fitTarget; state.fitY = state.fitYTarget; }
  };

  const TAU = Math.PI * 2;
  const hash = (id) => { let h = 0; for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) % 997; return h / 997; };

  // A soft glow: a radial gradient from the colour to nothing (cheaper than shadowBlur on big shapes, which iPhones dislike).
  const halo = (x, y, r, color, a) => {
    if (!(r > 0.5) || !(a > 0.01)) return;
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, hexA(color, a));
    g.addColorStop(1, hexA(color, 0));
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    ctx.fill();
  };

  // A flat dot (a tool, a spark): the colour itself, a soft glow when it is hot.
  const dot = (x, y, r, color, glow, alpha) => {
    if (!(r > 0.3)) return; // nothing to draw (and arc() refuses a negative radius)
    ctx.save();
    ctx.globalAlpha = alpha;
    if (glow) { ctx.shadowColor = color; ctx.shadowBlur = glow; }
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    ctx.fill();
    ctx.restore();
  };

  // A disc with a ring: `fill` inside, `stroke` round it, and the status dot at its top right.
  const disc = (x, y, r, fill, stroke, { alpha = 1, ring = 2, statusDot = true } = {}) => {
    if (!(r > 0.3)) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    ctx.fill();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = ring;
    ctx.stroke();
    if (statusDot) {
      ctx.fillStyle = stroke;
      ctx.beginPath();
      ctx.arc(x + r * 0.72, y - r * 0.72, Math.max(1.6, r * 0.17), 0, TAU);
      ctx.fill();
    }
    ctx.restore();
  };

  // The board's logo (the topbar's three linked dots), dark on the sun.
  const logo = (x, y, s, color) => {
    const pts = [[-6, -6], [6, -4], [6, 6]].map(([a, b]) => [x + a * s, y + b * s]);
    ctx.save();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 2 * s;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(...pts[0]); ctx.lineTo(...pts[1]);
    ctx.moveTo(...pts[0]); ctx.lineTo(...pts[2]);
    ctx.stroke();
    for (const [px, py] of pts) { ctx.beginPath(); ctx.arc(px, py, 3.2 * s, 0, TAU); ctx.fill(); }
    ctx.restore();
  };

  // A log line for card X fires a burst on X's current tool: its running call, else its latest, else its agent, else the card.
  // Looked up while it is drawn, so a tool that appears a moment after the line still gets it.
  const burstTarget = (list, task) => {
    let best = null, score = 0;
    for (const n of list) {
      if (n.task !== task) continue;
      const s = n.kind === 'tool' ? (n.live ? 5 : n.recent ? 4 : 1) : n.kind === 'agent' ? (n.live ? 3 : 2) : n.kind === 'task' ? 1 : 0;
      if (s >= score && s > 0) { best = n; score = s; }
    }
    return best;
  };

  const phases = new Map(); // edge id -> { u, w }: how far its particles have run (0-1), added to every frame so a speed change never jumps them
  let lastNow = 0;
  const frame = (now) => {
    if (!state.running) return;
    requestAnimationFrame(frame);
    const dt = lastNow ? Math.min(100, now - lastNow) : 0;
    lastNow = now;
    const calm = reduced.matches; // prefers-reduced-motion: a still frame (it still redraws for drag and zoom)
    const t = calm ? 0 : now; // the clock every effect runs on
    const tight = compact();
    if (state.auto && !calm && now - state.idleSince > 2500) state.yaw += 0.0016;
    state.fitR += (state.fitTarget - state.fitR) * 0.04;
    state.fitY += (state.fitYTarget - state.fitY) * 0.04;
    ctx.clearRect(0, 0, state.w, state.h);
    for (const n of nodes.values()) n.cur = v.add(n.cur, v.mul(v.sub(n.target, n.cur), 0.07));
    fitCentre([...nodes.values()]);

    const list = [...nodes.values()];
    const proj = new Map(list.map((n) => [n.id, project(n.cur)]));
    const fade = (z) => Math.max(0.25, Math.min(1, 1 - z / 900));
    const spot = (n) => (state.focus && n.kind !== 'hub' && n.task !== state.focus ? 0.18 : 1); // FOCUS: the other branches dim

    // Spokes. Hub -> card: a gold-to-phase gradient with a glow, a bright request out and a dim result back while the card runs.
    // Card -> agent -> tools: flowing dashes while hot.
    for (const n of list) {
      if (!n.parent || !proj.has(n.parent)) continue;
      const a = proj.get(n.parent), b = proj.get(n.id);
      const hot = n.live || n.recent;
      const al = fade((a.z + b.z) / 2) * spot(n);
      ctx.lineCap = 'round';
      if (n.kind === 'task') {
        const ph = n.phase ?? { color: n.color };
        if (n.queued) {
          ctx.globalAlpha = 0.45 * al;
          ctx.strokeStyle = SPACE.hint;
          ctx.lineWidth = 1.2;
          ctx.setLineDash([3, 7]);
        } else {
          ctx.globalAlpha = 0.2 * al;
          ctx.strokeStyle = ph.color;
          ctx.lineWidth = 9;
          ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
          const g = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
          g.addColorStop(0, SPACE.sunRipple);
          g.addColorStop(1, ph.color);
          ctx.globalAlpha = 0.95 * al;
          ctx.strokeStyle = g;
          ctx.lineWidth = 2.2;
          ctx.setLineDash([]);
        }
      } else {
        ctx.globalAlpha = (hot ? 0.75 : 0.3) * al;
        ctx.strokeStyle = n.kind === 'tool' ? n.color : n.kind === 'subagent' ? SPACE.subagent : SPACE.agent;
        ctx.lineWidth = n.kind === 'tool' ? 1.6 : 1.4;
        ctx.setLineDash(n.kind === 'tool' ? [4, 8] : [4, 5]);
        ctx.lineDashOffset = hot ? -t / 40 : 0;
      }
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.setLineDash([]);
      if (hot && !calm) {
        const seed = hash(n.id);
        const logAt = nodes.get(n.task)?.logAt;
        const speed = calm ? 0 : logSpeed(logAt == null ? null : Date.now() - logAt);
        const ph = phases.get(n.id) ?? { u: seed, w: seed * 0.5 + 0.3 };
        phases.set(n.id, ph);
        if (n.kind === 'task') {
          ph.u = (ph.u + dt * speed / 1700) % 1;
          ph.w = (ph.w + dt * speed / 2300) % 1;
          const u = ph.u, w = ph.w;
          dot(a.x + (b.x - a.x) * u, a.y + (b.y - a.y) * u, 2.8, SPACE.request, 10, 0.95 * al); // request out
          dot(b.x + (a.x - b.x) * w, b.y + (a.y - b.y) * w, 2.2, SPACE.result, 0, 0.75 * al); // result back
        } else {
          ph.u = (ph.u + dt * speed / (n.kind === 'tool' ? 1100 : 1600)) % 1;
          const u = ph.u;
          dot(a.x + (b.x - a.x) * u, a.y + (b.y - a.y) * u, 2.4, n.kind === 'tool' ? '#d9ff8f' : '#cbd5e1', 8, 0.95 * al);
        }
      }
    }
    ctx.lineDashOffset = 0;

    // Nodes far to near, so the near ones cover the far ones.
    const order = list.map((n) => [n, proj.get(n.id)]).sort((a, b) => b[1].z - a[1].z);
    for (const [n, p] of order) {
      if (p.k <= 0) continue; // behind the camera (zoomed far in)
      const r = n.size * p.k;
      const alpha = fade(p.z) * spot(n);
      // A frame's timestamp can be a little older than the model update that made the node: keep it in 0-1.
      const grow = Math.max(0, Math.min(1, (now - n.born) / 600));
      const ring = Math.max(1.2, 2.2 * Math.min(1.3, p.k));
      ctx.globalAlpha = alpha;
      if (n.kind === 'hub') {
        // The star: a gold glow, two gold ripples, a dashed ring turning one way, a gradient arc the other, a white-gold core, the logo dark.
        halo(p.x, p.y, r * 4.2, SPACE.sunGlow, 0.5);
        if (!calm) {
          for (let i = 0; i < 2; i++) {
            const u = (t / 2600 + i * 0.5) % 1;
            ctx.globalAlpha = (1 - u) * 0.7;
            ctx.strokeStyle = i ? SPACE.sunStroke : SPACE.sunRipple;
            ctx.lineWidth = (i ? 1.5 : 2) * Math.min(1.3, p.k);
            ctx.beginPath(); ctx.arc(p.x, p.y, r * (1 + u * 1.8), 0, TAU); ctx.stroke();
          }
        }
        ctx.globalAlpha = 0.45;
        ctx.strokeStyle = '#fbbf24';
        ctx.lineWidth = 1.4;
        ctx.setLineDash([2, 9]);
        ctx.lineDashOffset = -t / 60;
        ctx.beginPath(); ctx.arc(p.x, p.y, r * 1.5, 0, TAU); ctx.stroke();
        ctx.setLineDash([]);
        const arcR = r * 1.27, a0 = -t / 1400, grad = ctx.createLinearGradient(p.x - arcR, p.y - arcR, p.x + arcR, p.y + arcR);
        SPACE.arc.forEach((c, i) => grad.addColorStop(i / 2, c));
        ctx.globalAlpha = 1;
        ctx.strokeStyle = grad;
        ctx.lineWidth = 3.5 * Math.min(1.3, p.k);
        ctx.beginPath(); ctx.arc(p.x, p.y, arcR, a0, a0 + 2.1); ctx.stroke();
        const core = ctx.createRadialGradient(p.x - r * 0.16, p.y - r * 0.24, 0, p.x, p.y, r);
        SPACE.sunCore.forEach((c, i) => core.addColorStop(i / 2, c));
        ctx.fillStyle = core;
        ctx.strokeStyle = SPACE.sunStroke;
        ctx.lineWidth = 3 * Math.min(1.3, p.k);
        ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, TAU); ctx.fill(); ctx.stroke();
        logo(p.x, p.y, Math.max(0.6, r / 30), SPACE.sunLogo);
      } else if (n.kind === 'tool') {
        const hot = n.live || n.recent;
        if (hot) halo(p.x, p.y, r * (3 + (calm || !n.live ? 0 : 0.5 * Math.sin(t / 380))), n.color, 0.55 * alpha);
        dot(p.x, p.y, r * grow, n.color, hot ? 12 : 0, alpha * (n.live ? 1 : n.recent ? 0.9 : 0.55));
      } else if (n.kind === 'task') {
        // A card: a breathing halo in its phase colour, a progress ring, a dark core; a queued one is a grey dashed disc.
        const ph = n.phase ?? { color: n.color, ring: n.color, core: [pal.surface, pal.surface] };
        const rr = r * grow;
        if (n.queued) {
          disc(p.x, p.y, rr * 0.75, ph.core[1], ph.color, { alpha, ring: 1.5, statusDot: false });
        } else {
          halo(p.x, p.y, rr * 2.9, ph.color, (n.live ? 0.4 + (calm ? 0.1 : 0.2 * (1 + Math.sin(t / 380))) : 0.2) * alpha);
          const rp = rr * 1.4, a0 = -Math.PI / 2 + (n.live && n.phase?.key === 'amber' ? t / 1000 : 0);
          ctx.globalAlpha = alpha * 0.2;
          ctx.strokeStyle = ph.color;
          ctx.lineWidth = ring * 1.6;
          ctx.beginPath(); ctx.arc(p.x, p.y, rp, 0, TAU); ctx.stroke();
          ctx.globalAlpha = alpha;
          ctx.strokeStyle = ph.ring;
          ctx.lineCap = 'round';
          ctx.beginPath(); ctx.arc(p.x, p.y, rp, a0, a0 + TAU * (n.progress ?? 0)); ctx.stroke();
          const g = ctx.createRadialGradient(p.x - rr * 0.3, p.y - rr * 0.4, 0, p.x, p.y, rr);
          g.addColorStop(0, ph.core[0]);
          g.addColorStop(1, ph.core[1]);
          disc(p.x, p.y, rr, g, ph.color, { alpha, ring });
        }
      } else {
        // An agent (cyan) or a sub-agent (silver): a halo, a dashed ring turning while it runs, a dark core.
        const sub = n.kind === 'subagent';
        const a = alpha * (n.dim ? 0.45 : 1);
        if (n.live) {
          const u = (t % 2400) / 2400;
          if (!calm) {
            ctx.globalAlpha = (1 - u) * 0.7 * a;
            ctx.strokeStyle = n.color;
            ctx.lineWidth = 1.2;
            ctx.beginPath(); ctx.arc(p.x, p.y, r * (1 + u * 1.2), 0, TAU); ctx.stroke();
          }
          halo(p.x, p.y, r * 3, n.color, 0.45 * a);
          ctx.globalAlpha = 0.7 * a;
          ctx.strokeStyle = n.color;
          ctx.lineWidth = 1.3;
          ctx.setLineDash([3, 5]);
          ctx.lineDashOffset = -t / 70;
          ctx.beginPath(); ctx.arc(p.x, p.y, r * 1.55, 0, TAU); ctx.stroke();
          ctx.setLineDash([]);
        }
        disc(p.x, p.y, r * grow, sub ? SPACE.subagentCore : SPACE.agentCore, n.color, { alpha: a, ring: Math.max(1.2, 2.4 * Math.min(1.3, p.k)) });
      }
      // Labels: always for the centre, cards, agents and sub-agents; for a tool when it is hot or hovered.
      const hovered = state.hover === n.id;
      // The page's type: a card's id in mono, the hub's name gold, a state in its colour, uppercase and spaced.
      if (n.kind !== 'tool' || n.live || hovered) {
        const s = Math.min(1.25, p.k);
        const big = n.kind === 'hub' ? 16 : n.kind === 'task' ? 12 : n.kind === 'tool' ? 10 : 11.5;
        ctx.globalAlpha = Math.max(0.35 * spot(n), alpha);
        ctx.textAlign = 'center';
        ctx.letterSpacing = '0px';
        ctx.fillStyle = n.kind === 'hub' ? SPACE.sunLabel : n.kind === 'tool' ? '#ecffc9' : n.kind === 'agent' ? '#e6fbff' : pal.text;
        ctx.font = `${n.kind === 'hub' || n.kind === 'task' ? 650 : 500} ${Math.max(9, big * s)}px ${n.kind === 'task' ? pal.mono : pal.font}`;
        const y1 = p.y + r + (n.kind === 'hub' ? 24 : 15) * s;
        ctx.fillText(n.label, p.x, y1);
        // A phone drops an agent's model and a tool's command; a sub-agent's description only on hover: they crowd.
        if (n.sub && (n.kind !== 'subagent' || hovered) && !(tight && (n.kind === 'agent' || n.kind === 'tool'))) {
          const isCard = n.kind === 'task';
          ctx.fillStyle = isCard ? (n.phase?.ring ?? n.color) : n.kind === 'hub' ? pal.textSub : n.kind === 'agent' ? '#67e8f9' : n.kind === 'tool' ? '#a3b38a' : pal.hint;
          ctx.font = `${isCard ? 700 : 500} ${Math.max(8, (isCard ? 9 : 10) * s)}px ${n.kind === 'agent' || n.kind === 'tool' ? pal.mono : pal.font}`;
          ctx.letterSpacing = isCard ? '0.12em' : '0px';
          ctx.fillText(isCard ? n.sub.toUpperCase() : n.sub, p.x, y1 + 14 * s);
          ctx.letterSpacing = '0px';
        }
      }
    }

    // A burst: two rings expanding from the card's current tool, fading as they go.
    for (let i = bursts.length - 1; i >= 0; i--) {
      const b = bursts[i], age = now - b.t0;
      if (calm || age > 900) { bursts.splice(i, 1); continue; }
      const target = burstTarget(list, b.task);
      if (!target) continue;
      const p = proj.get(target.id);
      if (!p || p.k <= 0) continue;
      const base = Math.max(6, target.size * p.k);
      ctx.strokeStyle = target.kind === 'tool' ? SPACE.tool : target.color;
      ctx.lineWidth = 2;
      for (const delay of [0, 120]) {
        const u = Math.max(0, Math.min(1, (age - delay) / 780));
        if (u <= 0) continue;
        ctx.globalAlpha = (1 - u) * fade(p.z);
        ctx.beginPath(); ctx.arc(p.x, p.y, base * (0.6 + 2.6 * u), 0, TAU); ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
    state.proj = order;
  };

  // The nearest node under the pointer, nearest to the viewer first.
  const pick = (x, y) => {
    let best = null;
    for (const [n, p] of [...(state.proj ?? [])].reverse()) {
      const r = Math.max(6, n.size * p.k) + 3;
      if ((x - p.x) ** 2 + (y - p.y) ** 2 <= r * r) { best = n; break; }
    }
    return best;
  };

  let drag = null;
  canvas.addEventListener('pointerdown', (e) => {
    drag = { x: e.clientX, y: e.clientY, yaw: state.yaw, pitch: state.pitch, moved: false };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    const box = canvas.getBoundingClientRect();
    if (drag) {
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
      state.yaw = drag.yaw + dx * 0.008;
      state.pitch = Math.max(-1.3, Math.min(1.3, drag.pitch + dy * 0.006));
      state.idleSince = performance.now();
      return;
    }
    const n = pick(e.clientX - box.left, e.clientY - box.top);
    state.hover = n?.id ?? null;
    canvas.style.cursor = n && n.payload ? 'pointer' : 'grab';
    if (tooltip) {
      tooltip.hidden = !n;
      if (n) {
        tooltip.textContent = n.tip ?? `${n.label}${n.sub ? ` · ${n.sub}` : ''}`;
        tooltip.style.left = `${e.clientX - box.left + 14}px`;
        tooltip.style.top = `${e.clientY - box.top + 14}px`;
      }
    }
  });
  canvas.addEventListener('pointerup', (e) => {
    const wasDrag = drag?.moved;
    drag = null;
    if (wasDrag) return;
    const box = canvas.getBoundingClientRect();
    const n = pick(e.clientX - box.left, e.clientY - box.top);
    if (n?.payload) onPick?.(n);
  });
  canvas.addEventListener('pointerleave', () => { state.hover = null; if (tooltip) tooltip.hidden = true; });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    state.zoom = Math.max(0.45, Math.min(2.6, state.zoom * Math.exp(-e.deltaY * 0.0012)));
    state.idleSince = performance.now();
  }, { passive: false });
  canvas.addEventListener('dblclick', () => Object.assign(state, HOME));

  return {
    setModel,
    setFocus(id) { state.focus = id; },
    burst(task) { if (!reduced.matches) { bursts.push({ task, t0: performance.now() }); if (bursts.length > 6) bursts.shift(); } },
    start() { if (!state.running) { state.running = true; resize(); requestAnimationFrame(frame); } },
    stop() { state.running = false; },
    get running() { return state.running; },
  };
}
