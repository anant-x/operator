// Verification: what a solution is held to, and what each kind of evidence proves.
//
// Preparation checks (tasks, file, local, report, commitments) prove the work Operator did:
// a plan exists, a draft was written, an agent's claim was independently checked. They never
// prove the problem is gone. World checks prove that: the detector no longer sees it, the item is
// done at its source, an action is confirmed in the system it changed, CI passes, the event is
// at its new time, a message was delivered and answered, a refund appears on a statement, a
// booking is confirmed, the owner confirms it, an automation ran. The daemon accepts `resolved`
// only with a passing world check.
//
// Each check returns {ok, check, detail}; a failing one may add `pending: true` when the world can
// still change (CI still running, no answer yet, the owner has not acted yet): the problem then
// waits as prepared instead of counting as a failure.
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { testConnector } from '../actions/declarative.js';
import { clip, DAY, HOUR, MIN, render, workspaceOf } from './common.js';

export const PREPARATION = new Set(['tasks', 'file', 'local', 'report', 'commitments', 'connector_tested']);
export const WORLD = new Set(['gone', 'item_done', 'action', 'ci', 'calendar', 'delivered', 'reply', 'transaction', 'confirmation', 'owner_confirmed', 'automation', 'connector']);

/** Every failure of a connector's tests is a key the owner has not stored yet (nothing else is wrong). */
const onlyMissingKey = (c) => (c?.tests?.results || []).some((r) => !r.ok) && (c.tests.results || []).every((r) => r.ok || r.status === 401 || /^No key for /.test(r.detail || ''));

/**
 * A generated connector as the registry knows it. One that failed only for want of its key is
 * tested again, read operations only, once the owner stored the key.
 */
async function connectorState(ctx, spec, args) {
  const id = render(spec.id || '{{evidence.id}}', args.problem);
  let c = await ctx.call('connector.get', { id }).catch(() => null);
  if (c?.status === 'failed' && onlyMissingKey(c) && ctx.actions && await ctx.actions.credentials?.has(`connector.${id}`, c.spec).catch(() => false)) {
    const results = await testConnector(c, { credentials: ctx.actions.credentials, fetch: ctx.actions.fetch });
    c = await ctx.call('connector.record_test', { id, version: c.version, results }).catch(() => c);
  }
  return { id, c };
}

/** Every journal action a problem's solution ran: through its agents' tasks, and by the engine itself. */
export async function actionsOf(ctx, { problem, tasks = [], plan = {} }, prefix = '') {
  const lists = await Promise.all([
    ...tasks.map((t) => ctx.call('journal.list', { task_id: t.id, limit: 500 }).catch(() => [])),
    ctx.call('journal.list', { key_prefix: `problem:${problem.id}:`, limit: 500 }).catch(() => []),
  ]);
  const since = (plan.started_at || 0) - MIN;
  const seen = new Set();
  return lists.flat().filter((a) => {
    if (seen.has(a.id)) return false;
    seen.add(a.id);
    return String(a.kind).startsWith(`action.${prefix}`) && (a.updated_at ?? a.created_at ?? Infinity) >= since;
  });
}

const verified = (list) => list.filter((a) => a.status === 'verified');
const nameOf = (a) => a.intent?.action || String(a.kind).replace(/^action\./, '');

/** Re-reads each verified action's effect from its system now (the event is still at its new time, the branch still at its commit). */
async function recheck(ctx, list) {
  const out = [];
  for (const a of list) {
    const def = ctx.actions?.defs.get(nameOf(a));
    if (!def?.verify) { out.push({ a, ok: true, detail: 'confirmed when it ran' }); continue; }
    const api = def.api || ctx.actions.apis[def.connector];
    const v = await def.verify(api, a.intent?.input || {}, a.result, ctx.actions).catch((e) => ({ ok: false, detail: `could not re-check: ${e.message}` }));
    out.push({ a, ok: v.ok, detail: v.detail });
  }
  return out;
}

export const CHECKS = {
  // ------------------------------------------------------------------- preparation

  /**
   * A connector Operator wrote was proposed and passed its isolated tests (read operations only),
   * or failed them only because the owner has not stored its key yet.
   */
  async connector_tested(ctx, args, spec = {}) {
    const { id, c } = await connectorState(ctx, spec, args);
    if (!c) return { ok: false, check: 'connector_tested', detail: `no connector ${id} was proposed` };
    if (['tested', 'enabled', 'disabled'].includes(c.status) && c.tests?.ok) return { ok: true, check: 'connector_tested', detail: `${c.name} v${c.version}: tests passed (${c.tests.results.length} operations)` };
    if (c.status === 'failed' && onlyMissingKey(c)) return { ok: true, check: 'connector_tested', detail: `${c.name} v${c.version}: built; its key must be stored as connector.${id} before it can be tested` };
    return { ok: false, check: 'connector_tested', detail: `${c.name || id} is ${c.status}: ${clip((c.tests?.results || []).filter((r) => !r.ok).map((r) => `${r.operation}: ${r.detail}`).join('; ') || 'not tested', 300)}` };
  },
  /** Every task completed and its completion was independently verified (a missing check is not a pass). */
  async tasks(ctx, { tasks }) {
    const bad = tasks.filter((t) => t.status !== 'completed' || t.verified !== true);
    return { ok: tasks.length > 0 && !bad.length, check: 'tasks', detail: bad.length ? `${bad.length} of ${tasks.length} tasks did not complete verified: ${bad.map((t) => `${t.status}${t.status === 'completed' ? ' (unverified)' : ''}`).join(', ')}` : `${tasks.length} completed and verified` };
  },
  /** A file the step was asked to produce exists in its workspace and is not trivially short. */
  async file(ctx, { tasks, plan }, spec) {
    const task = tasks.find((t) => t.id === plan.task_refs?.[spec.ref]) || tasks[0];
    if (!task) return { ok: false, check: 'file', detail: 'no task' };
    const dir = workspaceOf(ctx.home, task.id);
    const re = new RegExp(spec.pattern, 'i');
    try {
      for (const name of await readdir(dir)) {
        if (!re.test(name)) continue;
        const s = await stat(join(dir, name));
        if (s.size >= (spec.minBytes ?? 80)) return { ok: true, check: 'file', detail: `${name} (${s.size} bytes)` };
      }
    } catch { /* no workspace */ }
    return { ok: false, check: 'file', detail: `no ${spec.pattern} in the workspace of ${task.id}` };
  },
  /** An action Operator ran itself reported success (and was journaled as succeeded). */
  async local(ctx, { plan }) {
    const r = plan.local_result;
    return { ok: r?.ok === true, check: 'local', detail: r ? clip(r.detail || (r.ok ? 'done' : 'failed'), 300) : 'did not run' };
  },
  /** The report the action wrote exists and has content. */
  async report(ctx, { plan }, spec) {
    const path = plan.local_result?.path;
    if (!path) return { ok: false, check: 'report', detail: 'no report written' };
    const s = await stat(path).catch(() => null);
    const ok = Boolean(s && s.size >= (spec.minBytes ?? 200));
    return { ok, check: 'report', detail: ok ? `${path} (${s.size} bytes)` : `${path} is missing or too short` };
  },
  /** The agent recorded at least `min` commitments (milestones, follow-ups) for the owner. */
  async commitments(ctx, { tasks }, spec) {
    const items = await ctx.call('item.list', { status: ['open', 'done'], limit: 500 });
    const ids = new Set(tasks.map((t) => t.id));
    const n = items.filter((i) => ids.has(i.task_id) || ids.has(String(i.source).replace(/^task:/, ''))).length;
    return { ok: n >= (spec.min ?? 1), check: 'commitments', detail: `${n} commitments recorded` };
  },

  // ------------------------------------------------------------------------- world

  /**
   * The situation the detector saw is gone when it looks again. Not when only the clock made it
   * go away: a deadline that passed is not a deadline met.
   */
  async gone(ctx, { problem, module }, spec) {
    if (!module) return { ok: false, check: 'gone', detail: 'no detector to ask' };
    ctx.reset();
    const again = await module.detect(ctx).catch((e) => { throw Error(`could not re-check: ${e.message}`); });
    const still = again.some((c) => c.fingerprint === problem.fingerprint);
    if (still) return { ok: false, check: 'gone', detail: 'the detector still sees it', pending: true };
    if (problem.due_at && problem.due_at < ctx.now && !spec?.after_due) return { ok: false, check: 'gone', detail: 'no longer detected, but only because its date passed' };
    return { ok: true, check: 'gone', detail: 'no longer detected' };
  },
  /** The item behind the problem was dealt with at its source. */
  async item_done(ctx, { problem }) {
    if (!problem.item_id) return { ok: false, check: 'item_done', detail: 'no item' };
    const list = await ctx.call('item.list', { status: ['done', 'accepted'], limit: 500 });
    const ok = list.some((i) => i.id === problem.item_id);
    return { ok, check: 'item_done', detail: ok ? 'done at the source' : 'still open', ...(ok ? {} : { pending: true }) };
  },
  /**
   * Application actions of this solution were confirmed in the systems they changed (the journal
   * holds the evidence), optionally re-read from those systems now.
   */
  async action(ctx, args, spec = {}) {
    const all = await actionsOf(ctx, args, spec.action || '');
    const ok = verified(all);
    const unconfirmed = all.filter((a) => ['succeeded', 'uncertain'].includes(a.status));
    if (ok.length < (spec.min ?? 1)) {
      return { ok: false, check: 'action', detail: all.length ? `${unconfirmed.length ? 'not confirmed' : 'failed'}: ${all.map((a) => `${nameOf(a)} ${a.status}`).join(', ')}` : `no ${spec.action || 'application'} action ran` };
    }
    if (spec.recheck) {
      const r = await recheck(ctx, ok);
      const bad = r.filter((x) => !x.ok);
      if (bad.length) return { ok: false, check: 'action', detail: `no longer holds: ${bad.map((x) => `${nameOf(x.a)}: ${x.detail}`).join('; ')}` };
    }
    return { ok: true, check: 'action', detail: ok.map((a) => `${nameOf(a)}: ${clip(a.verification?.evidence?.detail || 'confirmed', 120)}`).join('; ') };
  },
  /** CI on the commit Operator pushed (or the ref named) has passed. Still running is pending. */
  async ci(ctx, args, spec = {}) {
    if (!ctx.actions) return { ok: false, check: 'ci', detail: 'GitHub is not connected' };
    const push = verified(await actionsOf(ctx, args, 'github.push_branch')).at(-1);
    const repo = push?.intent?.input?.repo || render(spec.repo || '{{evidence.repo}}', args.problem);
    const ref = push?.verification?.evidence?.sha || push?.result?.sha || render(spec.ref || '{{evidence.ref}}', args.problem);
    if (!repo || !ref) return { ok: false, check: 'ci', detail: 'no commit to check' };
    const r = (await ctx.actions.run('github.ci_status', { repo, ref }, {})).result;
    if (r.state === 'success') return { ok: true, check: 'ci', detail: `${r.runs.length} check(s) passed on ${r.sha.slice(0, 12)}` };
    if (r.state === 'pending' || (r.state === 'none' && push && ctx.now - (push.updated_at || 0) < (spec.wait_minutes ?? 30) * MIN)) {
      return { ok: false, check: 'ci', detail: `CI is still running on ${String(r.sha).slice(0, 12)}`, pending: true };
    }
    if (r.state === 'none') return { ok: false, check: 'ci', detail: 'no CI ran on the commit' };
    return { ok: false, check: 'ci', detail: `CI failed on ${r.sha.slice(0, 12)}: ${r.runs.filter((x) => x.conclusion && x.conclusion !== 'success').map((x) => x.name).join(', ')}` };
  },
  /** The calendar changes still hold: each event is where Operator put it, with nothing else at that time. */
  async calendar(ctx, args) {
    const list = verified(await actionsOf(ctx, args, 'calendar.'));
    if (!list.length) return { ok: false, check: 'calendar', detail: 'no calendar change was confirmed' };
    if (!ctx.actions) return { ok: true, check: 'calendar', detail: `${list.length} change(s) confirmed when made` };
    const r = await recheck(ctx, list);
    const bad = r.filter((x) => !x.ok);
    return bad.length ? { ok: false, check: 'calendar', detail: bad.map((x) => x.detail).join('; ') } : { ok: true, check: 'calendar', detail: r.map((x) => x.detail).join('; ') };
  },
  /** Messages Operator sent are in Sent and, after a while, nothing bounced back. */
  async delivered(ctx, args, spec = {}) {
    const sent = verified(await actionsOf(ctx, args, 'gmail.'));
    if (!sent.length) return { ok: false, check: 'delivered', detail: 'no message was confirmed sent' };
    const wait = (spec.after_minutes ?? ctx.config?.deliveryWaitMinutes ?? 15) * MIN;
    const young = sent.filter((a) => ctx.now - (a.updated_at || 0) < wait);
    if (young.length) return { ok: false, check: 'delivered', detail: 'waiting to see whether it bounces', pending: true };
    if (!ctx.actions) return { ok: false, check: 'delivered', detail: 'Gmail is not connected' };
    const bounces = (await ctx.actions.run('gmail.search', { q: 'from:(mailer-daemon OR postmaster) newer_than:7d', max: 30 }, {})).result;
    const to = sent.map((a) => String(a.result?.to || '').toLowerCase()).filter(Boolean);
    const hit = bounces.find((b) => to.some((addr) => `${b.subject} ${b.snippet}`.toLowerCase().includes(addr)));
    return hit ? { ok: false, check: 'delivered', detail: `bounced: ${clip(hit.subject, 120)}` } : { ok: true, check: 'delivered', detail: `delivered to ${to.join(', ')} (no bounce)` };
  },
  /** Someone answered in the conversation after Operator's message. No answer yet is pending, until `within_days`. */
  async reply(ctx, args, spec = {}) {
    const sent = verified(await actionsOf(ctx, args, 'gmail.')).filter((a) => a.result?.thread_id);
    if (!sent.length) return { ok: false, check: 'reply', detail: 'no message to wait on' };
    if (!ctx.actions) return { ok: false, check: 'reply', detail: 'Gmail is not connected' };
    const last = sent.at(-1);
    const t = (await ctx.actions.run('gmail.thread', { thread_id: last.result.thread_id }, {})).result;
    const after = Number(last.verification?.evidence?.sent_at) || last.updated_at || 0;
    const answer = t.messages.find((m) => !m.mine && (m.date || 0) > after);
    if (answer) return { ok: true, check: 'reply', detail: `${clip(answer.from, 80)} answered: ${clip(answer.snippet, 140)}` };
    const days = spec.within_days ?? 7;
    return ctx.now - after > days * DAY ? { ok: false, check: 'reply', detail: `no answer in ${days} days` } : { ok: false, check: 'reply', detail: 'no answer yet', pending: true };
  },
  /**
   * The owner enabled the connector, so its operations are actions Operator can take (each still
   * authorized by the owner's policy). Only the owner can enable one; a rejection is final.
   */
  async connector(ctx, args, spec = {}) {
    const { id, c } = await connectorState(ctx, spec, args);
    if (!c) return { ok: false, check: 'connector', detail: `no connector ${id}` };
    if (c.status === 'enabled') return { ok: true, check: 'connector', detail: `${c.name} v${c.version} enabled by the owner` };
    if (c.status === 'rejected') return { ok: false, check: 'connector', detail: `the owner rejected ${c.name}` };
    if (c.status === 'tested') return { ok: false, check: 'connector', detail: `${c.name} passed its tests; waiting for the owner to enable it`, pending: true };
    if (c.status === 'failed' && onlyMissingKey(c)) return { ok: false, check: 'connector', detail: `waiting for the owner to store the key as connector.${id}`, pending: true };
    return { ok: false, check: 'connector', detail: `${c.name || id} is ${c.status}` };
  },
  /**
   * A transaction appeared where the money is recorded (a refund on the statement, a lower
   * charge). The module that reads the owner's statements answers it.
   */
  async transaction(ctx, args, spec) {
    const fn = args.module?.checks?.transaction;
    if (!fn) return { ok: false, check: 'transaction', detail: 'nothing reads the owner\'s statements for this' };
    return { check: 'transaction', ...(await fn(ctx, args, spec)) };
  },
  /**
   * A confirmation from the other side: a booking, a submission receipt, a cancellation notice,
   * arriving after Operator acted (in the owner's mail or in items Operator imported).
   */
  async confirmation(ctx, args, spec = {}) {
    const fn = args.module?.checks?.confirmation;
    if (fn) return { check: 'confirmation', ...(await fn(ctx, args, spec)) };
    const since = args.plan?.started_at || 0;
    const words = (spec.contains || []).map((w) => render(w, args.problem).toLowerCase()).filter(Boolean);
    const domain = spec.from_domain ? render(spec.from_domain, args.problem).toLowerCase() : '';
    const items = (await ctx.call('item.list', { limit: 500 })).filter((i) => (i.created_at || 0) >= since && ['message', 'document', 'notice'].includes(i.kind));
    const match = (text, from = '') => (!domain || from.toLowerCase().includes(domain)) && words.every((w) => text.toLowerCase().includes(w));
    const item = items.find((i) => match(`${i.title} ${i.detail || ''} ${JSON.stringify(i.data || {})}`, String(i.data?.from || i.source || '')));
    if (item) return { ok: true, check: 'confirmation', detail: `confirmed: ${clip(item.title, 140)}` };
    if (ctx.actions && domain) {
      const q = `from:${domain} newer_than:${Math.max(1, Math.ceil((ctx.now - since) / DAY))}d ${words.map((w) => `"${w.replace(/"/g, '')}"`).join(' ')}`;
      const hits = (await ctx.actions.run('gmail.search', { q, max: 5 }, {}).catch(() => ({ result: [] }))).result;
      const m = hits.find((h) => (h.date || 0) >= since);
      if (m) return { ok: true, check: 'confirmation', detail: `confirmed by ${clip(m.from, 80)}: ${clip(m.subject, 120)}` };
    }
    const days = spec.within_days ?? 3;
    return ctx.now - since > days * DAY ? { ok: false, check: 'confirmation', detail: `no confirmation in ${days} days` } : { ok: false, check: 'confirmation', detail: 'no confirmation yet', pending: true };
  },
  /** The owner said it is resolved (answered Operator's question, an owner-only decision). */
  async owner_confirmed(ctx, { plan }) {
    const id = plan.confirm_approval_id;
    if (!id) return { ok: false, check: 'owner_confirmed', detail: 'the owner has not been asked', pending: true };
    const a = await ctx.call('approval.get', { id }).catch(() => null);
    if (a?.status === 'approved') return { ok: true, check: 'owner_confirmed', detail: `the owner confirmed${a.answer ? `: ${clip(a.answer, 200)}` : ''}` };
    if (a?.status === 'denied') return { ok: false, check: 'owner_confirmed', detail: `the owner said it is not resolved${a.answer ? `: ${clip(a.answer, 200)}` : ''}` };
    if (a?.status === 'expired') return { ok: false, check: 'owner_confirmed', detail: 'the owner did not answer' };
    return { ok: false, check: 'owner_confirmed', detail: 'waiting for the owner', pending: true };
  },
  /** An automation Operator set up has run and its run was verified. */
  async automation(ctx, { plan }) {
    const r = plan.local_result || {};
    const source = r.automation_id ? `automation:${r.automation_id}` : r.objective_id ? `objective:${r.objective_id}` : null;
    if (!source) return { ok: false, check: 'automation', detail: 'no automation was set up' };
    // Runs it started directly, and runs of suggestions it made that the owner accepted.
    const suggested = r.automation_id ? new Set((await ctx.call('item.list', { status: ['open', 'accepted', 'done'], limit: 500 }))
      .filter((i) => i.source === 'automation' && i.data?.rule_id === r.automation_id).map((i) => `item:${i.id}`)) : new Set();
    const runs = (await ctx.call('task.list', { limit: 500 })).filter((t) => (t.source === source || suggested.has(t.source)) && !t.parent_id && (t.created_at || 0) >= (plan.started_at || 0));
    const good = runs.filter((t) => t.status === 'completed' && t.verified === true);
    if (good.length) return { ok: true, check: 'automation', detail: `ran ${good.length} time(s), verified` };
    if (runs.some((t) => t.status === 'failed')) return { ok: false, check: 'automation', detail: 'its runs failed' };
    return { ok: false, check: 'automation', detail: r.enabled === false ? 'waiting for the owner to switch it on' : 'has not run yet', pending: true };
  },
};

/** Runs checks; a module may answer a check for its own data (module.checks[type]). */
export async function runChecks(ctx, specs, args) {
  const results = [];
  for (const spec of specs || []) {
    const fn = CHECKS[spec.type];
    if (!fn) { results.push({ ok: false, check: spec.type, detail: 'unknown check' }); continue; }
    try { results.push(await fn(ctx, args, spec)); } catch (e) { results.push({ ok: false, check: spec.type, detail: e.message }); }
  }
  return { ok: results.length > 0 && results.every((r) => r.ok), results };
}

/**
 * What a verification means for the problem:
 *   resolved   every check passed, and at least one is evidence from the world
 *   waiting    nothing failed for good, but something still has to happen (or be seen) in the world
 *   failed     a check failed for good
 */
export function classify(v) {
  const failed = v.results.filter((r) => !r.ok);
  if (failed.some((r) => !r.pending)) return 'failed';
  if (!failed.length && v.results.some((r) => r.ok && WORLD.has(r.check))) return 'resolved';
  return 'waiting';
}

/** The world checks that decide whether a prepared or executed solution resolved the problem. */
export function resolvesFor(option, problem, verification = null) {
  if (Array.isArray(option?.resolves) && option.resolves.length) return option.resolves;
  const fromVerify = (option?.verify || []).filter((s) => WORLD.has(s.type));
  const pending = (verification?.results || []).filter((r) => r.pending).map((r) => r.check);
  const specs = [...fromVerify, ...pending.filter((c) => !fromVerify.some((s) => s.type === c)).map((type) => ({ type }))];
  if (specs.length) return specs;
  return problem.item_id ? [{ type: 'item_done' }] : [{ type: 'gone' }];
}

/** How long a solution may wait in each stage before it counts as not having worked. */
export function patience(option, stage) {
  if (stage === 'executed') return (option?.settle_hours ?? 24) * HOUR;
  return (option?.prepared_days ?? 21) * DAY;
}
