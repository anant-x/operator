// OpenAI Chat Completions adapter. Also serves OpenAI-compatible local servers (Ollama's /v1,
// LM Studio, vLLM, llama.cpp server) by changing baseURL.
import { alternate, parts } from './messages.js';

export class HttpError extends Error {
  /** `code` is the provider's own error code (insufficient_quota, NOT_FOUND…); `retryAfterMs` from Retry-After. */
  constructor(status, message, provider, { code = null, retryAfterMs = null } = {}) {
    super(message);
    Object.assign(this, { status, provider, code, retryAfterMs, name: 'HttpError' });
  }
}

/** Retry-After as milliseconds (seconds or an HTTP date), or null. */
export function retryAfter(headers) {
  const v = headers?.get?.('retry-after');
  if (!v) return null;
  const n = Number(v);
  if (Number.isFinite(n)) return Math.max(0, n * 1000);
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, t - Date.now()) : null;
}

function toOpenAI(messages, system) {
  const out = system ? [{ role: 'system', content: system }] : [];
  for (const m of alternate(messages.map((x) => ({ ...x, native: undefined })))) {
    const ps = parts(m.content);
    if (m.role === 'assistant') {
      const text = ps.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
      const calls = ps.filter((p) => p.type === 'tool_call');
      out.push({
        role: 'assistant', content: text || null,
        ...(calls.length ? { tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) } })) } : {}),
      });
      continue;
    }
    const results = ps.filter((p) => p.type === 'tool_result');
    for (const r of results) {
      out.push({ role: 'tool', tool_call_id: r.id, content: typeof r.content === 'string' ? r.content : JSON.stringify(r.content) });
    }
    const rest = ps.filter((p) => p.type === 'text' || p.type === 'image');
    if (rest.length) {
      out.push({
        role: 'user',
        content: rest.map((p) => p.type === 'text'
          ? { type: 'text', text: p.text }
          : { type: 'image_url', image_url: { url: `data:${p.mediaType};base64,${p.data}` } }),
      });
    }
  }
  return out;
}

export function openaiAdapter({ apiKey, baseURL = 'https://api.openai.com/v1', name = 'openai', models = {}, fetchImpl = fetch, maxTokensField = 'max_completion_tokens', timeoutMs = 120000 } = {}) {
  return {
    name,
    models,
    async chat({ model, system, messages, tools = [], maxTokens = 8000, signal }) {
      const body = {
        model,
        messages: toOpenAI(messages, system),
        [maxTokensField]: maxTokens,
        ...(tools.length ? { tools: tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } })) } : {}),
      };
      const timeout = AbortSignal.timeout(timeoutMs);
      const res = await fetchImpl(`${baseURL.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err = json?.error;
        const message = typeof err === 'string' ? err : err?.message || json?.message || `${name} returned ${res.status}`;
        throw new HttpError(res.status, message, name, { code: (typeof err === 'object' && (err?.code || err?.type)) || null, retryAfterMs: retryAfter(res.headers) });
      }
      const choice = json.choices?.[0] || {};
      const msg = choice.message || {};
      const toolCalls = (msg.tool_calls || []).map((c) => {
        let input = {};
        try { input = JSON.parse(c.function?.arguments || '{}'); } catch { input = { _raw: c.function?.arguments }; }
        return { id: c.id, name: c.function?.name, input };
      });
      const u = json.usage || {};
      const cached = u.prompt_tokens_details?.cached_tokens || 0;
      return {
        text: String(msg.content || '').trim(),
        toolCalls,
        stopReason: toolCalls.length ? 'tool_calls' : choice.finish_reason === 'length' ? 'length' : choice.finish_reason === 'content_filter' ? 'refusal' : 'end',
        usage: { inputTokens: (u.prompt_tokens || 0) - cached, outputTokens: u.completion_tokens || 0, cacheReadTokens: cached },
        model: json.model || model,
      };
    },
  };
}
