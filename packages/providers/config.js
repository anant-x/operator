// The owner's model configuration (v18), kept by operatord (`config.get` / `config.set`) so the
// app, the agent host and the Chrome extension read one versioned document and see changes at
// once. The `providers` section keeps the shape providers.json had (one entry per provider:
// enabled, model, trust, prices, baseURL…), so older files migrate as they are.
//
//   { providers: { gemini: {enabled, model}, openai: {...}, ollama: {enabled, host, model}, ... },
//     routing:   { mode, preferred?: {provider, model}, routes?: {...} },
//     limits:    { monthly_usd?, per_task_usd?, paid_fallback: 'ask'|'allow'|'never' },
//     privacy:   { ... } }
import { normalizeModel } from './errors.js';

export const MODES = ['max_intelligence', 'balanced', 'fastest', 'lowest_cost', 'local_first', 'preferred', 'custom'];
export const MODE_LABELS = {
  max_intelligence: 'Maximum intelligence', balanced: 'Balanced', fastest: 'Fastest', lowest_cost: 'Lowest cost',
  local_first: 'Local first', preferred: 'Preferred model', custom: 'Custom routes',
};
// v17's policy names.
const FROM_POLICY = { quality: 'max_intelligence', balanced: 'balanced', fast: 'fastest', cheap: 'lowest_cost' };
// How the router ranks candidates in each mode (local_first and preferred reorder routes first).
export const ROUTER_POLICY = { max_intelligence: 'quality', balanced: 'balanced', fastest: 'fast', lowest_cost: 'cheap', local_first: 'quality', preferred: 'quality', custom: 'quality' };
export const PAID_FALLBACK = ['ask', 'allow', 'never'];

export function modeOf(value) {
  if (MODES.includes(value)) return value;
  return FROM_POLICY[value] || 'max_intelligence';
}

/** A providers.json (v14 to v17.1) as a configuration document. */
export function fromLegacy(file = {}) {
  const providers = {};
  for (const [k, v] of Object.entries(file || {})) {
    if (['policy', 'routes'].includes(k) || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    const entry = { ...v };
    if (typeof entry.model === 'string') entry.model = normalizeModel(entry.model);
    delete entry.apiKey; delete entry.key; delete entry.token;
    providers[k] = entry;
  }
  const routing = { mode: modeOf(file?.policy) };
  if (file?.routes && typeof file.routes === 'object') { routing.routes = file.routes; routing.mode = file.policy ? modeOf(file.policy) : 'custom'; }
  return { providers, routing, limits: { paid_fallback: 'ask' } };
}

/** Defaults filled in and values normalised; never throws. */
export function normalize(config = {}) {
  const c = config && typeof config === 'object' ? config : {};
  const providers = c.providers && typeof c.providers === 'object' ? { ...c.providers } : {};
  for (const [k, v] of Object.entries(providers)) {
    if (v && typeof v === 'object' && typeof v.model === 'string') providers[k] = { ...v, model: normalizeModel(v.model) };
  }
  const r = c.routing && typeof c.routing === 'object' ? c.routing : {};
  const routing = { mode: modeOf(r.mode), ...(r.preferred?.provider ? { preferred: { provider: String(r.preferred.provider), model: normalizeModel(r.preferred.model || '') || null } } : {}),
    ...(r.routes && typeof r.routes === 'object' ? { routes: r.routes } : {}) };
  const l = c.limits && typeof c.limits === 'object' ? c.limits : {};
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
  const limits = { paid_fallback: PAID_FALLBACK.includes(l.paid_fallback) ? l.paid_fallback : 'ask', monthly_usd: num(l.monthly_usd), per_task_usd: num(l.per_task_usd) };
  return { providers, routing, limits, privacy: c.privacy && typeof c.privacy === 'object' ? c.privacy : {}, chrome: c.chrome && typeof c.chrome === 'object' ? c.chrome : {} };
}

/** The flat shape createRouter reads (providers.json's), from a configuration document. */
export function toRouterConfig(config = {}) {
  const n = normalize(config);
  return { ...n.providers, policy: ROUTER_POLICY[n.routing.mode], mode: n.routing.mode, preferred: n.routing.preferred || null,
    ...(n.routing.routes && n.routing.mode === 'custom' ? { routes: n.routing.routes } : {}), limits: n.limits };
}

/** Reads the daemon's configuration: {revision, config} or null when the daemon has none (before v18). */
export async function readDaemonConfig(daemon) {
  if (!daemon) return null;
  try {
    const r = await daemon.call('config.get', {});
    return r && typeof r.revision === 'number' ? { revision: r.revision, updated_at: r.updated_at ?? null, config: normalize(r.config || {}) } : null;
  } catch { return null; }
}
