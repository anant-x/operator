// The app's models, for the Chrome extension's browser engine. The extension plans each step of
// a browser task with a model; when it is connected to the app it asks here instead of calling a
// provider with a key of its own, so a task gets the same models, the same keys (kept in the
// keychain), the same fallback order, circuit breakers, spending limit and data boundary whether
// it was started in the app or in Chrome. Served through operatord's endpoint relay as "models";
// only the Chrome native host may call it.
import { classifyError, KIND_ADVICE } from '../../packages/providers/errors.js';

export const MODELS_ENDPOINT = 'models';
/** The daemon client names allowed to call (the native messaging host the extension starts). */
const CALLERS = new Set(['chrome-bridge']);
const ROUTES = new Set(['reasoning', 'fast', 'vision']);
const IMAGE = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/;
const MAX_IMAGE = 8 * 1024 * 1024;

const attemptsOf = (list) => (Array.isArray(list) ? list : []).slice(0, 8).map((a) => ({
  provider: String(a.provider || ''), model: String(a.model || ''), ok: Boolean(a.ok), ...(a.kind ? { kind: String(a.kind) } : {}),
}));

/**
 * @param {{providers: object, chat: Function, mode?: string, revision?: number}} router the agent host's router
 * @returns {(method:string, params:object, meta:{source?:string})=>Promise<object>}
 */
export function modelHandler(router, { log = () => {} } = {}) {
  return async (method, p = {}, { source } = {}) => {
    if (!CALLERS.has(String(source || ''))) throw Object.assign(Error('Only Operator\'s Chrome extension uses the app\'s models here.'), { code: 'forbidden' });
    if (method === 'status') {
      const providers = Object.keys(router.providers || {});
      return { available: providers.length > 0, providers, mode: router.mode ?? null, revision: router.revision ?? null };
    }
    if (method !== 'complete') throw Object.assign(Error(`The app's models do not offer ${method}.`), { code: 'bad_request' });
    const content = [{ type: 'text', text: String(p.user || '').slice(0, 400000) }];
    const img = IMAGE.exec(String(p.image || ''));
    if (img && img[2].length <= MAX_IMAGE) content.push({ type: 'image', mediaType: img[1], data: img[2] });
    const route = ROUTES.has(p.route) ? p.route : 'reasoning';
    const started = Date.now();
    try {
      const r = await router.chat({
        route, system: String(p.system || '').slice(0, 100000), messages: [{ role: 'user', content }],
        maxTokens: Math.max(256, Math.min(8192, Number(p.max_tokens) || 4096)), sensitivity: 'personal',
        ...(Number(p.timeout_ms) >= 1000 ? { attemptMs: Math.min(Number(p.timeout_ms), 120000) } : {}), ...(p.effort === 'low' ? { effort: 'low' } : {}),
        ...(typeof p.task_id === 'string' && /^[\w-]{1,80}$/.test(p.task_id) ? { taskId: p.task_id } : {}),
      });
      return {
        ok: true, text: String(r.text || ''), provider: r.provider, model: r.model, latency_ms: r.latencyMs ?? Date.now() - started,
        attempts: attemptsOf(r.attempts), ...(r.replacedFrom ? { replaced_from: r.replacedFrom } : {}),
      };
    } catch (e) {
      // Answered, not thrown: the kind, the models tried and the advice reach the extension intact
      // (an endpoint error carries only a code and a message).
      const kind = typeof e?.kind === 'string' && e.kind ? e.kind : classifyError(e).kind;
      log(`models: ${p.purpose || 'call'} failed (${kind}) after ${Date.now() - started} ms`);
      const retryAfter = (e?.attempts || []).map((a) => a.retryAfterMs).find((v) => Number.isFinite(v)) ?? null;
      return {
        ok: false,
        error: {
          kind, message: String(e?.message || e).slice(0, 600), attempts: attemptsOf(e?.attempts),
          retry_in_ms: retryAfter, automatic: Boolean(e?.actionable?.automatic), advice: KIND_ADVICE[kind] || KIND_ADVICE.unknown,
        },
      };
    }
  };
}
