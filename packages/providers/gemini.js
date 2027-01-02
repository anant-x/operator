// Google Gemini adapter (generateContent REST API).
import { parts } from './messages.js';
import { HttpError, retryAfter, readJson, malformedResponse } from './openai.js';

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

/** "models/gemini-x" and "gemini-x" name the same model; the URL takes the bare id. */
const bareModel = (m) => String(m || '').trim().replace(/^models\//, '');

/**
 * Provider-neutral conversation → Gemini contents.
 *
 * Gemini's thinking models return a `thoughtSignature` on function-call parts and reject a later
 * request whose history drops it ("Function call is missing a thought_signature"), so a call
 * Gemini made goes back exactly as it came: from the response's native parts when the message
 * still has them, else with the signature kept on the tool_call part. A function-call id is sent
 * only when Gemini supplied it. Tool calls another provider made (the router fell back mid-task)
 * carry no Gemini signature; they go to Gemini as plain text, which it accepts.
 */
function toGemini(messages) {
  const contents = [];
  const geminiIds = new Set();   // ids Gemini supplied, echoed on the matching responses
  const foreign = new Set();     // tool calls made by another provider
  const push = (role, ps) => {
    if (!ps.length) return;
    const last = contents.at(-1);
    if (last && last.role === role) last.parts.push(...ps);
    else contents.push({ role, parts: ps });
  };
  for (const m of messages) {
    const role = m.role === 'assistant' ? 'model' : 'user';
    if (m.role === 'assistant' && m.native?.provider === 'gemini' && Array.isArray(m.native.content)) {
      for (const p of m.native.content) if (p.functionCall?.id) geminiIds.add(p.functionCall.id);
      push('model', m.native.content.map((p) => ({ ...p })));
      continue;
    }
    const ps = [];
    for (const p of parts(m.content)) {
      switch (p.type) {
        case 'text': ps.push({ text: p.text }); break;
        case 'image': ps.push({ inlineData: { mimeType: p.mediaType, data: p.data } }); break;
        case 'tool_call':
          if (p.origin && p.origin !== 'gemini') {
            foreign.add(p.id);
            ps.push({ text: `[Called tool ${p.name} with ${JSON.stringify(p.input ?? {})}]` });
          } else {
            if (p.providerId) geminiIds.add(p.id);
            ps.push({ functionCall: { ...(p.providerId ? { id: p.id } : {}), name: p.name, args: p.input ?? {} }, ...(p.signature ? { thoughtSignature: p.signature } : {}) });
          }
          break;
        case 'tool_result': {
          const content = typeof p.content === 'string' ? p.content : JSON.stringify(p.content);
          if (foreign.has(p.id)) ps.push({ text: `[Result of ${p.name || 'tool'}${p.isError ? ' (error)' : ''}: ${content}]` });
          else ps.push({ functionResponse: { ...(geminiIds.has(p.id) ? { id: p.id } : {}), name: p.name || 'tool', response: { content, error: Boolean(p.isError) } } });
          break;
        }
        default: ps.push({ text: JSON.stringify(p) });
      }
    }
    push(role, ps);
  }
  return contents;
}

export function geminiAdapter({ apiKey, baseURL = 'https://generativelanguage.googleapis.com/v1beta', models = {}, fetchImpl = fetch, timeoutMs = 120000 } = {}) {
  return {
    name: 'gemini',
    models,
    async chat({ model, system, messages, tools = [], maxTokens = 8000, effort, signal }) {
      const body = {
        contents: toGemini(messages),
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        ...(tools.length ? { tools: [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parameters: cleanSchema(t.input_schema) })) }] } : {}),
        // Gemini 3 and later take a thinking level; a quick answer asks for a low one.
        generationConfig: { maxOutputTokens: maxTokens, ...(effort === 'low' && /^gemini-([3-9]|\d\d)/.test(bareModel(model)) ? { thinkingConfig: { thinkingLevel: 'low' } } : {}) },
      };
      const timeout = AbortSignal.timeout(timeoutMs);
      const res = await fetchImpl(`${baseURL}/models/${encodeURIComponent(bareModel(model))}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey || '' },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const json = await readJson(res);
      if (!res.ok) throw new HttpError(res.status, json?.error?.message || `gemini returned ${res.status}`, 'gemini', { code: json?.error?.status || null, retryAfterMs: retryAfter(res.headers) });
      // No candidates is an answer only when Google says why (a blocked prompt is a refusal below).
      if (!json || typeof json !== 'object' || (!Array.isArray(json.candidates) && !json.promptFeedback?.blockReason)) throw malformedResponse('gemini', res.status, json);
      const cand = json.candidates?.[0] || {};
      const ps = cand.content?.parts || [];
      const text = ps.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('\n').trim();
      const toolCalls = ps.filter((p) => p.functionCall).map((p, i) => ({
        id: p.functionCall.id || `call_${Date.now().toString(36)}_${i}`, name: p.functionCall.name, input: p.functionCall.args || {}, origin: 'gemini',
        ...(p.functionCall.id ? { providerId: true } : {}), ...(p.thoughtSignature ? { signature: p.thoughtSignature } : {}),
      }));
      const u = json.usageMetadata || {};
      const cached = u.cachedContentTokenCount || 0;
      const blocked = cand.finishReason === 'SAFETY' || json.promptFeedback?.blockReason;
      return {
        text, toolCalls,
        stopReason: blocked ? 'refusal' : toolCalls.length ? 'tool_calls' : cand.finishReason === 'MAX_TOKENS' ? 'length' : 'end',
        usage: { inputTokens: (u.promptTokenCount || 0) - cached, outputTokens: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0), cacheReadTokens: cached },
        model: json.modelVersion || bareModel(model),
        // The exact parts (with their thought signatures), replayed while the task stays on Gemini.
        native: { provider: 'gemini', content: ps.filter((p) => !(p.thought && !p.thoughtSignature)) },
      };
    },
  };
}
