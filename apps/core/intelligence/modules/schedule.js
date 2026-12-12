// Personal commitments and scheduling: overlapping events, commitments that slipped past their
// date, and ones due within a day with nothing prepared. University deadlines belong to the
// university module, so they are left to it here.
import { clip, DAY, fingerprint, fmtWhen, HOUR } from '../common.js';

const endOf = (e) => (Number(e.data?.end) > e.due_at ? Number(e.data.end) : e.due_at + HOUR);

export default {
  name: 'schedule', area: 'schedule', intervalMs: 15 * 60000, monitorMs: 3 * DAY,

  async detect(ctx) {
    const now = ctx.now;
    const objective = await ctx.objectiveFor('schedule');
    const items = await ctx.items({ status: ['open', 'snoozed'] });
    const out = [];
    // Overlapping events in the next two weeks (all-day events overlap everything, so skip them).
    const events = items.filter((i) => ['event', 'travel'].includes(i.kind) && i.due_at > now && i.due_at < now + 14 * DAY && !i.data?.all_day)
      .sort((a, b) => a.due_at - b.due_at);
    for (let i = 0; i < events.length; i++) {
      for (let j = i + 1; j < events.length && events[j].due_at < endOf(events[i]); j++) {
        const [a, b] = [events[i], events[j]];
        if (a.title === b.title) continue;
        out.push({ fingerprint: fingerprint('schedule', 'conflict', ...[a.id, b.id].sort()), kind: 'risk', title: `Overlap: ${clip(a.title, 80)} and ${clip(b.title, 80)}`,
          detail: `${a.title}: ${fmtWhen(a.due_at)}–${fmtWhen(endOf(a))}${a.data?.location ? ' at ' + a.data.location : ''}\n${b.title}: ${fmtWhen(b.due_at)}–${fmtWhen(endOf(b))}${b.data?.location ? ' at ' + b.data.location : ''}`,
          importance: Math.max(a.importance, b.importance, 0.6), due_at: a.due_at, objective_id: objective?.id,
          evidence: { a: { id: a.id, title: a.title, start: a.due_at, end: endOf(a), location: a.data?.location || null }, b: { id: b.id, title: b.title, start: b.due_at, end: endOf(b), location: b.data?.location || null } } });
      }
    }
    for (const it of items.filter((i) => ['commitment', 'deadline', 'followup'].includes(i.kind) && i.source !== 'canvas' && !i.data?.course && i.due_at)) {
      if (it.due_at < now && it.due_at > now - 14 * DAY) {
        out.push({ fingerprint: fingerprint('schedule', 'overdue', it.id), kind: 'problem', title: `Overdue: ${clip(it.title, 170)}`,
          detail: `Was due ${fmtWhen(it.due_at)}.`, importance: Math.max(0.65, it.importance ?? 0.5), urgency: 1, due_at: it.due_at, item_id: it.id, objective_id: objective?.id,
          evidence: { item: it.id, source: it.source, kind: it.kind, url: it.data?.url || null } });
      } else if (it.due_at > now && it.due_at - now < DAY && !it.task_id && it.kind !== 'followup') {
        out.push({ fingerprint: fingerprint('schedule', 'due_soon', it.id), kind: 'risk', title: `Due within a day: ${clip(it.title, 160)}`,
          detail: `Due ${fmtWhen(it.due_at)}.`, importance: Math.max(0.6, it.importance ?? 0.5), due_at: it.due_at, item_id: it.id, objective_id: objective?.id,
          evidence: { item: it.id, source: it.source } });
      }
    }
    return out;
  },

  async plan(pb, ctx) {
    const profile = await ctx.profile();
    const what = pb.fingerprint.split(':')[1];
    if (what === 'conflict') {
      return [{ id: 'resolve_conflict', title: 'Recommend which commitment to keep and draft the reschedule message', category: 'prepare', confidence: 0.75, risk: 0.1, value_minutes: 15,
        steps: [{ ref: 'resolve', kind: 'research', goal: 'Two commitments overlap:\n{{detail}}\nRecommend which one to keep from the owner\'s objectives and priorities in the input, and draft a short, polite message to reschedule the other. Write RESOLUTION.md. Do not send anything.',
          input: { context: profile.text } }],
        verify: [{ type: 'tasks' }, { type: 'file', ref: 'resolve', pattern: '^RESOLUTION\\.md$' }],
        skill: { id: 'schedule.resolve_conflict', name: 'Resolve a calendar overlap', prerequisites: ['both events and the owner\'s priorities'] } }];
    }
    if (what === 'overdue') {
      return [{ id: 'recover', title: 'Set a realistic new date and draft a note to whoever is waiting', category: 'prepare', confidence: 0.75, risk: 0.1, value_minutes: 15,
        steps: [{ ref: 'recover', kind: 'research', goal: 'The commitment "{{title}}" slipped ({{detail}}). Work out what is still needed, propose a realistic new date, and draft a short note to whoever is waiting, if anyone. Write RECOVERY.md and add a commitment with the new date. Do not send anything.' }],
        verify: [{ type: 'tasks' }, { type: 'file', ref: 'recover', pattern: '^RECOVERY\\.md$' }, { type: 'commitments', min: 1 }],
        skill: { id: 'schedule.recover_overdue', name: 'Recover a slipped commitment' },
        after: async (c, p) => { if (p.item_id) await c.call('item.update', { id: p.item_id, status: 'done' }).catch(() => {}); } }];
    }
    return [{ id: 'prepare_due', title: 'Prepare everything needed before it is due', category: 'prepare', confidence: 0.75, risk: 0.05, value_minutes: 15,
      steps: [{ ref: 'prep', kind: 'research', goal: 'The commitment "{{title}}" is due {{due}}. Work out what it needs and prepare it: write NEXT_STEPS.md with a short checklist and anything drafted that the owner can use directly.' }],
      verify: [{ type: 'tasks' }, { type: 'file', ref: 'prep', pattern: '^NEXT_STEPS\\.md$' }],
      skill: { id: 'schedule.prepare_due', name: 'Prepare a commitment due soon' } }];
  },
};

export const _test = { endOf };
