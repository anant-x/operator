// Durable Autopilot memory.
//
// Replaces the old list of 60 strings capped at 300 characters. Records use the
// same shape and the same ranking (shared/memory.js) as the browser agent's
// memory, so facts score identically on both sides, and they are stored as one
// JSON line each so appending never rewrites years of history.
//   - facts the agent saves with `remember` (preferences, procedures, people)
//   - one episode per finished run: the goal and its verified outcome
// Only the records relevant to the current goal go into the prompt; the rest
// stay searchable through the `recall` tool.
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { inferMemoryType, searchMemory } from '../../extension/shared/memory.js';

export const MAX_RECORDS = 20000;
export const MAX_TEXT = 2000;
const SECRET = /password|passcode|\b\d{13,19}\b|\botp\b|\bcvv\b|\bsecret\b|\btoken\b|\bsk-[A-Za-z0-9_-]{16,}|-----BEGIN/i;

export class MemoryStore {
  constructor(dir) {
    this.dir = dir;
    this.file = join(dir, 'autopilot-memory.jsonl');
    this.legacy = join(dir, 'autopilot-memory.json');
    this.records = null;
  }

  async load() {
    if (this.records) return this.records;
    let records = [];
    try {
      const text = await readFile(this.file, 'utf8');
      const byId = new Map();
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line);
          if (r.deleted) byId.delete(r.id); else if (r.id && r.text) byId.set(r.id, { ...byId.get(r.id), ...r });
        } catch { /* skip a torn last line after a crash */ }
      }
      records = [...byId.values()];
    } catch {
      records = await this.migrateLegacy();
    }
    this.records = records;
    return records;
  }

  /** One-time import of the old JSON array file. */
  async migrateLegacy() {
    try {
      const old = JSON.parse(await readFile(this.legacy, 'utf8'));
      if (!Array.isArray(old)) return [];
      const now = Date.now();
      const records = old.map(String).filter(Boolean).map((text, i) => ({
        id: randomUUID(), text, type: inferMemoryType(text), source: 'remember', createdAt: now - (old.length - i), confidence: 0.85, status: 'active',
      }));
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await writeFile(this.file, records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : ''), { mode: 0o600 });
      return records;
    } catch {
      return [];
    }
  }

  async append(record) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const fh = await open(this.file, 'a+', 0o600);
    try {
      // A crash can leave a torn last line with no newline; never glue a new record onto it.
      const { size } = await fh.stat();
      let lead = '';
      if (size > 0) {
        const last = Buffer.alloc(1);
        await fh.read(last, 0, 1, size - 1);
        if (last[0] !== 0x0a) lead = '\n';
      }
      await fh.write(lead + JSON.stringify(record) + '\n');
    } finally {
      await fh.close();
    }
  }

  /** Saves a fact. Returns the record, or throws for empty or secret-looking text. */
  async remember(text, { type, source = 'remember', goal } = {}) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
    if (!clean) throw Error('Nothing to remember.');
    if (SECRET.test(clean)) throw Error('Secrets are never stored.');
    const records = await this.load();
    const existing = records.find((r) => r.text.toLowerCase() === clean.toLowerCase());
    if (existing) {
      existing.lastUsedAt = Date.now();
      await this.append({ id: existing.id, text: existing.text, lastUsedAt: existing.lastUsedAt });
      return existing;
    }
    const record = { id: randomUUID(), text: clean, type: type || inferMemoryType(clean), source, createdAt: Date.now(), confidence: 0.85, status: 'active', ...(goal ? { goal: String(goal).slice(0, 300) } : {}) };
    records.push(record);
    await this.append(record);
    if (records.length > MAX_RECORDS) await this.compact();
    return record;
  }

  /** Records one finished run so later runs can find what was done before. */
  async episode({ goal, outcome, verified }) {
    const text = `${verified ? 'Completed (verified)' : 'Attempted (not verified)'}: ${String(goal).slice(0, 400)} — ${String(outcome || '').slice(0, 1200)}`;
    try { return await this.remember(text, { type: 'episodic', source: 'run', goal }); } catch { return null; }
  }

  async search(query, limit = 8) {
    const records = await this.load();
    return searchMemory(records, query, limit);
  }

  /** Context for a new run: facts relevant to the goal, plus the most recent preferences. */
  async contextFor(goal, { relevant = 12, recent = 5 } = {}) {
    const records = await this.load();
    const hits = searchMemory(records, goal, relevant);
    const seen = new Set(hits.map((r) => r.id));
    const latest = records
      .filter((r) => r.source !== 'run' && !seen.has(r.id))
      .sort((a, b) => (b.lastUsedAt || b.createdAt) - (a.lastUsedAt || a.createdAt))
      .slice(0, recent);
    return [...hits, ...latest];
  }

  async forget(id) {
    const records = await this.load();
    const i = records.findIndex((r) => r.id === id);
    if (i < 0) return false;
    records.splice(i, 1);
    await this.append({ id, deleted: true });
    return true;
  }

  /** Rewrites the log without superseded lines, keeping the newest MAX_RECORDS records. */
  async compact() {
    const records = (await this.load()).sort((a, b) => a.createdAt - b.createdAt).slice(-MAX_RECORDS);
    this.records = records;
    const tmp = this.file + '.tmp';
    await writeFile(tmp, records.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
    await rename(tmp, this.file);
  }
}
