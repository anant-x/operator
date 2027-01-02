// Model router: picks a provider for each request, falls back when one fails, keeps
// conversations in the daemon under stable ids, applies data boundaries, and records cost and
// latency. Also lets one agent consult other models and have its work verified by a model it
// did not write with.
import { applyBoundary } from './boundary.js';
import { assistantMessage, forStorage, parseJsonAnswer, parts, textOf } from './messages.js';
import { classifyError, normalizeModel, KIND_ADVICE } from './errors.js';
import { ModelRegistry, tierOf } from './registry.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Whether trying another provider or model can help (see errors.js for the classification). */
const TRANSIENT = new Set(['rate_limit', 'overloaded', 'server', 'timeout', 'network']);

export function isRetryable(e) {
  return classifyError(e).retry === 'other';
}

// Which failure explains an exhausted request best, for the message the owner sees.
const KIND_RANK = ['budget', 'no_model', 'model_unavailable', 'auth', 'quota', 'content_policy', 'context_length', 'network', 'timeout', 'rate_limit', 'overloaded', 'server', 'bad_request', 'unknown'];

/** The error thrown when no model could answer: what, why, the evidence, and what the owner can do. */
export function exhaustedError(tried, lastError) {
  const kinds = tried.map((t) => t.kind).filter(Boolean);
  const kind = KIND_RANK.find((k) => kinds.includes(k)) || (lastError ? classifyError(lastError).kind : 'unknown');
  const advice = KIND_ADVICE[kind] || KIND_ADVICE.unknown;
  const err = new Error(`No model provider could answer: ${advice.what}${lastError ? ` (${String(lastError.message || lastError).slice(0, 200)})` : ''}`);
  err.kind = kind;
  err.attempts = tried;
  err.cause = lastError;
  err.actionable = {
    what: advice.what, cause: lastError ? String(lastError.message || lastError).slice(0, 300) : null,
    evidence: tried.map((t) => `${t.provider}/${t.model}: ${t.kind || 'error'}${t.status ? ` (HTTP ${t.status})` : ''}${t.error ? ` ${t.error.slice(0, 160)}` : ''}`),
    automatic: ['rate_limit', 'overloaded', 'server', 'network', 'timeout'].includes(kind), owner_action: advice.action,
  };
  return err;
}

export class Router {
  /**
   * @param {{providers: Record<string, {adapter:any, trust?:'local'|'personal'|'public', images?:boolean,
   *          prices?:Record<string,{input:number,output:number,cacheRead?:number}>}>,
   *          routes: Record<string, Array<[string,string]>>, daemon?: any, now?: ()=>number}} o
   */
  constructor({ providers, routes, daemon = null, now = Date.now, breakerThreshold = 3, breakerMs = 60000, policy = 'quality', stats = null,
    registry = null, limits = {}, revision = null, mode = null }) {
    this.providers = providers;
    // Per-model state that survives restarts: retired models, cool-downs, provider blocks (auth, quota).
    this.registry = registry || new ModelRegistry({ file: null, now });
    this.limits = limits || {};
    this.revision = revision;   // the configuration revision these providers and routes came from
    this.mode = mode;
    this.announced = new Set(); // provider/model pairs whose retirement the owner was told about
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

  /**
   * Whether the provider's suggested replacement for a retired model may be used without asking:
   * it must be offered to this account (when the list is known), and not cost more than the
   * retired model (by published prices, else by model tier), unless the owner allowed paid
   * fallbacks. Never silently moves to a more expensive model.
   */
  replacementFor(provider, model, replacement) {
    const repl = normalizeModel(replacement || '');
    if (!repl || repl === normalizeModel(model)) return { use: false, reason: 'no replacement named' };
    if (this.registry.blocked(provider, repl)) return { use: false, model: repl, reason: 'the replacement is unavailable too' };
    const listed = this.registry.listed(provider);
    if (listed && !listed.includes(repl)) return { use: false, model: repl, reason: 'the replacement is not offered to this account' };
    if (this.providers[provider]?.trust === 'local') return { use: true, model: repl, reason: 'local model' };
    const a = this.price(provider, model), b = this.price(provider, repl);
    let cheaper = null;
    if (a?.input != null && b?.input != null) cheaper = b.input <= a.input && (b.output ?? 0) <= (a.output ?? Infinity);
    else { const ta = tierOf(model), tb = tierOf(repl); if (ta != null && tb != null) cheaper = tb <= ta; }
    if (cheaper === true) return { use: true, model: repl, reason: 'not more expensive than the retired model' };
    if (this.limits.paid_fallback === 'allow') return { use: true, model: repl, reason: 'paid fallbacks are allowed' };
    return { use: false, model: repl, ask: this.limits.paid_fallback !== 'never', reason: cheaper === false ? 'the replacement costs more' : 'the replacement\'s price is unknown' };
  }

  /** A route entry as it can be used now: itself, its accepted replacement, or null (blocked). */
  usable(provider, model) {
    const b = this.registry.blocked(provider, model);
    if (!b) return [provider, model];
    if (b.kind === 'model_unavailable' && b.replacement) {
      const r = this.replacementFor(provider, model, b.replacement);
      if (r.use && !this.registry.blocked(provider, r.model)) return [provider, r.model, { replaced: model }];
    }
    // A short transient cooldown (rate limit, overload, timeout) only moves the model to the back
    // of the queue: with one provider configured, waiting out a blip beats failing the task.
    // A retired model, a refused key and a spent quota are skipped.
    if (TRANSIENT.has(b.kind) && b.until) return [provider, model, { cooling: b.until }];
    return null;
  }

  /** Candidate [provider, model] pairs for a request, in order. */
  candidates({ route = 'reasoning', prefer, exclude = [], needsVision = false, needsTools = false } = {}) {
    let list = this.rank([...(this.routes[route] || this.routes.reasoning || [])]);
    if (prefer) list.sort((a, b) => (b[0] === prefer) - (a[0] === prefer));
    list = list.filter(([p]) => this.providers[p] && !exclude.includes(p));
    if (needsVision) list = list.filter(([p, m]) => this.providers[p].images !== false && (this.price(p, m)?.vision ?? true) && this.registry.entry(p, m)?.capabilities?.vision !== false);
    if (needsTools) list = list.filter(([p, m]) => this.providers[p].tools !== false && this.registry.entry(p, m)?.capabilities?.tools !== false);
    // Retired models, providers whose key was refused or whose quota is spent, and models cooling
    // down are skipped (a retired model with an acceptable replacement is swapped for it).
    const seen = new Set();
    list = list.map(([p, m]) => this.usable(p, m)).filter((c) => c && !seen.has(`${c[0]}/${c[1]}`) && seen.add(`${c[0]}/${c[1]}`));
    list = [...list.filter((c) => !c[2]?.cooling), ...list.filter((c) => c[2]?.cooling).sort((a, b) => a[2].cooling - b[2].cooling)];
    const open = list.filter(([p]) => this.available(p));
    return open.length ? open : list; // when every transient breaker is open, still try rather than fail outright
  }

  /** Spend this month from the daemon's metrics (cached for five minutes). */
  async monthSpend() {
    if (!this.daemon) return 0;
    if (this.spend && this.now() - this.spend.at < 300000) return this.spend.usd;
    const d = new Date(this.now());
    const since = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
    const s = await this.daemon.call('metrics.summary', { since }).catch(() => null);
    const usd = Object.values(s?.providers || {}).reduce((sum, x) => sum + (Number(x.cost_usd) || 0), 0);
    this.spend = { at: this.now(), usd };
    return usd;
  }

  /** Applies a rebuilt router's providers, routes and settings in place (live configuration reload). */
  adopt(next) {
    for (const k of ['providers', 'routes', 'policy', 'limits', 'revision', 'mode']) this[k] = next[k];
    if (next.registry && next.registry !== this.registry) this.registry = next.registry;
    this.health.clear(); // a new key or setting deserves a fresh chance
    this.stats = next.stats ?? this.stats;
    return this;
  }

  /** A router frozen at the current configuration revision, for one task (shares model state). */
  pin() {
    const r = new Router({ providers: this.providers, routes: this.routes, daemon: this.daemon, now: this.now, breakerThreshold: this.breakerThreshold,
      breakerMs: this.breakerMs, policy: this.policy, stats: this.stats, registry: this.registry, limits: this.limits, revision: this.revision, mode: this.mode });
    r.health = this.health;
    r.announced = this.announced;
    return r;
  }

  async #announce(type, data) {
    if (!this.daemon) return;
    await this.daemon.call('event.publish', { type, data }).catch(() => {});
  }

  /**
   * One model turn. Returns the normalized response plus provider, model, latencyMs, costUsd,
   * attempts and the redaction report. With conversationId the exchange is appended in the
   * daemon so the conversation survives restarts and can continue on another provider.
   */
  async chat({ route, prefer, exclude, system, messages, tools, maxTokens, effort, signal, attemptMs, sensitivity = 'personal',
    conversationId, taskId, title, persist = true } = {}) {
    const needsVision = messages.some((m) => parts(m.content).some((p) => p.type === 'image'));
    const tried = [];
    let lastError;
    if (this.policy !== 'quality') this.refreshStats().catch(() => {});
    let queue = this.candidates({ route, prefer, exclude, needsVision, needsTools: Boolean(tools?.length) });
    // Over the monthly limit, only models that cost nothing per call remain (local, the owner's own CLI tools).
    if (this.limits.monthly_usd && await this.monthSpend() >= this.limits.monthly_usd) {
      queue = queue.filter(([p]) => this.providers[p].trust === 'local' || this.providers[p].vendor);
      if (!queue.length) {
        tried.push({ provider: '-', model: '-', kind: 'budget', error: `$${(this.spend?.usd ?? 0).toFixed(2)} of $${this.limits.monthly_usd} spent this month` });
        throw exhaustedError(tried, new Error(`The monthly limit of $${this.limits.monthly_usd} for paid models is reached.`));
      }
    }
    if (!queue.length) {
      // Say why: each configured model's block (retired, key refused, quota spent), so the task's
      // failure names the owner's fix instead of reading like a passing outage.
      for (const [p, m] of this.routes[route] || this.routes.reasoning || []) {
        const b = this.providers[p] ? this.registry.blocked(p, m) : null;
        if (b) tried.push({ provider: p, model: m, kind: b.kind, error: String(b.reason || '').slice(0, 200) });
      }
      if (!tried.length) tried.push({ provider: '-', model: '-', kind: 'no_model' });
      throw exhaustedError(tried, new Error('No configured model can take this request (retired, refused, or without a capability it needs).'));
    }
    for (let qi = 0; qi < queue.length; qi++) {
      const [provider, model, note] = queue[qi];
      const cfg = this.providers[provider];
      let safe;
      try { safe = applyBoundary(messages, { trust: cfg.trust || 'public', sensitivity, images: cfg.images !== false }); }
      catch (e) { tried.push({ provider, model, error: e.message }); lastError = e; continue; }
      const started = this.now();
      // `attemptMs`: how long each model gets before the next one is asked (a caller racing a clock).
      const limit = attemptMs ? AbortSignal.timeout(attemptMs) : null;
      try {
        const response = await cfg.adapter.chat({ model, system, messages: safe.messages, tools, maxTokens, effort, signal: limit ? (signal ? AbortSignal.any([signal, limit]) : limit) : signal });
        const latencyMs = this.now() - started;
        // Which provider made each tool call, so a later fallback to another provider can tell its
        // own calls (sent back natively) from foreign ones.
        for (const c of response.toolCalls || []) c.origin ??= provider;
        const costUsd = this.cost(provider, response.model || model, response.usage || {});
        this.#ok(provider);
        this.registry.noteSuccess(provider, model, latencyMs);
        await this.#record({ provider, model: response.model || model, latencyMs, costUsd, usage: response.usage, ok: true, taskId, route, replaced: note?.replaced });
        const out = { ...response, provider, model: response.model || model, latencyMs, costUsd, attempts: [...tried, { provider, model, ok: true }], redacted: safe.report,
          revision: this.revision, ...(note?.replaced ? { replacedFrom: note.replaced } : {}) };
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
        // Cut short by this caller's own hurry: that says nothing about the provider, so it stays
        // available to every other task (no breaker, not marked unreachable).
        const hurried = Boolean(limit?.aborted) && (e === limit.reason || ['AbortError', 'TimeoutError'].includes(e?.name));
        const c = hurried ? classifyError(limit.reason) : this.registry.noteFailure(provider, model, classifyError(e));
        tried.push({ provider, model, error: String(e.message || e).slice(0, 300), status: e.status, kind: c.kind });
        await this.#record({ provider, model, latencyMs, costUsd: null, ok: false, taskId, route, error: e.message, kind: c.kind });
        lastError = e;
        if (c.retry === 'never') throw Object.assign(e, { attempts: tried, kind: c.kind });
        if (c.kind === 'model_unavailable') {
          // Never asked again until the provider lists it again; its own suggested replacement
          // is tried right away when it is acceptable, otherwise the owner is asked.
          const r = this.replacementFor(provider, model, c.replacement);
          if (r.use && !queue.some(([p, m]) => p === provider && m === r.model)) queue.splice(qi + 1, 0, [provider, r.model, { replaced: model }]);
          const key = `${provider}/${normalizeModel(model)}`;
          if (!this.announced.has(key)) {
            this.announced.add(key);
            await this.#announce('provider.model_unavailable', { provider, model: normalizeModel(model), replacement: r.model || c.replacement || null, used: Boolean(r.use),
              ask: Boolean(r.ask), reason: r.reason, message: c.message.slice(0, 300), revision: this.revision });
          }
        } else if (c.kind === 'auth' || c.kind === 'quota') {
          await this.#announce('provider.unusable', { provider, kind: c.kind, message: c.message.slice(0, 300) });
        } else if (!hurried && TRANSIENT.has(c.kind)) this.#fail(provider); // the provider's circuit breaker counts every transient failure
        await sleep(50);
      }
    }
    throw exhaustedError(tried, lastError);
  }

  async #record({ provider, model, latencyMs, costUsd, usage = {}, ok, taskId, route, error, kind, replaced }) {
    if (!this.daemon) return;
    await this.daemon.call('metrics.record', {
      kind: 'model_call', provider, model, task_id: taskId, latency_ms: latencyMs, cost_usd: costUsd,
      input_tokens: usage.inputTokens, output_tokens: usage.outputTokens, ok,
      data: { route, revision: this.revision, ...(error ? { error: String(error).slice(0, 300), kind } : {}), ...(replaced ? { replaced_from: replaced } : {}) },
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
