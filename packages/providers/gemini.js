// Google Gemini adapter (generateContent REST API).
import { parts } from './messages.js';
import { HttpError } from './openai.js';

// Gemini's function parameters accept an OpenAPI subset.
function cleanSchema(s) {
  if (Array.isArray(s)) return s.map(cleanSchema);
  if (!s || typeof s !== 'object') return s;
  const out = {};
  for (const [k, v] of Object.entries(s)) {
    if (['additionalProperties', '$schema', 'strict', '$id', 'default'].includes(k)) continue;
    out[k] = cleanSchema(v);
  }
  return out;
}

function toGemini(messages) {
  const contents = [];
  for (const m of messages) {
    const role = m.role === 'assistant' ? 'model' : 'user';
    const ps = parts(m.content).map((p) => {
      switch (p.type) {
        case 'text': return { text: p.text };
        case 'image': return { inlineData: { mimeType: p.mediaType, data: p.data } };
        case 'tool_call': return { functionCall: { name: p.name, args: p.input ?? {} } };
        case 'tool_result': return { functionResponse: { name: p.name || 'tool', response: { content: typeof p.content === 'string' ? p.content : JSON.stringify(p.content), error: Boolean(p.isError) } } };
        default: return { text: JSON.stringify(p) };
      }
    });
    const last = contents.at(-1);
    if (last && last.role === role) last.parts.push(...ps);
    else contents.push({ role, parts: ps });
  }
  return contents;
}

export function geminiAdapter({ apiKey, baseURL = 'https://generativelanguage.googleapis.com/v1beta', models = {}, fetchImpl = fetch, timeoutMs = 120000 } = {}) {
  return {
    name: 'gemini',
    models,
    async chat({ model, system, messages, tools = [], maxTokens = 8000, signal }) {
      const body = {
        contents: toGemini(messages),
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        ...(tools.length ? { tools: [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parameters: cleanSchema(t.input_schema) })) }] } : {}),
        generationConfig: { maxOutputTokens: maxTokens },
      };
      const timeout = AbortSignal.timeout(timeoutMs);
      const res = await fetchImpl(`${baseURL}/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey || '' },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new HttpError(res.status, json?.error?.message || `gemini returned ${res.status}`, 'gemini');
      const cand = json.candidates?.[0] || {};
      const ps = cand.content?.parts || [];
      const text = ps.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('\n').trim();
      const toolCalls = ps.filter((p) => p.functionCall).map((p, i) => ({ id: p.functionCall.id || `call_${Date.now().toString(36)}_${i}`, name: p.functionCall.name, input: p.functionCall.args || {} }));
      const u = json.usageMetadata || {};
      const cached = u.cachedContentTokenCount || 0;
      const blocked = cand.finishReason === 'SAFETY' || json.promptFeedback?.blockReason;
      return {
        text, toolCalls,
        stopReason: blocked ? 'refusal' : toolCalls.length ? 'tool_calls' : cand.finishReason === 'MAX_TOKENS' ? 'length' : 'end',
        usage: { inputTokens: (u.promptTokenCount || 0) - cached, outputTokens: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0), cacheReadTokens: cached },
        model: json.modelVersion || model,
      };
    },
  };
}
