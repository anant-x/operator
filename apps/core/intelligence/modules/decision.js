// Decision-making and scenario analysis. A decision (asked for in the panel, or an item that
// says "Decide …") gets a weighted analysis: each option scored on each criterion by more than
// one model independently, the scores combined with the owner's weights, and a sensitivity check
// that says whether the answer survives different weights. The arithmetic is done here, not by
// a model.
import { clip, DAY, fingerprint, hash } from '../common.js';

const DECIDE = /^(decide|decision|choose|pick)\b[:\s]/i;

/** Weighted totals, the winner, and whether a ±50% change to any one weight changes the winner. */
export function analyze(options, criteria, scores) {
  const wsum = criteria.reduce((n, c) => n + c.weight, 0) || 1;
  const total = (weights) => options.map((o) => ({ option: o, total: criteria.reduce((n, c, j) => n + (weights[j] / wsum) * (scores[o]?.[c.name] ?? 0), 0) }));
  const base = total(criteria.map((c) => c.weight)).sort((a, b) => b.total - a.total);
  const flips = [];
  criteria.forEach((c, j) => {
    for (const f of [0.5, 1.5]) {
      const w = criteria.map((x, k) => (k === j ? x.weight * f : x.weight));
      const top = total(w).sort((a, b) => b.total - a.total)[0];
      if (top.option !== base[0].option) flips.push({ criterion: c.name, factor: f, winner: top.option });
    }
  });
  return { ranking: base.map((r) => ({ ...r, total: Math.round(r.total * 100) / 100 })), robust: flips.length === 0, flips, margin: base.length > 1 ? Math.round((base[0].total - base[1].total) * 100) / 100 : null };
}

const parseScores = (text, options, criteria) => {
  const m = /\{[\s\S]*\}/.exec(String(text || ''));
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    const out = {};
    for (const o of options) {
      out[o] = {};
      for (const c of criteria) {
        const v = Number(j.scores?.[o]?.[c.name]);
        if (!Number.isFinite(v) || v < 1 || v > 5) return null;
        out[o][c.name] = v;
      }
    }
    return { scores: out, risks: Array.isArray(j.risks) ? j.risks.map(String).slice(0, 8) : [] };
  } catch { return null; }
};

export default {
  name: 'decision', area: 'decision', intervalMs: 30 * 60000, monitorMs: 30 * DAY,

  async detect(ctx) {
    const out = [];
    for (const it of await ctx.items({ kinds: ['commitment', 'notice', 'followup', 'message'], status: ['open'] })) {
      if (!DECIDE.test(it.title)) continue;
      out.push({ fingerprint: fingerprint('decision', 'item', it.id), kind: 'problem', title: clip(it.title, 200), detail: clip(it.detail || '', 1000),
        importance: Math.max(0.6, it.importance ?? 0.5), due_at: it.due_at || ctx.now + 3 * DAY, item_id: it.id, evidence: { question: it.title, context: it.detail || '' } });
    }
    // Decisions made with Operator's analysis come up again for a look back once their outcome can be known.
    for (const d of await ctx.entities({ types: ['decision'], limit: 100 }).catch(() => [])) {
      const due = Date.parse(d.attrs?.review_at || '');
      if (!due || due > ctx.now || d.attrs?.reviewed_at) continue;
      out.push({ fingerprint: fingerprint('decision', 'review', d.id), kind: 'opportunity', title: clip(`Look back: ${d.attrs.question || d.name}`, 200),
        detail: clip(`Decided ${new Date(Date.parse(d.attrs.decided_at) || d.created_at || ctx.now).toDateString()}; Operator recommended ${d.attrs.recommended || 'no single option'}.`, 400),
        importance: 0.5, urgency: 0.3, entity_ids: [d.id], evidence: { entity: d.id, question: d.attrs.question || d.name, recommended: d.attrs.recommended || null, decided_at: d.attrs.decided_at || null, key: d.key } });
    }
    return out;
  },

  /** A decision asked for directly (the panel's "Analyze a decision"). */
  request({ question, options = [], criteria = [], context = '', due_at }) {
    return { fingerprint: fingerprint('decision', 'request', hash([question, options])), module: 'decision', kind: 'problem', title: `Decide: ${clip(question, 180)}`,
      detail: clip(context, 1500), importance: 0.7, urgency: 0.9 /* the owner asked for it now */, due_at: due_at || undefined, evidence: { question, options: options.map(String).slice(0, 8), criteria, context, requested: true } };
  },

  async plan(pb, ctx) {
    if (pb.fingerprint.split(':')[1] === 'review') {
      return [{ id: 'decision_review', title: 'Compare what was recommended with what happened since', category: 'prepare', confidence: 0.8, risk: 0, value_minutes: 15,
        steps: [], local: { action: 'decision_review' }, verify: [{ type: 'local' }, { type: 'report' }],
        // The owner knows how it turned out: their word closes the review.
        resolves: [{ type: 'owner_confirmed' }],
        after: async (c, p) => { if (p.evidence?.key) await c.call('world.upsert', { type: 'decision', key: p.evidence.key, name: clip(p.evidence.question || p.title, 200), source: 'agent:decision', attrs: { reviewed_at: new Date(c.now).toISOString() } }).catch(() => {}); } }];
    }
    if (!ctx.router || !Object.keys(ctx.router.providers || {}).length) return [];
    return [{ id: 'scenario_analysis', title: 'Weighted scenario analysis with independent model scores', category: 'prepare', confidence: 0.8, risk: 0, value_minutes: 40,
      steps: [], local: { action: 'scenario_analysis' }, verify: [{ type: 'local' }, { type: 'report' }],
      // An analysis prepares a decision; the decision is the owner's, so their word resolves it.
      resolves: [{ type: 'owner_confirmed' }],
      skill: { id: 'decision.scenario_analysis', name: 'Analyze a decision', prerequisites: ['at least two options', 'a model provider'] },
      // Settled: kept with what was recommended, to be looked back at once its outcome can be known.
      after: async (c, p) => {
        const r = p.plan?.local_result?.result;
        await c.call('world.upsert', { type: 'decision', key: `decision:${hash(p.fingerprint)}`, name: clip(p.evidence?.question || p.title, 200), source: 'agent:decision',
          attrs: { question: clip(p.evidence?.question || p.title, 300), recommended: r?.ranking?.[0]?.option || null, robust: r?.robust ?? null,
            alternatives: (r?.ranking || []).slice(1, 4).map((x) => x.option), decided_at: new Date(c.now).toISOString(),
            review_at: new Date(c.now + (c.moduleConfig('decision').reviewDays ?? 30) * DAY).toISOString() } }).catch(() => {});
      } }];
  },

  local: {
    /** What happened since a decision: records that mention it or its options, against what was recommended. */
    async decision_review(ctx, pb) {
      const ev = pb.evidence || {};
      const since = Date.parse(ev.decided_at || '') || 0;
      const words = [...new Set(`${ev.question || ''} ${ev.recommended || ''}`.toLowerCase().split(/[^a-z0-9à-ÿ]+/).filter((w) => w.length >= 5))].slice(0, 8);
      const about = (t) => words.filter((w) => t.toLowerCase().includes(w)).length >= Math.min(2, words.length);
      const items = (await ctx.items({ status: ['open', 'accepted', 'snoozed', 'done'] })).filter((i) => (i.created_at || 0) >= since && about(`${i.title} ${i.detail || ''}`)).slice(0, 15);
      const lines = [`# Looking back: ${ev.question || pb.title}`, '', `Decided ${since ? new Date(since).toDateString() : 'earlier'}. Operator recommended **${ev.recommended || 'no single option'}**.`, '',
        '## What has happened since', ...(items.length ? items.map((i) => `- ${new Date(i.created_at || ctx.now).toDateString()}: ${clip(i.title, 160)}${i.status === 'done' ? ' (done)' : ''}`) : ['- Nothing in your records mentions it since.']), '',
        '## For you', `- Did you go with ${ev.recommended || 'the recommendation'}? If not, what decided it?`, '- How has it turned out against what mattered to you then?',
        '- Confirm when you have looked back; Operator keeps this with the decision.'];
      const path = await ctx.report(pb, lines.join('\n'));
      return { ok: true, detail: `${items.length} records since the decision`, path };
    },
    async scenario_analysis(ctx, pb) {
      const ev = pb.evidence || {};
      const profile = await ctx.profile();
      let options = ev.options || [];
      let criteria = (ev.criteria || []).map((c) => (typeof c === 'string' ? { name: c, weight: 1 } : { name: String(c.name), weight: Number(c.weight) || 1 }));
      // Without options or criteria (a decision found in the inbox), a model proposes them first.
      if (options.length < 2 || !criteria.length) {
        const r = await ctx.router.chat({ route: 'reasoning', maxTokens: 800, sensitivity: 'personal', persist: false,
          system: 'Propose the realistic options and the criteria that matter for a personal decision. Reply with JSON only: {"options": [string], "criteria": [{"name": string, "weight": 1-5}]}.',
          messages: [{ role: 'user', content: `Decision: ${ev.question || pb.title}\nContext: ${ev.context || pb.detail || ''}\nOwner's goals:\n${profile.text}` }] });
        const j = JSON.parse(/\{[\s\S]*\}/.exec(r.text || '')?.[0] || '{}');
        if (options.length < 2) options = (j.options || []).map(String).slice(0, 6);
        if (!criteria.length) criteria = (j.criteria || []).map((c) => ({ name: String(c.name), weight: Math.max(1, Math.min(5, Number(c.weight) || 1)) })).slice(0, 7);
      }
      if (options.length < 2 || !criteria.length) throw Error('could not establish at least two options and one criterion');
      const ask = `Decision: ${ev.question || pb.title}\nContext: ${ev.context || ''}\nOptions: ${JSON.stringify(options)}\nCriteria: ${JSON.stringify(criteria.map((c) => c.name))}\nOwner's goals:\n${profile.text}\n\n` +
        'Score every option on every criterion from 1 (bad) to 5 (excellent), and list the main risks. Reply with JSON only: {"scores": {"<option>": {"<criterion>": number}}, "risks": [string]}.';
      // Independent scorers: the main model and, where configured, other providers.
      const views = [];
      const main = await ctx.router.chat({ route: 'reasoning', maxTokens: 1500, sensitivity: 'personal', persist: false, system: 'You are a careful decision analyst.', messages: [{ role: 'user', content: ask }] });
      const first = parseScores(main.text, options, criteria);
      if (first) views.push({ by: `${main.provider}/${main.model}`, ...first });
      const consulted = await ctx.router.consult({ question: ask, count: 2, sensitivity: 'personal', exclude: [main.provider] }).catch(() => null);
      for (const r of consulted?.responses || []) {
        const v = !r.error && parseScores(r.answer, options, criteria);
        if (v) views.push({ by: `${r.provider}/${r.model}`, ...v });
      }
      if (!views.length) throw Error('no model returned usable scores');
      const scores = {};
      for (const o of options) { scores[o] = {}; for (const c of criteria) scores[o][c.name] = views.reduce((n, v) => n + v.scores[o][c.name], 0) / views.length; }
      const spread = Math.max(0, ...options.flatMap((o) => criteria.map((c) => Math.max(...views.map((v) => v.scores[o][c.name])) - Math.min(...views.map((v) => v.scores[o][c.name])))));
      const result = analyze(options, criteria, scores);
      const lines = [`# ${pb.title}`, '', ev.context ? `${ev.context}\n` : '', `Recommendation: **${result.ranking[0].option}**${result.robust ? ' (holds under every ±50% change to a single weight)' : ' — sensitive to the weights, see below'}.`, '',
        `| Option | ${criteria.map((c) => `${c.name} (w${c.weight})`).join(' | ')} | Weighted |`, `|---|${criteria.map(() => '---').join('|')}|---|`,
        ...result.ranking.map((r) => `| ${r.option} | ${criteria.map((c) => scores[r.option][c.name].toFixed(1)).join(' | ')} | ${r.total.toFixed(2)} |`), '',
        `Scored independently by ${views.map((v) => v.by).join(', ')}; the largest disagreement on one score was ${spread.toFixed(1)} points.`, '',
        ...(result.flips.length ? ['## What would change the answer', ...result.flips.map((f) => `- ${f.criterion} weighted ×${f.factor}: ${f.winner} wins`), ''] : []),
        '## Risks', ...[...new Set(views.flatMap((v) => v.risks))].slice(0, 10).map((r) => `- ${r}`)];
      const path = await ctx.report(pb, lines.join('\n'));
      return { ok: true, detail: `${result.ranking[0].option} recommended (${views.length} independent scorers)`, path, result, scorers: views.map((v) => v.by) };
    },
  },
};

export const _test = { parseScores, DECIDE, DAY };
