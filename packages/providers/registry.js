// Model registry (v18): which models each configured provider actually offers this account, what
// they can do, and what happened the last times Operator used them. Cached in
// ~/.operator/providers/registry.json so a retired model is not retried after every restart.
//
// Discovery asks each provider's own model list (Gemini models.list, Anthropic /v1/models,
// OpenAI-compatible /models, Ollama) — never a hard-coded catalogue — and records only what the
// provider reports: a capability it does not report stays null ("not reported"), not guessed.
// A probe (one tiny request) verifies a model end to end; it costs a fraction of a cent on paid
// providers and only runs when the owner asks for it (Test in Connections).
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { HttpError, retryAfter, readJson, malformedResponse } from './openai.js';
import { classifyError, normalizeModel } from './errors.js';

const DAY = 86400000;

async function getJson(fetchImpl, url, headers, provider, timeoutMs = 15000) {
  const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  const json = await readJson(res);
  if (!res.ok) {
    const err = json?.error;
    throw new HttpError(res.status, (typeof err === 'string' ? err : err?.message) || `${provider} returned ${res.status}`, provider,
      { code: (typeof err === 'object' && (err?.status || err?.code || err?.type)) || null, retryAfterMs: retryAfter(res.headers) });
  }
  // A page that is not a model list must not read as "this account has no models".
  if (!json || typeof json !== 'object') throw malformedResponse(provider, res.status, json);
  return json;
}

/** Gemini models.list (paged), keeping models that answer generateContent. */
export async function listGemini({ key, baseURL = 'https://generativelanguage.googleapis.com/v1beta', fetchImpl = fetch }) {
  const out = [];
  let token = '';
  for (let page = 0; page < 10; page++) {
    const json = await getJson(fetchImpl, `${baseURL}/models?pageSize=1000${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`, { 'x-goog-api-key': key || '' }, 'gemini');
    for (const m of json.models || []) {
      const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
      out.push({
        id: normalizeModel(m.name), display: m.displayName || null, description: String(m.description || '').slice(0, 300) || null,
        chat: methods.includes('generateContent'), context_window: m.inputTokenLimit ?? null, output_limit: m.outputTokenLimit ?? null,
        capabilities: { text: methods.includes('generateContent'), streaming: methods.includes('streamGenerateContent'), reasoning: typeof m.thinking === 'boolean' ? m.thinking : null, tools: null, vision: null, structured: null },
      });
    }
    token = json.nextPageToken;
    if (!token) break;
  }
  return out;
}

/** Anthropic's Models API through the official SDK (context window, output limit and capability tree). */
export async function listAnthropic({ client }) {
  const out = [];
  for await (const m of client.models.list({ limit: 100 })) {
    const c = m.capabilities || {};
    const yes = (x) => (x && typeof x.supported === 'boolean' ? x.supported : null);
    out.push({
      id: m.id, display: m.display_name || null, chat: true, context_window: m.max_input_tokens ?? null, output_limit: m.max_tokens ?? null,
      capabilities: { text: true, vision: yes(c.image_input), structured: yes(c.structured_outputs), reasoning: yes(c.thinking), tools: true, streaming: true },
    });
  }
  return out;
}

/** OpenAI and OpenAI-compatible /models (OpenRouter also reports context, prices and modalities). */
export async function listCompatible({ key, baseURL, provider, fetchImpl = fetch }) {
  const json = await getJson(fetchImpl, `${baseURL.replace(/\/$/, '')}/models`, key ? { authorization: `Bearer ${key}` } : {}, provider);
  // Ollama answers {"data": null} when nothing is pulled: an empty list. No list field at all is not a model list.
  if (!('data' in json) && !('models' in json)) throw malformedResponse(provider, 200, json);
  const rows = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : [];
  return rows.map((m) => {
    const perM = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Math.round(Number(v) * 1e6 * 1e4) / 1e4);
    const pricing = m.pricing && (m.pricing.prompt != null || m.pricing.completion != null) ? { input: perM(m.pricing.prompt), output: perM(m.pricing.completion), source: provider } : null;
    const modalities = m.architecture?.input_modalities;
    return {
      id: String(m.id || m.name || ''), display: m.name && m.name !== m.id ? m.name : null, chat: !/embed|whisper|tts|dall-e|moderation|image|audio|transcribe|realtime/i.test(String(m.id)),
      context_window: m.context_length ?? m.context_window ?? null, output_limit: m.top_provider?.max_completion_tokens ?? null, pricing,
      capabilities: { text: true, vision: Array.isArray(modalities) ? modalities.includes('image') : null, tools: Array.isArray(m.supported_parameters) ? m.supported_parameters.includes('tools') : null, structured: null, reasoning: null, streaming: null },
    };
  }).filter((m) => m.id);
}

/** Version numbers inside a model id ("gemini-3.8-flash" → [3, 8]), for picking the newest. */
function versionOf(id) {
  const m = /(\d+(?:[.-]\d+)*)/.exec(id.replace(/\d{8}$/, ''));
  return m ? m[1].split(/[.-]/).map(Number) : [];
}
const newer = (a, b) => { const x = versionOf(a), y = versionOf(b); for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };

/** Relative price tier from a model's name when the provider publishes no price (lower is cheaper). */
// Whole name parts only: "gemini" contains "mini", which once put every Gemini model in the
// cheapest tier and let a retirement move to a more expensive one.
export function tierOf(model) {
  const parts = String(model).toLowerCase().replace(/^models\//, '').split(/[-_.:/@\s]+/).filter(Boolean);
  const has = (...words) => parts.some((p) => words.includes(p));
  if (has('lite', 'nano', 'tiny', 'mini', 'haiku', 'small', '8b')) return 1;
  if (has('flash', 'sonnet', 'medium', 'turbo', 'chat', 'fast')) return 2;
  if (has('pro', 'opus', 'large', 'ultra', 'fable', 'mythos', 'reasoner') || parts.some((p) => /^o\d$/.test(p)) || (parts[0] === 'grok' && /^\d/.test(parts[1] || ''))) return 3;
  return null;
}

/**
 * Picks a provider's default model from what it lists, when the owner chose none. `purpose`
 * 'reasoning' prefers the most capable family, 'fast' the quick one. The newest generation wins
 * (a current flash model before a pro model two generations old: providers retire the old ones,
 * as Google did with gemini-2.5-pro for new accounts); within a generation, stable models come
 * before previews, then the family order. `skip(id)` excludes models known to be unusable.
 * Returns null when nothing suitable is listed.
 */
export function pickDefault(provider, models, purpose = 'reasoning', skip = () => false) {
  const chat = (models || []).filter((m) => m.chat !== false && m.id && !skip(m.id));
  if (!chat.length) return null;
  const special = /tts|image|live|audio|embedding|aqa|learnlm|search|computer-use|robotics|vision-only/i;
  const preview = /preview|exp|experimental|latest|-\d{2}-\d{2}$/i;
  const families = {
    gemini: { reasoning: [/^gemini-[\d.]+-pro(-preview.*)?$/, /^gemini-[\d.]+-flash(-preview.*)?$/], fast: [/^gemini-[\d.]+-flash(-preview.*)?$/, /^gemini-[\d.]+-flash-lite(-preview.*)?$/] },
    anthropic: { reasoning: [/^claude-opus-[\d-]+$/, /^claude-sonnet-[\d-]+$/], fast: [/^claude-haiku-[\d-]+$/, /^claude-sonnet-[\d-]+$/] },
    openai: { reasoning: [/^gpt-[\d.]+$/, /^o\d+$/], fast: [/^gpt-[\d.]+-mini$/, /^gpt-[\d.]+$/] },
  }[provider]?.[purpose];
  if (!families) return (chat.find((m) => !special.test(m.id) && !preview.test(m.id)) || chat.find((m) => !special.test(m.id)) || chat[0]).id;
  const hits = [];
  for (const m of chat) {
    if (special.test(m.id)) continue;
    const rank = families.findIndex((re) => re.test(m.id));
    if (rank >= 0) hits.push({ id: m.id, rank, preview: preview.test(m.id) ? 1 : 0 });
  }
  hits.sort((a, b) => newer(b.id, a.id) || a.preview - b.preview || a.rank - b.rank);
  return hits[0]?.id ?? null;
}

export class ModelRegistry {
  constructor({ file = join(process.env.OPERATOR_HOME || join(homedir(), '.operator'), 'providers', 'registry.json'), now = Date.now, ttlMs = DAY, log = () => {} } = {}) {
    Object.assign(this, { file, now, ttlMs, log });
    this.data = { version: 1, providers: {}, models: {} };
    this.loaded = false;
    this.saving = Promise.resolve();
  }

  async load() {
    if (!this.file) { this.loaded = true; return this; }
    try {
      const v = JSON.parse(await readFile(this.file, 'utf8'));
      if (v && v.version === 1) this.data = { version: 1, providers: v.providers || {}, models: v.models || {} };
    } catch { /* first run */ }
    this.loaded = true;
    return this;
  }

  save() {
    if (!this.file) return Promise.resolve(); // in memory only (tests, remote devices without a home)
    const snapshot = JSON.stringify(this.data, null, 1);
    this.saving = this.saving.then(async () => {
      try {
        await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
        const tmp = `${this.file}.${process.pid}.tmp`;
        await writeFile(tmp, snapshot + '\n', { mode: 0o600 });
        await rename(tmp, this.file);
      } catch (e) { this.log('Model registry not saved: ' + e.message); }
    });
    return this.saving;
  }

  key(provider, model) { return `${provider}/${normalizeModel(model)}`; }
  entry(provider, model) { return this.data.models[this.key(provider, model)] || null; }
  provider(provider) { return this.data.providers[provider] || null; }

  #model(provider, model) {
    const k = this.key(provider, model);
    return (this.data.models[k] ||= { provider, model: normalizeModel(model), listed: null, verified: 'untested', capabilities: {}, calls: 0, ok: 0 });
  }
  #prov(provider) { return (this.data.providers[provider] ||= { reachable: 'unknown', authenticated: 'unknown' }); }

  /** Models the provider listed at the last discovery, or null if it was never discovered. */
  listed(provider) { return this.data.providers[provider]?.models || null; }

  /** Whether the provider's list is missing or older than the cache lifetime. */
  stale(provider) {
    const p = this.data.providers[provider];
    return !p?.discovered_at || !(p.expires_at > this.now());
  }

  /** Why a model should not be tried now, or null. */
  blocked(provider, model) {
    const now = this.now();
    const p = this.data.providers[provider];
    if (p?.blocked_until > now) return { scope: 'provider', kind: p.blocked_kind, until: p.blocked_until, reason: p.blocked_reason };
    const m = this.entry(provider, model);
    if (!m) return null;
    if (m.unavailable) return { scope: 'model', kind: 'model_unavailable', permanent: true, reason: m.unavailable.reason, replacement: m.unavailable.replacement || null, since: m.unavailable.at };
    if (m.cooldown_until > now) return { scope: 'model', kind: m.cooldown_kind, until: m.cooldown_until };
    return null;
  }

  /** Records a classified failure; returns the classification. */
  noteFailure(provider, model, error) {
    const c = error?.kind ? error : classifyError(error);
    const now = this.now();
    const m = this.#model(provider, model);
    m.calls++;
    m.last_error = { kind: c.kind, message: c.message.slice(0, 300), status: c.status, at: now };
    if (c.kind === 'model_unavailable') {
      m.unavailable = { reason: c.message.slice(0, 300), replacement: c.replacement, at: now };
      m.verified = 'failed';
    } else if (c.scope === 'model' && c.cooldownMs) {
      m.cooldown_until = now + c.cooldownMs; m.cooldown_kind = c.kind;
    } else if (c.scope === 'provider' && c.cooldownMs) {
      const p = this.#prov(provider);
      p.blocked_until = now + c.cooldownMs; p.blocked_kind = c.kind; p.blocked_reason = c.message.slice(0, 300);
      if (c.kind === 'auth') p.authenticated = 'failed';
    }
    if (['network', 'timeout'].includes(c.kind)) this.#prov(provider).reachable = 'failed';
    this.save();
    return c;
  }

  noteSuccess(provider, model, latencyMs = null) {
    const now = this.now();
    const m = this.#model(provider, model);
    m.calls++; m.ok++;
    m.last_ok_at = now;
    m.verified = 'ok';
    if (latencyMs != null) m.latency_ms = m.latency_ms == null ? latencyMs : Math.round(m.latency_ms * 0.8 + latencyMs * 0.2);
    m.success_rate = Math.round((m.ok / m.calls) * 1000) / 1000;
    delete m.unavailable; delete m.cooldown_until; delete m.cooldown_kind;
    const p = this.#prov(provider);
    p.reachable = 'ok'; p.authenticated = 'ok';
    delete p.blocked_until; delete p.blocked_kind; delete p.blocked_reason;
    // Saved at most once a minute for successes (failures save at once).
    if (!this.lastOkSave || now - this.lastOkSave > 60000) { this.lastOkSave = now; this.save(); }
  }

  /** A new key or configuration: the provider gets a fresh chance. Retired models stay retired. */
  clearProvider(provider) {
    const p = this.data.providers[provider];
    if (p) { delete p.blocked_until; delete p.blocked_kind; delete p.blocked_reason; p.authenticated = 'unknown'; }
    for (const m of Object.values(this.data.models)) if (m.provider === provider) { delete m.cooldown_until; delete m.cooldown_kind; }
    this.save();
  }

  /**
   * Asks a provider which models it offers. `lister` returns [{id, chat, context_window,
   * output_limit, capabilities, pricing?}]. Updates reachability and authentication from the
   * outcome, and un-retires a model the provider lists again.
   */
  async discover(provider, lister) {
    const now = this.now();
    const p = this.#prov(provider);
    try {
      const models = await lister();
      p.reachable = 'ok'; p.authenticated = 'ok';
      p.discovered_at = now; p.expires_at = now + this.ttlMs;
      p.models = models.map((m) => m.id);
      delete p.error;
      for (const x of models) {
        const e = this.#model(provider, x.id);
        Object.assign(e, { listed: true, display: x.display ?? e.display ?? null, chat: x.chat !== false, context_window: x.context_window ?? null, output_limit: x.output_limit ?? null,
          capabilities: x.capabilities || {}, discovered_at: now, expires_at: now + this.ttlMs });
        if (x.pricing) e.pricing = x.pricing;
      }
      // Models the provider no longer lists.
      const listed = new Set(p.models);
      for (const e of Object.values(this.data.models)) if (e.provider === provider && !listed.has(e.model) && e.listed) e.listed = false;
      await this.save();
      return { ok: true, count: models.length };
    } catch (e) {
      const c = classifyError(e);
      p.error = { kind: c.kind, message: c.message.slice(0, 300), status: c.status, at: now };
      if (c.kind === 'auth') { p.reachable = 'ok'; p.authenticated = 'failed'; }
      else if (['network', 'timeout'].includes(c.kind)) p.reachable = 'failed';
      else if (c.status) p.reachable = 'ok';
      await this.save();
      return { ok: false, error: p.error };
    }
  }

  /** Everything known about one model for the interface (contract 3.4). */
  describe(provider, model) {
    const m = this.entry(provider, model);
    const b = this.blocked(provider, model);
    return {
      provider, model: normalizeModel(model), listed: m?.listed ?? null, verified: m?.verified || 'untested', capabilities: m?.capabilities || {},
      context_window: m?.context_window ?? null, output_limit: m?.output_limit ?? null, pricing: m?.pricing || null, latency_ms: m?.latency_ms ?? null,
      success_rate: m?.success_rate ?? null, last_ok_at: m?.last_ok_at ?? null, last_error: m?.last_error || null,
      deprecated: m?.unavailable ? { at: m.unavailable.at, replacement: m.unavailable.replacement, source: 'provider error' } : null,
      blocked: b, discovered_at: m?.discovered_at ?? null, expires_at: m?.expires_at ?? null,
    };
  }
}
