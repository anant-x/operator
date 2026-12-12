// University management and academic planning: assignment deadlines, crunch weeks where several
// fall together, exams, and missing submissions. Works from the Canvas items the connector and
// the extension keep current, and from courses in the world model.
import { clip, DAY, fingerprint, iso } from '../common.js';

const EXAM = /\b(exam|midterm|final|quiz|test)\b/i;
const courseOf = (it) => it.data?.course || (/^([^:]{2,80}):\s/.exec(it.title)?.[1] ?? '');

export default {
  name: 'university', area: 'university', intervalMs: 30 * 60000, monitorMs: 7 * DAY,

  async detect(ctx) {
    const now = ctx.now;
    const open = await ctx.items({ kinds: ['deadline', 'event', 'suggestion'], status: ['open', 'accepted', 'snoozed'] });
    const objective = await ctx.objectiveFor('university');
    const covered = new Set(open.filter((i) => i.kind === 'suggestion' && i.status === 'accepted').map((i) => i.data?.for).filter(Boolean));
    const academic = (i) => i.source === 'canvas' || i.data?.course;
    const deadlines = open.filter((i) => i.kind === 'deadline' && i.status !== 'accepted' && academic(i) && i.due_at && !i.data?.submitted);
    const out = [];
    for (const it of deadlines) {
      if (it.data?.missing || (it.due_at < now && it.due_at > now - 7 * DAY)) {
        out.push({ fingerprint: fingerprint('university', 'missing', it.id), kind: 'risk', title: `Not handed in: ${clip(it.title, 160)}`,
          detail: `Was due ${new Date(it.due_at).toUTCString()}.`, importance: 0.85, urgency: 1, due_at: it.due_at, item_id: it.id,
          objective_id: objective?.id, evidence: { item: it.id, course: courseOf(it), url: it.data?.url || null, points: it.data?.points ?? null } });
        continue;
      }
      if (it.due_at < now || it.due_at - now > 5 * DAY || covered.has(it.external_id)) continue;
      const exam = EXAM.test(it.title);
      out.push({ fingerprint: fingerprint('university', exam ? 'exam' : 'deadline', it.id), kind: it.due_at - now < 2 * DAY ? 'risk' : 'problem',
        title: `${exam ? 'Prepare for' : 'Plan and start'}: ${clip(it.title, 160)}`, detail: `Due ${new Date(it.due_at).toUTCString()}${it.data?.points ? `, worth ${it.data.points} points` : ''}.`,
        importance: Math.min(1, (it.importance ?? 0.6) + (exam ? 0.15 : 0)), due_at: it.due_at, item_id: it.id, objective_id: objective?.id,
        evidence: { item: it.id, external_id: it.external_id, course: courseOf(it), url: it.data?.url || null, points: it.data?.points ?? null, exam } });
    }
    // Exams on the calendar (not Canvas deadlines) in the next ten days.
    for (const ev of open.filter((i) => i.kind === 'event' && EXAM.test(i.title) && i.due_at > now + DAY && i.due_at < now + 10 * DAY)) {
      out.push({ fingerprint: fingerprint('university', 'exam', ev.id), kind: 'problem', title: `Prepare for: ${clip(ev.title, 160)}`,
        detail: `On ${new Date(ev.due_at).toUTCString()}.`, importance: 0.75, due_at: ev.due_at, item_id: ev.id, objective_id: objective?.id,
        evidence: { item: ev.id, course: courseOf(ev), exam: true } });
    }
    // A crunch: three or more deadlines inside 48 hours in the coming week.
    const soon = deadlines.filter((i) => i.due_at > now && i.due_at < now + 7 * DAY).sort((a, b) => a.due_at - b.due_at);
    for (let i = 0; i + 2 < soon.length; i++) {
      const group = soon.filter((d) => d.due_at >= soon[i].due_at && d.due_at < soon[i].due_at + 2 * DAY);
      if (group.length >= 3) {
        const day = iso(soon[i].due_at).slice(0, 10);
        out.push({ fingerprint: fingerprint('university', 'crunch', day), kind: 'risk', title: `${group.length} deadlines within 48 hours from ${day}`,
          detail: group.map((d) => `• ${d.title} (${new Date(d.due_at).toUTCString()})`).join('\n'), importance: 0.75, due_at: soon[i].due_at,
          objective_id: objective?.id, evidence: { items: group.map((d) => ({ id: d.id, title: d.title, due_at: d.due_at, points: d.data?.points ?? null })) } });
        break;
      }
    }
    return out;
  },

  async plan(pb, ctx) {
    const what = pb.fingerprint.split(':')[1];
    if (what === 'crunch') {
      return [{ id: 'study_schedule', title: 'Build a day-by-day study schedule for the crunch', category: 'prepare', confidence: 0.8, risk: 0.05, value_minutes: 30,
        steps: [{ ref: 'schedule', kind: 'research', goal: 'Several deadlines fall within 48 hours: {{detail}}\nBuild a realistic schedule that finishes each one at least 12 hours early, ordered by due date and weight. Write SCHEDULE.md with day-by-day time blocks and add a commitment with a due date for each block.' }],
        verify: [{ type: 'tasks' }, { type: 'file', ref: 'schedule', pattern: '^SCHEDULE\\.md$' }, { type: 'commitments', min: 1 }],
        skill: { id: 'university.study_schedule', name: 'Schedule a crunch of deadlines', prerequisites: ['the deadlines and their weights'], recovery: ['If weights are unknown, order by due date alone.'] } }];
    }
    if (what === 'missing') {
      return [{ id: 'late_request', title: 'Draft a late-submission request to the instructor', category: 'prepare', confidence: 0.7, risk: 0.1, value_minutes: 15,
        steps: [{ ref: 'draft', kind: 'communication', goal: 'The assignment "{{title}}" for {{evidence.course}} was not handed in (due {{due}}). Draft a short, honest email to the instructor asking whether a late submission is possible and what penalty applies. Save it as DRAFT.md. Do not send anything.' }],
        verify: [{ type: 'tasks' }, { type: 'file', ref: 'draft', pattern: '^DRAFT\\.md$' }],
        skill: { id: 'university.late_request', name: 'Ask for a late submission', prerequisites: ['the course and instructor'] } }];
    }
    // A deadline or exam: prefer the Canvas suggestion's task, which carries the instructions.
    const suggestion = (await ctx.items({ kinds: ['suggestion'], status: ['open', 'snoozed'] })).find((s) => s.data?.for && s.data.for === pb.evidence?.external_id && s.data?.task);
    const exam = pb.evidence?.exam;
    const steps = suggestion
      ? [{ ref: 'plan', kind: suggestion.data.task.kind || 'research', goal: suggestion.data.task.goal, input: suggestion.data.task.input }]
      : [{ ref: 'plan', kind: 'research', goal: exam
        ? 'Prepare a study plan for "{{title}}" ({{evidence.course}}) on {{due}}: topics to review, practice material, and daily sessions ending the day before. Write PLAN.md and add a commitment with a due date for each session.'
        : 'Prepare a work plan for "{{title}}" ({{evidence.course}}), due {{due}}. Find the requirements (assignment page: {{evidence.url}}), list the steps and a schedule that finishes a day early. Write PLAN.md and add a commitment with a due date for each milestone.' }];
    return [{ id: exam ? 'study_plan' : 'work_plan', title: exam ? 'Make a study plan with daily sessions' : 'Plan the work with milestones that finish a day early',
      category: 'prepare', confidence: suggestion ? 0.85 : 0.75, risk: 0.05, value_minutes: exam ? 30 : 25, steps,
      verify: [{ type: 'tasks' }, { type: 'file', ref: 'plan', pattern: '^PLAN\\.md$' }, { type: 'commitments', min: 1 }],
      skill: { id: exam ? 'university.study_plan' : 'university.work_plan', name: exam ? 'Plan exam study sessions' : 'Plan an assignment early',
        prerequisites: ['the assignment or exam and its date'], recovery: ['If the instructions are not available, plan from the title and the course, and say what to confirm.'] },
      after: suggestion ? async (c) => { await c.call('item.update', { id: suggestion.id, status: 'done' }).catch(() => {}); } : null }];
  },
};

export const _test = { EXAM, courseOf };
