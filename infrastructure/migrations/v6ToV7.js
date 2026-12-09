// v6.x → v7 data migration. Pure functions over a plain object of storage keys (what chrome.storage.local holds).
// Idempotent: running twice yields the same result and never duplicates records. Never touches the API key.
import { SCHEMA_VERSION, validate } from '../../packages/contracts/index.js';

const MEMORY_TYPE_MAP = {
  personal: 'profile', preferences: 'preference', project: 'project', procedural: 'procedural', episodic: 'episodic',
  course: 'semantic', work: 'semantic', travel: 'semantic', finance: 'semantic',
};
const SECRET_KEYS = ['apiKey', 'backendToken', 'deviceToken'];

export function checksum(obj) {
  // FNV-1a over stable JSON; enough to detect partial/duplicate migrations (not a security hash).
  const text = JSON.stringify(obj, Object.keys(flatKeys(obj)).sort());
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}
function flatKeys(o, acc = {}) {
  if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) { acc[k] = 1; flatKeys(v, acc); }
  return acc;
}

export function migrateMemory(m) {
  const type = MEMORY_TYPE_MAP[m.type] || (['profile', 'semantic', 'episodic', 'procedural', 'project', 'preference', 'task', 'decision'].includes(m.type) ? m.type : 'semantic');
  return {
    id: String(m.id),
    type,
    content: String(m.text ?? m.content ?? '').trim(),
    confidence: typeof m.confidence === 'number' ? Math.min(1, Math.max(0, m.confidence)) : 0.7,
    scope: m.scope || 'shared',
    provenance: { source: m.source || 'v6_import', createdAt: m.createdAt || m.timestamp || null, originalType: m.type || null },
    createdAt: m.createdAt || m.timestamp || Date.now(),
    updatedAt: m.updatedAt || m.createdAt || Date.now(),
    lastUsedAt: m.lastUsedAt || null,
    expiresAt: m.expiresAt || null,
    status: 'active',
  };
}

export function migrateDot(d) {
  return {
    id: String(d.id),
    name: String(d.name || 'Dot'),
    instructions: String(d.instructions || d.goal || ''),
    status: d.status === 'paused' ? 'paused' : d.status === 'archived' ? 'archived' : 'active',
    // v6 permission string → v7 autonomy budget (never more than before)
    autonomy: { level: d.permissions === 'read_only' ? 'research' : 'act_with_approval', proactive: false, maxActionsPerCycle: 10, maxBudgetUsd: 1 },
    schedule: { type: 'interval', intervalMinutes: Number(d.intervalMinutes) || 1440, timezone: d.timezone || 'UTC' },
    memoryScope: { shared: true, private: true, projectIds: [] },
    lastRunAt: d.lastRunAt || null,
    nextRunAt: d.nextRunAt || null,
    legacy: d,
  };
}

/** @param {Record<string, any>} v6 raw storage dump */
export function migrateV6ToV7(v6, { now = Date.now() } = {}) {
  const ledger = { sourceVersion: v6.operator_schema_version || '6.x', targetVersion: '7.0.0', startedAt: now, migratedRecords: 0, failedRecords: 0, failures: [] };
  // Additive: legacy v6 keys stay untouched (rollback + the v6 code paths keep working); v7 forms live in operator_v7_*.
  const out = { ...v6, operator_schema_version: SCHEMA_VERSION };

  const settings = { ...(v6.operator_settings || {}) };
  for (const k of SECRET_KEYS) delete settings[k]; // secrets never travel
  out.operator_v7_settings = settings;

  const memories = [];
  const seen = new Set();
  for (const m of v6.operator_memories || v6.operator_v7_memories || []) {
    const rec = migrateMemory(m);
    const v = validate('memory', rec);
    if (!v.ok) { ledger.failedRecords++; ledger.failures.push({ kind: 'memory', id: m.id, errors: v.errors }); continue; }
    if (seen.has(rec.id)) continue; // idempotent: duplicates collapse
    seen.add(rec.id);
    memories.push(rec);
    ledger.migratedRecords++;
  }
  out.operator_v7_memories = memories;

  const dots = [];
  for (const d of v6.operator_dots || []) {
    const rec = migrateDot(d);
    const v = validate('dot', rec);
    if (!v.ok) { ledger.failedRecords++; ledger.failures.push({ kind: 'dot', id: d.id, errors: v.errors }); continue; }
    dots.push(rec);
    ledger.migratedRecords++;
  }
  out.operator_v7_dots = dots;

  ledger.completedAt = now;
  ledger.status = ledger.failedRecords ? 'completed_with_errors' : 'completed';
  ledger.checksum = checksum({ memories: memories.map((m) => m.id), dots: dots.map((d) => d.id) });
  return { data: out, ledger };
}

export function needsMigration(raw) {
  return (raw?.operator_schema_version || 0) < SCHEMA_VERSION;
}
