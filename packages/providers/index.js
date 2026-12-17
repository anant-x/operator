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
import { ModelRegistry, listGemini, listCompatible, listAnthropic, pickDefault } from './registry.js';
import { normalizeModel } from './errors.js';
import { readDaemonConfig, toRouterConfig } from './config.js';
import Anthropic from '@anthropic-ai/sdk';

export { Router, isRetryable, agreement } from './router.js';
export { anthropicAdapter, ANTHROPIC_MODELS } from './anthropic.js';
export { openaiAdapter, HttpError } from './openai.js';
export { geminiAdapter } from './gemini.js';
export { applyBoundary, redactText } from './boundary.js';
export { resolveKey, readSecret, writeSecret, deleteSecret, keySource, ENV_KEYS } from './keychain.js';
export { COMPATIBLE, OLLAMA, PROVIDER_LABELS } from './catalog.js';
export { CLI_PROVIDERS, cliAdapter, findCli } from './cli.js';
export * from './messages.js';
export { classifyError, normalizeModel, replacementFrom, KIND_ADVICE } from './errors.js';
export { ModelRegistry, pickDefault, tierOf, listGemini, listCompatible, listAnthropic } from './registry.js';
export { MODES, MODE_LABELS, fromLegacy, normalize as normalizeConfig, toRouterConfig, readDaemonConfig } from './config.js';
export { exhaustedError } from './router.js';

// Used only when a provider's model list could not be read and the owner chose no model: the
// model Google's own retirement notice for gemini-2.5-pro names as its replacement.
export const FALLBACK_MODELS = { gemini: 'gemini-3.8-flash', openai: 'gpt-5', anthropic: 'claude-opus-5-5' };
const OPERATOR_HOME = (env) => env.OPERATOR_HOME || join(env.HOME || homedir(), '.operator');

/**
 * Refreshes the model lists of providers that have a key, when the cached list is missing or
 * older than a day (or `force`). Each provider is asked in parallel with a short timeout; a
 * failure is recorded (unreachable, key refused…) and never blocks the others.
 */
/** Keys for the providers that have one (environment first, then the OS credential store). */
export async function resolveKeys({ env = process.env, names = ['anthropic', 'openai', 'gemini', ...Object.keys(COMPATIBLE)] } = {}) {
  const out = {};
  for (const n of names) { const k = await resolveKey(n, { env }).catch(() => null); if (k) out[n] = k; }
  return out;
}

export async function discoverModels({ registry, keys = {}, cfg = {}, env = process.env, fetchImpl = fetch, force = false, only = null } = {}) {
  const jobs = [];
  const want = (p) => (!only || only.includes(p)) && (force || registry.stale(p));
  if (keys.gemini && want('gemini')) jobs.push(registry.discover('gemini', () => listGemini({ key: keys.gemini, baseURL: cfg.gemini?.baseURL, fetchImpl })));
  if (keys.openai && want('openai')) jobs.push(registry.discover('openai', () => listCompatible({ key: keys.openai, baseURL: cfg.openai?.baseURL || 'https://api.openai.com/v1', provider: 'openai', fetchImpl })));
  if ((keys.anthropic || env.ANTHROPIC_AUTH_TOKEN) && want('anthropic')) {
    jobs.push(registry.discover('anthropic', () => listAnthropic({ client: new Anthropic({ ...(keys.anthropic ? { apiKey: keys.anthropic } : {}), maxRetries: 0, timeout: 15000, ...(fetchImpl !== fetch ? { fetch: fetchImpl } : {}) }) })));
  }
  for (const [name, c] of Object.entries(COMPATIBLE)) {
    if (!keys[name] || !want(name) || name === 'perplexity') continue; // Perplexity publishes no model list
    jobs.push(registry.discover(name, () => listCompatible({ key: keys[name], baseURL: cfg[name]?.baseURL || c.baseURL, provider: name, fetchImpl })));
  }
  if (cfg.local?.baseURL && want('local')) jobs.push(registry.discover('local', () => listCompatible({ baseURL: cfg.local.baseURL, provider: 'local', fetchImpl })));
  return Promise.all(jobs);
}

export async function loadProviderConfig(file = join(process.env.OPERATOR_HOME || join(homedir(), '.operator'), 'providers.json')) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return {}; }
}

/**
 * Builds a router from whatever is configured: a provider is included only when its key is
 * available (or, for local models, when a base URL is configured).
 */
export async function createRouter({ daemon = null, config, env = process.env, keys = {}, registry = null, fetchImpl = fetch, discover = config === undefined && env.OPERATOR_DISCOVERY !== '0' } = {}) {
  // The daemon's versioned configuration when there is one (v18), else providers.json.
  let revision = null;
  let cfg = config;
  if (cfg === undefined) {
    const doc = await readDaemonConfig(daemon);
    if (doc && doc.revision > 0) { cfg = toRouterConfig(doc.config); revision = doc.revision; }
    else cfg = await loadProviderConfig(join(OPERATOR_HOME(env), 'providers.json'));
  }
  cfg = { ...cfg };
  if (!registry) {
    registry = new ModelRegistry({ file: config === undefined ? join(OPERATOR_HOME(env), 'providers', 'registry.json') : null });
    await registry.load();
  }
  const providers = {};
  const key = async (name) => keys[name] ?? await resolveKey(name, { env });
  const anthropicKey = await key('anthropic');
  if ((anthropicKey || env.ANTHROPIC_AUTH_TOKEN) && cfg.anthropic?.enabled !== false) {
    providers.anthropic = { adapter: anthropicAdapter({ apiKey: anthropicKey || undefined }), trust: cfg.anthropic?.trust || 'personal', images: true };
  }
  const openaiKey = await key('openai');
  if (openaiKey && cfg.openai?.enabled !== false) {
    providers.openai = { adapter: openaiAdapter({ apiKey: openaiKey, baseURL: cfg.openai?.baseURL }), trust: cfg.openai?.trust || 'personal', images: true, prices: cfg.openai?.prices || {} };
  }
  const geminiKey = await key('gemini');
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
  let localModel = cfg.local?.model || env.OPERATOR_LOCAL_MODEL || 'llama3.1';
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
  // Model lists: what each provider offers this account decides the defaults (never a model
  // that was retired), and the owner's choice always wins.
  if (discover) {
    const found = { gemini: geminiKey, openai: openaiKey, anthropic: anthropicKey };
    for (const name of Object.keys(COMPATIBLE)) if (providers[name]) found[name] = await key(name);
    await discoverModels({ registry, keys: found, cfg, env, fetchImpl }).catch(() => {});
  }
  const listedModels = (p) => (registry.listed(p) || []).map((id) => ({ ...(registry.entry(p, id) || {}), id }));
  const chosen = (p, envName, purpose = 'reasoning') => {
    const own = normalizeModel(cfg[p]?.model || (envName && env[envName]) || '');
    if (own) return own;
    return pickDefault(p, listedModels(p), purpose, (id) => Boolean(registry.blocked(p, id))) || FALLBACK_MODELS[p];
  };
  // A local server serves only the models pulled onto it: without an explicit choice, one it has.
  if (!cfg.local?.model && !env.OPERATOR_LOCAL_MODEL && registry.listed('local')?.length && !registry.listed('local').includes(localModel)) {
    localModel = pickDefault('local', listedModels('local'), 'reasoning', (id) => Boolean(registry.blocked('local', id))) || localModel;
  }
  const openaiModel = chosen('openai', 'OPERATOR_OPENAI_MODEL');
  const geminiModel = chosen('gemini', 'OPERATOR_GEMINI_MODEL');
  const geminiFast = cfg.gemini?.model ? geminiModel : chosen('gemini', null, 'fast');
  const anthropicModel = normalizeModel(cfg.anthropic?.model || '') || 'claude-opus-5-5';
  const anthropicFast = cfg.anthropic?.model ? anthropicModel : 'claude-haiku-5-5';
  for (let i = 0; i < compatible.length; i++) {
    const [name] = compatible[i];
    if (!cfg[name]?.model) {
      const listed = registry.listed(name);
      // The catalogue default only while the provider still lists it (or its list is unknown).
      if (listed && (!listed.includes(compatible[i][1]) || registry.blocked(name, compatible[i][1]))) {
        compatible[i] = [name, pickDefault(name, listedModels(name), 'reasoning', (id) => Boolean(registry.blocked(name, id))) || compatible[i][1]];
      }
    }
  }
  const has = (p) => Boolean(providers[p]);
  const pick = (...pairs) => pairs.filter(([p]) => has(p));
  const routes = {
    reasoning: [...pick(['anthropic', anthropicModel], ['openai', openaiModel], ['gemini', geminiModel]), ...compatible.filter(([p]) => p !== 'perplexity'), ...pick(['local', localModel])],
    fast: [...pick(['anthropic', anthropicFast], ['local', localModel], ['gemini', geminiFast], ['openai', openaiModel]), ...compatible.filter(([p]) => ['deepseek', 'mistral'].includes(p))],
    vision: [...pick(['anthropic', anthropicModel], ['openai', openaiModel], ['gemini', geminiModel]), ...compatible.filter(([p]) => COMPATIBLE[p].images)],
    code: [...pick(['anthropic', anthropicModel], ['openai', openaiModel], ['gemini', geminiModel]), ...compatible.filter(([p]) => ['deepseek', 'mistral', 'xai', 'openrouter'].includes(p)), ...pick(['local', localModel])],
    // Consultation favours other vendors than the one doing the work, for independent views.
    consult: [...pick(['openai', openaiModel], ['gemini', geminiModel]), ...compatible, ...assistants, ...pick(['anthropic', cfg.anthropic?.model ? anthropicModel : 'claude-sonnet-5-5'], ['local', localModel])],
    verify: [...pick(['anthropic', anthropicModel], ['openai', openaiModel], ['gemini', geminiModel]), ...compatible.filter(([p]) => ['xai', 'mistral', 'deepseek'].includes(p)), ...assistants],
    research: [...compatible.filter(([p]) => p === 'perplexity'), ...pick(['anthropic', anthropicModel], ['openai', openaiModel], ['gemini', geminiModel])],
    private: pick(['local', localModel]),
    ...(cfg.routes || {}),
  };
  // Routing modes that reorder every route: the local model first, or the owner's preferred model first.
  const front = (entry) => { for (const [name, list] of Object.entries(routes)) if (name !== 'private') routes[name] = [entry, ...list.filter(([p, m]) => !(p === entry[0] && m === entry[1]))]; };
  if (cfg.mode === 'local_first' && has('local')) front(['local', localModel]);
  if (cfg.mode === 'preferred' && cfg.preferred?.provider && has(cfg.preferred.provider)) {
    const p = cfg.preferred.provider;
    front([p, normalizeModel(cfg.preferred.model || '') || routes.reasoning.find(([x]) => x === p)?.[1] || FALLBACK_MODELS[p] || 'default']);
  }
  for (const list of Object.values(routes)) for (const c of list) c[1] = normalizeModel(c[1]);
  const router = new Router({ providers, routes, daemon, policy: cfg.policy || 'quality', registry, limits: cfg.limits || {}, revision, mode: cfg.mode || null });
  if (daemon && router.policy !== 'quality') router.refreshStats().catch(() => {});
  return router;
}

export { ANTHROPIC_MODELS as PRICES };
