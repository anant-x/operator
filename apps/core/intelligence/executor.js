// Execution: a chosen plan becomes work. Three kinds:
//   agents   a task graph for the agents (keyed per problem and attempt, so a retry deduplicates)
//   local    one of Operator's own actions (a report, moving old downloads to the Trash), journaled
//   actions  typed application actions the engine runs itself (move an event, reply in a thread,
//            push a branch): each authorized by the owner's standing policy at the moment it runs,
//            journaled under a key that survives retries and restarts, and verified in the
//            application. When the policy asks the owner, the problem waits for the answer; the
//            approval then covers exactly that action.
import { clip, DAY, HOUR, MIN } from './common.js';
import { taskGraph } from './planner.js';
import { engineEnv, NotAuthorizedError } from '../actions/index.js';

export const TERMINAL = new Set(['completed', 'failed', 'cancelled']);

export async function execute(eng, pb, { autonomous, rule = null }) {
  const resumed = pb.status === 'awaiting_owner' && pb.plan?.waiting === 'action';
  const plan = { ...pb.plan, autonomous, rule, started_at: resumed && pb.plan.started_at ? pb.plan.started_at : eng.now() };
  const o = plan.option;
  const attempt = pb.attempts + 1;
  const m = eng.mod(pb.module);
  if (plan.actions?.length) return executeActions(eng, pb, plan);
  if (o.local) {
    const ex = await eng.move(pb, 'executing', { plan, attempt: true, release: false, note: `running ${o.local.action}` });
    plan.local_result = await runLocal(eng, ex, m, o, attempt);
    const ve = await eng.move(ex, 'verifying', { plan, release: false });
    return eng.verify(ve);
  }
  if (!plan.steps.length) return eng.move(pb, 'failed', { next_check: eng.now() + DAY, note: 'the chosen option has no steps' });
  const profile = await eng.ctx.profile().catch(() => ({ text: '' }));
  const context = `Operator is working on this for its owner: ${pb.title}${pb.detail ? `\n${clip(pb.detail, 1500)}` : ''}\n` +
    `What Operator knows about the owner (use it to tailor the work):\n${clip(profile.text, 1200)}`;
  const graph = await eng.client.call('task.create_graph', { tasks: taskGraph(pb, plan.steps, { attempt, sequential: Boolean(o.sequential), context }) });
  plan.task_refs = graph.ids;
  await eng.move(pb, 'executing', { plan, task_ids: Object.values(graph.ids), attempt: true, next_check: eng.now() + eng.pollMs, note: `delegated ${Object.keys(graph.ids).length} task(s)` });
}

/** Runs the plan's application actions in order; stops at the first that needs the owner or fails. */
export async function runActions(eng, pb, plan) {
  if (!eng.actions) return { results: [], error: 'no applications are connected' };
  const o = plan.option;
  // The key names the problem, the option and the occurrence, not the attempt: an action that
  // already happened (before a crash, or before the owner approved the next one) is never repeated.
  const env = engineEnv(eng.client, { key: `problem:${pb.id}:${o.id}:${pb.occurrences}`, problemId: pb.id, kind: pb.module, option: o.id, summary: pb.title, approved: plan.approval_id || null });
  const results = [];
  // Several changes of one kind not yet approved: the owner is asked once, about all of them by name.
  if (plan.actions.length > 1 && !plan.approval_id) {
    const reqs = [];
    for (const a of plan.actions) {
      try { const req = await eng.actions.preview(a.action, a.input); if (req) reqs.push(req); }
      catch (e) { return { results: [{ action: a.action, ok: false, verified: false, detail: clip(e.message, 300) }], decisions: env.decisions }; }
    }
    // Money is never asked about in bulk: each payment is checked with its own amount and merchant.
    if (reqs.length > 1 && reqs.every((r) => r.category === reqs[0].category) && !['purchase', 'payment'].includes(reqs[0].category)) {
      try { await env.authorizeBatch(reqs); }
      catch (e) {
        if (!(e instanceof NotAuthorizedError)) throw e;
        if (e.pending) return { results, pending: e.pending, decisions: env.decisions, waiting_for: `${reqs.length} ${reqs[0].category} changes` };
        return { results, denied: true, error: e.message, decisions: env.decisions };
      }
    }
  }
  for (const a of plan.actions) {
    try {
      let r;
      try { r = await eng.actions.run(a.action, a.input, env); }
      catch (e) {
        if (!e?.uncertain) throw e;
        // The call was cut off and may have happened: running it again reads the application's own
        // records first (the journal holds it as uncertain) and acts only if it did not.
        r = await eng.actions.run(a.action, a.input, env);
      }
      results.push({ action: a.action, ok: r.ok, verified: Boolean(r.verification?.ok), detail: clip(r.verification?.detail || '', 300), duplicate: Boolean(r.duplicate) });
      if (!r.verification?.ok) break;
    } catch (e) {
      if (e instanceof NotAuthorizedError) {
        if (e.pending) return { results, pending: e.pending, decisions: env.decisions, waiting_for: a.action };
        return { results, denied: true, error: e.message, decisions: env.decisions };
      }
      // Still not known whether it happened: neither repeated nor counted as failed; looked at again.
      if (e?.uncertain || e?.name === 'ReconcileRequired') return { results, uncertain: a.action, error: e.message, decisions: env.decisions };
      results.push({ action: a.action, ok: false, verified: false, detail: clip(e.message, 300) });
      break;
    }
  }
  return { results, decisions: env.decisions };
}

async function executeActions(eng, pb, plan) {
  const o = plan.option;
  const r = await runActions(eng, pb, plan);
  if (r.pending) {
    await eng.client.call('outcome.record', { kind: 'interruption', problem_id: pb.id, data: { category: 'action', option: o.id, action: r.waiting_for, approval_id: r.pending } }).catch(() => {});
    const waiting = { ...plan, approval_id: r.pending, waiting: 'action', asked_at: eng.now(), action_results: r.results };
    return eng.move(pb, 'awaiting_owner', { plan: waiting, next_check: eng.now() + 30 * MIN, note: `asked the owner about ${r.waiting_for}` });
  }
  if (r.uncertain) {
    eng.log?.(`problem ${pb.id}: ${r.uncertain} is unsettled (${clip(r.error, 200)}); looking again later`);
    return eng.release(pb, eng.now() + Math.max(eng.pollMs, MIN));
  }
  if (r.denied) {
    const next = { ...plan, option: null, tried: [...(plan.tried || []), o.id], failures: [...(plan.failures || []), { id: o.id, title: o.title, detail: clip(r.error, 300), at: eng.now() }] };
    const fresh = await eng.move(pb, 'planned', { plan: next, release: false, note: 'refused by a standing rule' });
    return eng.plan(fresh);
  }
  // Every action ran under the owner's standing rules (none had to ask): that is autonomous work.
  const byOwner = r.decisions.some((d) => d.by === 'owner');
  const ruleId = r.decisions.find((d) => d.rule_id)?.rule_id || null;
  const done = { ...plan, autonomous: !byOwner && plan.autonomous !== false, rule: byOwner ? null : ruleId, action_results: r.results, executed_at: eng.now() };
  const ex = await eng.move(pb, 'executing', { plan: done, attempt: true, release: false, note: `ran ${r.results.length} action(s)` });
  const ve = await eng.move(ex, 'verifying', { plan: done, release: false });
  // Nothing happened (the application refused the first action, or it could not be confirmed):
  // that is the result, whatever the problem's own checks would say.
  const failed = r.results.at(-1);
  if (r.error || (failed && !failed.verified && !r.results.some((x) => x.verified))) {
    return eng.finish(ve, { ok: false, results: [{ ok: false, check: 'action', detail: r.error || `${failed.action}: ${failed.detail || 'not confirmed'}` }] });
  }
  return eng.verify(ve);
}

/** Runs one of Operator's own actions under the journal, so a crash never runs it twice blindly. */
export async function runLocal(eng, pb, m, o, attempt) {
  const fn = m.local?.[o.local.action];
  if (!fn) return { ok: false, detail: `no action ${o.local.action}` };
  const key = `problem:${pb.id}:${attempt}:${o.id}`;
  const begun = await eng.client.call('journal.begin', { kind: `intel.${m.name}.${o.local.action}`, intent: { problem: pb.id, option: o.id, title: o.title }, idempotency_key: key, consequential: o.category !== 'prepare' });
  if (begun.duplicate) return { ...(begun.action?.result || {}), ok: begun.action?.result?.ok ?? true, replayed: true };
  // A run that was cut short (or is being retried) runs again: Operator's actions are idempotent.
  try {
    const r = await fn(eng.ctx, pb, o.local);
    await eng.client.call('journal.update', { id: begun.action.id, status: r.ok ? 'succeeded' : 'failed', result: r, ...(r.ok ? {} : { error: clip(r.detail, 300) }) });
    return r;
  } catch (e) {
    await eng.client.call('journal.update', { id: begun.action.id, status: 'failed', error: clip(e.message, 300) }).catch(() => {});
    return { ok: false, detail: e.message };
  }
}

export const tasksOf = (eng, pb) => Promise.all((pb.task_ids || []).map((id) => eng.client.call('task.get', { id }).catch(() => ({ id, status: 'failed', error: 'missing' }))));

/** Delegated work: verified once every task has finished; cancelled if it runs far too long. */
export async function progress(eng, pb) {
  const tasks = await tasksOf(eng, pb);
  if (tasks.every((t) => TERMINAL.has(t.status))) {
    const ve = await eng.move(pb, 'verifying', { release: false });
    return eng.verify(ve, tasks);
  }
  if (eng.now() - (pb.plan?.started_at || pb.updated_at) > (eng.config.maxExecutionHours ?? 24) * HOUR) {
    for (const t of tasks) if (!TERMINAL.has(t.status)) await eng.client.call('task.cancel', { id: t.id, reason: 'the problem took too long' }).catch(() => {});
    return eng.release(pb, eng.now() + MIN);
  }
  return eng.release(pb, eng.now() + eng.pollMs);
}

/** Whether the solution changed something outside Operator (a confirmed application action, or a local action that is not just preparation). */
export async function changedTheWorld(eng, pb, plan, tasks) {
  if ((plan.action_results || []).some((a) => a.verified)) return true;
  if (plan.option?.local && plan.option.category !== 'prepare' && plan.local_result?.ok) return true;
  for (const t of tasks || []) if ((t.result?.actions || []).some((a) => a.verified)) return true;
  return false;
}
