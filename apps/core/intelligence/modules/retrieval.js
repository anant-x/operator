// Personal information retrieval: answers questions from everything Operator knows — the world
// model, memories, the inbox and documents, past problems — with the sources it used. It also
// watches the questions agents ask the owner and, when the answer is already known, puts it in
// front of the owner so a one-click reply unblocks the agent.
import { clip, DAY, fingerprint, relevance } from '../common.js';

const words = (s) => new Set(String(s).toLowerCase().split(/[^a-z0-9@.+#-]+/).filter((w) => w.length >= 3));

/** Ranked passages for a question, each with where it came from. */
export async function gather(ctx, question, { limit = 12 } = {}) {
  const [memories, entities, items, problems] = await Promise.all([
    ctx.call('memory.search', { query: question, limit: 10 }).catch(() => []),
    ctx.call('world.search', { query: question, limit: 8, with_relations: true }).catch(() => []),
    ctx.call('item.list', { status: ['open', 'done', 'accepted', 'snoozed'], limit: 500 }).catch(() => []),
    ctx.call('problem.list', { status: ['resolved', 'failed', 'detected', 'triaged', 'planned', 'executing'], limit: 300 }).catch(() => []),
  ]);
  const q = words(question);
  const overlap = (text) => { const w = words(text); let n = 0; for (const x of q) if (w.has(x)) n++; return q.size ? n / q.size : 0; };
  const passages = [];
  for (const m of memories) passages.push({ source: 'memory', id: m.id, text: m.content, score: 0.5 + (m.score ? Math.min(0.5, m.score * 20) : 0) + overlap(m.content) * 0.3 });
  for (const e of entities) {
    const rel = (e.relations || []).slice(0, 6).map((r) => `${r.subject.name} ${r.predicate.replace(/_/g, ' ')} ${r.object.name}`).join('; ');
    const attrs = Object.entries(e.attrs || {}).filter(([k]) => !k.startsWith('_')).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(', ');
    const text = `${e.type} ${e.name}${e.summary ? ': ' + e.summary : ''}${attrs ? ` (${attrs})` : ''}${rel ? `. ${rel}` : ''}`;
    passages.push({ source: 'world', id: e.id, text, score: 0.45 + overlap(text) * 0.5 });
  }
  for (const i of items) {
    const text = `${i.kind}: ${i.title}${i.detail ? ' — ' + clip(i.detail, 300) : ''}${i.due_at ? ` (due ${new Date(i.due_at).toISOString()})` : ''}`;
    const s = overlap(text);
    if (s >= 0.3) passages.push({ source: 'item', id: i.id, text, score: 0.3 + s * 0.6 });
  }
  for (const p of problems) {
    const text = `${p.module} ${p.status}: ${p.title}${p.verification?.results ? ' — ' + p.verification.results.map((r) => r.detail).join('; ') : ''}`;
    const s = overlap(text);
    if (s >= 0.4) passages.push({ source: 'problem', id: p.id, text, score: 0.25 + s * 0.5 });
  }
  return passages.sort((a, b) => b.score - a.score).slice(0, limit);
}

/** Answers a question. With a model, a short answer citing passages; without, the best passages. */
export async function answer(ctx, question) {
  const passages = await gather(ctx, question);
  if (!passages.length) return { answer: 'Operator does not know this yet.', sources: [], by: 'rules', confidence: 0 };
  if (ctx.router && Object.keys(ctx.router.providers || {}).length) {
    try {
      const r = await ctx.router.chat({ route: 'fast', maxTokens: 600, sensitivity: 'personal', persist: false,
        system: 'Answer the owner\'s question using only the numbered notes from their own records. Cite notes like [2]. If the notes do not contain the answer, say so plainly. Be brief.',
        messages: [{ role: 'user', content: `Question: ${question}\n\nNotes:\n${passages.map((p, i) => `[${i + 1}] (${p.source}) ${clip(p.text, 500)}`).join('\n')}` }] });
      const text = String(r.text || '').trim();
      const cited = [...new Set([...text.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]) - 1))].filter((i) => passages[i]);
      return { answer: text, sources: (cited.length ? cited.map((i) => passages[i]) : passages.slice(0, 3)), by: `${r.provider}/${r.model}`, confidence: cited.length ? 0.8 : 0.4 };
    } catch (e) { ctx.log('Retrieval answer fell back to passages: ' + e.message); }
  }
  return { answer: passages[0].text, sources: passages.slice(0, 5), by: 'rules', confidence: Math.min(0.9, passages[0].score) };
}

export default {
  name: 'retrieval', area: 'retrieval', intervalMs: 10 * 60000, monitorMs: 1 * DAY,

  async detect(ctx) {
    const out = [];
    const questions = (await ctx.call('approval.list', { status: 'pending', limit: 50 }).catch(() => [])).filter((a) => a.category === 'question');
    for (const q of questions) {
      const found = await gather(ctx, q.summary, { limit: 5 });
      const best = found.filter((p) => p.source !== 'problem')[0];
      if (!best || best.score < 0.6 || relevance(best.text, words(q.summary)) < 0.34) continue;
      out.push({ fingerprint: fingerprint('retrieval', 'question', q.id), kind: 'opportunity', title: `An agent asked: ${clip(q.summary, 150)}`,
        detail: `Operator may already know: ${clip(best.text, 300)}`, importance: 0.6, urgency: 0.7, due_at: q.expires_at || ctx.now + DAY,
        evidence: { approval_id: q.id, task_id: q.task_id, question: q.summary, suggested: best.text, sources: found.slice(0, 3) } });
    }
    return out;
  },

  async plan(pb) {
    // The owner answers agents (only the owner may); Operator shows the answer it found and waits.
    return [{ id: 'suggest_answer', title: 'Show the owner the answer Operator found, ready to send', category: 'question', confidence: 0.8, risk: 0, value_minutes: 3,
      steps: [], owner: `Suggested answer: ${clip(pb.evidence?.suggested, 400)}`, approval: false, verify: [{ type: 'gone' }],
      skill: { id: 'retrieval.suggest_answer', name: 'Answer an agent from what Operator knows' } }];
  },
};

export const _test = { words, DAY };
