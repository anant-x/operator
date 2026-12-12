// Operator model providers: one router over Anthropic, OpenAI, Gemini and local models.
//
// Configuration (all optional) lives in ~/.operator/providers.json — never keys, which come from
// the environment or the OS credential store:
//   {
//     "openai":   {"model": "…", "prices": {"<model>": {"input": 0, "output": 0}}, "trust": "personal"},
//     "gemini":   {"model": "…", "trust": "public"},
//     "local":    {"baseURL": "http://127.0.0.1:11434/v1", "model": "llama3.1"},
//     "routes":   {"reasoning": [["anthropic","claude-opus-5-5"], ["openai","…"]]}
//   }
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { anthropicAdapter, ANTHROPIC_MODELS } from './anthropic.js';
import { openaiAdapter } from './openai.js';
import { geminiAdapter } from './gemini.js';
import { resolveKey } from './keychain.js';
import { Router } from './router.js';

export { Router, isRetryable, agreement } from './router.js';
export { anthropicAdapter, ANTHROPIC_MODELS } from './anthropic.js';
export { openaiAdapter, HttpError } from './openai.js';
export { geminiAdapter } from './gemini.js';
export { applyBoundary, redactText } from './boundary.js';
export { resolveKey, readSecret, writeSecret } from './keychain.js';
export * from './messages.js';

export async function loadProviderConfig(file = join(process.env.OPERATOR_HOME || join(homedir(), '.operator'), 'providers.json')) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return {}; }
}

/**
 * Builds a router from whatever is configured: a provider is included only when its key is
 * available (or, for local models, when a base URL is configured).
 */
export async function createRouter({ daemon = null, config, env = process.env, keys = {} } = {}) {
  const cfg = config ?? await loadProviderConfig();
  const providers = {};
  const key = async (name) => keys[name] ?? await resolveKey(name, { env });
  const anthropicKey = await key('anthropic');
  if (anthropicKey || env.ANTHROPIC_AUTH_TOKEN) {
    providers.anthropic = { adapter: anthropicAdapter({ apiKey: anthropicKey || undefined }), trust: cfg.anthropic?.trust || 'personal', images: true };
  }
  const openaiKey = await key('openai');
  const openaiModel = cfg.openai?.model || env.OPERATOR_OPENAI_MODEL || 'gpt-5';
  if (openaiKey) {
    providers.openai = { adapter: openaiAdapter({ apiKey: openaiKey, baseURL: cfg.openai?.baseURL }), trust: cfg.openai?.trust || 'personal', images: true, prices: cfg.openai?.prices || {} };
  }
  const geminiKey = await key('gemini');
  const geminiModel = cfg.gemini?.model || env.OPERATOR_GEMINI_MODEL || 'gemini-2.5-pro';
  if (geminiKey) {
    providers.gemini = { adapter: geminiAdapter({ apiKey: geminiKey, baseURL: cfg.gemini?.baseURL }), trust: cfg.gemini?.trust || 'personal', images: true, prices: cfg.gemini?.prices || {} };
  }
  const localURL = cfg.local?.baseURL || env.OPERATOR_LOCAL_MODEL_URL;
  const localModel = cfg.local?.model || env.OPERATOR_LOCAL_MODEL || 'llama3.1';
  if (localURL) {
    providers.local = { adapter: openaiAdapter({ name: 'local', baseURL: localURL, maxTokensField: 'max_tokens' }), trust: 'local', images: cfg.local?.images === true };
  }
  const has = (p) => Boolean(providers[p]);
  const pick = (...pairs) => pairs.filter(([p]) => has(p));
  const routes = {
    reasoning: pick(['anthropic', 'claude-opus-5-5'], ['openai', openaiModel], ['gemini', geminiModel], ['local', localModel]),
    fast: pick(['anthropic', 'claude-haiku-5-5'], ['local', localModel], ['gemini', geminiModel], ['openai', openaiModel]),
    vision: pick(['anthropic', 'claude-opus-5-5'], ['openai', openaiModel], ['gemini', geminiModel]),
    code: pick(['anthropic', 'claude-opus-5-5'], ['openai', openaiModel], ['gemini', geminiModel], ['local', localModel]),
    consult: pick(['openai', openaiModel], ['gemini', geminiModel], ['anthropic', 'claude-sonnet-5-5'], ['local', localModel]),
    verify: pick(['anthropic', 'claude-opus-5-5'], ['openai', openaiModel], ['gemini', geminiModel]),
    private: pick(['local', localModel]),
    ...(cfg.routes || {}),
  };
  return new Router({ providers, routes, daemon });
}

export { ANTHROPIC_MODELS as PRICES };
