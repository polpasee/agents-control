import { openSync, readSync, fstatSync, closeSync } from 'node:fs';
import { createNormalizer } from './agentlog.js';

// What an agent has used, from its stream-json log: the tools it called (how often, which most recently) and the
// sub-agents it started (the Agent / Task tool), each with the tools it called itself (events that carry the sub-agent's
// parent_tool_use_id). Read incrementally: each call parses only the bytes added since the last one.
const SUBAGENT_TOOLS = new Set(['Agent', 'Task']);
const RECENT = 3; // the last tool calls counted as "active" (logs carry no timestamps: order is what we have)
export const CALLS_SHOWN = 40; // each call is a node on the 3D graph: the newest per agent or sub-agent; the rest are counted

// What a call worked on, for its tooltip: the command, the file, the pattern, the URL.
const detailOf = (input = {}) => String(input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? input.prompt ?? '')
  .replace(/\s+/g, ' ').trim().slice(0, 140);

// mcp__server__tool -> server:tool, so MCP tools read like the rest.
export const toolName = (name) => {
  const m = /^mcp__(.+?)__(.+)$/.exec(name ?? '');
  return m ? `${m[1].replace(/^plugin_[^_]+_/, '')}:${m[2]}` : name ?? 'tool';
};

export function createToolTracker() {
  const states = new Map(); // logPath -> parse state

  const fresh = () => ({ offset: 0, partial: '', seq: 0, tools: new Map(), calls: [], subagents: new Map(), byId: new Map(), normalize: createNormalizer() });

  // A call is running until its tool_result comes back; a backgrounded one (task_started) until its task_notification.
  const running = (c) => (c.task ? c.task === 'running' : !c.result);

  // Counted by name (tools) and kept one by one (calls, the newest CALLS_SHOWN), for the agent or its sub-agent.
  const add = (st, owner, c) => {
    const holder = owner === 'main' ? st : (st.subagents.get(owner) ?? st);
    const key = toolName(c.name);
    const t = holder.tools.get(key) ?? { name: key, count: 0, lastSeq: 0 };
    t.count += 1;
    t.lastSeq = ++st.seq;
    holder.tools.set(key, t);
    const call = { id: c.id ?? `seq${st.seq}`, name: key, seq: st.seq, detail: detailOf(c.input), result: false, failed: false, task: null };
    holder.calls.push(call);
    st.byId.set(call.id, call);
    if (holder.calls.length > CALLS_SHOWN) st.byId.delete(holder.calls.shift().id);
    holder.total = (holder.total ?? 0) + 1;
  };

  const ingest = (st, ev) => {
    const owner = ev.parent_tool_use_id ?? 'main';
    if (ev.type === 'assistant') {
      for (const c of ev.message?.content ?? []) {
        if (c.type !== 'tool_use') continue;
        if (SUBAGENT_TOOLS.has(c.name)) {
          st.subagents.set(c.id, {
            id: c.id, type: c.input?.subagent_type ?? 'general-purpose', description: String(c.input?.description ?? '').slice(0, 80),
            model: c.input?.model ?? null, parent: owner, done: false, startSeq: ++st.seq, tools: new Map(), calls: [], total: 0,
          });
        } else {
          add(st, owner, c);
        }
      }
    } else if (ev.type === 'user') {
      // A tool_result ends its call; for a sub-agent's own tool_use id it means the sub-agent has finished.
      for (const c of ev.message?.content ?? []) {
        if (c.type !== 'tool_result') continue;
        if (st.subagents.has(c.tool_use_id)) st.subagents.get(c.tool_use_id).done = true;
        const call = st.byId.get(c.tool_use_id);
        if (call) Object.assign(call, { result: true, failed: call.failed || Boolean(c.is_error) });
      }
    } else if (ev.type === 'system' && ev.tool_use_id && st.byId.has(ev.tool_use_id)) {
      // A backgrounded call (Bash run_in_background, Monitor): it runs past its tool_result until the task's notification.
      const call = st.byId.get(ev.tool_use_id);
      if (ev.subtype === 'task_started') call.task = 'running';
      if (ev.subtype === 'task_notification') Object.assign(call, { task: 'done', failed: ev.status !== 'completed' });
    }
  };

  const read = (logPath) => {
    const st = states.get(logPath) ?? fresh();
    states.set(logPath, st);
    let fd;
    try {
      fd = openSync(logPath, 'r');
      const size = fstatSync(fd).size;
      if (size < st.offset) Object.assign(st, fresh()); // the file was replaced: start over
      if (size > st.offset) {
        const buf = Buffer.alloc(size - st.offset);
        const n = readSync(fd, buf, 0, buf.length, st.offset);
        st.offset += n;
        const lines = (st.partial + buf.subarray(0, n).toString('utf8')).split('\n');
        st.partial = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('{')) continue;
          for (const ev of st.normalize(line) ?? []) ingest(st, ev); // Claude, Codex and agy logs alike
        }
      }
    } catch { /* not written yet */ } finally {
      if (fd !== undefined) closeSync(fd);
    }
    return st;
  };

  const list = (map, st) => [...map.values()].sort((a, b) => b.count - a.count)
    .map((t) => ({ name: t.name, count: t.count, recent: t.lastSeq > st.seq - RECENT }));
  // The kept calls, oldest first, and how many older ones are not kept.
  const history = (holder, st) => ({
    history: holder.calls.map((c) => ({
      id: c.id, name: c.name, seq: c.seq, detail: c.detail, recent: c.seq > st.seq - RECENT,
      active: running(c), failed: c.failed, background: c.task !== null,
    })),
    earlier: (holder.total ?? 0) - holder.calls.length,
  });

  // { tools, history, earlier, subagents: [{ id, type, description, model, done, tools, history, earlier }], calls, last }.
  const summary = (logPath) => {
    const st = read(logPath);
    let last = null;
    const scan = (map) => { for (const t of map.values()) if (!last || t.lastSeq > last.seq) last = { name: t.name, seq: t.lastSeq }; };
    scan(st.tools);
    for (const s of st.subagents.values()) scan(s.tools);
    return {
      calls: st.seq,
      last: last?.name ?? null,
      tools: list(st.tools, st),
      ...history(st, st),
      subagents: [...st.subagents.values()].map((s) => ({
        id: s.id, type: s.type, description: s.description, model: s.model, done: s.done, tools: list(s.tools, st), ...history(s, st),
      })),
    };
  };

  return { summary, forget: (logPath) => states.delete(logPath) };
}
