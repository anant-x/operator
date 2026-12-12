// The unified knowledge store, as seen by agents. Backed by operatord's memory tables (one
// indexed database for browser, desktop and tool agents), with the same interface as the
// desktop MemoryStore so Autopilot uses it unchanged.
//
// Embeddings are computed locally (feature hashing of words and word pairs into 256
// dimensions): no text leaves the machine to be embedded, and search combines them with the
// daemon's full-text index.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';

export const EMBED_MODEL = 'hash256-v1';
const DIM = 256;
const STOP = new Set('the a an and or of to in on for with is are was were be been it this that at by from as your you my me our we they he she them his her its'.split(' '));

function tokens(text) {
  return String(text).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP.has(w));
}

function stem(w) { return w.length > 4 ? w.replace(/(ing|ed|es|s)$/, '') : w; }

/** Deterministic local embedding: signed feature hashing of stems and adjacent stem pairs. */
export function embed(text) {
  const v = new Float32Array(DIM);
  const ws = tokens(text).map(stem);
  const feats = [...ws, ...ws.slice(1).map((w, i) => ws[i] + '_' + w)];
  for (const f of feats) {
    const h = createHash('md5').update(f).digest();
    const idx = h.readUInt16LE(0) % DIM;
    v[idx] += (h[2] & 1 ? 1 : -1) * (f.includes('_') ? 0.5 : 1);
  }
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return Array.from(v, (x) => Math.round((x / n) * 1e4) / 1e4);
}

const TYPE_HINTS = [
  [/\b(prefer|likes?|dislikes?|favou?rite|always|never)\b/i, 'preference'],
  [/^to\s|\bsteps?\b|\bclick\b|\bthen\b|>/i, 'procedural'],
  [/\b(my|owner'?s?)\s+(name|email|phone|address|birthday|school|university|job|employer)\b/i, 'profile'],
];
function inferType(text) {
  for (const [re, t] of TYPE_HINTS) if (re.test(text)) return t;
  return 'semantic';
}

/**
 * Memory for a device that may not reach the owner's knowledge base (a paired remote machine):
 * same interface, remembers nothing and recalls nothing.
 */
export const NO_MEMORY = Object.freeze({
  async remember() { throw Error('This device has no access to the owner\'s memory.'); },
  async episode() { return null; },
  async learnProcedure() { return null; },
  async search() { return []; },
  async contextFor() { return []; },
  async forget() { return null; },
});

export class DaemonMemory {
  /**
   * @param {any} client daemon client
   * @param {{taskId?:string, source?:string, deviceId?:string, steps?:()=>Promise<string[]>}} o
   */
  constructor(client, { taskId, source = 'agent', deviceId, steps } = {}) {
    Object.assign(this, { client, taskId, source, deviceId, steps });
  }

  async remember(text, { type, source, goal, subject, predicate, value, confidence = 0.8 } = {}) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 2000);
    if (!clean) throw Error('Nothing to remember.');
    const r = await this.client.call('memory.put', {
      content: clean, type: type || inferType(clean), source: source || this.source, confidence,
      subject, predicate, value, task_id: this.taskId, device_id: this.deviceId,
      provenance: { goal: goal ? String(goal).slice(0, 300) : undefined, task_id: this.taskId },
      embedding: embed(clean), embedding_model: EMBED_MODEL,
    });
    return { id: r.memory.id, text: r.memory.content, action: r.action };
  }

  /**
   * Records a finished run. A verified success also becomes a procedural memory — the steps
   * that worked — so the next similar task can reuse the workflow.
   */
  async episode({ goal, outcome, verified }) {
    const text = `${verified ? 'Completed (verified)' : 'Attempted (not verified)'}: ${String(goal).slice(0, 400)} — ${String(outcome || '').slice(0, 1200)}`;
    const out = await this.remember(text, { type: 'episodic', source: 'run', goal, confidence: verified ? 0.9 : 0.5 }).catch(() => null);
    if (verified) await this.learnProcedure({ goal, outcome }).catch(() => {});
    return out;
  }

  async learnProcedure({ goal, outcome }) {
    const steps = this.steps ? (await this.steps()).filter(Boolean).slice(0, 25) : [];
    if (!steps.length) return null;
    const subject = 'workflow:' + tokens(goal).slice(0, 8).join(' ');
    const content = `Procedure that worked to "${String(goal).slice(0, 200)}": ${steps.map((s, i) => `${i + 1}. ${s}`).join(' ')}${outcome ? ` Result: ${String(outcome).slice(0, 200)}` : ''}`;
    return this.remember(content.slice(0, 2000), { type: 'procedural', source: 'learned', subject, predicate: 'procedure', goal, confidence: 0.85 });
  }

  async search(query, limit = 8, types) {
    const hits = await this.client.call('memory.search', { query: String(query || ''), vector: embed(query || ''), model: EMBED_MODEL, limit, ...(types ? { types } : {}) });
    if (hits.length) this.client.call('memory.used', { ids: hits.map((h) => h.id) }).catch(() => {});
    return hits.map((h) => ({ id: h.id, text: h.content, type: h.type, createdAt: h.created_at, confidence: h.confidence, source: h.source }));
  }

  /** Context for a new run: relevant facts and procedures, then the latest preferences. */
  async contextFor(goal, { relevant = 12, recent = 5 } = {}) {
    const hits = await this.search(goal, relevant);
    const seen = new Set(hits.map((h) => h.id));
    const prefs = (await this.client.call('memory.search', { types: ['preference', 'profile'], limit: recent + relevant }))
      .filter((m) => !seen.has(m.id)).slice(0, recent)
      .map((m) => ({ id: m.id, text: m.content, type: m.type, createdAt: m.created_at }));
    return [...hits, ...prefs];
  }

  async forget(id) {
    await this.client.call('memory.forget', { id });
    return true;
  }
}

/**
 * One-time import of the desktop JSONL memory (~/.operator/autopilot-memory.jsonl) into the
 * unified store. Idempotent: records keep their ids, and a kv marker records completion.
 */
export async function migrateDesktopMemory(client, { home = homedir() } = {}) {
  const marker = await client.call('kv.get', { key: 'migrated:desktop-memory' });
  if (marker.value) return { imported: 0, skipped: true };
  const file = join(home, '.operator', 'autopilot-memory.jsonl');
  let text = '';
  try { text = await readFile(file, 'utf8'); } catch { /* nothing to import */ }
  const byId = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r.deleted) byId.delete(r.id); else if (r.id && r.text) byId.set(r.id, { ...byId.get(r.id), ...r });
    } catch { /* torn line */ }
  }
  const records = [...byId.values()].map((r) => ({
    id: `mem_desktop_${String(r.id).replace(/[^\w-]/g, '').slice(0, 40)}`,
    type: ['episodic', 'semantic', 'procedural', 'preference', 'profile', 'project', 'task', 'decision'].includes(r.type) ? r.type : inferType(r.text),
    content: String(r.text).slice(0, 2000), confidence: Number(r.confidence) || 0.8, source: 'migrated:desktop',
    status: r.status === 'deleted' ? 'deleted' : 'active', created_at: r.createdAt || Date.now(), updated_at: r.lastUsedAt || r.createdAt || Date.now(),
    provenance: { migrated_from: 'autopilot-memory.jsonl', goal: r.goal },
  }));
  let imported = 0;
  for (let i = 0; i < records.length; i += 500) {
    const r = await client.call('memory.merge', { records: records.slice(i, i + 500) });
    imported += r.inserted + r.updated;
  }
  for (const r of records) await client.call('memory.embed', { id: r.id, model: EMBED_MODEL, embedding: embed(r.content) }).catch(() => {});
  await client.call('kv.set', { key: 'migrated:desktop-memory', value: { at: Date.now(), imported } });
  return { imported, skipped: false };
}

/**
 * Imports the browser agent's memory records (sent by the panel) into the unified store.
 * Shape: shared/memory.js records {id, text, type, createdAt, confidence, status}.
 */
export async function importBrowserMemory(client, records) {
  const clean = (Array.isArray(records) ? records : []).filter((r) => r && r.id && (r.text || r.content)).slice(0, 20000).map((r) => {
    const content = String(r.text || r.content).slice(0, 2000);
    return {
      id: `mem_browser_${String(r.id).replace(/[^\w-]/g, '').slice(0, 40)}`,
      type: ['episodic', 'semantic', 'procedural', 'preference', 'profile', 'project', 'task', 'decision'].includes(r.type) ? r.type : inferType(content),
      content, confidence: Number(r.confidence) || 0.75, source: 'migrated:browser', status: r.status === 'deleted' ? 'deleted' : 'active',
      created_at: r.createdAt || Date.now(), updated_at: r.updatedAt || r.createdAt || Date.now(), provenance: { migrated_from: 'browser' },
    };
  });
  let imported = 0;
  for (let i = 0; i < clean.length; i += 500) {
    const r = await client.call('memory.merge', { records: clean.slice(i, i + 500) });
    imported += r.inserted + r.updated;
  }
  for (const r of clean) await client.call('memory.embed', { id: r.id, model: EMBED_MODEL, embedding: embed(r.content) }).catch(() => {});
  return { imported };
}
