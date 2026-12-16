// The problem-solving engine: the loop that turns what Operator observes into real outcomes.
//
//   observe   daemon events (new items, finished tasks, decisions, screen signals) and a tick
//   detect    twelve modules look at the shared world (items, tasks, world model, objectives)
//             and report problems, risks and opportunities; the daemon deduplicates them
//   triage    importance × urgency × the objective they serve × what the owner has shown matters
//   plan      module playbooks, the versioned skill library and, when neither has an answer, a
//             model's plan (agent steps or typed application actions), ranked by expected value
//             and put to other models when close                                    (planner.js)
//   authorize the daemon's standing rules decide (never a model); the owner is asked otherwise
//   execute   a task graph for the agents, an action of Operator's own, or application actions
//             the engine runs itself, each journaled and authorized as it runs      (executor.js)
//   verify    preparation is checked for what it is; the problem is resolved only on evidence
//             from the world, otherwise it waits as prepared or executed and is looked at again
//             until the world confirms it, refutes it, or patience runs out         (verifier.js,
//             checks.js)
//   learn     a skill version per way that worked; runs count outcomes, not effort  (learner.js)
//   monitor   resolved problems are watched; one that comes back counts against its solution
//
// All state lives in operatord. Problems are leased like tasks, so an engine that crashes is
// replaced by the next one (or itself after a restart) exactly where it stopped, and two engines
// never work on the same problem. Every side effect is keyed, so repeating a step is harmless.
import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import { clip, Context, DAY, HOUR, MIN, render } from './common.js';
import { runChecks } from './checks.js';
import { enabledModules } from './modules/index.js';
import decision from './modules/decision.js';
import { answer as retrievalAnswer } from './modules/retrieval.js';
import { syncWorld } from './world.js';
import { choose } from './planner.js';
import { execute, progress, runLocal } from './executor.js';
import { finish, followUp, recover, verify } from './verifier.js';
import { adjust, learn, onRecurred } from './learner.js';

export { expectedValue, taskGraph } from './planner.js';

const WORK = ['detected', 'triaged', 'planned', 'executing', 'verifying', 'awaiting_owner', 'prepared'];
const ACTIVE = ['planned', 'executing', 'verifying', 'awaiting_owner'];
// Modules worth a fresh look when an item of a kind arrives or changes.
const BY_KIND = {
  deadline: ['university', 'schedule'], event: ['schedule', 'travel', 'university'], followup: ['communication', 'career'],
  message: ['communication'], commitment: ['schedule'], opportunity: ['career', 'opportunity'], travel: ['travel', 'schedule'],
  notice: ['development', 'university', 'finance'], suggestion: ['university'], document: ['finance', 'travel'],
};
const DEFAULT_PREFS = { modules: {}, options: {}, approvals: {} };

export class IntelligenceEngine {
  /**
   * @param {object} o
   * @param {any} o.client          daemon connection (agent role)
   * @param {any} [o.router]        provider router (research, consultation, answers)
   * @param {object} [o.config]     connectors.json "intelligence" section
   * @param {any} [o.actions]       ActionRunner: application actions the engine runs and checks with
   */
  constructor({ client, router = null, config = {}, home, now = Date.now, tickMs, modules, log = () => {}, id, actions = null }) {
    this.client = client; this.router = router; this.config = config; this.now = now; this.log = log; this.actions = actions;
    this.tickMs = tickMs ?? (Number(config.tickSeconds) || 30) * 1000;
    this.modules = modules || enabledModules(config);
    this.ctx = new Context({ client, router, config, home, now, log, actions });
    this.owner = id || `intel:${hostname()}:${process.pid}:${randomBytes(3).toString('hex')}`;
    this.leaseMs = (Number(config.leaseSeconds) || 600) * 1000;
    this.minScore = config.minScore ?? 0.45;
    this.maxActive = config.maxActive ?? 6;
    this.maxAttempts = config.maxAttempts ?? 3;
    this.parallel = config.parallel ?? 3;
    this.pollMs = (Number(config.pollSeconds) || 120) * 1000;
    this.autonomy = config.autonomy === 'ask' ? 'ask' : 'prepare'; // 'prepare': safe preparation runs without asking
    this.state = new Map(); // module -> {nextAt, lastRun: {at, fingerprints:Set, ok}}
    this.prefs = structuredClone(DEFAULT_PREFS);
    this.worldAt = 0;
    this.timer = null; this.sub = null; this.running = null; this.stopped = false; this.kickTimer = null;
    this.status = { started_at: null, ticks: 0, last_tick: null, errors: [] };
  }

  /** A module this engine runs (disabled ones are not looked at). */
  mod(name) { return this.modules.find((m) => m.name === name) || null; }

  get hasModels() { return Boolean(this.router && Object.keys(this.router.providers || {}).length); }

  async start() {
    this.status.started_at = this.now();
    this.prefs = { ...structuredClone(DEFAULT_PREFS), ...((await this.client.call('kv.get', { key: 'intel:preferences' }).catch(() => null))?.value || {}) };
    for (const m of this.modules) this.state.set(m.name, { nextAt: 0, lastRun: null });
    this.sub = await this.client.subscribe({
      types: ['item.created', 'item.updated', 'item.accepted', 'task.completed', 'task.failed', 'task.cancelled', 'approval.decided', 'screen.signal',
        'problem.dismissed', 'problem.recurred', 'objective.added', 'objective.updated', 'intel.'],
    }, (e) => { this.onEvent(e).catch((err) => this.error('event ' + e.type, err)); }).catch(() => null);
    const loop = async () => {
      if (this.stopped) return;
      await this.runTick();
      if (!this.stopped) this.timer = setTimeout(loop, this.tickMs);
    };
    loop();
    return this;
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer); clearTimeout(this.kickTimer);
    await this.sub?.close().catch(() => {});
    await this.running;
  }

  /**
   * Runs a tick unless one is already running, and returns it. Every tick starts here: the daemon's lease cannot tell two
   * passes of this engine apart, so overlapping ticks would both advance the same problem.
   */
  runTick() {
    if (this.paused) return null; // the owner's global stop
    this.running ||= this.tick().catch((e) => this.error('tick', e)).finally(() => { this.running = null; });
    return this.running;
  }

  /** Runs a tick soon (debounced), for events that need a prompt answer. */
  kick(ms = 500) {
    if (this.stopped || this.kickTimer) return;
    this.kickTimer = setTimeout(() => {
      this.kickTimer = null;
      if (this.stopped) return;
      if (this.running) return this.kick(1000);
      this.runTick();
    }, ms);
  }

  error(where, e) {
    this.log(`Intelligence ${where}: ${e?.message || e}`);
    this.status.errors = [...this.status.errors.slice(-9), { at: this.now(), where, error: String(e?.message || e).slice(0, 300) }];
  }

  // ------------------------------------------------------------------------------ observe

  async onEvent(e) {
    if (this.paused) return; // the owner's global stop
    const d = e.data || {};
    const dirty = (names, ms = 5000) => {
      for (const n of names) { const st = this.state.get(n); if (st) st.nextAt = Math.min(st.nextAt, this.now() + ms); }
      this.kick(ms + 100);
    };
    switch (e.type) {
      case 'item.created': case 'item.updated': case 'item.accepted':
        if (d.kind) dirty(BY_KIND[d.kind] || []);
        else dirty(['university', 'schedule', 'communication', 'career', 'travel', 'finance', 'development'], 15000);
        return;
      case 'screen.signal':
        if (d.kind === 'build_failed') dirty(['development'], 1000);
        if (d.kind === 'security_prompt') dirty(['maintenance'], 1000);
        return;
      case 'task.completed': case 'task.failed': case 'task.cancelled': {
        if (!e.task_id) return;
        const t = await this.client.call('task.get', { id: e.task_id }).catch(() => null);
        const src = t?.source || '';
        if (src.startsWith('problem:')) {
          await this.client.call('problem.release', { id: src.slice(8), owner: this.owner, next_check: this.now() }).catch(() => {});
          this.kick();
        } else if ((src.startsWith('automation:') || src.startsWith('objective:')) && !t.parent_id) {
          await this.automationRun(t).catch((err) => this.error('automation outcome', err));
        } else if (src.startsWith('item:') && !t.parent_id && e.type !== 'task.cancelled') {
          // A suggestion an automation made, accepted by the owner, is a run of that automation.
          const it = (await this.client.call('item.list', { status: ['accepted', 'done'], limit: 500 }).catch(() => [])).find((i) => i.id === src.slice(5));
          if (it?.source === 'automation' && it.data?.rule_id) await this.automationRun(t, `automation:${it.data.rule_id}`).catch((err) => this.error('automation outcome', err));
        }
        if (e.type === 'task.failed') dirty(['maintenance'], 60000);
        return;
      }
      case 'approval.decided': return this.onDecision(d);
      case 'problem.dismissed': {
        this.adjust('modules', d.module, 0.8);
        await this.client.call('outcome.record', { kind: 'preference', problem_id: d.id, data: { dismissed: true, module: d.module, kind: d.kind } }).catch(() => {});
        return this.savePrefs();
      }
      case 'problem.recurred': return onRecurred(this, d);
      case 'objective.added': case 'objective.updated': return this.kick();
      case 'intel.ask': return this.onAsk(d);
      case 'intel.decide': return this.onDecide(d);
      default:
    }
  }

  /** Tasks Operator set up to run on their own (automations, objectives) count as autonomous work. */
  async automationRun(t, source = t.source) {
    let minutes = 0, proposed = false;
    if (source.startsWith('objective:')) {
      const o = (await this.client.call('objective.list', {}).catch(() => [])).find((x) => x.id === source.slice(10));
      minutes = Number(o?.success?.minutes_per_run) || 0; proposed = Boolean(o?.proposed_by);
    } else {
      const a = (await this.client.call('automation.list', {}).catch(() => [])).find((x) => x.id === source.slice(11));
      minutes = Number(a?.evidence?.minutes_per_run) || 0; proposed = Boolean(a?.proposed_by);
    }
    if (!proposed) return; // the owner's own automations are not Operator's to count
    const ok = t.status === 'completed' && t.verified !== false;
    await this.client.call('outcome.record', { kind: 'automation_run', module: 'workflow', task_id: t.id, minutes_saved: ok ? minutes : 0, autonomous: true,
      data: { ok, source } });
  }

  // ------------------------------------------------------------------------------- tick

  async tick() {
    const now = this.now();
    this.ctx.reset();
    // Which applications can be acted in right now (generated connectors, stored credentials).
    await this.actions?.refresh?.().catch((e) => this.error('actions', e));
    if (now - this.worldAt >= (this.config.worldMinutes ?? 10) * MIN) {
      this.worldAt = now;
      await syncWorld(this.ctx).catch((e) => this.error('world model', e));
    }
    await this.objectives().catch((e) => this.error('objectives', e));
    for (const m of this.modules) {
      const st = this.state.get(m.name);
      if (now >= st.nextAt) await this.detect(m);
    }
    await this.work();
    this.status.ticks++; this.status.last_tick = now;
    await this.client.call('kv.set', { key: 'intel:status', value: { ...this.status, owner: this.owner, modules: Object.fromEntries([...this.state].map(([k, v]) => [k, {
      next_at: v.nextAt, last_run: v.lastRun?.at || null, found: v.lastRun?.fingerprints.size ?? null, ok: v.lastRun?.ok ?? null, error: v.lastRun?.error || null }])) } }).catch(() => {});
  }

  /** Permanent objectives: each due one runs its generators (module checks, recurring tasks). */
  async objectives() {
    const due = await this.client.call('objective.claim_due', { limit: 10 });
    for (const o of due) {
      let made = 0;
      for (const [i, g] of (o.generators || []).entries()) {
        if (g.type === 'module') {
          const m = this.modules.find((x) => x.name === g.module);
          if (m) made += await this.detect(m, { objective: o });
        } else if (g.type === 'task') {
          const t = await this.client.call('task.create', { kind: g.task.kind, goal: g.task.goal, input: g.task.input || {}, source: `objective:${o.id}`,
            idempotency_key: `objective:${o.id}:${o.runs}:${i}`, tags: ['objective'] }).catch((e) => { this.error('objective task', e); return null; });
          if (t && !t.deduplicated) made++;
        }
      }
      const open = (await this.ctx.problems({ open: true })).filter((p) => p.objective_id === o.id).length;
      await this.client.call('objective.progress', { id: o.id, progress: { last_generated: made, open_problems: open, runs: o.runs } }).catch(() => {});
    }
  }

  /** One detection pass of a module. Returns how many problems it reported. */
  async detect(m, { objective = null } = {}) {
    const st = this.state.get(m.name) || { nextAt: 0, lastRun: null };
    const interval = (this.config.intervals?.[m.name] ?? m.intervalMs / MIN) * MIN;
    st.nextAt = this.now() + interval;
    let found;
    try { found = await m.detect(this.ctx); }
    catch (e) { st.lastRun = { at: this.now(), fingerprints: st.lastRun?.fingerprints || new Set(), ok: false, error: e.message }; this.error(`detect ${m.name}`, e); return 0; }
    const defaultObjective = objective || await this.ctx.objectiveFor(m.area);
    let n = 0;
    for (const c of found) {
      try {
        await this.client.call('problem.report', {
          fingerprint: c.fingerprint, module: m.name, kind: c.kind || 'problem', title: clip(c.title, 300), detail: c.detail ? clip(c.detail, 4000) : undefined,
          importance: c.importance ?? 0.5, ...(c.urgency != null ? { urgency: c.urgency } : {}), due_at: c.due_at ?? undefined, item_id: c.item_id ?? undefined,
          entity_ids: c.entity_ids ?? undefined, objective_id: c.objective_id || defaultObjective?.id || undefined, evidence: c.evidence ?? undefined,
        });
        n++;
      } catch (e) { this.error(`report ${m.name}`, e); }
    }
    this.state.set(m.name, { ...st, lastRun: { at: this.now(), fingerprints: new Set(found.map((c) => c.fingerprint)), ok: true } });
    if (n) this.kick();
    return n;
  }

  /** Claims problems that are due a step and moves each one forward. */
  async work() {
    const claimed = await this.client.call('problem.claim', { owner: this.owner, ttl_ms: this.leaseMs, statuses: WORK, limit: 12 });
    const queue = [...claimed];
    const run = async () => {
      for (let pb = queue.shift(); pb; pb = queue.shift()) {
        try { await this.advance(pb); }
        catch (e) {
          this.error(`problem ${pb.id}`, e);
          // Leave it for a later pass (or another engine) instead of holding the lease.
          await this.client.call('problem.release', { id: pb.id, owner: this.owner, next_check: this.now() + 5 * MIN }).catch(() => {});
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.parallel, queue.length) }, run));
  }

  async advance(pb) {
    switch (pb.status) {
      case 'detected': case 'triaged': return this.triage(pb);
      case 'planned': return pb.plan?.option ? this.authorize(pb) : this.plan(pb);
      case 'executing': return this.progress(pb);
      case 'verifying': return this.verify(pb);
      case 'awaiting_owner': return this.checkOwner(pb);
      case 'prepared': return followUp(this, pb);
      default: return this.release(pb);
    }
  }

  release(pb, nextCheck) { return this.client.call('problem.release', { id: pb.id, owner: this.owner, ...(nextCheck ? { next_check: nextCheck } : {}) }); }
  move(pb, to, extra = {}) { return this.client.call('problem.transition', { id: pb.id, owner: this.owner, to, ...extra }); }

  // ------------------------------------------------------------------------------ triage

  async triage(pb) {
    const m = this.mod(pb.module);
    if (!m) return this.release(pb, this.now() + DAY);
    // Gone before Operator acted (the owner handled it, or the source changed): leave the queue.
    const last = this.state.get(m.name)?.lastRun;
    if (!pb.evidence?.requested && last?.ok && last.at > pb.last_seen + 1000 && !last.fingerprints.has(pb.fingerprint)) {
      return this.move(pb, 'cleared', { note: 'no longer detected' });
    }
    const weight = (this.prefs.modules[m.name] ?? 1) * (pb.occurrences > 1 ? 1.15 : 1);
    const score = Math.round(pb.score * weight * 1000) / 1000;
    if (score < this.minScore) {
      const next = this.now() + (this.config.recheckHours ?? 6) * HOUR;
      return pb.status === 'triaged' ? this.release(pb, next) : this.move(pb, 'triaged', { next_check: next, note: `priority ${score} below ${this.minScore}` });
    }
    const active = (await this.client.call('problem.list', { status: ACTIVE, limit: 200 })).filter((p) => p.id !== pb.id && !p.plan?.waiting).length;
    if (active >= this.maxActive) return this.release(pb, this.now() + 10 * MIN);
    return this.plan(pb, { score });
  }

  // ------------------------------------------------------------------------------- plan

  /** Researches, ranks, consults and selects (planner.js); stores the plan with the problem. */
  async plan(pb) {
    const m = this.mod(pb.module);
    const { plan, tried, prior } = await choose(this, pb, m);
    if (!plan) {
      if (pb.status === 'planned') {
        await this.move(pb, 'failed', { next_check: this.now() + 3 * DAY, note: 'no remaining way to handle it' });
        await this.client.call('outcome.record', { kind: 'failed', problem_id: pb.id, autonomous: Boolean(prior.autonomous), data: { reason: 'no remaining option', tried } }).catch(() => {});
        return;
      }
      return this.move(pb, 'triaged', { next_check: this.now() + DAY, note: this.hasModels ? 'no way found yet' : 'no playbook, and no model configured to research one' });
    }
    const fresh = await this.move(pb, 'planned', { plan, release: false, note: `chose ${plan.option_id}` });
    return this.authorize(fresh);
  }

  // --------------------------------------------------------------------------- authorize

  async authorize(pb) {
    const plan = pb.plan, o = plan.option;
    const summary = clip(o.owner ? `${o.title}: ${o.owner}` : `Operator wants to ${o.title.charAt(0).toLowerCase()}${o.title.slice(1)} — for: ${pb.title}`, 1000);
    if (o.owner && o.approval === false) {
      // The owner is already being asked elsewhere (a question an agent raised): wait for it to go away.
      return this.move(pb, 'awaiting_owner', { plan: { ...plan, waiting: 'condition', waiting_since: this.now() }, next_check: this.now() + 30 * MIN, note: 'waiting for the owner' });
    }
    // Application actions are authorized one by one as they run, each with its own app, domain
    // and amount: the policy decides about the real action, not about a description of a plan.
    if (plan.actions?.length && !o.owner) return this.execute(pb, { autonomous: true });
    // Preparation, and agent work whose every outside effect (a push, a sent message) is authorized
    // by the policy action by action as it happens, starts without asking unless a rule says otherwise.
    const safeDefault = !o.owner && (plan.category === 'prepare' || o.gated) && this.autonomy === 'prepare' ? 'allow' : 'ask';
    const check = await this.client.call('authz.check', {
      category: plan.category, kind: pb.module, summary, goal: clip(plan.steps.map((s) => s.goal).join('\n') || o.title, 4000), default: safeDefault,
      // Spending states its limit: the owner sees it, and only a rule within it could ever cover it.
      ...(o.spend ? { amount: o.spend.amount, currency: o.spend.currency } : {}),
      create_approval: true, expires_ms: 3 * DAY, problem_id: pb.id, option: o.id,
    });
    if (check.decision === 'deny') {
      await this.move(pb, 'failed', { next_check: this.now() + 30 * DAY, note: check.reason });
      return;
    }
    if (check.decision === 'ask') {
      await this.client.call('outcome.record', { kind: 'interruption', problem_id: pb.id, data: { category: plan.category, option: o.id, approval_id: check.approval_id } }).catch(() => {});
      return this.move(pb, 'awaiting_owner', { plan: { ...plan, approval_id: check.approval_id, asked_at: this.now() }, next_check: this.now() + 30 * MIN, note: 'asked the owner' });
    }
    return this.execute(pb, { autonomous: true, rule: check.rule_id });
  }

  /** The owner's answer to an approval Operator asked for a problem. */
  async onDecision(d) {
    const a = await this.client.call('approval.get', { id: d.id }).catch(() => null);
    const problemId = a?.context?.problem_id;
    if (!problemId) return;
    const pb = await this.client.call('problem.get', { id: problemId }).catch(() => null);
    if (!pb) return;
    if (a.context.confirm) {
      // The owner answered whether it is settled: look at the problem now.
      if (['prepared', 'awaiting_owner'].includes(pb.status)) { await this.client.call('problem.release', { id: pb.id, owner: this.owner, next_check: this.now() }).catch(() => {}); this.kick(); }
      return;
    }
    if (a.context.action && pb.plan?.waiting !== 'action') return;
    const key = `${pb.module}.${a.context.option}`;
    const rec = this.prefs.approvals[key] || { approved: 0, denied: 0, suggested: false };
    if (d.approved) { rec.approved++; this.adjust('options', key, 1.1); } else { rec.denied++; this.adjust('options', key, 0.85); }
    this.prefs.approvals[key] = rec;
    await this.savePrefs();
    if (!d.approved) await this.client.call('outcome.record', { kind: 'interruption_unnecessary', problem_id: pb.id, data: { denied: true, option: a.context.option } }).catch(() => {});
    // Approved the same kind of work three times and never refused: offer a standing authorization.
    if (d.approved && rec.approved >= 3 && !rec.denied && !rec.suggested && !['purchase', 'credentials', 'question'].includes(a.category)) {
      rec.suggested = true;
      await this.savePrefs();
      await this.client.call('item.upsert', { kind: 'suggestion', source: 'intelligence', external_id: `authz:${key}`, importance: 0.5,
        title: clip(`Let Operator ${pb.plan?.option?.title?.toLowerCase() || a.context.option} (${pb.module}) without asking`, 300),
        detail: `You approved this ${rec.approved} times and never refused.`,
        data: { authorize: { effect: 'allow', match: { categories: [a.category], kinds: [pb.module] }, note: `Learned: ${key}` } } }).catch(() => {});
    }
    if (pb.status === 'awaiting_owner') {
      await this.client.call('problem.release', { id: pb.id, owner: this.owner, next_check: this.now() }).catch(() => {});
      this.kick();
    }
  }

  async checkOwner(pb) {
    const plan = pb.plan || {}, o = plan.option || {};
    const m = this.mod(pb.module);
    if (plan.waiting === 'condition') {
      const v = await runChecks(this.ctx, plan.verify, { tasks: [], plan, problem: pb, module: m });
      if (v.ok) { const ex = await this.move(pb, 'executing', { release: false }); const ve = await this.move(ex, 'verifying', { release: false }); return this.finish(ve, v); }
      if (this.now() - (plan.waiting_since || 0) > 7 * DAY) return this.move(pb, 'failed', { next_check: this.now() + 7 * DAY, note: 'still waiting after a week' });
      return this.release(pb, this.now() + 30 * MIN);
    }
    const a = plan.approval_id ? await this.client.call('approval.get', { id: plan.approval_id }).catch(() => null) : null;
    const status = a?.status || 'expired';
    if (status === 'pending') {
      // An owner action may get done without the approval being answered.
      if (o.owner) {
        const v = await runChecks(this.ctx, plan.verify, { tasks: [], plan, problem: pb, module: m });
        if (v.ok) { const ex = await this.move(pb, 'executing', { release: false }); const ve = await this.move(ex, 'verifying', { release: false }); return this.finish(ve, v); }
      }
      return this.release(pb, this.now() + 30 * MIN);
    }
    if (status === 'approved') {
      if (o.owner) { const ex = await this.move(pb, 'executing', { release: false, attempt: true }); const ve = await this.move(ex, 'verifying', { release: false }); return this.verify(ve); }
      // For application actions the approval covers the action it was asked for; the rest of
      // the plan's actions are authorized as they run.
      return this.execute(pb, { autonomous: false });
    }
    if (status === 'denied') {
      const fresh = await this.move(pb, 'planned', { plan: { ...plan, tried: [...(plan.tried || []), o.id], failures: [...(plan.failures || []), { id: o.id, title: o.title, detail: 'the owner said no' }], option: null }, release: false, note: 'the owner said no' });
      return this.plan(fresh);
    }
    // Expired: asked and not answered.
    await this.client.call('outcome.record', { kind: 'interruption_unnecessary', problem_id: pb.id, data: { ignored: true, option: o.id } }).catch(() => {});
    return this.move(pb, 'failed', { next_check: this.now() + 3 * DAY, note: 'the approval was not answered' });
  }

  // ------------------------------------------------------------ execute, verify, learn

  execute(pb, opts) { return execute(this, pb, opts); }
  runLocal(pb, m, o, attempt) { return runLocal(this, pb, m, o, attempt); }
  progress(pb) { return progress(this, pb); }
  verify(pb, tasks) { return verify(this, pb, tasks); }
  finish(pb, v, tasks = []) { return finish(this, pb, v, tasks); }
  followUp(pb) { return followUp(this, pb); }
  recover(pb, verification, tasks) { return recover(this, pb, verification, tasks); }
  learn(pb, plan, outcome) { return learn(this, pb, plan, outcome); }
  onRecurred(d) { return onRecurred(this, d); }

  // ------------------------------------------------------------------- owner interactions

  /** "intel.ask": answers a question from everything Operator knows, with sources. */
  async onAsk(d) {
    if (!d.question) return;
    const r = await retrievalAnswer(this.ctx, String(d.question).slice(0, 2000)).catch((e) => ({ answer: null, error: e.message, sources: [] }));
    await this.client.call('event.publish', { type: 'intel.answer', data: { id: d.id || null, question: d.question, ...r } }).catch(() => {});
  }

  /** "intel.decide": the owner asks for a scenario analysis; it runs as a problem like any other. */
  async onDecide(d) {
    const c = decision.request({ question: d.question, options: d.options, criteria: d.criteria, context: d.context });
    if (!c) return;
    await this.client.call('problem.report', { ...c, module: 'decision', importance: c.importance ?? 0.8 });
    this.kick(100);
  }

  adjust(kind, key, factor) { adjust(this.prefs, kind, key, factor); }
  savePrefs() { return this.client.call('kv.set', { key: 'intel:preferences', value: this.prefs }).catch(() => {}); }
}

export { render };
