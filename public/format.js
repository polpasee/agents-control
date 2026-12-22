// Formats a dollar amount rounded to the nearest whole dollar (half up, no separator or decimals).
export const fmtWholeDollars = (c) => (c == null ? '—' : `$${Math.round(c)}`);

// Duration in minutes as "<1m", "48m", "2h 05m" or "3d 4h" (null -> em dash); the Performance step-time tiles use it.
export const fmtMinutes = (min) => {
  if (min == null) return '—';
  const m = Math.round(min);
  if (m < 1) return min > 0 ? '<1m' : '0m';
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
};

// Compact Y-axis tick label for the Merged PRs chart: >= 1000 uses K (e.g. 1500 -> "1.5K").
export const formatPrTick = (n) => (n >= 1e6 ? `${+(n / 1e6).toFixed(2)}M` : n >= 1000 ? `${+(n / 1000).toFixed(2)}K` : String(n));

// Per-repository per-day series for the Merged PRs chart: running totals (from base[r], the count before the range) when accumulate is true, daily counts when false.
export const prsStacks = (counts, accumulate, base = []) => counts.map((values, r) => {
  if (!accumulate) return [...values];
  let sum = base[r] ?? 0;
  return values.map((v) => (sum += v));
});

// Fixed colour token per chart series name (Coding score by cost per round), so a model keeps its colour whatever else is plotted.
const SERIES_COLOR_MAP = {
  'sonnet-5.6': '--yellow', 'opus-5.6': '--fuchsia', 'astra-6.3': '--slate',
  'sonnet-5.5': '--orange', 'opus-5.5': '--purple', 'haiku-5.5': '--pink', 'fable-5.2': '--red',
  'sol-6.1': '--amber', 'sol-6.2': '--lime', 'neon-4': '--cyan', 'hydrogen-4': '--teal',
  'argon-4': '--green', 'gemini-3.8': '--blue',
};
const SERIES_FALLBACK = ['--lime', '--cyan', '--blue', '--purple', '--amber', '--green', '--red', '--orange', '--pink', '--teal'];

// CSS colour for a series name: the fixed map, else a deterministic hash of the name (never the series index).
export const seriesColor = (name) => {
  let h = 0;
  for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `var(${SERIES_COLOR_MAP[name] ?? SERIES_FALLBACK[h % SERIES_FALLBACK.length]})`;
};

export function spendSummary(rows) {
  const priced = rows.filter(r => r.cost != null);
  const total = priced.reduce((sum, r) => sum + r.allStepsCost, 0);
  const accepted = priced.filter(r => r.score >= 8).length;
  const n = priced.length;
  return { n, total, avg: n ? total / n : null, perOk: accepted ? total / accepted : null };
}
