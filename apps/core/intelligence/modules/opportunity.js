// Proactive opportunity discovery: scholarships, grants, competitions, events and anything else
// in the feeds and inbox that fits the owner's goals and interests (internships and jobs are the
// career module's). Relevance comes from the world model and objectives, not from keywords alone.
import { clip, DAY, fingerprint, relevance } from '../common.js';
import { CAREER } from './career.js';

const KINDS = /\b(scholarship|grant|bursary|award|prize|competition|hackathon|contest|fellowship|conference|workshop|bootcamp|summer school|call for (papers|proposals|applications)|research program|meetup|free (course|ticket)|discount|student offer)\b/i;

export default {
  name: 'opportunity', area: 'opportunity', intervalMs: 60 * 60000, monitorMs: 30 * DAY,

  async detect(ctx) {
    const now = ctx.now;
    const cfg = ctx.moduleConfig('opportunity');
    const profile = await ctx.profile();
    const objective = await ctx.objectiveFor('opportunity');
    const out = [];
    for (const it of await ctx.items({ kinds: ['opportunity', 'notice', 'document', 'message'], status: ['open'] })) {
      const text = `${it.title} ${it.detail || ''}`;
      if (it.kind !== 'opportunity' && !KINDS.test(text)) continue;
      if (it.kind === 'opportunity' && CAREER.test(text) && !/\bfellowship\b/i.test(text)) continue;
      if (it.due_at && it.due_at < now) continue;
      const rel = relevance(text, profile.keywords);
      if (rel < (cfg.minRelevance ?? 0.34)) continue;
      out.push({ fingerprint: fingerprint('opportunity', it.id), kind: 'opportunity', title: `Opportunity: ${clip(it.title, 170)}`, detail: clip(it.detail || '', 600),
        importance: Math.min(1, 0.35 + 0.5 * rel), due_at: it.due_at || now + 30 * DAY, item_id: it.id, objective_id: objective?.id,
        evidence: { item: it.id, url: it.data?.url || null, relevance: Math.round(rel * 100) / 100, matched: [...profile.keywords].filter((k) => text.toLowerCase().includes(k)).slice(0, 8) } });
    }
    return out;
  },

  async plan(pb, ctx) {
    const profile = await ctx.profile();
    return [{ id: 'evaluate', title: 'Evaluate it against the owner\'s goals and prepare the next step', category: 'prepare', confidence: 0.75, risk: 0.05, value_minutes: 25,
      steps: [{ ref: 'eval', kind: 'research', goal: 'Evaluate the opportunity "{{title}}" ({{evidence.url}}) for the owner: eligibility, effort, deadline ({{due}}), cost and what it would bring given their goals in the input. Write OPPORTUNITY.md ending with pursue or skip and why; if pursue, list the steps and add a commitment for the first one.',
        input: { context: profile.text } }],
      verify: [{ type: 'tasks' }, { type: 'file', ref: 'eval', pattern: '^OPPORTUNITY\\.md$' }],
      skill: { id: 'opportunity.evaluate', name: 'Evaluate an opportunity' } }];
  },
};
