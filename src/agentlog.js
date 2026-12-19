// Agent logs come in three shapes: Claude's stream-json, `codex exec --json` and `agy --output-format stream-json`.
// The board reads all three as Claude's (assistant text / tool_use, user tool_result, usage, result), so the Log tab,
// the token counts and the Control Room's tool graph need one reader. A normalizer is per log: agy streams its text
// in pieces, joined here until the step is done. It returns the events a line stands for, or null for a non-JSON line.
export function createNormalizer() {
  let turn = 0;
  const texts = new Map(); // agy step_index -> text so far

  const assistant = (content, extra = {}) => ({ type: 'assistant', message: { content, ...extra } });
  const toolResult = (id, text, isError) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: String(text ?? ''), is_error: Boolean(isError) }] } });

  // codex exec --json: thread / turn / item events; usage once per turn (cached input is part of input_tokens).
  const codex = (ev) => {
    const item = ev.item ?? {};
    const id = `codex-${item.id}`;
    if (ev.type === 'thread.started') return [{ type: 'system', subtype: 'init', model: 'codex' }];
    if (ev.type === 'item.completed' && item.type === 'agent_message') return [assistant([{ type: 'text', text: item.text ?? '' }])];
    if (ev.type === 'item.completed' && item.type === 'reasoning') return [assistant([{ type: 'thinking', thinking: item.text ?? '' }])];
    if (item.type === 'command_execution') {
      if (ev.type === 'item.started') return [assistant([{ type: 'tool_use', id, name: 'Bash', input: { command: item.command } }])];
      if (ev.type === 'item.completed') return [toolResult(id, item.aggregated_output, item.exit_code !== 0)];
    }
    if (ev.type === 'item.completed' && item.type) {
      // file_change, mcp_tool_call, web_search: one event at the end, so the call and its result arrive together.
      const name = item.type === 'file_change' ? 'Edit' : item.type === 'mcp_tool_call' ? `mcp__${item.server}__${item.tool}` : item.type === 'web_search' ? 'WebSearch' : item.type;
      const input = item.type === 'file_change' ? { file_path: (item.changes ?? []).map((c) => c.path).join(', ') } : item.type === 'web_search' ? { query: item.query } : item.arguments ?? {};
      return [assistant([{ type: 'tool_use', id, name, input }]), toolResult(id, item.result ?? item.status ?? '', item.status === 'failed')];
    }
    if (ev.type === 'turn.completed' && ev.usage) {
      const u = ev.usage;
      const cached = u.cached_input_tokens ?? 0;
      return [assistant([], { id: `codex-turn-${turn++}`, usage: {
        input_tokens: Math.max(0, (u.input_tokens ?? 0) - cached), cache_read_input_tokens: cached,
        cache_creation_input_tokens: u.cache_write_input_tokens ?? 0, output_tokens: (u.output_tokens ?? 0) + (u.reasoning_output_tokens ?? 0),
      } })];
    }
    if (ev.type === 'turn.failed' || ev.type === 'error') return [{ type: 'result', subtype: 'error', is_error: true, result: ev.error?.message ?? ev.message ?? 'codex failed' }];
    return [];
  };

  // agy stream-json: step_update events (agent_response text in pieces, tool steps ACTIVE then DONE), usage per done
  // response step (cache reads are not part of input_tokens), and one result at the end.
  const agy = (ev) => {
    if (ev.event === 'init') return [{ type: 'system', subtype: 'init', model: 'agy', cwd: ev.init?.cwd }];
    if (ev.event === 'result') {
      const r = ev.result ?? {};
      return [{ type: 'result', subtype: r.status === 'SUCCESS' ? 'success' : 'error', is_error: r.status !== 'SUCCESS', duration_ms: (r.duration_seconds ?? 0) * 1000 }];
    }
    const s = ev.step_update;
    if (ev.event !== 'step_update' || !s) return [];
    const id = `agy-${s.step_index}`;
    if (s.step_type === 'tool') {
      const p = s.tool_info?.parameters ?? {};
      const input = { command: p.CommandLine ?? p.command, file_path: p.Path ?? p.path ?? p.AbsolutePath, ...p };
      if (s.state === 'ACTIVE') return [assistant([{ type: 'tool_use', id, name: s.tool_name ?? 'tool', input }])];
      if (s.state === 'DONE' || s.state === 'ERROR') return [toolResult(id, s.output ?? '', s.state === 'ERROR')];
      return [];
    }
    if (s.step_type === 'agent_response') {
      texts.set(id, (texts.get(id) ?? '') + (s.text_delta ?? ''));
      if (s.state !== 'DONE') return [];
      const text = texts.get(id);
      texts.delete(id);
      const u = s.usage;
      return [assistant(text.trim() ? [{ type: 'text', text }] : [], u ? { id, usage: {
        input_tokens: u.input_tokens ?? 0, cache_read_input_tokens: u.cache_read_tokens ?? 0, cache_creation_input_tokens: 0,
        output_tokens: (u.output_tokens ?? 0) + (u.thinking_tokens ?? 0),
      } } : {})];
    }
    return [];
  };

  return (line) => {
    let ev;
    try { ev = JSON.parse(line); } catch { return null; }
    if (!ev || typeof ev !== 'object') return null;
    let events;
    if (typeof ev.event === 'string') events = agy(ev);
    else if (typeof ev.type === 'string' && /^(thread|turn|item)\.|^error$/.test(ev.type)) events = codex(ev);
    else return [ev]; // Claude's own stream-json
    return ev._ts == null ? events : events.map((event) => ({ ...event, _ts: ev._ts }));
  };
}
