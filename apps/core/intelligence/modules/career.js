// Internship discovery and career development: internship and job openings from the feeds,
// ranked against the owner's goals and skills; applications in the world model and the
// follow-ups they need.
import { clip, DAY, fingerprint, relevance } from '../common.js';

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
    for (const it of await ctx.items({ kinds: ['opportunity'], status: ['open'] })) {
      const text = `${it.title} ${it.detail || ''}`;
      if (!CAREER.test(text)) continue;
      if (it.due_at && it.due_at < now) continue;
      const rel = relevance(text, keywords);
      if (keywords.size && rel < (cfg.minRelevance ?? 0.34)) continue;
      out.push({ fingerprint: fingerprint('career', 'apply', it.id), kind: 'opportunity', title: `Apply: ${clip(it.title, 170)}`,
        detail: clip(it.detail || '', 600), importance: Math.min(1, 0.45 + 0.45 * rel + (objective ? 0.1 : 0)), due_at: it.due_at || now + 21 * DAY,
        item_id: it.id, objective_id: objective?.id, evidence: { item: it.id, url: it.data?.url || null, relevance: Math.round(rel * 100) / 100, source: it.source } });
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

  async plan(pb, ctx) {
    const profile = await ctx.profile();
    if (pb.fingerprint.split(':')[1] === 'followup') {
      return [{ id: 'followup_draft', title: 'Draft a polite follow-up to the employer', category: 'prepare', confidence: 0.75, risk: 0.05, value_minutes: 12,
        steps: [{ ref: 'draft', kind: 'communication', goal: 'Draft a short, polite follow-up about the application "{{title}}" ({{detail}}). Contact: {{evidence.contact}}. Save it as DRAFT.md. Do not send anything.',
          input: { context: `About the owner:\n${profile.text}` } }],
        verify: [{ type: 'tasks' }, { type: 'file', ref: 'draft', pattern: '^DRAFT\\.md$' }],
        skill: { id: 'career.followup', name: 'Follow up on an application', prerequisites: ['when and how the owner applied'] },
        after: async (c, p) => { if (p.entity_ids?.[0]) await c.call('world.upsert', { type: 'application', key: (await c.call('world.get', { id: p.entity_ids[0] })).key, name: p.title.replace(/^Follow up on your application: /, ''), source: 'agent:career', attrs: { followed_up_at: new Date(c.now).toISOString() } }).catch(() => {}); } }];
    }
    return [{ id: 'application_pack', title: 'Prepare the application: requirements, checklist and a tailored cover letter', category: 'prepare', confidence: 0.75, risk: 0.05, value_minutes: 45,
      steps: [{ ref: 'apply', kind: 'research', goal: 'Prepare an application for "{{title}}" ({{evidence.url}}). Read the posting, then write APPLICATION.md with the requirements, the documents needed, the deadline ({{due}}) and the steps to apply, and COVER_LETTER.md tailored to the owner from the profile in the input. Add a commitment for submitting it before the deadline. Do not submit anything.',
        input: { context: `About the owner (from Operator's world model):\n${profile.text}` } }],
      verify: [{ type: 'tasks' }, { type: 'file', ref: 'apply', pattern: '^APPLICATION\\.md$' }, { type: 'file', ref: 'apply', pattern: '^COVER_LETTER\\.md$' }, { type: 'commitments', min: 1 }],
      skill: { id: 'career.application_pack', name: 'Prepare an internship application', prerequisites: ['the posting', 'the owner\'s profile in the world model'],
        recovery: ['If the posting cannot be read, prepare the checklist from the title and say what to confirm.'] },
      after: async (c, p) => {
        await c.call('world.upsert', { type: 'application', name: p.title.replace(/^Apply: /, ''), source: 'agent:career', importance: p.importance,
          attrs: { status: 'prepared', url: p.evidence?.url || null, deadline: p.due_at ? new Date(p.due_at).toISOString() : null } }).catch(() => {});
      } }];
  },
};
