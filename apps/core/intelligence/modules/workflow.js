// Repetitive workflow automation. Finds work the owner keeps asking for (the same kind of task,
// worded the same way apart from dates, names and links) or keeps accepting from the same kind
// of inbox item, and turns it into a reusable skill plus an automation: a scheduled objective for
// work on a steady rhythm, an event automation for work that follows a kind of item. The daemon
// switches the automation on only where the owner's standing rules allow it.
import { clip, DAY, fingerprint, hash } from '../common.js';

/** The shape of a goal: what stays the same when the same work is asked for again. */
export function signature(goal) {
  return String(goal || '').toLowerCase()
    .replace(/https?:\/\/\S+/g, '<url>').replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '<email>')
    .replace(/"[^"]{0,200}"|'[^']{0,200}'|“[^”]{0,200}”/g, '"…"')
    .replace(/\b\d{4}-\d{2}-\d{2}(t[\d:.]+z?)?\b/g, '<date>')
    .replace(/\b(mon|tues|wednes|thurs|fri|satur|sun)day\b|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/g, '<date>')
    .replace(/\d+([.,:]\d+)*/g, '#').replace(/[^\w<>#"…\s]/g, ' ').replace(/\s+/g, ' ').trim().split(' ').slice(0, 14).join(' ');
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };

/** Groups of repeated work in a task history: manual requests and accepted inbox items. */
export function findRepeats(tasks, items, { now = Date.now(), minCount = 3, windowDays = 45 } = {}) {
  const recent = tasks.filter((t) => t.created_at > now - windowDays * DAY && !t.parent_id && !/^(automation|objective|problem):/.test(t.source || ''));
  const itemById = new Map(items.map((i) => [i.id, i]));
  const groups = new Map();
  for (const t of recent) {
    const item = t.source?.startsWith('item:') ? itemById.get(t.source.slice(5)) : null;
    const key = item ? `item|${item.source}|${item.kind}|${t.kind}` : `manual|${t.kind}|${signature(t.goal)}`;
    (groups.get(key) || groups.set(key, { key, trigger: item ? { source: item.source, kind: item.kind } : null, tasks: [] }).get(key)).tasks.push(t);
  }
  const out = [];
  for (const g of groups.values()) {
    const done = g.tasks.filter((t) => t.status === 'completed');
    if (g.tasks.length < minCount || done.length < 2) continue;
    const times = g.tasks.map((t) => t.created_at).sort((a, b) => a - b);
    const gaps = times.slice(1).map((t, i) => t - times[i]);
    const gap = median(gaps);
    const spread = gaps.length ? Math.sqrt(gaps.reduce((n, x) => n + (x - gap) ** 2, 0) / gaps.length) / (gap || 1) : 1;
    const cadence = spread < 0.5 && gap >= 0.8 * DAY && gap <= 1.3 * DAY ? DAY : spread < 0.5 && gap >= 6 * DAY && gap <= 8 * DAY ? 7 * DAY : null;
    const runMinutes = done.filter((t) => t.started_at && t.finished_at).map((t) => (t.finished_at - t.started_at) / 60000);
    const sample = done.at(-1);
    const sampleItem = sample.source?.startsWith('item:') ? itemById.get(sample.source.slice(5)) : null;
    out.push({ ...g, count: g.tasks.length, completed: done.length, cadenceMs: cadence, sample, sampleTitle: sampleItem?.title || null, kind: g.tasks[0].kind,
      agentMinutes: runMinutes.length ? Math.round(median(runMinutes) * 10) / 10 : null });
  }
  return out.sort((a, b) => b.count - a.count);
}

export default {
  name: 'workflow', area: 'workflow', intervalMs: 6 * 60 * 60000, monitorMs: 60 * DAY,

  async detect(ctx) {
    const [tasks, items] = await Promise.all([ctx.tasks({ status: ['completed', 'failed', 'cancelled'], limit: 500 }), ctx.items({ status: ['accepted', 'done'], limit: 500 })]);
    return findRepeats(tasks, items, { now: ctx.now, minCount: ctx.moduleConfig('workflow').minRepeats ?? 3 }).map((g) => ({
      fingerprint: fingerprint('workflow', 'repeat', hash(g.key)), kind: 'opportunity',
      title: g.trigger ? `Automate: ${g.kind} work for every new ${g.trigger.source} ${g.trigger.kind}` : `Automate: ${clip(g.sample.goal, 140)}`,
      detail: `Done ${g.count} times in the last weeks (${g.completed} completed)${g.cadenceMs ? `, about every ${g.cadenceMs === DAY ? 'day' : 'week'}` : ''}.`,
      // Every repetition costs the owner time again, sooner the steadier the rhythm.
      importance: Math.min(0.8, 0.45 + g.count * 0.06), urgency: g.cadenceMs === DAY ? 0.6 : g.cadenceMs ? 0.45 : 0.4,
      evidence: { key: g.key, kind: g.kind, count: g.count, completed: g.completed, cadence_ms: g.cadenceMs, trigger: g.trigger, agent_minutes: g.agentMinutes,
        sample_goal: g.sample.goal, sample_title: g.sampleTitle, sample_input: g.sample.input || null, tasks: g.tasks.slice(-8).map((t) => t.id) },
    }));
  },

  async plan(pb, ctx) {
    const ev = pb.evidence || {};
    if (!ev.trigger && !ev.cadence_ms) {
      // No steady rhythm and no trigger: keep the procedure as a skill so it is one step next time.
      return [{ id: 'save_skill', title: 'Save the procedure as a reusable skill', category: 'prepare', confidence: 0.7, risk: 0, value_minutes: ctx.moduleConfig('workflow').minutesPerRun ?? 5, saves: 'per_run',
        steps: [], local: { action: 'save_skill' }, verify: [{ type: 'local' }] }];
    }
    return [{ id: 'propose_automation', title: ev.trigger ? `Start this work automatically for each new ${ev.trigger.source} ${ev.trigger.kind}` : `Run this every ${ev.cadence_ms === DAY ? 'day' : 'week'}`,
      // The time is saved when the automation runs (counted then), not when it is proposed.
      category: 'prepare', confidence: 0.75, risk: 0.1, value_minutes: ctx.moduleConfig('workflow').minutesPerRun ?? 5, saves: 'per_run', steps: [], local: { action: 'propose_automation' }, verify: [{ type: 'local' }],
      // Proposing is preparation: it is resolved when the automation has actually run, verified.
      resolves: [{ type: 'automation' }] }];
  },

  local: {
    async save_skill(ctx, pb) {
      const ev = pb.evidence;
      const s = await ctx.call('skill.put', { name: clip(`Repeat: ${signature(ev.sample_goal)}`, 120), module: 'workflow', status: 'active',
        trigger: { signature: signature(ev.sample_goal), kind: ev.kind }, steps: [{ ref: 'run', kind: ev.kind, goal: ev.sample_goal }],
        verification: ['the task completes and its checker verifies it'], notes: `Learned from ${ev.count} repetitions.` });
      return { ok: true, detail: `skill ${s.id} v${s.version}`, skill_id: s.id };
    },
    async propose_automation(ctx, pb) {
      const ev = pb.evidence;
      const minutes = ctx.moduleConfig('workflow').minutesPerRun ?? 5;
      if (ev.trigger) {
        // The automation renders {{data.title}} from the new item, where the sample named its own.
        const t = ev.sample_title;
        const goal = t && ev.sample_goal.includes(t) ? ev.sample_goal.split(t).join('{{data.title}}') : `${ev.sample_goal}\n\nFor the new item: {{data.title}}`;
        const r = await ctx.call('automation.propose', { name: pb.title.replace(/^Automate: /, ''), event_type: 'item.created', mode: 'suggest',
          match: { 'data.source': ev.trigger.source, 'data.kind': ev.trigger.kind },
          task: { kind: ev.kind, goal: goal.slice(0, 4000), dedupe: '{{data.id}}' },
          evidence: { repeats: ev.count, tasks: ev.tasks, minutes_per_run: minutes, problem_id: pb.id } });
        if (r.automation?.enabled && r.created) await ctx.call('outcome.record', { kind: 'automation_created', problem_id: pb.id, data: { automation_id: r.automation.id } }).catch(() => {});
        return { ok: true, detail: `automation ${r.automation.id} ${r.automation.enabled ? 'on' : 'waiting for your OK'} (${r.decision})`, automation_id: r.automation.id, enabled: r.automation.enabled };
      }
      const r = await ctx.call('objective.propose', { title: clip(pb.title.replace(/^Automate: /, ''), 200), area: 'workflow', priority: 0.4, cadence_ms: ev.cadence_ms,
        detail: `Operator noticed this was asked for ${ev.count} times on a steady rhythm.`, generators: [{ type: 'task', task: { kind: ev.kind, goal: ev.sample_goal, input: ev.sample_input || undefined } }],
        success: { minutes_per_run: minutes } });
      if (r.objective?.status === 'active') await ctx.call('outcome.record', { kind: 'automation_created', problem_id: pb.id, data: { objective_id: r.objective.id } }).catch(() => {});
      return { ok: true, detail: `objective ${r.objective.id} ${r.objective.status} (${r.decision})`, objective_id: r.objective.id, enabled: r.objective.status === 'active' };
    },
  },
};
