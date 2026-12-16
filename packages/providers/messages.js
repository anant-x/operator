// Provider-neutral conversation format shared by every adapter.
//
//   { role: 'user' | 'assistant' | 'tool', content: string | Part[], native?: {provider, content} }
//   Part = {type:'text', text}
//        | {type:'image', mediaType, data}                 (base64)
//        | {type:'tool_call', id, name, input, origin?, providerId?, signature?}  (assistant)
//          origin: the provider that made the call; providerId: the id came from the provider;
//          signature: Gemini's thoughtSignature, which must go back with the call
//        | {type:'tool_result', id, name, content, isError} (tool / user)
//
// `native` keeps a provider's exact response blocks (for example thinking blocks), so a
// conversation that stays with one provider sends them back unchanged.

export function parts(content) {
  if (content == null) return [];
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  return Array.isArray(content) ? content : [content];
}

export function textOf(content) {
  return parts(content).filter((p) => p.type === 'text').map((p) => p.text).join('\n');
}

/** Merges consecutive messages with the same role (providers require alternation). */
export function alternate(messages, roleOf = (m) => m.role) {
  const out = [];
  for (const m of messages) {
    const last = out.at(-1);
    if (last && roleOf(last) === roleOf(m) && !last.native && !m.native) {
      last.content = [...parts(last.content), ...parts(m.content)];
    } else out.push({ ...m, content: m.native ? m.content : parts(m.content) });
  }
  return out;
}

/** Copy safe to persist: images replaced by a placeholder, long text trimmed. */
export function forStorage(message, maxText = 20000) {
  const content = parts(message.content).map((p) => {
    if (p.type === 'image') return { type: 'text', text: `[image ${p.mediaType || ''}]` };
    if (p.type === 'text') return { type: 'text', text: String(p.text).slice(0, maxText) };
    if (p.type === 'tool_result') return { ...p, content: String(typeof p.content === 'string' ? p.content : JSON.stringify(p.content)).slice(0, maxText) };
    return p;
  });
  return { role: message.role, content };
}

/** Builds the assistant message to append after a response. */
export function assistantMessage(response) {
  const content = [];
  if (response.text) content.push({ type: 'text', text: response.text });
  for (const c of response.toolCalls || []) {
    content.push({ type: 'tool_call', id: c.id, name: c.name, input: c.input,
      ...(c.origin ? { origin: c.origin } : {}), ...(c.providerId ? { providerId: true } : {}), ...(c.signature ? { signature: c.signature } : {}) });
  }
  return { role: 'assistant', content, ...(response.native ? { native: response.native } : {}) };
}

export function toolResults(results) {
  return { role: 'tool', content: results.map((r) => ({ type: 'tool_result', id: r.id, name: r.name, content: r.content, isError: Boolean(r.isError) })) };
}

/** Lenient JSON extraction from a model's text answer. */
export function parseJsonAnswer(text) {
  const s = String(text || '').trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidates = [fenced?.[1], s, s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1)].filter(Boolean);
  for (const c of candidates) {
    try { const v = JSON.parse(c); if (v && typeof v === 'object') return v; } catch { /* next */ }
  }
  return null;
}
