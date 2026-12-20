// Independent of the board process. Exit non-zero for a scheduler or service monitor.
import { setTimeout as wait } from 'node:timers/promises';

const port = Number(process.env.PORT ?? 6001);
const watch = process.argv.includes('--watch');
let previous;
do {
  let state;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health?summary=1`, {
      signal: AbortSignal.timeout(5000), redirect: 'error',
    });
    if (!res.ok) throw new Error();
    const { alerts } = await res.json();
    state = alerts.length ? alerts.join(' · ') : 'Healthy';
  } catch {
    state = 'Board unavailable';
  }
  if (previous !== state) console.log(new Date().toISOString(), state);
  previous = state;
  process.exitCode = state === 'Healthy' ? 0 : 1;
  if (watch) await wait(30000);
} while (watch);
