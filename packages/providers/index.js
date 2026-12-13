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
import { COMPATIBLE, OLLAMA } from './catalog.js';
import { CLI_PROVIDERS, cliAdapter, findCli } from './cli.js';

export { Router, isRetryable, agreement } from './router.js';
export { anthropicAdapter, ANTHROPIC_MODELS } from './anthropic.js';
export { openaiAdapter, HttpError } from './openai.js';
export { geminiAdapter } from './gemini.js';
export { applyBoundary, redactText } from './boundary.js';
export { resolveKey, readSecret, writeSecret, deleteSecret, keySource, ENV_KEYS } from './keychain.js';
export { COMPATIBLE, OLLAMA, PROVIDER_LABELS } from './catalog.js';
export { CLI_PROVIDERS, cliAdapter, findCli } from './cli.js';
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
  if ((anthropicKey || env.ANTHROPIC_AUTH_TOKEN) && cfg.anthropic?.enabled !== false) {
    providers.anthropic = { adapter: anthropicAdapter({ apiKey: anthropicKey || undefined }), trust: cfg.anthropic?.trust || 'personal', images: true };
  }
  const openaiKey = await key('openai');
  const openaiModel = cfg.openai?.model || env.OPERATOR_OPENAI_MODEL || 'gpt-5';
  if (openaiKey && cfg.openai?.enabled !== false) {
    providers.openai = { adapter: openaiAdapter({ apiKey: openaiKey, baseURL: cfg.openai?.baseURL }), trust: cfg.openai?.trust || 'personal', images: true, prices: cfg.openai?.prices || {} };
  }
  const geminiKey = await key('gemini');
  const geminiModel = cfg.gemini?.model || env.OPERATOR_GEMINI_MODEL || 'gemini-2.5-pro';
  if (geminiKey && cfg.gemini?.enabled !== false) {
    providers.gemini = { adapter: geminiAdapter({ apiKey: geminiKey, baseURL: cfg.gemini?.baseURL }), trust: cfg.gemini?.trust || 'personal', images: true, prices: cfg.gemini?.prices || {} };
  }
  // OpenAI-compatible cloud providers (v17).
  const compatible = [];
  for (const [name, c] of Object.entries(COMPATIBLE)) {
    if (cfg[name]?.enabled === false) continue;
    const k = await key(name);
    if (!k) continue;
    providers[name] = { adapter: openaiAdapter({ name, apiKey: k, baseURL: cfg[name]?.baseURL || c.baseURL, maxTokensField: c.maxTokensField }),
      trust: cfg[name]?.trust || c.trust, images: c.images, tools: c.tools !== false, prices: cfg[name]?.prices || {} };
    compatible.push([name, cfg[name]?.model || c.model]);
  }
  // Ollama is a local provider at its default address once enabled.
  if (!cfg.local?.baseURL && !env.OPERATOR_LOCAL_MODEL_URL && (cfg.ollama?.enabled || env.OLLAMA_HOST)) {
    const host = env.OLLAMA_HOST || cfg.ollama?.host;
    cfg.local = { ...(cfg.local || {}), baseURL: host ? `${host.replace(/\/$/, '')}/v1` : OLLAMA.baseURL, model: cfg.ollama?.model || cfg.local?.model };
  }
  const localURL = cfg.local?.baseURL || env.OPERATOR_LOCAL_MODEL_URL;
  const localModel = cfg.local?.model || env.OPERATOR_LOCAL_MODEL || 'llama3.1';
  if (localURL) {
    providers.local = { adapter: openaiAdapter({ name: 'local', baseURL: localURL, maxTokensField: 'max_tokens' }), trust: 'local', images: cfg.local?.images === true };
  }
  // Claude Code and Codex, through the owner's own installed and signed-in tools: consultation
  // and verification only, never tools. Each is used only once the owner turns it on.
  const assistants = [];
  for (const name of Object.keys(CLI_PROVIDERS)) {
    if (cfg[name]?.enabled !== true) continue;
    const binary = cfg[name]?.binary || await findCli(name, { env });
    if (!binary) continue;
    providers[name] = { adapter: cliAdapter({ name, binary, env }), trust: 'personal', images: false, tools: false, vendor: CLI_PROVIDERS[name].vendor };
    assistants.push([name, cfg[name]?.model || 'default']);
  }
  const has = (p) => Boolean(providers[p]);
  const pick = (...pairs) => pairs.filter(([p]) => has(p));
  const routes = {
    reasoning: [...pick(['anthropic', 'claude-opus-5-5'], ['openai', openaiModel], ['gemini', geminiModel]), ...compatible.filter(([p]) => p !== 'perplexity'), ...pick(['local', localModel])],
    fast: [...pick(['anthropic', 'claude-haiku-5-5'], ['local', localModel], ['gemini', geminiModel], ['openai', openaiModel]), ...compatible.filter(([p]) => ['deepseek', 'mistral'].includes(p))],
    vision: [...pick(['anthropic', 'claude-opus-5-5'], ['openai', openaiModel], ['gemini', geminiModel]), ...compatible.filter(([p]) => COMPATIBLE[p].images)],
    code: [...pick(['anthropic', 'claude-opus-5-5'], ['openai', openaiModel], ['gemini', geminiModel]), ...compatible.filter(([p]) => ['deepseek', 'mistral', 'xai', 'openrouter'].includes(p)), ...pick(['local', localModel])],
    // Consultation favours other vendors than the one doing the work, for independent views.
    consult: [...pick(['openai', openaiModel], ['gemini', geminiModel]), ...compatible, ...assistants, ...pick(['anthropic', 'claude-sonnet-5-5'], ['local', localModel])],
    verify: [...pick(['anthropic', 'claude-opus-5-5'], ['openai', openaiModel], ['gemini', geminiModel]), ...compatible.filter(([p]) => ['xai', 'mistral', 'deepseek'].includes(p)), ...assistants],
    research: [...compatible.filter(([p]) => p === 'perplexity'), ...pick(['anthropic', 'claude-opus-5-5'], ['openai', openaiModel], ['gemini', geminiModel])],
    private: pick(['local', localModel]),
    ...(cfg.routes || {}),
  };
  const router = new Router({ providers, routes, daemon, policy: cfg.policy || 'quality' });
  if (daemon && router.policy !== 'quality') router.refreshStats().catch(() => {});
  return router;
}

export { ANTHROPIC_MODELS as PRICES };
