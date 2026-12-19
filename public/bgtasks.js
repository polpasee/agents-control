// Background tasks in the agent log (Claude stream-json system events): a start row, a finish row, and the tasks a card is still waiting on.
export function createBgTracker() {
  const cards = new Map(); // key -> { started: Map(task_id -> { description, ts }), pending: [{ task_id, description }] }
  const card = (key) => {
    if (!cards.has(key)) cards.set(key, { started: new Map(), pending: [] });
    return cards.get(key);
  };
  return {
    // The [css class, text] rows for one system event (none for anything else).
    rows(key, ev) {
      if (ev?.type !== 'system') return [];
      const c = card(key);
      if (ev.subtype === 'task_started' && ev.is_backgrounded) {
        c.started.set(ev.task_id, { description: ev.description ?? '', ts: ev._ts });
        return [['sys', `⏳ background · ${ev.description ?? ev.task_id}`]];
      }
      if (ev.subtype === 'task_notification') {
        // The replayed tail can start after the task_started line: a "Background …" summary still counts.
        if (!c.started.delete(ev.task_id) && !/^Background /.test(ev.summary ?? '')) return [];
        const code = /exit code (-?\d+)/.exec(ev.summary ?? '')?.[1];
        const ok = ev.status === 'completed' && (code === undefined || code === '0');
        return [[ok ? 'sys' : 'err', `${ok ? '✓ background done' : '✗ background failed'} · ${ev.summary ?? ev.status}`]];
      }
      if (ev.subtype === 'background_tasks_changed') c.pending = Array.isArray(ev.tasks) ? ev.tasks : [];
      return [];
    },
    // The tasks card `key` still waits on, with the time since each started.
    waiting(key, now) {
      const c = cards.get(key);
      return (c?.pending ?? []).map((t) => {
        const ts = c.started.get(t.task_id)?.ts;
        return { description: t.description ?? t.task_id, ms: Number.isFinite(ts) ? Math.max(0, now - ts) : null };
      });
    },
    keys: () => [...cards.keys()],
    clear: (key) => cards.delete(key),
  };
}
