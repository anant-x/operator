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
const CALIBRATION = 'intel:calibration';
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

/**
 * Forecast against outcome: the confidence Operator had in the solution it chose, and whether
 * the problem was then resolved. Recorded once per final verdict, per module (the last 60).
 */
export async function calibrate(eng, pb, plan, ok) {
  const f = Number(plan.option?.confidence);
  if (!Number.isFinite(f) || plan.option?.owner) return;
  const all = (await eng.client.call('kv.get', { key: CALIBRATION }).catch(() => null))?.value || {};
  const list = [...(all[pb.module] || []), { f: Math.round(f * 100) / 100, ok: ok ? 1 : 0, at: eng.now() }].slice(-60);
  await eng.client.call('kv.set', { key: CALIBRATION, value: { ...all, [pb.module]: list } }).catch(() => {});
}

/**
 * How well Operator's forecasts held in a module: what it expected, what happened, the Brier
 * score, and the factor its future confidence is corrected by (from five verdicts on).
 */
export function calibration(list = []) {
  if (!Array.isArray(list) || list.length < 5) return null;
  const forecast = mean(list.map((x) => x.f)), actual = mean(list.map((x) => x.ok));
  const smoothed = (list.reduce((a, x) => a + x.ok, 0) + 1) / (list.length + 2);
  return { n: list.length, forecast: Math.round(forecast * 100) / 100, actual: Math.round(actual * 100) / 100,
    brier: Math.round(mean(list.map((x) => (x.f - x.ok) ** 2)) * 1000) / 1000, factor: Math.min(1.5, Math.max(0.5, smoothed / Math.max(0.05, forecast))) };
}
export const calibrations = async (eng) => (await eng.client.call('kv.get', { key: CALIBRATION }).catch(() => null))?.value || {};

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
