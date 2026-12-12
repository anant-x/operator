// Email and communication management: messages that ask the owner for something and have waited
// too long, weighted by how much the sender matters in the owner's life (the world model counts
// who they correspond with), and inbox backlogs. Replies are drafted; sending is a separate,
// authorized step.
import { clip, DAY, fingerprint, HOUR } from '../common.js';

const senderOf = (it) => it.data?.from || (/^Reply to ([^:]+):/.exec(it.title)?.[1] ?? '');

export default {
  name: 'communication', area: 'communication', intervalMs: 20 * 60000, monitorMs: 3 * DAY,

  async detect(ctx) {
    const now = ctx.now;
    const cfg = ctx.moduleConfig('communication');
    const waitMs = (cfg.replyWithinHours ?? 24) * HOUR;
    const objective = await ctx.objectiveFor('communication');
    const people = await ctx.entities({ types: ['person'], limit: 200 });
    const weight = new Map(people.map((p) => [p.key, p.importance]));
    const open = await ctx.items({ kinds: ['followup', 'message'], status: ['open'] });
    const out = [];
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
    if (pb.fingerprint.split(':')[1] === 'backlog') {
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
    // Sending for the owner exists only where the owner turned it on; the daemon's rules still decide each time.
    if (ctx.moduleConfig('communication').allowSend) {
      options.push({ id: 'send_reply', title: 'Draft the reply and send it from the owner\'s mailbox', category: 'communication.send', confidence: 0.7, risk: 0.4, value_minutes: 10,
        steps: [{ ref: 'send', kind: 'browser', goal: 'Open {{evidence.url}}, reply to the message "{{title}}" from {{evidence.from}} answering what is asked, briefly, and send it. Stop and ask if anything is unclear.' }],
        verify: [{ type: 'tasks' }],
        skill: { id: 'communication.send_reply', name: 'Reply to a message', prerequisites: ['a signed-in mailbox'] },
        after: async (c, p) => { if (p.item_id) await c.call('item.update', { id: p.item_id, status: 'done' }).catch(() => {}); } });
    }
    return options;
  },
};

export const _test = { senderOf };
