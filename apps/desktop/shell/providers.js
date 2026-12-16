// The owner's model routing settings, kept in ~/.operator/providers.json beside anything else the
// file already holds (routes, prices, trust levels). Keys never go here: they live in the OS
// credential store. The agent host reads the file when it starts.
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { COMPATIBLE } from '../../../packages/providers/index.js';
import { CLI_PROVIDERS } from '../../../packages/providers/cli.js';

export const POLICIES = ['quality', 'balanced', 'fast', 'cheap'];
const CONFIGURABLE = ['anthropic', 'openai', 'gemini', ...Object.keys(COMPATIBLE)];
// Command-line assistants (Claude Code, Codex) are off until the owner turns them on.
const OPT_IN = Object.keys(CLI_PROVIDERS);
const MODEL = /^[\w.:/@-]{1,120}$/;

async function load(file) {
  try { const v = JSON.parse(await readFile(file, 'utf8')); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; }
}

/** What the interface shows: the policy, local models, and which providers are on and with which model. */
export async function readProviderConfig(file) {
  const cfg = await load(file);
  return {
    policy: POLICIES.includes(cfg.policy) ? cfg.policy : 'quality',
    ollama: { enabled: Boolean(cfg.ollama?.enabled), host: typeof cfg.ollama?.host === 'string' ? cfg.ollama.host : '', model: cfg.ollama?.model || '' },
    providers: Object.fromEntries(CONFIGURABLE.map((p) => [p, { enabled: cfg[p]?.enabled !== false, model: typeof cfg[p]?.model === 'string' ? cfg[p].model : '' }])),
    assistants: Object.fromEntries(OPT_IN.map((p) => [p, { enabled: cfg[p]?.enabled === true, model: typeof cfg[p]?.model === 'string' ? cfg[p].model : '' }])),
  };
}

/**
 * Applies a change from the interface: {policy?, ollama?: {enabled?, host?, model?}, provider?: {id, enabled?, model?}}.
 * Values are checked here; the router checks them again when it loads.
 */
export async function configureProviders(file, patch = {}) {
  const cfg = await load(file);
  if (patch.policy !== undefined) {
    if (!POLICIES.includes(patch.policy)) throw Error('Choose quality, balanced, fast or cheap.');
    cfg.policy = patch.policy;
  }
  if (patch.ollama && typeof patch.ollama === 'object') {
    const o = { ...(cfg.ollama || {}) };
    if (typeof patch.ollama.enabled === 'boolean') o.enabled = patch.ollama.enabled;
    if (patch.ollama.host !== undefined) {
      const h = String(patch.ollama.host || '').trim();
      // Local models only: a remote address would send private context off this computer unannounced.
      if (h && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?\/?$/.test(h)) throw Error('Use a local address such as http://127.0.0.1:11434.');
      if (h) o.host = h.replace(/\/$/, ''); else delete o.host;
    }
    if (patch.ollama.model !== undefined) {
      const m = String(patch.ollama.model || '').trim();
      if (m && !MODEL.test(m)) throw Error('That model name has characters a model name cannot have.');
      if (m) o.model = m; else delete o.model;
    }
    cfg.ollama = o;
  }
  if (patch.provider && typeof patch.provider === 'object') {
    const id = String(patch.provider.id || '');
    const optIn = OPT_IN.includes(id);
    if (!CONFIGURABLE.includes(id) && !optIn) throw Error('Unknown provider.');
    const p = { ...(cfg[id] || {}) };
    if (typeof patch.provider.enabled === 'boolean') {
      if (optIn) { if (patch.provider.enabled) p.enabled = true; else delete p.enabled; }
      else if (patch.provider.enabled) delete p.enabled; else p.enabled = false;
    }
    if (patch.provider.model !== undefined) {
      const m = String(patch.provider.model || '').trim();
      if (m && !MODEL.test(m)) throw Error('That model name has characters a model name cannot have.');
      if (m) p.model = m; else delete p.model;
    }
    cfg[id] = p;
  }
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, file);
  return readProviderConfig(file);
}
