// Email and communication management: messages that ask the owner for something and have waited
// too long, weighted by how much the sender matters in the owner's life (the world model counts
// who they correspond with), and inbox backlogs.
//
// Where Gmail is connected, a routine reply is written and sent in the conversation: the owner's
// policy decides about each message with its text in front of them, Gmail's Sent folder confirms
// it, and the problem is resolved once it was delivered without bouncing. Operator then waits for
// the answer: a reply nobody answered becomes its own problem, followed up once in the same
// thread. Messages that need the owner's decision are drafted, not sent.
import { clip, DAY, fingerprint, HOUR } from '../common.js';

const senderOf = (it) => it.data?.from || (/^Reply to ([^:]+):/.exec(it.title)?.[1] ?? '');
const awaiting = (it) => it.data?.awaiting;

export default {
  name: 'communication', area: 'communication', intervalMs: 20 * 60000, monitorMs: 3 * DAY,

  async detect(ctx) {
    const now = ctx.now;
    const cfg = ctx.moduleConfig('communication');
    const waitMs = (cfg.replyWithinHours ?? 24) * HOUR;
    const objective = await ctx.objectiveFor('communication');
    const people = await ctx.entities({ types: ['person'], limit: 200 });
    const weight = new Map(people.map((p) => [p.key, p.importance]));
    const all = await ctx.items({ kinds: ['followup', 'message'], status: ['open'] });
    const open = all.filter((i) => !awaiting(i));
    const out = [];
    // Replies Operator sent that are waiting for an answer: looked at every pass, so the wait ends
    // when the answer arrives; past the time one was expected, no answer is a problem.
    for (const it of all.filter(awaiting).slice(0, cfg.awaitingChecks ?? 20)) {
      const w = awaiting(it);
      let answer = null;
      if (ctx.actions?.usable('gmail.thread')) {
        const t = (await ctx.actions.run('gmail.thread', { thread_id: w.thread }, {}).catch(() => null))?.result;
        answer = t?.messages.find((m) => !m.mine && (m.date || 0) > (w.sent_at || 0)) || null;
      }
      // Answered: the wait is over (this item is Operator's own bookkeeping, not the owner's inbox).
      if (answer) { await ctx.call('item.update', { id: it.id, status: 'done' }).catch(() => {}); continue; }
      if (!it.due_at || it.due_at >= now) continue;
      out.push({ fingerprint: fingerprint('communication', 'no_answer', it.id), kind: 'problem', title: `No answer from ${clip(w.from || 'them', 60)}: ${clip(w.subject || it.title, 120)}`,
        detail: `Operator replied ${Math.round((now - (w.sent_at || it.created_at)) / DAY)} days ago.`, importance: 0.5, urgency: 0.4, item_id: it.id, objective_id: objective?.id,
        evidence: { item: it.id, thread: w.thread, from: w.from || null, subject: w.subject || null, sent_at: w.sent_at || null } });
    }
    for (const it of open) {
      const from = senderOf(it);
      const key = from.toLowerCase().replace(/[^a-z0-9@.+_-]+/g, ' ').trim();
      const sender = weight.get(key) ?? 0.5;
      const age = now - it.created_at;
      const dueSoon = it.due_at && it.due_at - now < DAY;
      if (age < waitMs && !dueSoon) continue;
      out.push({ fingerprint: fingerprint('communication', 'reply', it.id), kind: dueSoon ? 'risk' : 'problem', title: it.title.startsWith('Reply to') ? clip(it.title, 200) : `Reply to ${clip(from || 'a message', 60)}: ${clip(it.title, 140)}`,
        detail: clip(it.detail || '', 800), importance: Math.min(1, 0.35 + 0.4 * sender + (it.importance ?? 0.5) * 0.25), due_at: it.due_at || it.created_at + waitMs * 2,
        item_id: it.id, objective_id: objective?.id, evidence: { item: it.id, from, waited_hours: Math.round(age / HOUR), url: it.data?.url || null, thread: it.data?.thread || null } });
    }
    if (open.length >= (cfg.backlog ?? 12)) {
      const week = new Date(now).toISOString().slice(0, 10);
      out.push({ fingerprint: fingerprint('communication', 'backlog', week), kind: 'problem', title: `${open.length} messages are waiting for an answer`,
        importance: 0.55, urgency: 0.4, objective_id: objective?.id, evidence: { count: open.length, items: open.slice(0, 40).map((i) => ({ id: i.id, title: i.title, from: senderOf(i), detail: clip(i.detail, 200) })) } });
    }
    return out;
  },

  async plan(pb, ctx) {
    const profile = await ctx.profile();
    const cfg = ctx.moduleConfig('communication');
    const ev = pb.evidence || {};
    const gmail = ev.thread && cfg.allowSend !== false && ['gmail.thread', 'gmail.send_reply'].every((n) => ctx.actions?.usable(n));
    const what = pb.fingerprint.split(':')[1];
    if (what === 'no_answer') {
      return gmail ? [{ id: 'nudge', title: 'Send one short follow-up in the conversation', category: 'communication.send', gated: true, confidence: 0.7, risk: 0.3, value_minutes: 5,
        steps: [{ ref: 'nudge', kind: 'communication', goal: 'Operator replied to {{evidence.from}} in the email conversation {{evidence.thread}} ("{{evidence.subject}}") and nobody has answered. Read it with app_action gmail.thread, then send one short, friendly follow-up in the same conversation with app_action gmail.send_reply {thread_id: "{{evidence.thread}}", body}. If the conversation shows no answer is needed any more, send nothing and say so.',
          input: { context: `About the owner:\n${profile.text}` } }],
        verify: [{ type: 'tasks' }, { type: 'action', action: 'gmail.send_reply' }],
        // Followed up is done work; it is solved when they answer.
        resolves: [{ type: 'reply', within_days: cfg.answerWithinDays ?? 7 }], settle_hours: 24 * (cfg.answerWithinDays ?? 7),
        after: async (c, p) => { if (p.item_id) await c.call('item.update', { id: p.item_id, status: 'done' }).catch(() => {}); },
        skill: { id: 'communication.nudge', name: 'Follow up on an unanswered reply' } }] : [];
    }
    if (what === 'backlog') {
      return [{ id: 'triage', title: 'Triage the backlog: reply, delegate or let go, one line each', category: 'prepare', confidence: 0.8, risk: 0.05, value_minutes: 25,
        steps: [{ ref: 'triage', kind: 'research', goal: 'Triage these waiting messages for the owner. For each, decide reply / delegate / no reply needed with a one-line reason and, for replies, the key point to make. Write TRIAGE.md, most important first.', input: { context: JSON.stringify(pb.evidence?.items || []).slice(0, 12000) } }],
        verify: [{ type: 'tasks' }, { type: 'file', ref: 'triage', pattern: '^TRIAGE\\.md$' }],
        skill: { id: 'communication.triage', name: 'Triage an inbox backlog' } }];
    }
    const options = [{ id: 'draft_reply', title: 'Draft a reply for the owner to review', category: 'prepare', confidence: 0.8, risk: 0.05, value_minutes: 8,
      steps: [{ ref: 'draft', kind: 'communication', goal: 'Draft a reply to the message "{{title}}" from {{evidence.from}}. The message says: {{detail}}. Answer what is asked, in the owner\'s voice, briefly. Save it as DRAFT.md. Do not send anything.',
        input: { context: `About the owner:\n${profile.text}` } }],
      verify: [{ type: 'tasks' }, { type: 'file', ref: 'draft', pattern: '^DRAFT\\.md$' }],
      skill: { id: 'communication.draft_reply', name: 'Draft a reply', prerequisites: ['the message text'], recovery: ['If the message is unclear, draft a reply that asks the one question needed.'] } }];
    if (gmail) {
      // Sent in the conversation through Gmail; the owner's policy sees each message's text before it goes.
      options.unshift({ id: 'reply', title: 'Write the reply and send it in the conversation', category: 'communication.send', gated: true, confidence: 0.75, risk: 0.35, value_minutes: 10,
        steps: [{ ref: 'reply', kind: 'communication', goal: 'Answer the email conversation {{evidence.thread}} ("{{title}}") from {{evidence.from}} for the owner. Read it with app_action gmail.thread, write a brief reply in the owner\'s voice that answers what is asked, and send it with app_action gmail.send_reply {thread_id: "{{evidence.thread}}", body}. If it needs a decision or information only the owner has, send nothing: say exactly what is needed instead.',
          input: { context: `About the owner:\n${profile.text}` } }],
        verify: [{ type: 'tasks' }, { type: 'action', action: 'gmail.send_reply' }, { type: 'delivered' }],
        resolves: [{ type: 'delivered' }], settle_hours: 2,
        after: async (c, p) => {
          if (p.item_id) await c.call('item.update', { id: p.item_id, status: 'done' }).catch(() => {});
          // Wait for the answer: Operator's own bookkeeping item, looked at again after a few days.
          await c.call('item.upsert', { kind: 'followup', source: 'operator', external_id: `awaiting:${p.evidence.thread}`, title: `Waiting for ${clip(p.evidence.from || 'an answer', 60)}: ${clip(p.title, 140)}`,
            due_at: c.now + (cfg.answerWithinDays ?? 5) * DAY, importance: 0.3, data: { awaiting: { thread: p.evidence.thread, from: p.evidence.from || null, subject: p.title, sent_at: c.now } } }).catch(() => {});
        },
        skill: { id: 'communication.reply', name: 'Reply in a conversation', prerequisites: ['Gmail connected'] } });
    } else if (cfg.allowSend) {
      // Without Gmail, a browser agent sends it; nothing confirms delivery, so it counts only once the message is dealt with at its source.
      options.push({ id: 'send_reply', title: 'Draft the reply and send it from the owner\'s mailbox', category: 'communication.send', confidence: 0.6, risk: 0.4, value_minutes: 10,
        steps: [{ ref: 'send', kind: 'browser', goal: 'Open {{evidence.url}}, reply to the message "{{title}}" from {{evidence.from}} answering what is asked, briefly, and send it. Stop and ask if anything is unclear.' }],
        verify: [{ type: 'tasks' }], resolves: [{ type: 'item_done' }],
        skill: { id: 'communication.send_reply', name: 'Reply to a message', prerequisites: ['a signed-in mailbox'] } });
    }
    return options;
  },
};

export const _test = { senderOf };
