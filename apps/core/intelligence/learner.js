// Learning: the steps that worked become (or update) a versioned skill with its prerequisites,
// verification, the failures seen on the way and the recovery that worked. A skill's runs count
// outcomes, not effort: a run succeeds when the problem it was used for was resolved, and fails
// when the solution did not hold or what it prepared never led anywhere. Preparation that checked
// out creates the skill version without counting a run yet.
import { clip } from './common.js';
import { generalizeSteps } from './planner.js';

/**
 * @param {object} o
 * @param {boolean} o.ok
 * @param {string} [o.failure]
 * @param {boolean} [o.record=true]  count this as a run of the skill
 * @returns {Promise<number|null>} the skill version used
 */
export async function learn(eng, pb, plan, { ok, failure, record = true }) {
  const o = plan.option;
  if (!o?.skill?.id || o.owner) return null;
  const id = o.skill.id;
  const latest = await eng.client.call('skill.get', { id }).catch(() => null);
  if (!ok) {
    if (latest && record && (plan.skill_version || latest.version)) await eng.client.call('skill.record_run', { id, version: plan.skill_version || latest.version, ok: false, failure }).catch(() => {});
    return null;
  }
  // Already put when the work was prepared: the resolution only counts the run.
  if (plan.skill_version && latest?.version === plan.skill_version && plan.stage) {
    if (record) await eng.client.call('skill.record_run', { id, version: plan.skill_version, ok: true, minutes: Number(plan.value_minutes) || 0 });
    return plan.skill_version;
  }
  const steps = o.local
    ? [{ ref: 'local', kind: 'local', action: o.local.action, goal: o.title }]
    : plan.actions?.length ? plan.actions.map((a, i) => ({ ref: `a${i + 1}`, kind: 'action', action: a.action, goal: o.title }))
      : generalizeSteps(o, plan, pb);
  const failures = (plan.failures || []).filter((f) => f.id !== o.id);
  const conditions = [...new Set([...(latest?.failure_conditions || []), ...failures.map((f) => clip(`${f.title}: ${f.detail}`, 300))])].slice(-12);
  const recovery = [...new Set([...(latest?.recovery || o.skill.recovery || []), ...(failures.length ? [clip(`When "${failures.at(-1).title}" does not work, ${o.title.charAt(0).toLowerCase()}${o.title.slice(1)}.`, 300)] : [])])].slice(-12);
  const same = latest && JSON.stringify((latest.steps || []).map((s) => [s.kind, s.goal])) === JSON.stringify(steps.map((s) => [s.kind, s.goal]))
    && conditions.length === (latest.failure_conditions || []).length;
  let version = latest?.version;
  if (!same) {
    const s = await eng.client.call('skill.put', { id, name: o.skill.name || o.title, module: pb.module, status: 'active', steps,
      trigger: { module: pb.module, what: pb.fingerprint.split(':')[1], kind: pb.kind }, prerequisites: o.skill.prerequisites || latest?.prerequisites || [],
      verification: plan.verify, failure_conditions: conditions, recovery, authorization: { category: plan.category },
      notes: clip(`Learned from: ${pb.title}${plan.resolves ? ` (resolved when: ${plan.resolves.map((r) => r.type).join(', ')})` : ''}`, 500) });
    version = s.version;
  }
  if (record) await eng.client.call('skill.record_run', { id, version, ok: true, minutes: Number(plan.value_minutes) || 0 });
  return version;
}

/** A solved problem came back while being watched: the solution did not hold. */
export async function onRecurred(eng, d) {
  if (!d.within_monitoring) return;
  const pb = await eng.client.call('problem.get', { id: d.id }).catch(() => null);
  const p = pb?.plan;
  if (p?.skill_id && p.skill_version) {
    await eng.client.call('skill.record_run', { id: p.skill_id, version: p.skill_version, ok: false, failure: 'the problem came back while it was being watched' }).catch(() => {});
  }
  eng.kick();
}

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

/** What the owner shows matters: approvals, refusals and dismissals shift weights between 0.3 and 1.6. */
export function adjust(prefs, kind, key, factor) {
  if (!key) return;
  prefs[kind][key] = clamp((prefs[kind][key] ?? 1) * factor, 0.3, 1.6);
}
