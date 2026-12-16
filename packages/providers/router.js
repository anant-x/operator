// Model router: picks a provider for each request, falls back when one fails, keeps
// conversations in the daemon under stable ids, applies data boundaries, and records cost and
// latency. Also lets one agent consult other models and have its work verified by a model it
// did not write with.
import { applyBoundary } from './boundary.js';
import { assistantMessage, forStorage, parseJsonAnswer, parts, textOf } from './messages.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Errors worth trying another provider for: rate limits, overload, outages, network, timeouts. */
export function isRetryable(e) {
  const s = e?.status;
  if (s === 408 || s === 409 || s === 425 || s === 429 || (s >= 500 && s < 600)) return true;
  if (s === 401 || s === 403) return true; // this provider is unusable; another may work
  const msg = String(e?.message || e?.code || e?.name || '');
  return /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket hang up|network|timeout|TimeoutError|overloaded/i.test(msg);
}

export class Router {
  /**
   * @param {{providers: Record<string, {adapter:any, trust?:'local'|'personal'|'public', images?:boolean,
   *          prices?:Record<string,{input:number,output:number,cacheRead?:number}>}>,
   *          routes: Record<string, Array<[string,string]>>, daemon?: any, now?: ()=>number}} o
   */
  constructor({ providers, routes, daemon = null, now = Date.now, breakerThreshold = 3, breakerMs = 60000, policy = 'quality', stats = null }) {
    this.providers = providers;
    // Routing policy: 'quality' keeps each route's order (best model first); 'balanced', 'fast'
    // and 'cheap' re-rank by measured success rate, latency and cost from the daemon's metrics.
    this.policy = policy;
    this.stats = stats;          // "provider/model" -> {calls, ok, cost_usd, latency:{p50_ms}}
    this.statsAt = stats ? now() : 0;
    this.routes = routes;
    this.daemon = daemon;
    this.now = now;
    this.breakerThreshold = breakerThreshold;
    this.breakerMs = breakerMs;
    this.health = new Map(); // provider -> {failures, openUntil}
  }

  available(provider) {
    if (!this.providers[provider]) return false;
    const h = this.health.get(provider);
    return !h || h.openUntil <= this.now();
  }

  #fail(provider) {
    const h = this.health.get(provider) || { failures: 0, openUntil: 0 };
    h.failures++;
    if (h.failures >= this.breakerThreshold) h.openUntil = this.now() + this.breakerMs;
    this.health.set(provider, h);
  }
  #ok(provider) { this.health.set(provider, { failures: 0, openUntil: 0 }); }

  price(provider, model) {
    const p = this.providers[provider];
    return p?.prices?.[model] || p?.adapter?.models?.[model] || null;
  }

  cost(provider, model, usage) {
    if (this.providers[provider]?.trust === 'local') return 0;
    const p = this.price(provider, model);
    if (!p || p.input == null) return null; // unpriced: reported as unknown, never guessed
    return ((usage.inputTokens || 0) * p.input + (usage.outputTokens || 0) * p.output + (usage.cacheReadTokens || 0) * (p.cacheRead ?? p.input)) / 1e6;
  }

  /** Reads measured per-model performance from the daemon (at most every 10 minutes). */
  async refreshStats() {
    if (!this.daemon || this.now() - this.statsAt < 600000) return this.stats;
    this.statsAt = this.now();
    const s = await this.daemon.call('metrics.summary', { since: this.now() - 14 * 86400000 });
    this.stats = s?.providers || null;
    return this.stats;
  }

  /** Re-ranks candidates by measurements, keeping the route's order as the prior. */
  rank(list, policy = this.policy) {
    if (policy === 'quality' || !this.stats) return list;
    const w = { balanced: [1, 1, 1], fast: [0.5, 2, 0.3], cheap: [0.5, 0.3, 2] }[policy] || [1, 1, 1];
    const score = ([p, m], i) => {
      const s = this.stats[`${p}/${m}`];
      const prior = 1 - i / Math.max(1, list.length);
      if (!s || s.calls < 5) return prior; // not enough evidence: keep the prior
      const ok = s.ok / s.calls;
      const lat = Math.min(1, (s.latency?.p50_ms ?? 30000) / 30000);
      const cost = s.cost_usd == null ? 0.5 : Math.min(1, (s.cost_usd / s.calls) / 0.05);
      return prior + w[0] * ok - w[1] * lat - w[2] * cost;
    };
    return list.map((c, i) => [c, score(c, i)]).sort((a, b) => b[1] - a[1]).map(([c]) => c);
  }

  /** Candidate [provider, model] pairs for a request, in order. */
  candidates({ route = 'reasoning', prefer, exclude = [], needsVision = false, needsTools = false } = {}) {
    let list = this.rank([...(this.routes[route] || this.routes.reasoning || [])]);
    if (prefer) list.sort((a, b) => (b[0] === prefer) - (a[0] === prefer));
    list = list.filter(([p]) => this.providers[p] && !exclude.includes(p));
    if (needsVision) list = list.filter(([p, m]) => this.providers[p].images !== false && (this.price(p, m)?.vision ?? true));
    if (needsTools) list = list.filter(([p]) => this.providers[p].tools !== false);
    const open = list.filter(([p]) => this.available(p));
    return open.length ? open : list; // when every breaker is open, still try rather than fail outright
  }

  /**
   * One model turn. Returns the normalized response plus provider, model, latencyMs, costUsd,
   * attempts and the redaction report. With conversationId the exchange is appended in the
   * daemon so the conversation survives restarts and can continue on another provider.
   */
  async chat({ route, prefer, exclude, system, messages, tools, maxTokens, effort, signal, sensitivity = 'personal',
    conversationId, taskId, title, persist = true } = {}) {
    const needsVision = messages.some((m) => parts(m.content).some((p) => p.type === 'image'));
    const tried = [];
    let lastError;
    if (this.policy !== 'quality') this.refreshStats().catch(() => {});
    for (const [provider, model] of this.candidates({ route, prefer, exclude, needsVision, needsTools: Boolean(tools?.length) })) {
      const cfg = this.providers[provider];
      let safe;
      try { safe = applyBoundary(messages, { trust: cfg.trust || 'public', sensitivity, images: cfg.images !== false }); }
      catch (e) { tried.push({ provider, model, error: e.message }); lastError = e; continue; }
      const started = this.now();
      try {
        const response = await cfg.adapter.chat({ model, system, messages: safe.messages, tools, maxTokens, effort, signal });
        const latencyMs = this.now() - started;
        const costUsd = this.cost(provider, response.model || model, response.usage || {});
        this.#ok(provider);
        await this.#record({ provider, model: response.model || model, latencyMs, costUsd, usage: response.usage, ok: true, taskId, route });
        const out = { ...response, provider, model: response.model || model, latencyMs, costUsd, attempts: [...tried, { provider, model, ok: true }], redacted: safe.report };
        if (conversationId !== undefined && persist && this.daemon) {
          const last = messages.at(-1);
          const r = await this.daemon.call('conversation.append', {
            ...(conversationId ? { conversation_id: conversationId } : {}), title, task_id: taskId,
            messages: [
              ...(last && last.role !== 'assistant' ? [forStorage(last)] : []),
              { ...forStorage(assistantMessage(response)), provider, model: out.model, usage: { ...response.usage, cost_usd: costUsd, latency_ms: latencyMs } },
            ],
          }).catch(() => null);
          out.conversationId = r?.conversation_id || conversationId;
        }
        return out;
      } catch (e) {
        if (signal?.aborted) throw e;
        const latencyMs = this.now() - started;
        tried.push({ provider, model, error: String(e.message || e).slice(0, 300), status: e.status });
        await this.#record({ provider, model, latencyMs, costUsd: null, ok: false, taskId, route, error: e.message });
        lastError = e;
        if (!isRetryable(e)) throw Object.assign(e, { attempts: tried });
        this.#fail(provider);
        await sleep(50);
      }
    }
    const err = new Error(`No model provider could answer${lastError ? ': ' + lastError.message : ''}.`);
    err.attempts = tried;
    err.cause = lastError;
    throw err;
  }

  async #record({ provider, model, latencyMs, costUsd, usage = {}, ok, taskId, route, error }) {
    if (!this.daemon) return;
    await this.daemon.call('metrics.record', {
      kind: 'model_call', provider, model, task_id: taskId, latency_ms: latencyMs, cost_usd: costUsd,
      input_tokens: usage.inputTokens, output_tokens: usage.outputTokens, ok, data: { route, ...(error ? { error: String(error).slice(0, 300) } : {}) },
    }).catch(() => {});
  }

  /** Loads a stored conversation as neutral messages (for continuing it, possibly elsewhere). */
  async history(conversationId) {
    if (!this.daemon || !conversationId) return [];
    const conv = await this.daemon.call('conversation.get', { id: conversationId });
    return conv.messages.map((m) => ({ role: m.role, content: m.content }));
  }

  /**
   * Asks other models for their view. Each answers independently (they do not see each other's
   * answers) in a structured form: answer, confidence, recommended actions, caveats.
   * `actions` lists tools the caller can execute; recommended actions outside it are dropped.
   */
  async consult({ question, context = '', exclude = [], providers, count = 2, sensitivity = 'personal', taskId, actions = [], signal, conversationId } = {}) {
    const pool = (providers || [...new Set(this.candidates({ route: 'consult', exclude }).map(([p]) => p))]).slice(0, count);
    if (!pool.length) throw Error('No other model is configured to consult.');
    const toolList = actions.length ? `\nTools the asking agent can run (recommend only these, with exact inputs):\n${actions.map((a) => `- ${a.name}: ${a.description}`).join('\n')}` : '';
    const system = 'You are being consulted by Operator, an AI agent acting for its owner. Give your independent, careful view. ' +
      'Reply with JSON only: {"answer": string, "confidence": number 0-1, "recommended_actions": [{"tool": string, "input": object, "why": string}], "caveats": [string]}.' + toolList;
    const messages = [{ role: 'user', content: `${context ? 'Context:\n' + context + '\n\n' : ''}Question: ${question}` }];
    const results = await Promise.all(pool.map(async (provider) => {
      try {
        const r = await this.chat({ route: 'consult', prefer: provider, exclude: Object.keys(this.providers).filter((p) => p !== provider), system, messages, maxTokens: 4000,
          sensitivity, taskId, signal, conversationId: conversationId === undefined ? undefined : null, title: `Consultation: ${question.slice(0, 80)}` });
        const parsed = parseJsonAnswer(r.text) || { answer: r.text, confidence: null, recommended_actions: [], caveats: ['answer was not structured'] };
        const allowed = new Set(actions.map((a) => a.name));
        const recommended = (Array.isArray(parsed.recommended_actions) ? parsed.recommended_actions : [])
          .filter((a) => a && typeof a.tool === 'string' && allowed.has(a.tool))
          .slice(0, 10);
        return { provider: r.provider, model: r.model, answer: String(parsed.answer ?? ''), confidence: Number(parsed.confidence) || null,
          recommended_actions: recommended, caveats: Array.isArray(parsed.caveats) ? parsed.caveats.map(String) : [],
          latencyMs: r.latencyMs, costUsd: r.costUsd, conversationId: r.conversationId };
      } catch (e) {
        return { provider, error: String(e.message || e).slice(0, 300) };
      }
    }));
    const answered = results.filter((r) => !r.error);
    return { responses: results, answered: answered.length, agreement: agreement(answered.map((r) => r.answer)) };
  }

  /**
   * Independent completion check by a different provider than `actor` when one is available.
   * Returns {verified, reason, provider, model}. An unparseable answer counts as not verified.
   */
  async verify({ goal, summary, evidence = '', image, actor, sensitivity = 'personal', taskId, signal } = {}) {
    const content = [{ type: 'text', text: `Goal: ${goal}\nThe agent claims: ${summary}\nIts evidence: ${evidence || '(none)'}\n` +
      'Decide strictly from what is shown whether the goal is fully done. Reply with JSON only: {"verified": boolean, "reason": string}.' }];
    if (image) content.push(image);
    // Another provider of the same vendor (Claude Code for Anthropic, Codex for OpenAI) is not independent.
    const vendor = (p) => this.providers[p]?.vendor || p;
    const same = actor ? Object.keys(this.providers).filter((p) => vendor(p) === vendor(actor)) : [];
    const exclude = actor && this.candidates({ route: 'verify', exclude: same.length ? same : [actor], needsVision: Boolean(image) }).length ? (same.length ? same : [actor]) : [];
    const r = await this.chat({ route: 'verify', exclude, system: 'You are a strict, independent verifier. You did not do this work. Do not accept claims without evidence.',
      messages: [{ role: 'user', content }], maxTokens: 1500, sensitivity, taskId, signal });
    const v = parseJsonAnswer(r.text);
    return { verified: v?.verified === true, reason: String(v?.reason || r.text || 'no reason given').slice(0, 1000), provider: r.provider, model: r.model, costUsd: r.costUsd, independent: vendor(r.provider) !== vendor(actor) };
  }
}

/** Rough agreement between free-text answers: mean pairwise word overlap (0-1). */
export function agreement(answers) {
  const sets = answers.map((a) => new Set(String(a).toLowerCase().split(/\W+/).filter((w) => w.length > 3)));
  if (sets.length < 2) return null;
  let total = 0, n = 0;
  for (let i = 0; i < sets.length; i++) for (let j = i + 1; j < sets.length; j++) {
    const inter = [...sets[i]].filter((w) => sets[j].has(w)).length;
    const union = new Set([...sets[i], ...sets[j]]).size || 1;
    total += inter / union; n++;
  }
  return Math.round((total / n) * 100) / 100;
}

export { textOf };
