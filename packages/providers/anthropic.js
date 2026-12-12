// Anthropic adapter (official SDK). Adaptive thinking, effort control, prompt caching and
// server-side refusal fallbacks are on by default.
import Anthropic from '@anthropic-ai/sdk';
import { alternate, parts } from './messages.js';

export const ANTHROPIC_MODELS = {
  // USD per million tokens: input, output, cache read
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, vision: true },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, vision: true },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, vision: true },
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2, vision: true },
};

function toBlocks(content) {
  return parts(content).map((p) => {
    switch (p.type) {
      case 'text': return { type: 'text', text: p.text };
      case 'image': return { type: 'image', source: { type: 'base64', media_type: p.mediaType, data: p.data } };
      case 'tool_call': return { type: 'tool_use', id: p.id, name: p.name, input: p.input ?? {} };
      case 'tool_result': return {
        type: 'tool_result', tool_use_id: p.id, is_error: Boolean(p.isError),
        content: typeof p.content === 'string' ? p.content : parts(p.content).map((x) => toBlocks([x])[0]),
      };
      default: return { type: 'text', text: JSON.stringify(p) };
    }
  });
}

export function toAnthropicMessages(messages) {
  const mapped = messages.map((m) => {
    if (m.role === 'assistant' && m.native?.provider === 'anthropic') return { role: 'assistant', content: m.native.content, native: true };
    return { role: m.role === 'tool' ? 'user' : m.role, content: toBlocks(m.content) };
  });
  return alternate(mapped).map(({ role, content }) => ({ role, content }));
}

export function anthropicAdapter({ apiKey, client, baseURL } = {}) {
  const sdk = client || new Anthropic({ ...(apiKey ? { apiKey } : {}), ...(baseURL ? { baseURL } : {}), maxRetries: 1 });
  return {
    name: 'anthropic',
    models: ANTHROPIC_MODELS,
    async chat({ model = 'claude-opus-5-5', system, messages, tools = [], maxTokens = 8000, effort = 'medium', signal }) {
      const response = await sdk.beta.messages.create({
        model,
        max_tokens: maxTokens,
        ...(system ? { system } : {}),
        messages: toAnthropicMessages(messages),
        ...(tools.length ? { tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema })) } : {}),
        thinking: { type: 'adaptive' },
        output_config: { effort },
        cache_control: { type: 'ephemeral' },
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
      }, { signal });
      const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
      const toolCalls = response.content.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, input: b.input || {} }));
      const u = response.usage || {};
      return {
        text, toolCalls,
        stopReason: response.stop_reason === 'tool_use' ? 'tool_calls' : response.stop_reason === 'refusal' ? 'refusal' : response.stop_reason === 'max_tokens' ? 'length' : 'end',
        usage: { inputTokens: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0), outputTokens: u.output_tokens || 0, cacheReadTokens: u.cache_read_input_tokens || 0 },
        model: response.model || model,
        native: { provider: 'anthropic', content: response.content },
      };
    },
  };
}
