// Personal commitments and scheduling: overlapping events, commitments that slipped past their
// date, and ones due within a day with nothing prepared. University deadlines belong to the
// university module, so they are left to it here.
//
// Where Google Calendar is connected, an overlap is fixed in the calendar: the event the owner
// organizes (preferably one nobody else attends, the less important one) moves to the nearest
// free time of the same length. The owner's policy decides about that exact move; the move is
// read back, and the problem is resolved when the overlap is gone from the calendar feed.
import { clip, DAY, fingerprint, fmtWhen, HOUR, MIN } from '../common.js';

const endOf = (e) => (Number(e.data?.end) > e.due_at ? Number(e.data.end) : e.due_at + HOUR);
const iso = (ms) => new Date(ms).toISOString();
const norm = (t) => String(t || '').toLowerCase().replace(/\s+/g, ' ').trim();
const startOf = (e) => Date.parse(e.start?.dateTime || e.start?.date || e.start);

/** The concrete move that removes an overlap, or null when the calendar cannot be changed from here. */
export async function moveOption(pb, ctx) {
  const act = ctx.actions, ev = pb.evidence || {};
  if (!ev.a || !ev.b || !['calendar.events', 'calendar.free_slots', 'calendar.move_event'].every((n) => act?.usable(n))) return null;
  const events = (await act.run('calendar.events', { from: iso(Math.min(ev.a.start, ev.b.start) - MIN), to: iso(Math.max(ev.a.end, ev.b.end) + MIN) }, {})).result;
  const sides = [ev.a, ev.b].map((side) => {
    const e = events.find((x) => Math.abs(startOf(x) - side.start) < MIN && (norm(x.summary) === norm(side.title) || norm(side.title).includes(norm(x.summary))));
    return e && { side, e };
  }).filter((x) => x && x.e.organizer_is_owner);
  if (!sides.length) return null;
  // Move what costs least to move: nobody else to inform, then the less important, then the shorter.
  sides.sort((x, y) => (x.e.attendees > 1) - (y.e.attendees > 1) || (x.side.importance ?? 0.5) - (y.side.importance ?? 0.5) || (x.side.end - x.side.start) - (y.side.end - y.side.start));
  const { side, e } = sides[0];
  const minutes = Math.max(5, Math.min(720, Math.round((side.end - side.start) / MIN)));
  const from = Math.max(ctx.now + 15 * MIN, side.start - DAY);
  const slots = (await act.run('calendar.free_slots', { from: iso(from), to: iso(side.start + 7 * DAY), minutes }, {})).result;
  if (!slots.length) return null;
  const slot = slots.slice().sort((x, y) => Math.abs(Date.parse(x.start) - side.start) - Math.abs(Date.parse(y.start) - side.start))[0];
  const other = side === ev.a ? ev.b : ev.a;
  return { id: 'move', title: `Move "${clip(side.title, 80)}" to ${fmtWhen(Date.parse(slot.start))}, clear of "${clip(other.title, 60)}"`, category: 'calendar.change',
    confidence: 0.8, risk: e.attendees > 1 ? 0.25 : 0.1, value_minutes: 15, steps: [],
    actions: [{ action: 'calendar.move_event', input: { event_id: e.id, start: slot.start, end: slot.end, notify_attendees: e.attendees > 1 } }],
    verify: [{ type: 'calendar' }, { type: 'gone' }],
    skill: { id: 'schedule.move_event', name: 'Move an event out of an overlap', prerequisites: ['Google Calendar connected', 'an event the owner organizes'] } };
}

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
          evidence: { a: { id: a.id, title: a.title, start: a.due_at, end: endOf(a), location: a.data?.location || null, importance: a.importance }, b: { id: b.id, title: b.title, start: b.due_at, end: endOf(b), location: b.data?.location || null, importance: b.importance } } });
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
      const move = await moveOption(pb, ctx).catch(() => null);
      return [...(move ? [move] : []), { id: 'resolve_conflict', title: 'Recommend which commitment to keep and draft the reschedule message', category: 'prepare', confidence: 0.75, risk: 0.1, value_minutes: 15,
        steps: [{ ref: 'resolve', kind: 'research', goal: 'Two commitments overlap:\n{{detail}}\nRecommend which one to keep from the owner\'s objectives and priorities in the input, and draft a short, polite message to reschedule the other. Write RESOLUTION.md. Do not send anything.',
          input: { context: profile.text } }],
        verify: [{ type: 'tasks' }, { type: 'file', ref: 'resolve', pattern: '^RESOLUTION\\.md$' }],
        skill: { id: 'schedule.resolve_conflict', name: 'Resolve a calendar overlap', prerequisites: ['both events and the owner\'s priorities'] } }];
    }
    if (what === 'overdue') {
      return [{ id: 'recover', title: 'Set a realistic new date and draft a note to whoever is waiting', category: 'prepare', confidence: 0.75, risk: 0.1, value_minutes: 15,
        steps: [{ ref: 'recover', kind: 'research', goal: 'The commitment "{{title}}" slipped ({{detail}}). Work out what is still needed, propose a realistic new date, and draft a short note to whoever is waiting, if anyone. Write RECOVERY.md and add a commitment with the new date. Do not send anything.' }],
        verify: [{ type: 'tasks' }, { type: 'file', ref: 'recover', pattern: '^RECOVERY\\.md$' }, { type: 'commitments', min: 1 }],
        // A new date is preparation: the commitment is recovered when it is done at its source.
        skill: { id: 'schedule.recover_overdue', name: 'Recover a slipped commitment' } }];
    }
    return [{ id: 'prepare_due', title: 'Prepare everything needed before it is due', category: 'prepare', confidence: 0.75, risk: 0.05, value_minutes: 15,
      steps: [{ ref: 'prep', kind: 'research', goal: 'The commitment "{{title}}" is due {{due}}. Work out what it needs and prepare it: write NEXT_STEPS.md with a short checklist and anything drafted that the owner can use directly.' }],
      verify: [{ type: 'tasks' }, { type: 'file', ref: 'prep', pattern: '^NEXT_STEPS\\.md$' }],
      skill: { id: 'schedule.prepare_due', name: 'Prepare a commitment due soon' } }];
  },
};

export const _test = { endOf };
