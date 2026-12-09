import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, revoked_at INTEGER);
CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, project_id TEXT, dot_id TEXT, goal TEXT NOT NULL, status TEXT NOT NULL, runtime TEXT NOT NULL DEFAULT 'browser', result TEXT, error TEXT, checkpoint TEXT, version INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS tasks_user ON tasks(user_id, updated_at);
CREATE TABLE IF NOT EXISTS task_dependencies (task_id TEXT NOT NULL, depends_on TEXT NOT NULL, PRIMARY KEY (task_id, depends_on));
CREATE TABLE IF NOT EXISTS agent_events (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, task_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS dots (id TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL, body TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, id));
CREATE TABLE IF NOT EXISTS memories (id TEXT NOT NULL, user_id TEXT NOT NULL, type TEXT NOT NULL, content TEXT NOT NULL, confidence REAL, scope TEXT, provenance TEXT, expires_at INTEGER, status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, id));
CREATE TABLE IF NOT EXISTS approvals (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, task_id TEXT NOT NULL, reason TEXT NOT NULL, risk_level TEXT NOT NULL, status TEXT NOT NULL, decided_at INTEGER, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS idempotency (user_id TEXT NOT NULL, key TEXT NOT NULL, status INTEGER NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (user_id, key));
CREATE TABLE IF NOT EXISTS audit_events (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, device_id TEXT, action TEXT NOT NULL, target TEXT, at INTEGER NOT NULL);
`;

export function openDb(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  // Use one durable ordering across entity types. Several writes can share a millisecond.
  db.exec(`CREATE TABLE IF NOT EXISTS sync_changes (
    seq INTEGER PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL, entity_id TEXT NOT NULL, deleted INTEGER NOT NULL
  ); CREATE INDEX IF NOT EXISTS sync_by_user ON sync_changes(user_id, seq);`);
  tx(db, () => {
    for (const table of ['tasks','dots','memories']) {
      const installed = db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?").get('journal_' + table + '_insert');
      if (installed) continue;
      const sequence = "max(coalesce((SELECT max(seq) FROM sync_changes), 0) + 1, CAST(unixepoch('subsec') * 1000 AS INTEGER))";
      for (const op of ['insert','update','delete']) {
        const row = op === 'delete' ? 'OLD' : 'NEW';
        db.exec(`CREATE TRIGGER journal_${table}_${op} AFTER ${op} ON ${table} BEGIN
          INSERT INTO sync_changes VALUES (${sequence}, ${row}.user_id, '${table}', ${row}.id, ${op === 'delete' ? 1 : 0});
        END;`);
      }
      const seed = db.prepare(`INSERT INTO sync_changes VALUES (${sequence}, ?, ?, ?, 0)`);
      for (const row of db.prepare(`SELECT user_id,id FROM ${table}`).all()) seed.run(row.user_id, table, row.id);
    }
  });
  return db;
}

/** Run fn inside a transaction (all or nothing). */
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
