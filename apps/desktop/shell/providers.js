// The owner's model settings.
//
// v18: one versioned configuration owned by operatord (`config.get` / `config.set`, a revision
// and a `config.changed` event the agent host reloads on), shared by the app, the agent host and
// the Chrome extension. ~/.operator/providers.json is migrated into it once and then kept as a
// mirror, so an older Operator (after a rollback) still finds the owner's choices.
// Keys never go in either: they live in the OS credential store.
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { COMPATIBLE } from '../../../packages/providers/index.js';
import { CLI_PROVIDERS } from '../../../packages/providers/cli.js';
import { MODES, MODE_LABELS, PAID_FALLBACK, ROUTER_POLICY, fromLegacy, modeOf, normalize } from '../../../packages/providers/config.js';

export const POLICIES = ['quality', 'balanced', 'fast', 'cheap'];
const CONFIGURABLE = ['anthropic', 'openai', 'gemini', ...Object.keys(COMPATIBLE)];
// Command-line assistants (Claude Code, Codex) are off until the owner turns them on.
const OPT_IN = Object.keys(CLI_PROVIDERS);
const MODEL = /^[\w.:/@-]{1,120}$/;
const LOCAL = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?\/?$/;

async function load(file) {
  try { const v = JSON.parse(await readFile(file, 'utf8')); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; }
}
async function save(file, value) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, file);
}
const modelName = (v) => {
  const m = String(v || '').trim().replace(/^models\//, '');
  if (m && !MODEL.test(m)) throw Error('That model name has characters a model name cannot have.');
  return m;
};

/** The daemon's configuration document, or null when the daemon cannot be asked (not running, before v18). */
async function daemonConfig(owner) {
  if (!owner) return null;
  try {
    const r = await owner.call('config.get', {});
    return r && typeof r.revision === 'number' ? r : null;
  } catch { return null; }
}

/**
 * Moves providers.json into the daemon's configuration, once (while the daemon has revision 0).
 * Keys found in the old file are not copied. Returns {migrated, revision}.
 */
export async function migrateProviderConfig(owner, file) {
  const cur = await daemonConfig(owner);
  if (!cur) return { migrated: false, revision: null, reason: 'the daemon configuration is not available' };
  if (cur.revision > 0) return { migrated: false, revision: cur.revision };
  const doc = fromLegacy(await load(file));
  try {
    const r = await owner.call('config.set', { patch: { providers: doc.providers, routing: doc.routing, limits: doc.limits }, base_revision: 0, by: 'migration from providers.json' });
    return { migrated: true, revision: r.revision };
  } catch (e) {
    if (e.code === 'conflict') return { migrated: false, revision: (await daemonConfig(owner))?.revision ?? null };
    throw e;
  }
}

/** The flat providers.json form of a configuration document (what v17 and earlier read). */
export function mirrorOf(config) {
  const n = normalize(config);
  return { ...n.providers, policy: ROUTER_POLICY[n.routing.mode], ...(n.routing.routes ? { routes: n.routing.routes } : {}) };
}

function view(flat, { mode, preferred = null, limits = {}, revision = null, updatedAt = null, source }) {
  return {
    source, revision, updated_at: updatedAt,
    mode, modes: MODES.map((id) => ({ id, label: MODE_LABELS[id] })), preferred,
    limits: { monthly_usd: limits.monthly_usd ?? null, per_task_usd: limits.per_task_usd ?? null, paid_fallback: limits.paid_fallback || 'ask' },
    policy: ROUTER_POLICY[mode] || 'quality', // v17 interface field
    ollama: { enabled: Boolean(flat.ollama?.enabled), host: typeof flat.ollama?.host === 'string' ? flat.ollama.host : '', model: flat.ollama?.model || '' },
    providers: Object.fromEntries(CONFIGURABLE.map((p) => [p, { enabled: flat[p]?.enabled !== false, model: typeof flat[p]?.model === 'string' ? flat[p].model : '' }])),
    assistants: Object.fromEntries(OPT_IN.map((p) => [p, { enabled: flat[p]?.enabled === true, model: typeof flat[p]?.model === 'string' ? flat[p].model : '' }])),
  };
}

/** What the interface shows: mode, limits, local models, and which providers are on with which model. */
export async function readProviderConfig(file, { owner = null } = {}) {
  const doc = await daemonConfig(owner);
  if (doc && doc.revision > 0) {
    const n = normalize(doc.config || {});
    return view(n.providers, { mode: n.routing.mode, preferred: n.routing.preferred || null, limits: n.limits, revision: doc.revision, updatedAt: doc.updated_at ?? null, source: 'daemon' });
  }
  const cfg = await load(file);
  return view(cfg, { mode: modeOf(cfg.policy), limits: { paid_fallback: 'ask' }, source: 'file' });
}

/**
 * Turns a change from the interface into a configuration patch (null deletes a value):
 * {mode? | policy?, preferred?: {provider, model}|null, limits?: {monthly_usd?, per_task_usd?, paid_fallback?},
 *  ollama?: {enabled?, host?, model?}, provider?: {id, enabled?, model?}}.
 * Values are checked here; the router checks them again when it loads.
 */
export function patchFor(patch = {}) {
  const out = {};
  const routing = {};
  if (patch.policy !== undefined) {
    if (!POLICIES.includes(patch.policy)) throw Error('Choose quality, balanced, fast or cheap.');
    routing.mode = modeOf(patch.policy);
  }
  if (patch.mode !== undefined) {
    if (!MODES.includes(patch.mode)) throw Error(`Choose one of: ${MODES.map((m) => MODE_LABELS[m]).join(', ')}.`);
    routing.mode = patch.mode;
  }
  if (patch.preferred !== undefined) {
    if (patch.preferred === null) routing.preferred = null;
    else {
      const id = String(patch.preferred.provider || '');
      if (!CONFIGURABLE.includes(id) && !OPT_IN.includes(id) && id !== 'local') throw Error('Unknown provider.');
      routing.preferred = { provider: id, model: modelName(patch.preferred.model) || null };
    }
  }
  if (Object.keys(routing).length) out.routing = routing;
  if (patch.limits && typeof patch.limits === 'object') {
    const limits = {};
    for (const k of ['monthly_usd', 'per_task_usd']) {
      if (patch.limits[k] === undefined) continue;
      if (patch.limits[k] === null || patch.limits[k] === '') { limits[k] = null; continue; }
      const v = Number(patch.limits[k]);
      if (!Number.isFinite(v) || v <= 0 || v > 100000) throw Error('A spending limit is a positive amount in US dollars.');
      limits[k] = Math.round(v * 100) / 100;
    }
    if (patch.limits.paid_fallback !== undefined) {
      if (!PAID_FALLBACK.includes(patch.limits.paid_fallback)) throw Error('Paid fallback is ask, allow or never.');
      limits.paid_fallback = patch.limits.paid_fallback;
    }
    if (Object.keys(limits).length) out.limits = limits;
  }
  const providers = {};
  if (patch.ollama && typeof patch.ollama === 'object') {
    const o = {};
    if (typeof patch.ollama.enabled === 'boolean') o.enabled = patch.ollama.enabled;
    if (patch.ollama.host !== undefined) {
      const h = String(patch.ollama.host || '').trim();
      // Local models only: a remote address would send private context off this computer unannounced.
      if (h && !LOCAL.test(h)) throw Error('Use a local address such as http://127.0.0.1:11434.');
      o.host = h ? h.replace(/\/$/, '') : null;
    }
    if (patch.ollama.model !== undefined) o.model = modelName(patch.ollama.model) || null;
    providers.ollama = o;
  }
  if (patch.provider && typeof patch.provider === 'object') {
    const id = String(patch.provider.id || '');
    const optIn = OPT_IN.includes(id);
    if (!CONFIGURABLE.includes(id) && !optIn) throw Error('Unknown provider.');
    const p = {};
    if (typeof patch.provider.enabled === 'boolean') {
      if (optIn) p.enabled = patch.provider.enabled ? true : null;
      else p.enabled = patch.provider.enabled ? null : false;
    }
    if (patch.provider.model !== undefined) p.model = modelName(patch.provider.model) || null;
    providers[id] = p;
  }
  if (Object.keys(providers).length) out.providers = providers;
  return out;
}

/** Applies a patch to a flat providers.json object (nulls delete), for the file-only path. */
function applyFlat(cfg, patch) {
  const next = { ...cfg };
  if (patch.routing?.mode) next.policy = ROUTER_POLICY[patch.routing.mode];
  for (const [id, p] of Object.entries(patch.providers || {})) {
    const entry = { ...(next[id] || {}) };
    for (const [k, v] of Object.entries(p)) { if (v === null) delete entry[k]; else entry[k] = v; }
    next[id] = entry;
  }
  return next;
}

/**
 * Applies a change from the interface. With the daemon: one `config.set` (the agent host reloads
 * on `config.changed`; a conflicting concurrent change is refused, not overwritten), then the
 * providers.json mirror. Without it: providers.json only. Returns the new view.
 */
export async function configureProviders(file, patch = {}, { owner = null, by = 'owner' } = {}) {
  const change = patchFor(patch);
  const doc = await daemonConfig(owner);
  if (doc) {
    if (doc.revision === 0) await migrateProviderConfig(owner, file);
    if (Object.keys(change).length) {
      const base = patch.base_revision ?? undefined;
      await owner.call('config.set', { patch: change, ...(base !== undefined ? { base_revision: base } : {}), by });
    }
    const now = await daemonConfig(owner);
    await save(file, mirrorOf(now?.config || {})).catch(() => {});
    return readProviderConfig(file, { owner });
  }
  if (change.limits || change.routing?.preferred !== undefined || ['local_first', 'preferred', 'custom'].includes(change.routing?.mode)) {
    throw Error('Spending limits and the preferred model need Operator\'s background service. Start Operator and try again.');
  }
  await save(file, applyFlat(await load(file), change));
  return readProviderConfig(file);
}
