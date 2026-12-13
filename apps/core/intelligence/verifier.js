// Verification and its consequences.
//
//   resolved   every check passed and the world shows the problem is gone (the daemon refuses
//              `resolved` without such evidence). Watched afterwards; a recurrence counts against
//              the solution.
//   prepared   the work checked out but the world has not changed yet: a plan or draft the owner
//              still has to act on (stage "prepared"), or an action Operator took whose effect is
//              still to be confirmed, such as CI on a pushed fix or an answer to a sent reply
//              (stage "executed"). The problem stays open and its `resolves` checks are looked at
//              again until they pass, fail, or patience runs out.
//   failed     a check failed for good: the next option, or give up for now.
//
// Savings are estimates (from playbooks and models) until evidence confirms them: a transaction
// check's amount is a confirmed saving; the minutes a plan was expected to save stay estimated.
import { clip, DAY, MIN } from './common.js';
import { classify, patience, resolvesFor, runChecks } from './checks.js';
import { changedTheWorld, tasksOf } from './executor.js';
import { calibrate, learn } from './learner.js';

export async function verify(eng, pb, tasks) {
  tasks ??= await tasksOf(eng, pb);
  const m = eng.mod(pb.module);
  const v = await runChecks(eng.ctx, pb.plan.verify || [{ type: 'tasks' }], { tasks, plan: pb.plan, problem: pb, module: m });
  return finish(eng, pb, v, tasks);
}

/** Acts on a verification of the work just done (status verifying). */
export async function finish(eng, pb, v, tasks = []) {
  const plan = pb.plan, o = plan.option;
  const verification = { ok: v.ok, results: v.results, at: eng.now() };
  let verdict = classify(v);
  // A solution that names what resolves it (the essay handed in, CI green) is resolved by that
  // evidence alone: sessions on the calendar are confirmed work, not the deadline met.
  if (verdict === 'resolved' && o.resolves?.length && !o.resolves.every((r) => v.results.some((x) => x.check === r.type && x.ok))) verdict = 'waiting';
  // Something outside Operator changed, confirmed where it changed: that execution is counted
  // once, whatever the checks then say about the problem itself.
  const changed = await changedTheWorld(eng, pb, plan, tasks);
  if (changed) await record(eng, pb, plan, 'executed', v);
  if (verdict === 'failed') return recover(eng, pb, verification, tasks);
  if (verdict === 'resolved') return resolve(eng, pb, verification, tasks);
  // The work held up; the world has not (yet) shown the problem gone.
  const stage = changed ? 'executed' : 'prepared';
  const resolves = resolvesFor(o, pb, v);
  const learned = await learn(eng, pb, plan, { ok: true, record: false }).catch((e) => { eng.error('learn', e); return null; });
  let next = { ...plan, stage, resolves, prepared_at: eng.now(), ...(learned ? { skill_version: learned } : {}) };
  next = await askConfirmation(eng, pb, next);
  await eng.move(pb, 'prepared', { plan: next, verification, next_check: eng.now() + followUpMs(eng, stage, v), note: stage === 'executed' ? `done; waiting for ${resolves.map((r) => r.type).join(', ')}` : `prepared; resolved when ${resolves.map((r) => r.type).join(', ')}` });
  if (stage === 'prepared') await record(eng, pb, next, 'prepared', v);
  // What the stage means for the owner's records (an application prepared or submitted), now that it holds.
  const live = (await eng.mod(pb.module)?.plan(pb, eng.ctx).catch(() => []))?.find((x) => x.id === o.id);
  if (live?.staged) await live.staged(eng.ctx, pb, stage).catch((e) => eng.error(`staged ${o.id}`, e));
}

async function record(eng, pb, plan, stage, v) {
  const o = plan.option || {};
  await eng.client.call('outcome.record', { kind: stage, problem_id: pb.id, autonomous: Boolean(plan.autonomous), skill_id: plan.skill_id, skill_version: plan.skill_version,
    minutes_saved: 0, data: { option: o.id, stage, verified: true, ...(plan.rule ? { rule: plan.rule } : {}), estimated_minutes: Number(plan.value_minutes) || 0,
      checks: v.results.map((r) => r.check), ...(plan.action_results?.length ? { actions: plan.action_results.map((a) => ({ action: a.action, verified: a.verified })) } : {}) } })
    .catch((e) => eng.error('outcome', e));
}

/** A prepared or executed problem, looked at again: resolved, failed, or still waiting. */
export async function followUp(eng, pb) {
  const plan = pb.plan || {}, o = plan.option || {};
  const m = eng.mod(pb.module);
  const tasks = await tasksOf(eng, pb);
  const current = await askConfirmation(eng, pb, plan);
  const resolves = current.resolves?.length ? current.resolves : resolvesFor(o, pb);
  const v = await runChecks(eng.ctx, resolves, { tasks, plan: current, problem: pb, module: m });
  const verification = { ok: v.ok, results: v.results, at: eng.now(), follow_up: true };
  const verdict = classify(v);
  const stage = current.stage || 'prepared';
  if (verdict === 'resolved') {
    const ve = await eng.move(pb, 'verifying', { plan: current, release: false });
    return resolve(eng, ve, verification, tasks);
  }
  const age = eng.now() - (current.prepared_at || pb.updated_at);
  const expired = age > patience(o, stage);
  if (verdict === 'failed' || expired) {
    const why = verdict === 'failed' ? v.results.filter((r) => !r.ok && !r.pending).map((r) => `${r.check}: ${r.detail}`).join('; ')
      : `${stage === 'executed' ? 'done' : 'prepared'} ${Math.round(age / (stage === 'executed' ? 3600000 : DAY))} ${stage === 'executed' ? 'hours' : 'days'} ago and still not resolved (${v.results.filter((r) => !r.ok).map((r) => r.detail).join('; ')})`;
    if (stage === 'executed') return recover(eng, { ...pb, plan: current }, { ...verification, results: [...v.results, { ok: false, check: 'resolution', detail: why }] }, tasks);
    // Prepared work the owner never acted on (or whose date passed): not resolved, and not to be retried blindly.
    await eng.move(pb, 'failed', { plan: { ...current, last_verification: verification }, verification, next_check: eng.now() + 3 * DAY, note: clip(why, 290) });
    await learn(eng, pb, current, { ok: false, failure: clip(`prepared but not resolved: ${why}`, 300) }).catch(() => {});
    await calibrate(eng, pb, current, false);
    await eng.client.call('outcome.record', { kind: 'failed', problem_id: pb.id, autonomous: false, skill_id: current.skill_id, skill_version: current.skill_version,
      data: { stage, reason: clip(why, 300), missed: Boolean(pb.due_at && pb.due_at < eng.now()) } }).catch(() => {});
    return;
  }
  if (current !== plan) await eng.move(pb, 'prepared', { plan: current, next_check: eng.now() + followUpMs(eng, stage, v), note: 'asked the owner to confirm' });
  else await eng.release(pb, eng.now() + followUpMs(eng, stage, v));
}

/** Resolved on evidence from the world. */
export async function resolve(eng, pb, verification, tasks = []) {
  const plan = pb.plan, o = plan.option;
  const m = eng.mod(pb.module);
  // Effects that only make sense once it worked (mark the source item done, record an entity).
  const live = (await m.plan(pb, eng.ctx).catch(() => [])).find((x) => x.id === o.id);
  if (live?.after) await live.after(eng.ctx, pb).catch((e) => eng.error(`after ${o.id}`, e));
  // Learn first: a skill this run created gets its version recorded with the problem, so a
  // recurrence is held against the version that solved it.
  const version = await learn(eng, pb, plan, { ok: true, tasks }).catch((e) => { eng.error('learn', e); return null; });
  await calibrate(eng, pb, plan, true);
  const solved = version ? { ...plan, skill_version: version } : plan;
  await eng.move(pb, 'resolved', { plan: solved, verification, monitor_ms: m.monitorMs ?? 14 * DAY, note: `solved by ${o.id}${plan.stage ? ` (after ${plan.stage})` : ''}` });
  // Operator resolved it itself only if it did the deciding part; when the owner acted on what
  // Operator prepared, it counts as resolved, not as autonomous work.
  const byOwner = Boolean(o.owner) || plan.stage === 'prepared';
  const minutes = o.owner || o.saves === 'per_run' ? 0 : Number(plan.value_minutes) || 0;
  const confirmedMoney = verification.results.reduce((s, r) => s + (r.ok && Number.isFinite(r.amount) ? Math.abs(r.amount) : 0), 0);
  const evidence = verification.results.filter((r) => r.ok).map((r) => ({ check: r.check, detail: clip(r.detail, 200) }));
  // A check that found the money where it is recorded (a refund on the statement) recorded that saving itself, once.
  const moneyRecorded = verification.results.some((r) => r.ok && r.recorded);
  await eng.client.call('outcome.record', { kind: 'resolved', problem_id: pb.id, minutes_saved: minutes, money_saved: moneyRecorded ? 0 : Number(plan.money) || 0,
    ...(confirmedMoney ? { money_confirmed: confirmedMoney } : {}), evidence,
    autonomous: Boolean(plan.autonomous) && !byOwner, skill_id: solved.skill_id, skill_version: solved.skill_version,
    data: { option: o.id, attempts: pb.attempts, consulted: Boolean(plan.consulted?.length), owner_action: byOwner, stage: plan.stage || 'direct',
      ...(plan.rule && !byOwner ? { rule: plan.rule } : {}) } }).catch((e) => eng.error('outcome', e));
  if (confirmedMoney) {
    await eng.client.call('outcome.record', { kind: 'confirmed', problem_id: pb.id, money_confirmed: confirmedMoney, evidence,
      data: { option: o.id, what: 'saving confirmed by a transaction' } }).catch(() => {});
  }
}

/** A failed attempt: record it against the skill, then the next option, or give up for now. */
export async function recover(eng, pb, verification, tasks) {
  const plan = pb.plan, o = plan.option;
  const detail = clip(verification.results.filter((r) => !r.ok).map((r) => `${r.check}: ${r.detail}`).join('; ') || 'verification failed', 500);
  await learn(eng, pb, plan, { ok: false, failure: detail, tasks }).catch((e) => eng.error('learn', e));
  await calibrate(eng, pb, plan, false);
  const next = { ...plan, option: null, stage: null, tried: [...(plan.tried || []), o.id], failures: [...(plan.failures || []), { id: o.id, title: o.title, detail, at: eng.now() }], last_verification: verification };
  if (pb.attempts < eng.maxAttempts) {
    const fresh = await eng.move(pb, 'planned', { plan: next, verification, release: false, note: `${o.id} did not work: ${clip(detail, 120)}` });
    return eng.plan(fresh);
  }
  await eng.move(pb, 'failed', { plan: next, verification, next_check: eng.now() + 3 * DAY, note: `gave up after ${pb.attempts} attempts` });
  await eng.client.call('outcome.record', { kind: 'failed', problem_id: pb.id, autonomous: Boolean(plan.autonomous), skill_id: plan.skill_id, skill_version: plan.skill_version,
    data: { attempts: pb.attempts, last: detail, stage: plan.stage || null } }).catch(() => {});
}

/**
 * When the owner's word is the evidence (a decision made, a document filed), ask once: a question
 * only the owner can answer, through the daemon (owner-only to decide).
 */
async function askConfirmation(eng, pb, plan) {
  if (plan.confirm_approval_id || !(plan.resolves || []).some((r) => r.type === 'owner_confirmed')) return plan;
  const d = await eng.client.call('authz.check', { category: 'question', kind: pb.module, problem_id: pb.id, confirm: true, create_approval: true, expires_ms: 14 * DAY,
    summary: clip(`Is this settled? ${pb.title} — Operator ${plan.stage === 'executed' ? 'did' : 'prepared'}: ${plan.option?.title || ''}. Approve if it is; decline if not.`, 900) }).catch((e) => { eng.error('confirmation', e); return null; });
  if (!d?.approval_id) return plan;
  await eng.client.call('outcome.record', { kind: 'interruption', problem_id: pb.id, data: { category: 'question', confirm: true, approval_id: d.approval_id } }).catch(() => {});
  return { ...plan, confirm_approval_id: d.approval_id };
}

/** How soon to look again: CI and deliveries soon, an owner's next step later. */
function followUpMs(eng, stage, v) {
  const pending = new Set((v?.results || []).filter((r) => r.pending).map((r) => r.check));
  if (pending.has('ci')) return Math.max(eng.pollMs, (eng.config.ciPollMinutes ?? 3) * MIN);
  if (stage === 'executed') return Math.max(eng.pollMs, (eng.config.executedRecheckMinutes ?? 15) * MIN);
  return Math.max(eng.pollMs, (eng.config.preparedRecheckMinutes ?? 360) * MIN);
}
