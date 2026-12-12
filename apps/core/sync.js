// Cross-device knowledge sync: the daemon's memory records travel through Operator's sync API
// (services/api) so every device works from the same knowledge. Push sends what changed locally
// since the last push; pull merges what other devices changed. Both sides keep the newest edit
// (by the time it was made, ties broken by device), statuses travel so corrections, merges and
// deletions propagate, and records that look like secrets never leave or enter the store.
import { request } from './connectors/common.js';
import { EMBED_MODEL, embed } from './knowledge.js';

const PAGE = 500;
const PROV_FIELDS = ['subject', 'predicate', 'value', 'source', 'device_id', 'task_id', 'supersedes', 'superseded_by', 'observed_at', 'created_at'];

export class KnowledgeSync {
  /**
   * @param {object} o
   * @param {any} o.owner       daemon connection with the owner role (memory.merge is owner-only)
   * @param {string} o.url      sync API base URL (https, or http on localhost)
   * @param {string} o.token    device token for the sync API
   */
  constructor({ owner, url, token, fetch: fetchImpl = globalThis.fetch, intervalMs = 2 * 60000, types = null }) {
    const base = String(url || '').replace(/\/+$/, '');
    if (!/^https:\/\//.test(base) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base)) throw Error('Sync needs an https URL.');
    if (!token) throw Error('Sync needs a device token (OPERATOR_SYNC_TOKEN or the credential store entry "sync").');
    Object.assign(this, { owner, base, token, fetch: fetchImpl, intervalMs, types: types ? new Set(types) : null });
    this.name = 'sync';
  }

  headers(extra = {}) { return { authorization: `Bearer ${this.token}`, ...extra }; }

  async cursor(key) { return Number((await this.owner.call('kv.get', { key }))?.value) || 0; }

  /** Local changes since the last push go to the API. Returns the number sent. */
  async push() {
    let since = await this.cursor('sync:memory:push');
    const sentAt = new Set(); // ids already sent at the boundary timestamp
    let sent = 0;
    for (let page = 0; page < 40; page++) {
      const { records } = await this.owner.call('memory.changes', { since: Math.max(0, since - 1), limit: PAGE });
      const fresh = records.filter((r) => r.updated_at > since || (r.updated_at === since && !sentAt.has(r.id)));
      for (const r of fresh) {
        if (!this.types || this.types.has(r.type)) {
          const provenance = { ...(r.provenance || {}) };
          for (const f of PROV_FIELDS) if (r[f] !== undefined && r[f] !== null) provenance[`_${f}`] = r[f];
          const res = await this.fetch(`${this.base}/memory/${encodeURIComponent(r.id)}`, {
            method: 'PUT', headers: this.headers({ 'content-type': 'application/json' }), signal: AbortSignal.timeout(20000),
            body: JSON.stringify({ type: r.type, content: r.content, confidence: r.confidence, status: r.status, provenance, updatedAt: r.updated_at }),
          });
          if (!res.ok) { const e = Error(`Sync push failed: HTTP ${res.status}`); e.status = res.status; throw e; }
          sent++;
        }
        if (r.updated_at > since) { since = r.updated_at; sentAt.clear(); }
        sentAt.add(r.id);
      }
      await this.owner.call('kv.set', { key: 'sync:memory:push', value: since });
      if (records.length < PAGE || !fresh.length) break;
    }
    return sent;
  }

  /** Other devices' changes are merged into the daemon. Returns {inserted, updated, skipped}. */
  async pull() {
    let since = await this.cursor('sync:memory:pull');
    const total = { inserted: 0, updated: 0, skipped: 0 };
    for (let page = 0; page < 40; page++) {
      const { text } = await request(this.fetch, `${this.base}/sync?since=${since}`, { headers: this.headers() });
      const body = JSON.parse(text);
      const records = (body.memories || []).filter((m) => m?.id && m.content && (!this.types || this.types.has(m.type))).map((m) => {
        const prov = m.provenance && typeof m.provenance === 'object' ? m.provenance : {};
        const extra = Object.fromEntries(PROV_FIELDS.filter((f) => prov[`_${f}`] !== undefined).map((f) => [f, prov[`_${f}`]]));
        const provenance = Object.fromEntries(Object.entries(prov).filter(([k]) => !k.startsWith('_')));
        return { id: m.id, type: m.type, content: m.content, confidence: m.confidence ?? undefined, status: m.status, updated_at: m.updated_at, provenance,
          ...extra, source: extra.source || 'sync' };
      });
      if (records.length) {
        const r = await this.owner.call('memory.merge', { records });
        total.inserted += r.inserted || 0; total.updated += r.updated || 0; total.skipped += r.skipped || 0;
        // Embeddings stay local (computed on this device), so semantic search covers synced records too.
        if (r.inserted || r.updated) {
          for (const m of records) if (m.status === 'active' || !m.status) await this.owner.call('memory.embed', { id: m.id, model: EMBED_MODEL, embedding: embed(m.content) }).catch(() => {});
        }
      }
      const next = Number(body.cursor) || since;
      await this.owner.call('kv.set', { key: 'sync:memory:pull', value: next });
      if (next === since) break;
      since = next;
    }
    return total;
  }

  /** One round: pull first, so local edits made since are compared against the newest remote copy. */
  async run() {
    const pulled = await this.pull();
    const pushed = await this.push();
    return { pulled, pushed };
  }
}
