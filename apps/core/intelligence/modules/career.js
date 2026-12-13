// Internship discovery and career development: internship and job openings from the feeds,
// ranked against the owner's goals and skills, and each application's lifecycle in the world
// model (attrs.stage): discovered → prepared → submitted → followed_up → answered.
//
// An application is resolved by the employer's receipt, never by a prepared cover letter. Where
// the owner allows it (intelligence.career.allowSubmit), Operator prepares the application and
// submits it through the posting's form in the owner's signed-in browser, after the owner
// approves; otherwise it prepares everything and the receipt of the owner's own submission
// resolves it. Two weeks without an answer, Operator sends a follow-up where it knows the
// contact's address (each message passes the owner's policy) and waits for the reply.
import { clip, DAY, fingerprint, HOUR, relevance } from '../common.js';

const RECEIPT = /\b(application (received|submitted|confirmation)|thank(s| you) for (applying|your application|your interest)|we (have )?received your application|successfully (applied|submitted))\b/i;
const STOP = new Set(['apply', 'intern', 'internship', 'internships', 'summer', 'remote', 'with', 'from', 'role', 'position', 'program', 'graduate', 'junior', 'the', 'and', 'for']);
/** Words of a posting a receipt for it would mention (the company, the role). */
const nameWords = (name) => [...new Set(String(name || '').toLowerCase().split(/[^a-z0-9à-ÿ]+/).filter((w) => w.length >= 4 && !STOP.has(w)))];
const emailOf = (s) => /^[^\s<>,;@]+@[^\s<>,;@]+\.[a-z]{2,}$/i.test(String(s || '').trim()) ? String(s).trim().toLowerCase() : null;
const appKey = (itemId) => `opportunity:${itemId}`;

/** Moves an application along its lifecycle (attrs are merged by the world model). */
async function stage(ctx, key, name, next, attrs = {}) {
  await ctx.call('world.upsert', { type: 'application', key, name, source: 'agent:career', attrs: { stage: next, [`${next}_at`]: new Date(ctx.now).toISOString(), ...attrs } }).catch(() => {});
}

/**
 * Evidence an application went in: the employer's receipt (in imported items or the owner's
 * mail) since Operator started on it, naming the company or role. Pending until the deadline.
 */
export async function applicationReceipt(ctx, { problem, plan = {} }) {
  const since = (plan.started_at || ctx.now) - HOUR;
  const words = nameWords(problem.title.replace(/^Apply: /, ''));
  const about = (text) => RECEIPT.test(text) && (!words.length || words.some((w) => text.toLowerCase().includes(w)));
  const items = await ctx.items({ kinds: ['message', 'notice', 'document'], status: ['open', 'accepted', 'snoozed', 'done'] });
  const item = items.find((i) => (i.created_at || 0) >= since && about(`${i.title} ${i.detail || ''} ${i.data?.from || ''}`));
  if (item) return { ok: true, detail: `receipt: ${clip(item.title, 160)}` };
  if (ctx.actions?.usable('gmail.search')) {
    const days = Math.max(1, Math.ceil((ctx.now - since) / DAY));
    const q = `newer_than:${days}d ("application" OR "applying")${words.length ? ` (${words.slice(0, 4).map((w) => `"${w}"`).join(' OR ')})` : ''}`;
    const hits = (await ctx.actions.run('gmail.search', { q, max: 10 }, {}).catch(() => ({ result: [] }))).result || [];
    const m = hits.find((h) => (h.date || 0) >= since && about(`${h.subject || ''} ${h.snippet || ''} ${h.from || ''}`));
    if (m) return { ok: true, detail: `receipt from ${clip(m.from, 80)}: ${clip(m.subject, 120)}` };
  }
  if (problem.due_at && ctx.now > problem.due_at) return { ok: false, detail: 'the deadline passed without a receipt' };
  return { ok: false, detail: 'no receipt yet', pending: true };
}

export const CAREER = /\b(intern(ship)?s?|co-?op|graduate (program|scheme|role)|new grad|entry[- ]level|junior|fellowship|apprenticeship|job|position|role|hiring|careers?)\b/i;

export default {
  name: 'career', area: 'career', intervalMs: 60 * 60000, monitorMs: 30 * DAY,

  async detect(ctx) {
    const now = ctx.now;
    const cfg = ctx.moduleConfig('career');
    const profile = await ctx.profile();
    const keywords = new Set([...profile.keywords, ...(cfg.keywords || []).map((k) => String(k).toLowerCase())]);
    const objective = await ctx.objectiveFor('career');
    const out = [];
    const apps = await ctx.entities({ types: ['application'], limit: 300 });
    const byKey = new Map(apps.map((a) => [a.key, a]));
    for (const it of await ctx.items({ kinds: ['opportunity'], status: ['open'] })) {
      const text = `${it.title} ${it.detail || ''}`;
      if (!CAREER.test(text)) continue;
      if (it.due_at && it.due_at < now) continue;
      const rel = relevance(text, keywords);
      if (keywords.size && rel < (cfg.minRelevance ?? 0.34)) continue;
      // The lifecycle starts here; an application already past discovery keeps its stage.
      const app = byKey.get(appKey(it.id));
      if (!app) {
        await ctx.call('world.upsert', { type: 'application', key: appKey(it.id), name: clip(it.title, 200), source: 'agent:career', importance: Math.min(1, 0.4 + 0.5 * rel),
          attrs: { stage: 'discovered', url: it.data?.url || null, deadline: it.due_at ? new Date(it.due_at).toISOString() : null, discovered_at: new Date(now).toISOString() } }).catch(() => {});
      } else if (['submitted', 'followed_up', 'answered'].includes(app.attrs?.stage)) continue;
      out.push({ fingerprint: fingerprint('career', 'apply', it.id), kind: 'opportunity', title: `Apply: ${clip(it.title, 170)}`,
        detail: clip(it.detail || '', 600), importance: Math.min(1, 0.45 + 0.45 * rel + (objective ? 0.1 : 0)), due_at: it.due_at || now + 21 * DAY,
        item_id: it.id, objective_id: objective?.id, evidence: { item: it.id, url: it.data?.url || null, relevance: Math.round(rel * 100) / 100, source: it.source } });
    }
    // An answer from the employer after the application went in ends the waiting.
    const messages = await ctx.items({ kinds: ['message'], status: ['open', 'accepted', 'snoozed', 'done'] });
    for (const a of apps) {
      const sent = Date.parse(a.attrs?.applied_at || '') || null;
      if (!sent || a.attrs?.response) continue;
      const domain = emailOf(a.attrs?.contact)?.split('@')[1];
      const words = nameWords(a.name);
      const answer = messages.find((m) => (m.created_at || 0) > sent && !RECEIPT.test(`${m.title} ${m.detail || ''}`)
        && (domain ? String(m.data?.from || '').toLowerCase().includes(domain) : words.length >= 1 && words.every((w) => `${m.title} ${m.data?.from || ''}`.toLowerCase().includes(w))));
      if (answer) await stage(ctx, a.key, a.name, 'answered', { response: clip(answer.title, 200) });
    }
    // Applications sent two weeks ago without an answer need a follow-up.
    for (const a of await ctx.entities({ types: ['application'] })) {
      const sent = Date.parse(a.attrs?.applied_at || '') || null;
      if (!sent || a.attrs?.response || a.attrs?.followed_up_at || now - sent < (cfg.followUpDays ?? 14) * DAY) continue;
      out.push({ fingerprint: fingerprint('career', 'followup', a.id), kind: 'problem', title: `Follow up on your application: ${clip(a.name, 150)}`,
        detail: `Applied ${new Date(sent).toDateString()}, no answer recorded.`, importance: 0.6, due_at: now + 2 * DAY, entity_ids: [a.id],
        objective_id: objective?.id, evidence: { entity: a.id, applied_at: a.attrs.applied_at, contact: a.attrs.contact || null, url: a.attrs.url || null } });
    }
    return out;
  },

  checks: { confirmation: applicationReceipt },

  async plan(pb, ctx) {
    const profile = await ctx.profile();
    const cfg = ctx.moduleConfig('career');
    const ev = pb.evidence || {};
    if (pb.fingerprint.split(':')[1] === 'followup') {
      const to = emailOf(ev.contact);
      const followedUp = async (c, p) => { if (p.entity_ids?.[0]) { const e = await c.call('world.get', { id: p.entity_ids[0] }).catch(() => null); if (e) await stage(c, e.key, e.name, 'followed_up', { followed_up_at: new Date(c.now).toISOString() }); } };
      const send = to && ctx.actions?.usable('gmail.send') && cfg.allowSend !== false ? [{
        id: 'followup_send', title: `Send a polite follow-up to ${to}`, category: 'communication.send', gated: true, confidence: 0.7, risk: 0.15, value_minutes: 15,
        steps: [{ ref: 'send', kind: 'communication', goal: `Write a short, polite follow-up about the application "{{title}}" ({{detail}}) and send it to ${to} with app_action gmail.send {to, subject, body}. One message only. Never invent facts about the owner.`,
          input: { context: `About the owner:\n${profile.text}` } }],
        verify: [{ type: 'tasks' }, { type: 'action', action: 'gmail.send' }],
        // Sending is done work; an answer from the employer resolves it.
        resolves: [{ type: 'reply', within_days: cfg.answerWithinDays ?? 14 }], settle_hours: (cfg.answerWithinDays ?? 14) * 24,
        skill: { id: 'career.followup_send', name: 'Follow up on an application by email', prerequisites: ['the contact\'s address', 'Gmail connected'] },
        staged: followedUp, after: followedUp }] : [];
      return [...send, { id: 'followup_draft', title: 'Draft a polite follow-up to the employer', category: 'prepare', confidence: 0.75, risk: 0.05, value_minutes: 12,
        steps: [{ ref: 'draft', kind: 'communication', goal: 'Draft a short, polite follow-up about the application "{{title}}" ({{detail}}). Contact: {{evidence.contact}}. Save it as DRAFT.md. Do not send anything.',
          input: { context: `About the owner:\n${profile.text}` } }],
        verify: [{ type: 'tasks' }, { type: 'file', ref: 'draft', pattern: '^DRAFT\\.md$' }],
        skill: { id: 'career.followup', name: 'Follow up on an application', prerequisites: ['when and how the owner applied'] },
        after: followedUp }];
    }
    const name = pb.title.replace(/^Apply: /, '');
    const key = appKey(ev.item || pb.item_id);
    const untilDue = Math.max(1, ((pb.due_at || ctx.now + 21 * DAY) - ctx.now) / DAY);
    const submitted = async (c, p) => stage(c, appKey(p.evidence?.item || p.item_id), p.title.replace(/^Apply: /, ''), 'submitted', { applied_at: new Date(c.now).toISOString() });
    // Submitting happens in the owner's signed-in browser, only where they allow it; the owner approves each one.
    const submit = cfg.allowSubmit && ev.url ? [{
      id: 'submit', title: `Prepare and submit the application to ${clip(name, 80)}`, category: 'career.submit', confidence: 0.55, risk: 0.3, value_minutes: 90, sequential: true,
      steps: [{ ref: 'apply', kind: 'research', goal: 'Prepare an application for "{{title}}" ({{evidence.url}}). Read the posting, then write APPLICATION.md with the requirements, the documents needed and the answers to the form\'s questions, and COVER_LETTER.md tailored to the owner from the profile in the input. Never invent experience the profile does not show.',
        input: { context: `About the owner (from Operator's world model):\n${profile.text}${cfg.resume ? `\nThe owner's CV: ${cfg.resume}` : ''}` } },
        { ref: 'submit', kind: 'browser', goal: `In the owner's signed-in browser, open {{evidence.url}} and submit the application using APPLICATION.md and COVER_LETTER.md from the previous step${cfg.resume ? ` and the CV at ${cfg.resume}` : ''}. If the form asks something those do not answer, a password, or a payment, stop and say what is needed. Finish on the confirmation the site shows.` }],
      verify: [{ type: 'tasks' }],
      resolves: [{ type: 'confirmation' }], settle_hours: Math.min(72, untilDue * 24),
      skill: { id: 'career.submit', name: 'Submit an internship application', prerequisites: ['the posting', 'the owner\'s profile and CV', 'the owner\'s approval'] },
      after: submitted }] : [];
    return [...submit, { id: 'application_pack', title: 'Prepare the application: requirements, checklist and a tailored cover letter', category: 'prepare', confidence: 0.75, risk: 0.05, value_minutes: 45,
      steps: [{ ref: 'apply', kind: 'research', goal: 'Prepare an application for "{{title}}" ({{evidence.url}}). Read the posting, then write APPLICATION.md with the requirements, the documents needed, the deadline ({{due}}) and the steps to apply, and COVER_LETTER.md tailored to the owner from the profile in the input. Add a commitment for submitting it before the deadline. Do not submit anything.',
        input: { context: `About the owner (from Operator's world model):\n${profile.text}` } }],
      verify: [{ type: 'tasks' }, { type: 'file', ref: 'apply', pattern: '^APPLICATION\\.md$' }, { type: 'file', ref: 'apply', pattern: '^COVER_LETTER\\.md$' }, { type: 'commitments', min: 1 }],
      skill: { id: 'career.application_pack', name: 'Prepare an internship application', prerequisites: ['the posting', 'the owner\'s profile in the world model'],
        recovery: ['If the posting cannot be read, prepare the checklist from the title and say what to confirm.'] },
      // Prepared is a stage, not the end: the employer's receipt of the owner's submission resolves it.
      resolves: [{ type: 'confirmation' }], prepared_days: Math.ceil(untilDue) + 1,
      staged: async (c) => stage(c, key, name, 'prepared'),
      after: submitted }];
  },
};
