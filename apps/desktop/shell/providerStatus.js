// Provider cards (v18): for each model provider, the facts that used to be folded into one
// "connected" light, kept apart so the owner can see which one is wrong:
//
//   key            configured (environment or credential store) or missing
//   reachable      the provider's server answered (ok / failed / unknown)
//   authenticated  it accepted the key (ok / failed / unknown)
//   model          the model Operator will use, whether this account is offered it, whether it is
//                  retired or cooling down, and what it can do (tools, images) as the provider reports
//
// The facts come from the model registry the agent host keeps (~/.operator/providers/registry.json):
// discovery (a free model-list request) and real calls. Nothing here calls a paid model; a probe
// (one tiny request) runs only when the owner presses Test.
import { join } from 'node:path';
import { ModelRegistry, createRouter, discoverModels, resolveKeys, classifyError, KIND_ADVICE, PROVIDER_LABELS, COMPATIBLE, keySource, readDaemonConfig, toRouterConfig } from '../../../packages/providers/index.js';

export const MODEL_PROVIDERS = ['anthropic', 'openai', 'gemini', ...Object.keys(COMPATIBLE)];

const registryFile = (operatorHome) => join(operatorHome, 'providers', 'registry.json');

async function loadRegistry(operatorHome) {
  const r = new ModelRegistry({ file: registryFile(operatorHome) });
  await r.load();
  return r;
}

function modelState(registry, provider, model) {
  if (!model) return { id: null, available: 'unknown' };
  const d = registry.describe(provider, model);
  const listed = registry.listed(provider);
  let available = 'unknown';
  if (d.deprecated) available = 'retired';
  else if (d.blocked?.scope === 'model') available = 'cooling_down';
  else if (listed) available = listed.includes(d.model) ? 'yes' : 'not_offered';
  else if (d.verified === 'ok') available = 'yes';
  return {
    id: d.model, available, verified: d.verified, replacement: d.deprecated?.replacement || null,
    capabilities: { tools: d.capabilities.tools ?? null, vision: d.capabilities.vision ?? null, reasoning: d.capabilities.reasoning ?? null },
    context_window: d.context_window, latency_ms: d.latency_ms, success_rate: d.success_rate, last_error: d.last_error,
  };
}

/**
 * Status of every model provider. `owner` (optional) is a daemon connection for the shared
 * configuration; `keys` may be passed to avoid reading the credential store (tests).
 */
export async function providerStatus({ env = process.env, operatorHome, owner = null, keys = null } = {}) {
  const registry = await loadRegistry(operatorHome);
  // The routes Operator would use right now (same code as the agent host, no network calls).
  const router = await createRouter({ daemon: owner, env, registry, discover: false, ...(keys ? { keys } : {}) }).catch(() => null);
  const effective = (p) => (router ? (router.routes.reasoning || []).find(([x]) => x === p)?.[1] || null : null);
  const out = [];
  for (const id of [...MODEL_PROVIDERS, 'local']) {
    const source = id === 'local' ? null : keys ? (keys[id] ? 'given' : null) : await keySource(id, { env });
    const p = registry.provider(id) || {};
    const enabled = Boolean(router?.providers[id]);
    if (id === 'local' && !enabled && !p.discovered_at) continue;
    const blocked = p.blocked_until > Date.now() ? { kind: p.blocked_kind, until: p.blocked_until, reason: p.blocked_reason } : null;
    const model = modelState(registry, id, effective(id));
    const problem = !source && id !== 'local' ? { kind: 'no_key', what: 'No API key is configured.', action: 'Add a key in Connections.' }
      : p.authenticated === 'failed' ? { kind: 'auth', ...KIND_ADVICE.auth }
        : blocked ? { kind: blocked.kind, ...(KIND_ADVICE[blocked.kind] || KIND_ADVICE.unknown) }
          : p.reachable === 'failed' ? { kind: 'network', ...KIND_ADVICE.network }
            : model.available === 'retired' ? { kind: 'model_unavailable', ...KIND_ADVICE.model_unavailable }
              : model.available === 'not_offered' ? { kind: 'model_unavailable', what: `${model.id} is not offered to this account.`, action: 'Choose another model in Connections, or leave the model empty to use the provider\'s current default.' }
                : null;
    out.push({
      id, label: id === 'local' ? 'Local model' : PROVIDER_LABELS[id] || id, enabled,
      key: id === 'local' ? 'not_needed' : source ? 'configured' : 'missing', key_source: source,
      reachable: p.reachable || 'unknown', authenticated: id === 'local' ? 'not_needed' : p.authenticated || 'unknown',
      blocked, models_listed: registry.listed(id)?.length ?? null, discovered_at: p.discovered_at ?? null, discovery_error: p.error || null,
      model, problem,
    });
  }
  return { providers: out, revision: router?.revision ?? null, mode: router?.mode ?? null, registry: registryFile(operatorHome) };
}

/**
 * Refreshes model lists. When the agent host is running it does the work (it owns the registry
 * file) and answers with `providers.discovered`; otherwise this process does it directly.
 */
export async function discoverProviders({ env = process.env, operatorHome, owner = null, only = null, waitMs = 25000, fetchImpl } = {}) {
  if (owner) {
    const id = `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    let resolveDone;
    const done = new Promise((r) => { resolveDone = r; });
    const sub = await owner.subscribe({ types: ['providers.discovered'] }, (e) => { if (e.data?.id === id) resolveDone(e.data); }).catch(() => null);
    const running = sub && (await owner.call('worker.list', {}).catch(() => []))?.some?.((w) => w.status === 'online' && ['tool-agents', 'browser-agents'].includes(w.name));
    if (sub && running) {
      await owner.call('event.publish', { type: 'providers.discover_requested', data: { id, only } }).catch(() => {});
      const answer = await Promise.race([done, new Promise((r) => setTimeout(() => r(null), waitMs).unref?.())]);
      await sub.close().catch(() => {});
      if (answer) return { by: 'agent-host', results: answer.results };
    } else await sub?.close().catch(() => {});
  }
  const registry = await loadRegistry(operatorHome);
  const doc = await readDaemonConfig(owner);
  const cfg = doc ? toRouterConfig(doc.config) : {};
  const keys = await resolveKeys({ env });
  const list = await discoverModels({ registry, keys, cfg, env, force: true, only, ...(fetchImpl ? { fetchImpl } : {}) });
  return { by: 'app', results: list };
}

/**
 * One tiny real request to a provider's model (about 10 output tokens), on the owner's request.
 * The outcome goes to the agent host's registry through `providers.probed`.
 */
export async function probeProvider({ env = process.env, operatorHome, owner = null, provider, model = null, keys = null } = {}) {
  const registry = await loadRegistry(operatorHome);
  const router = await createRouter({ daemon: owner, env, registry, discover: false, ...(keys ? { keys } : {}) });
  const p = router.providers[provider];
  if (!p) throw Error(`${PROVIDER_LABELS[provider] || provider} is not configured (no key, or turned off).`);
  const use = model || (router.routes.reasoning || []).find(([x]) => x === provider)?.[1];
  if (!use) throw Error('No model is chosen for this provider.');
  const started = Date.now();
  let result;
  try {
    const r = await p.adapter.chat({ model: use, messages: [{ role: 'user', content: 'Reply with the single word OK.' }], maxTokens: 32, effort: 'low' });
    result = { ok: true, provider, model: r.model || use, latency_ms: Date.now() - started, usage: r.usage || null };
  } catch (e) {
    const c = classifyError(e);
    result = { ok: false, provider, model: use, latency_ms: Date.now() - started, kind: c.kind, status: c.status, message: c.message.slice(0, 300), replacement: c.replacement, advice: KIND_ADVICE[c.kind] || KIND_ADVICE.unknown };
  }
  if (owner) await owner.call('event.publish', { type: 'providers.probed', data: { provider, model: result.model, ok: result.ok, latency_ms: result.latency_ms, ...(result.ok ? {} : { kind: result.kind, status: result.status, message: result.message, replacement: result.replacement }) } }).catch(() => {});
  else if (result.ok) registry.noteSuccess(provider, result.model, result.latency_ms);
  else registry.noteFailure(provider, result.model, { kind: result.kind, scope: result.kind === 'model_unavailable' ? 'model' : 'provider', status: result.status, message: result.message, replacement: result.replacement, cooldownMs: null });
  await registry.saving;
  return result;
}
