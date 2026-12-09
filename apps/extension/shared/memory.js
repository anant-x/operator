// @ts-check
import { MEMORY_TYPES } from './types.js';

const STOP_WORDS = new Set(
  'a an the and or but if then else for of on in at to from by with without as is are was were be been being it its this that these those i me my we our you your he she they them his her their do does did done can could should would will just please then also into onto over under about after before again once up down out off not no yes so than too very'.split(
    ' '
  )
);

const TYPE_WEIGHT = {
  [MEMORY_TYPES.PERSONAL]: 1.15,
  [MEMORY_TYPES.PREFERENCES]: 1.15,
  [MEMORY_TYPES.PROJECT]: 1.1,
  [MEMORY_TYPES.PROCEDURAL]: 1.2,
  [MEMORY_TYPES.EPISODIC]: 0.95,
};

export function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/https?:\/\//g, ' ')
    .split(/[^a-z0-9À-￿]+/i)
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t));
}

/**
 * TF-style overlap score with recency, confidence, and category boost.
 * @param {string} query
 * @param {string} haystack
 * @param {number} [timestamp]
 * @param {{ confidence?: number, type?: string }} [meta]
 */
export function scoreText(query, haystack, timestamp = 0, meta = {}) {
  const q = Array.from(new Set(tokenize(query)));
  if (q.length === 0) return 0;
  const hayTokens = tokenize(haystack);
  if (hayTokens.length === 0) return 0;
  const counts = new Map();
  for (const t of hayTokens) counts.set(t, (counts.get(t) || 0) + 1);
  let score = 0;
  for (const t of q) {
    const c = counts.get(t) || 0;
    if (c > 0) score += 1 + Math.log(1 + c) * 0.5;
    else if (t.length > 4 && hayTokens.some((h) => h.startsWith(t.slice(0, 4)))) score += 0.35;
  }
  score /= Math.sqrt(q.length);
  if (score > 0 && timestamp) {
    const ageDays = Math.max(0, (Date.now() - timestamp) / 86400000);
    score *= 1 + 0.25 / (1 + ageDays / 7);
  }
  if (score > 0 && typeof meta.confidence === 'number') {
    score *= 0.65 + 0.35 * Math.max(0, Math.min(1, meta.confidence));
  }
  if (score > 0 && meta.type && TYPE_WEIGHT[meta.type]) {
    score *= TYPE_WEIGHT[meta.type];
  }
  return score;
}

/**
 * Heuristic classifier for memory category when not explicitly provided.
 * @param {string} text
 * @returns {string}
 */
export function inferMemoryType(text) {
  const s = String(text || '').toLowerCase();
  if (/\b(prefer|favorite|always use|dark mode|concise|brief|format|tone)\b/.test(s)) return MEMORY_TYPES.PREFERENCES;
  if (/\b(step|workflow|click|dropdown|login|requires selecting|navigate|website|site)\b/.test(s)) return MEMORY_TYPES.PROCEDURAL;
  if (/\b(project|operator|roadmap|sprint|milestone|repo|building|deadline)\b/.test(s)) return MEMORY_TYPES.PROJECT;
  if (/\b(last time|completed|failed|booked|ordered|earlier|yesterday)\b/.test(s)) return MEMORY_TYPES.EPISODIC;
  return MEMORY_TYPES.PERSONAL;
}

function chatText(chat) {
  const msgs = (chat.messages || []).map((m) => m.text).join(' ');
  return `${chat.goal || ''} ${chat.goal || ''} ${chat.finalAnswer || ''} ${(chat.factsLearned || []).join(' ')} ${msgs}`;
}

export function memoryInScope(record, scope) {
  return (!record.dotId || record.dotId === scope.dotId) && (!record.projectId || record.projectId === scope.projectId) &&
    (!record.watchId || record.watchId === scope.watchId);
}

export function searchChats(history, query, limit = 5, excludeId = '', scope = null) {
  const ranked = [];
  for (const chat of history || []) {
    if (!chat || chat.id === excludeId || (scope && !memoryInScope(chat, scope))) continue;
    const s = scoreText(query, chatText(chat), chat.finishedAt || chat.startedAt || 0);
    if (s > 0.3) ranked.push({ chat, score: s });
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked.slice(0, limit).map((r) => r.chat);
}

/**
 * Hybrid keyword + metadata memory retrieval, filtering expired/inactive records.
 * @param {any[]} memories
 * @param {string} query
 * @param {number} [limit]
 * @param {{ dotId?: string, types?: string[] }} [options]
 */
export function searchMemory(memories, query, limit = 8, options = {}) {
  const now = Date.now();
  const ranked = (memories || [])
    .filter((m) => {
      if (!m || !m.text) return false;
      if (m.status && m.status !== 'active') return false;
      if (m.expiresAt && m.expiresAt < now) return false;
      if (options.types?.length && !options.types.includes(m.type || MEMORY_TYPES.PERSONAL)) return false;
      if (!memoryInScope(m, options)) return false;
      return true;
    })
    .map((m) => ({
      m,
      score: scoreText(query, m.text, m.lastUsedAt || m.createdAt || 0, {
        confidence: m.confidence ?? 0.85,
        type: m.type || MEMORY_TYPES.PERSONAL,
      }),
    }))
    .map(r => ({ ...r, score: r.score + Math.max(0, (options.semanticScores?.[r.m.id] || 0) - 0.45) * 3 }))
    .filter((r) => r.score > 0.2)
    .sort((a, b) => b.score - a.score);
  return ranked.slice(0, limit).map((r) => r.m);
}

export function summarizeChat(chat, maxChars = 700) {
  const when = chat.finishedAt || chat.startedAt;
  const date = when ? new Date(when).toISOString().slice(0, 16).replace('T', ' ') : '';
  const lines = [`[${date}] Goal: ${chat.goal} (${chat.status})`];
  if (chat.finalAnswer) lines.push(`Result: ${String(chat.finalAnswer).slice(0, 400)}`);
  if (chat.factsLearned?.length) lines.push(`Facts: ${chat.factsLearned.slice(-6).join('; ').slice(0, 300)}`);
  return lines.join('\n').slice(0, maxChars);
}

export function buildMemoryContext({ history, memories, query, settings = {}, excludeId = '', dotId = '', projectId = '', watchId = '', semanticScores = {} }) {
  if (settings.memoryEnabled === false) return { pastChats: [], longTermMemory: [] };
  const scope = { dotId, projectId, watchId, semanticScores };
  const count = Math.max(0, Number(settings.chatRecallCount ?? 4));
  const relevant = searchChats(history, query, count, excludeId, scope);
  const mem = searchMemory(memories, query, 10, scope);
  return {
    pastChats: relevant.slice(0, count + 1).map((c) => summarizeChat(c)),
    longTermMemory: mem.slice(0, 15).map((m) => {
      const tag = m.type || MEMORY_TYPES.PERSONAL;
      return `[${tag}] ${m.text}`;
    }),
  };
}
