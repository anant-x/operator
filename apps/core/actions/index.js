// Application actions: what Operator does in other systems, as typed operations rather than raw
// HTTP from a model. For each one the harness
//   1. checks the input against the action's schema,
//   2. asks the daemon's standing policy (category, merchant/domain, amount): never the model,
//   3. adds the credential from the OS credential store (the model never sees it),
//   4. runs it under the action journal, so a crash or a retry never does it twice blindly,
//   5. verifies it independently against the system it changed (the event's new time, the message
//      in the Sent folder, the branch at the pushed commit), and records that evidence,
//   6. when an interrupted attempt left the outcome unknown, settles it the same way, from the
//      system's own records, before anything is tried again.
// Read-only actions (lists, statuses, logs) skip 2, 4 and 5.
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { Credentials } from './credentials.js';
import { ApiError } from './http.js';
import { githubActions, GitHub } from './github.js';
import { googleActions, Google } from './google.js';
import { declarativeActions } from './declarative.js';

export { ApiError } from './http.js';
export { Credentials } from './credentials.js';

/** Stable JSON (sorted keys), so the same input always gives the same idempotency key. */
export function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}
const digest = (v) => createHash('sha256').update(stable(v)).digest('hex').slice(0, 20);

/** Checks a value against the small JSON-schema subset actions use. Returns a list of problems. */
export function validate(schema, value, path = 'input') {
  const out = [];
  if (!schema) return out;
  const t = schema.type;
  if (t === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [`${path} must be an object`];
    for (const k of schema.required || []) if (value[k] === undefined || value[k] === null || value[k] === '') out.push(`${path}.${k} is required`);
    for (const [k, v] of Object.entries(value)) {
      const s = schema.properties?.[k];
      if (!s) { if (schema.additionalProperties === false) out.push(`${path}.${k} is not allowed`); continue; }
      if (v !== undefined && v !== null) out.push(...validate(s, v, `${path}.${k}`));
    }
    return out;
  }
  if (t === 'string') {
    if (typeof value !== 'string') return [`${path} must be a string`];
    if (schema.maxLength && value.length > schema.maxLength) out.push(`${path} is longer than ${schema.maxLength}`);
    if (schema.enum && !schema.enum.includes(value)) out.push(`${path} must be one of ${schema.enum.join(', ')}`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) out.push(`${path} has the wrong format`);
    return out;
  }
  if (t === 'number' || t === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value) || (t === 'integer' && !Number.isInteger(value))) return [`${path} must be a${t === 'integer' ? 'n integer' : ' number'}`];
    if (schema.minimum !== undefined && value < schema.minimum) out.push(`${path} must be at least ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) out.push(`${path} must be at most ${schema.maximum}`);
    return out;
  }
  if (t === 'boolean') return typeof value === 'boolean' ? out : [`${path} must be true or false`];
  if (t === 'array') {
    if (!Array.isArray(value)) return [`${path} must be a list`];
    if (schema.maxItems && value.length > schema.maxItems) out.push(`${path} has more than ${schema.maxItems} items`);
    value.forEach((v, i) => out.push(...validate(schema.items, v, `${path}[${i}]`)));
    return out;
  }
  return out;
}

export class NotAuthorizedError extends Error {
  constructor(message, { pending = null, denied = false } = {}) { super(message); this.name = 'NotAuthorized'; this.pending = pending; this.denied = denied; }
}

export class ActionRunner {
  /**
   * @param {object} o
   * @param {Credentials} [o.credentials]
   * @param {Function} [o.fetch]
   * @param {string} [o.home]
   * @param {object} [o.config]   connectors.json "actions": {github: {api, gitBase, pushToOwnPullRequests}, google: {...}}
   * @param {any[]} [o.connectors] enabled generated connector specs (from the daemon's registry)
   */
  constructor({ credentials, fetch: fetchImpl = globalThis.fetch, home = homedir(), config = {}, connectors = [], now = Date.now, log = () => {}, exec, loadConnectors = null, refreshMs = 60000 } = {}) {
    this.credentials = credentials || new Credentials({ fetch: fetchImpl });
    this.fetch = fetchImpl; this.home = home; this.config = config; this.now = now; this.log = log;
    this.loadConnectors = loadConnectors; this.refreshMs = refreshMs; this.loadedAt = 0;
    this.connected = null; this.connectedAt = 0; // connector -> credential stored (null: not looked at yet)
    this.apis = {
      github: new GitHub({ credentials: this.credentials, fetch: fetchImpl, home, ...(config.github || {}), exec }),
      google: new Google({ credentials: this.credentials, fetch: fetchImpl, ...(config.google || {}) }),
    };
    this.defs = new Map();
    for (const d of [...githubActions(), ...googleActions()]) this.defs.set(d.name, d);
    this.setConnectors(connectors);
  }

  /** Replaces the generated connectors' actions (called when the owner enables or disables one). */
  setConnectors(specs) {
    for (const name of [...this.defs.keys()]) if (name.startsWith('connector.')) this.defs.delete(name);
    for (const d of declarativeActions(specs, { credentials: this.credentials, fetch: this.fetch })) this.defs.set(d.name, d);
  }

  /**
   * Reloads the enabled generated connectors from the daemon and looks at which connectors have
   * a credential stored (each at most once a minute).
   */
  async refresh({ force = false } = {}) {
    if (this.loadConnectors && (force || this.now() - this.loadedAt >= this.refreshMs)) {
      try { this.setConnectors(await this.loadConnectors()); this.loadedAt = this.now(); }
      catch (e) { this.log(`Generated connectors not loaded: ${e.message}`); }
    }
    if (force || !this.connected || this.now() - this.connectedAt >= this.refreshMs) {
      const specs = new Map();
      for (const d of this.defs.values()) if (!specs.has(d.connector)) specs.set(d.connector, d.api || null);
      const next = new Map();
      for (const [c, spec] of specs) next.set(c, await this.credentials.has(c, spec).catch(() => false));
      this.connected = next; this.connectedAt = this.now();
    }
  }

  has(name) { return this.defs.has(name); }
  /**
   * The action exists and its connector has a credential stored: what plans offer. Before the
   * first refresh nothing is known, and a plan finds out when the action runs.
   */
  usable(name) {
    const d = this.defs.get(name);
    return Boolean(d) && this.connected?.get(d.connector) !== false;
  }
  changes(name) { const d = this.defs.get(name); return Boolean(d && !d.read); }
  def(name) {
    const d = this.defs.get(name);
    if (!d) throw new ApiError(`Unknown action ${name}. Available: ${[...this.defs.keys()].join(', ')}`);
    return d;
  }

  /** Descriptions for a model: name, what it does, its input, and whether it changes anything. */
  describe({ prefix } = {}) {
    return [...this.defs.values()].filter((d) => !prefix || prefix.some((p) => d.name.startsWith(p)))
      .map((d) => ({ name: d.name, description: d.description, input_schema: d.input, changes: !d.read }));
  }

  /**
   * Runs an action.
   * @param {string} name
   * @param {object} input
   * @param {object} env
   * @param {Function} env.authorize  (req) => Promise<void>; throws when not authorized
   * @param {Function} env.act        the journal: (kind, intent, fn, {key, verify}) => {duplicate, action, result}
   * @param {Function} [env.reconcile] (actionId, outcome, evidence) => Promise
   * @param {string} env.key          a stable prefix for idempotency (the task or problem and attempt)
   * @returns {Promise<{ok:boolean, result:any, verification:{ok:boolean, detail:string, evidence:any}|null, duplicate?:boolean, reconciled?:string}>}
   */
  /**
   * What running an action would ask the owner's policy, without doing anything: its inputs are
   * checked and its own preconditions applied (which may refuse it outright). Used to ask once for
   * a plan of several changes.
   */
  async preview(name, input = {}) {
    const def = this.def(name);
    const problems = validate(def.input, input);
    if (problems.length) throw new ApiError(`${name}: ${problems.join('; ')}`);
    if (def.read) return null;
    const req = await def.authorize(def.api || this.apis[def.connector], input, this);
    return { app: def.connector, ...req, summary: String(req.summary).slice(0, 900) };
  }

  async run(name, input = {}, env) {
    const def = this.def(name);
    const problems = validate(def.input, input);
    if (problems.length) throw new ApiError(`${name}: ${problems.join('; ')}`);
    const api = def.api || this.apis[def.connector];
    if (def.read) return { ok: true, result: await def.run(api, input, this, env), verification: null, read: true };
    const req = await def.authorize(api, input, this);
    const ask = () => env.authorize({ app: def.connector, ...req, summary: String(req.summary).slice(0, 900) });
    const key = `${env.key}:${name}:${digest(def.key ? def.key(input) : input)}`;
    // An earlier attempt of this exact action that succeeded, or whose answer was lost: it was
    // authorized then, and it is settled from the application's records without asking the owner
    // again (a yes or no about something that may already have happened means nothing). Only if
    // the application shows it never happened is the owner asked before it is done.
    const prior = env.prior ? await Promise.resolve().then(() => env.prior(key)).catch(() => null) : null;
    let asked = false;
    if (!['succeeded', 'verified', 'skipped', 'executing', 'uncertain'].includes(prior?.status)) { await ask(); asked = true; }
    const intent = { describe: String(req.summary).slice(0, 300), action: name, input: redact(input) };
    let verification = null;
    const verify = async (result) => {
      verification = await def.verify(api, input, result, this).catch((e) => ({ ok: false, detail: `could not verify: ${e.message}` }));
      return { verified: verification.ok, evidence: { detail: verification.detail, ...(verification.evidence || {}) } };
    };
    for (let round = 0; round < 2; round++) {
      try {
        const done = await env.act(`action.${name}`, intent, () => def.run(api, input, this, env), { key, verify });
        if (done.duplicate) {
          // It already happened (an earlier attempt): check the world again rather than trust the record.
          await verify(done.result);
          return { ok: verification.ok, result: done.result, verification, duplicate: true };
        }
        return { ok: true, result: done.result, verification };
      } catch (e) {
        if (e?.name !== 'ReconcileRequired' || !def.reconcile || !env.reconcile || round) throw e;
        // An interrupted attempt: look at the system's own records before doing anything again.
        const r = await def.reconcile(api, input, this).catch((err) => ({ outcome: 'unknown', evidence: err.message }));
        await env.reconcile(e.action.id, r.outcome, r.evidence ?? null);
        if (r.outcome === 'happened') {
          await verify(r.result ?? null);
          // Confirmed in the system after the fact: the journal holds that confirmation too, so later
          // checks see a verified action and not merely one that seems to have happened.
          if (verification.ok && env.verified) await env.verified(e.action.id, true, { detail: verification.detail, ...(verification.evidence || {}) }).catch(() => {});
          return { ok: verification.ok, result: r.result ?? null, verification, reconciled: 'happened' };
        }
        if (r.outcome !== 'not_happened') throw e;
        // Not done: the journal lets the action run again, as a new change the owner authorizes.
        if (!asked) { await ask(); asked = true; }
      }
    }
    throw new ApiError(`${name} could not be settled`);
  }

  /**
   * Settles a journal action left uncertain by an interrupted attempt, from the system's own
   * records (the branch on GitHub, the message in Sent, the event's time). Returns
   * {outcome, evidence}, or null when the action cannot be checked this way.
   */
  async settle(action) {
    const name = action?.intent?.action || String(action?.kind || '').replace(/^action\./, '');
    const def = this.defs.get(name);
    if (!def?.reconcile || !action.intent?.input) return null;
    const r = await def.reconcile(def.api || this.apis[def.connector], action.intent.input, this).catch((e) => ({ outcome: 'unknown', evidence: e.message }));
    return { outcome: r.outcome, evidence: typeof r.evidence === 'string' ? r.evidence : JSON.stringify(r.evidence ?? null) };
  }
}

/**
 * Inputs as recorded in the journal: nothing that looks like a secret. Kept whole otherwise
 * (schemas bound their size), because settling an interrupted action reads them back.
 */
function redact(input) {
  const out = {};
  for (const [k, v] of Object.entries(input || {})) out[k] = /token|secret|password|key$/i.test(k) ? '[redacted]' : v;
  return out;
}

/**
 * The journal and authorization for actions the intelligence engine runs itself (no agent task):
 * an `ask` does not wait; it raises NotAuthorizedError with the pending approval, so the problem
 * can wait for the owner. `approved` names an approval the owner already gave: it covers exactly
 * the action it was asked for (same category and summary), nothing else.
 * `decisions` collects how each action was authorized (the standing rule, or the owner).
 */
export function engineEnv(client, { key, problemId, kind, option = null, summary: context = '', worker = 'intelligence', approved = null }) {
  const decisions = [];
  return {
    key, decisions,
    async authorize(req) {
      if (approved) {
        const a = await client.call('approval.get', { id: approved }).catch(() => null);
        const summary = String(req.summary).slice(0, 1000);
        // The approval covers exactly what it named: this action, or this action in the list asked about together.
        if (a?.status === 'approved' && a.category === req.category && (a.summary === summary || (Array.isArray(a.context?.batch) && a.context.batch.includes(String(req.summary))))) {
          decisions.push({ by: 'owner', approval_id: a.id, category: req.category });
          return { decision: 'allow', approval_id: a.id };
        }
      }
      const d = await client.call('authz.check', { ...req, kind, goal: context, problem_id: problemId, ...(option ? { option } : {}), create_approval: true, expires_ms: 3 * 86400000, default: 'ask', action: true });
      if (d.decision === 'allow') { decisions.push({ by: d.rule_id ? 'rule' : 'default', rule_id: d.rule_id || null, category: req.category }); return d; }
      if (d.decision === 'deny') throw new NotAuthorizedError(`${d.reason} (${req.category}: ${req.summary})`, { denied: true });
      throw new NotAuthorizedError(`Waiting for the owner: ${req.summary}`, { pending: d.approval_id });
    },
    async act(kindName, intent, fn, { key: k, verify } = {}) {
      const begun = await client.call('journal.begin', { kind: kindName, intent: { ...intent, problem: problemId }, idempotency_key: k, consequential: true });
      if (begun.duplicate) return { duplicate: true, action: begun.action, result: begun.action.result };
      if (begun.reconcile) { const e = new Error(`${kindName} may already have happened`); e.name = 'ReconcileRequired'; e.action = begun.action; throw e; }
      let result;
      try { result = await fn(begun.action); }
      catch (e) {
        await client.call('journal.update', { id: begun.action.id, status: e?.uncertain ? 'uncertain' : 'failed', error: String(e?.message || e).slice(0, 2000) }).catch(() => {});
        throw e;
      }
      await client.call('journal.update', { id: begun.action.id, status: 'succeeded', result: result ?? null });
      if (verify) {
        const v = await verify(result).catch((e) => ({ verified: false, evidence: e.message }));
        await client.call('journal.verify', { id: begun.action.id, verified: Boolean(v.verified), evidence: v.evidence ?? null, by: worker }).catch(() => {});
      }
      return { duplicate: false, action: begun.action, result };
    },
    /** Asks once about several changes of one kind; the approval then covers each of them by name. */
    async authorizeBatch(reqs) {
      const summaries = reqs.map((r) => String(r.summary));
      const domains = [...new Set(reqs.map((r) => r.domain).filter(Boolean))];
      const d = await client.call('authz.check', { category: reqs[0].category, app: reqs[0].app, ...(domains.length === 1 ? { domain: domains[0] } : {}), kind, goal: context,
        summary: `${reqs.length} changes: ${summaries.map((x, i) => `${i + 1}) ${x}`).join(' ')}`.slice(0, 1000), batch: summaries, problem_id: problemId, ...(option ? { option } : {}),
        create_approval: true, expires_ms: 3 * 86400000, default: 'ask', action: true });
      if (d.decision === 'deny') throw new NotAuthorizedError(`${d.reason} (${reqs[0].category})`, { denied: true });
      if (d.decision !== 'allow') throw new NotAuthorizedError(`Waiting for the owner: ${reqs.length} changes`, { pending: d.approval_id });
      return d;
    },
    reconcile: (id, outcome, evidence) => client.call('journal.reconcile', { id, outcome, evidence }),
    verified: (id, ok, evidence) => client.call('journal.verify', { id, verified: ok, evidence, by: worker }),
    prior: (k) => priorAction(client, k),
  };
}

/** The journal's record of an action with exactly this idempotency key, or null. */
export async function priorAction(client, key) {
  const list = await client.call('journal.list', { key_prefix: key, limit: 20 });
  return list.find((a) => a.idempotency_key === key) || null;
}
