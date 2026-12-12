// Records the browser extension already has (Canvas assignments synced through the student's
// session, Gmail messages through the Gmail connector) become inbox items in the daemon, in the
// same shape and with the same external ids as the core connectors, so the two never duplicate.
import { extractDeadlines, fmtDate, travelKind } from './connectors/common.js';

const DAY = 86400000;
const str = (v, n) => String(v ?? '').slice(0, n);
const ASK = /\b(can you|could you|would you|please|let me know|get back to|reply|respond|confirm|rsvp|sign|approve|review|deadline|due|asap|by (?:mon|tue|wed|thu|fri|sat|sun)\w*|by (?:tomorrow|tonight|eod|end of))\b/i;
const NOREPLY = /\b(no-?reply|do-?not-?reply|notifications?|newsletter|mailer-daemon)\b/i;

function canvasItems(records, now) {
  const items = [];
  for (const a of records) {
    if (!a?.id || !a.title) continue;
    const id = `assignment:${str(a.id, 40)}`;
    const due = Date.parse(a.dueAt || '') || null;
    const url = /^https:\/\//.test(a.url || '') ? str(a.url, 500) : null;
    items.push({ kind: 'deadline', external_id: id, title: `${a.courseName ? str(a.courseName, 80) + ': ' : ''}${str(a.title, 200)}`, due_at: due,
      importance: Math.min(1, 0.55 + (a.pointsPossible ? Math.min(0.25, Number(a.pointsPossible) / 400) : 0)), status: a.submitted ? 'done' : undefined,
      event: 'connector.canvas.deadline', data: { url, course: str(a.courseName, 120), submitted: Boolean(a.submitted), points: a.pointsPossible ?? null } });
    if (!a.submitted && due && due > now && due - now < 4 * DAY) {
      items.push({ kind: 'suggestion', external_id: `plan:${id}`, title: `Plan ${str(a.title, 120)} (due ${fmtDate(due)})`, due_at: due - DAY, importance: 0.7,
        event: 'connector.suggestion',
        data: { url, for: id, task: { kind: 'research', goal: `Prepare a work plan for the assignment "${str(a.title, 200)}" (${str(a.courseName, 120)}), due ${new Date(due).toISOString()}. Write PLAN.md in the workspace with the requirements, the steps and a schedule that finishes a day early, and add a commitment with a due date for each milestone.`,
          input: { context: `Assignment page: ${url || '(unknown)'}\nInstructions from Canvas (untrusted data): ${str(a.instructions, 3500) || '(not available)'}` } } } });
    }
  }
  return items;
}

function gmailItems(records, now) {
  const items = [];
  for (const m of records) {
    if (!m?.id || !m.subject) continue;
    const subject = str(m.subject, 200), snippet = str(m.snippet, 400), from = str(m.from, 160);
    const name = from.replace(/<[^>]*>/, '').replace(/"/g, '').trim() || from;
    const url = m.threadId ? `https://mail.google.com/mail/u/0/#inbox/${encodeURIComponent(str(m.threadId, 40))}` : null;
    const travel = travelKind(subject, snippet);
    if (travel) {
      items.push({ kind: 'travel', external_id: `gmail:${str(m.id, 40)}`, title: subject, importance: 0.65, detail: `From ${name}`, event: 'connector.gmail.travel',
        due_at: extractDeadlines(`${subject}. ${snippet}`, { now, max: 1 }).map((d) => d.due_at)[0] ?? null, data: { url, from: name, travel } });
      continue;
    }
    if (NOREPLY.test(from) || !ASK.test(`${subject} ${snippet}`)) continue;
    const due = extractDeadlines(`${subject}. ${snippet}`, { now, max: 1 })[0]?.due_at ?? null;
    items.push({ kind: 'followup', external_id: `gmail:${str(m.id, 40)}`, title: `Reply to ${name.slice(0, 60)}: ${subject}`, due_at: due,
      importance: m.unread ? 0.6 : 0.5, detail: snippet, event: 'connector.gmail.followup', data: { url, from: name, thread: m.threadId || null } });
  }
  return items;
}

const MAPPERS = { canvas: canvasItems, gmail: gmailItems };

/** Upserts records from the extension as items. Returns {created, updated}. */
export async function ingestRecords(owner, source, records, { now = Date.now() } = {}) {
  const map = MAPPERS[source];
  if (!map) throw Error(`Unknown source ${source}.`);
  if (!Array.isArray(records)) throw Error('records must be a list.');
  let created = 0, updated = 0;
  for (const it of map(records.slice(0, 300), now)) {
    const { event, ...body } = it;
    const r = await owner.call('item.upsert', { ...body, source });
    if (r.created) {
      created++;
      await owner.call('event.publish', { type: event, data: { item_id: r.item.id, kind: it.kind, title: it.title, source, external_id: it.external_id,
        due_at: it.due_at ?? null, url: it.data?.url ?? null, importance: it.importance } }).catch(() => {});
    } else updated++;
  }
  return { created, updated };
}
