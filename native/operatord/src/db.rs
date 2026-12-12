//! SQLite runs on one dedicated thread. Async code sends it closures and awaits the reply,
//! so every write is serialized and each request is one transaction.

use crate::error::{RpcError, R};
use crate::util::now_ms;
use rusqlite::{params, Connection};
use serde::Serialize;
use serde_json::Value;
use std::path::Path;
use std::sync::mpsc;
use tokio::sync::oneshot;

type Job = Box<dyn FnOnce(&mut Connection) + Send>;

#[derive(Clone)]
pub struct Db {
    tx: mpsc::Sender<Job>,
}

/// A persisted bus event. `seq` is global and strictly increasing.
#[derive(Debug, Clone, Serialize)]
pub struct Event {
    pub seq: i64,
    pub at: i64,
    #[serde(rename = "type")]
    pub kind: String,
    pub task_id: Option<String>,
    pub source: String,
    pub data: Value,
}

/// One write transaction. Events emitted here commit atomically with the change that caused them.
pub struct Tx<'a> {
    pub c: &'a Connection,
    pub now: i64,
    pub events: Vec<Event>,
    pub source: String,
}

impl<'a> Tx<'a> {
    pub fn emit(&mut self, kind: &str, task_id: Option<&str>, data: Value) -> R<()> {
        self.c.execute(
            "INSERT INTO events (at, type, task_id, source, data) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![self.now, kind, task_id, self.source, data.to_string()],
        )?;
        self.events.push(Event {
            seq: self.c.last_insert_rowid(),
            at: self.now,
            kind: kind.to_string(),
            task_id: task_id.map(str::to_string),
            source: self.source.clone(),
            data,
        });
        Ok(())
    }
}

impl Db {
    pub fn open(path: &Path) -> Result<Db, String> {
        let conn = Connection::open(path).map_err(|e| format!("open {}: {e}", path.display()))?;
        Self::start(conn)
    }

    #[cfg(test)]
    pub fn memory() -> Result<Db, String> {
        Self::start(Connection::open_in_memory().map_err(|e| e.to_string())?)
    }

    fn start(mut conn: Connection) -> Result<Db, String> {
        configure(&conn).map_err(|e| e.to_string())?;
        migrate(&mut conn).map_err(|e| e.to_string())?;
        let (tx, rx) = mpsc::channel::<Job>();
        std::thread::Builder::new()
            .name("operatord-db".into())
            .spawn(move || {
                for job in rx {
                    job(&mut conn);
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(Db { tx })
    }

    /// Runs `f` on the database thread.
    pub async fn run<T: Send + 'static>(&self, f: impl FnOnce(&mut Connection) -> T + Send + 'static) -> T {
        let (otx, orx) = oneshot::channel();
        self.tx
            .send(Box::new(move |c| {
                let _ = otx.send(f(c));
            }))
            .expect("database thread stopped");
        orx.await.expect("database thread dropped a reply")
    }

    /// Runs `f` in a transaction. On success it commits and returns the result plus emitted events.
    pub async fn write<T: Send + 'static>(
        &self,
        source: String,
        f: impl FnOnce(&mut Tx) -> R<T> + Send + 'static,
    ) -> R<(T, Vec<Event>)> {
        self.run(move |c| write_sync(c, source, f)).await
    }
}

pub fn write_sync<T>(c: &mut Connection, source: String, f: impl FnOnce(&mut Tx) -> R<T>) -> R<(T, Vec<Event>)> {
    let t = c.transaction()?;
    let (out, events) = {
        let mut tx = Tx { c: &t, now: now_ms(), events: Vec::new(), source };
        let out = f(&mut tx)?;
        // Proactive rules react to what this transaction emitted, inside the same transaction.
        crate::store::automation::on_events(&mut tx)?;
        (out, tx.events)
    };
    t.commit()?;
    Ok((out, events))
}

fn configure(c: &Connection) -> rusqlite::Result<()> {
    c.busy_timeout(std::time::Duration::from_secs(5))?;
    c.pragma_update(None, "journal_mode", "WAL")?;
    c.pragma_update(None, "synchronous", "FULL")?; // the journal must survive power loss
    c.pragma_update(None, "foreign_keys", "ON")?;
    Ok(())
}

const MIGRATIONS: &[&str] = &[
    // 1: core registry, bus, workers, locks, journal, approvals, rules
    r#"
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, parent_id TEXT, kind TEXT NOT NULL, goal TEXT NOT NULL, input TEXT,
      priority INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, requirements TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3,
      lease_owner TEXT, lease_expires INTEGER, cancel_requested INTEGER NOT NULL DEFAULT 0,
      checkpoint TEXT, progress TEXT, result TEXT, error TEXT, verified INTEGER,
      idempotency_key TEXT UNIQUE, tags TEXT, source TEXT, waiting_reason TEXT,
      not_before INTEGER NOT NULL DEFAULT 0, deadline INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      started_at INTEGER, finished_at INTEGER, requeued_at INTEGER, last_heartbeat INTEGER
    );
    CREATE INDEX tasks_status ON tasks(status, priority DESC, created_at);
    CREATE INDEX tasks_parent ON tasks(parent_id);
    CREATE TABLE task_deps (task_id TEXT NOT NULL, depends_on TEXT NOT NULL, PRIMARY KEY (task_id, depends_on));
    CREATE INDEX task_deps_rev ON task_deps(depends_on);
    CREATE TABLE events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, type TEXT NOT NULL,
      task_id TEXT, source TEXT NOT NULL, data TEXT NOT NULL
    );
    CREATE INDEX events_type ON events(type, seq);
    CREATE INDEX events_task ON events(task_id, seq);
    CREATE TABLE workers (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, kinds TEXT NOT NULL, capabilities TEXT NOT NULL,
      capacity INTEGER NOT NULL, pid INTEGER, meta TEXT, status TEXT NOT NULL,
      registered_at INTEGER NOT NULL, last_seen INTEGER NOT NULL
    );
    CREATE TABLE locks (
      resource TEXT PRIMARY KEY, holder TEXT NOT NULL, task_id TEXT, token INTEGER NOT NULL,
      acquired_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE actions (
      id TEXT PRIMARY KEY, task_id TEXT, worker_id TEXT, kind TEXT NOT NULL, intent TEXT NOT NULL,
      idempotency_key TEXT UNIQUE, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 1,
      consequential INTEGER NOT NULL DEFAULT 1, result TEXT, error TEXT, verification TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX actions_task ON actions(task_id, created_at);
    CREATE INDEX actions_status ON actions(status);
    CREATE TABLE approvals (
      id TEXT PRIMARY KEY, task_id TEXT, kind TEXT NOT NULL, category TEXT NOT NULL, summary TEXT NOT NULL,
      context TEXT, status TEXT NOT NULL, remember TEXT, decided_by TEXT, decided_at INTEGER,
      created_at INTEGER NOT NULL, expires_at INTEGER
    );
    CREATE INDEX approvals_status ON approvals(status, created_at);
    CREATE TABLE rules (
      id TEXT PRIMARY KEY, effect TEXT NOT NULL, match TEXT NOT NULL, note TEXT, created_by TEXT,
      uses INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, expires_at INTEGER
    );
    CREATE TABLE authz_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, rule_id TEXT, task_id TEXT,
      kind TEXT, category TEXT, decision TEXT NOT NULL, summary TEXT
    );
    CREATE INDEX authz_log_rule ON authz_log(rule_id, at);
    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
    "#,
    // 2: knowledge, automation, inbox items, metrics, conversations
    r#"
    CREATE TABLE memories (
      id TEXT PRIMARY KEY, type TEXT NOT NULL, subject TEXT, predicate TEXT, content TEXT NOT NULL, value TEXT,
      confidence REAL NOT NULL, source TEXT NOT NULL, provenance TEXT, device_id TEXT, task_id TEXT,
      status TEXT NOT NULL, supersedes TEXT, superseded_by TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, observed_at INTEGER NOT NULL,
      embedding BLOB, embedding_model TEXT, uses INTEGER NOT NULL DEFAULT 0, last_used INTEGER
    );
    CREATE INDEX memories_subject ON memories(subject COLLATE NOCASE, predicate COLLATE NOCASE, status);
    CREATE INDEX memories_updated ON memories(updated_at);
    CREATE VIRTUAL TABLE memories_fts USING fts5(content, subject, id UNINDEXED, tokenize = 'porter unicode61');
    CREATE TABLE automations (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, event_type TEXT NOT NULL, match TEXT NOT NULL, task TEXT NOT NULL,
      mode TEXT NOT NULL, cooldown_ms INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1,
      last_fired INTEGER, fired_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
    );
    CREATE TABLE items (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, detail TEXT, source TEXT NOT NULL,
      external_id TEXT, due_at INTEGER, importance REAL NOT NULL DEFAULT 0.5, status TEXT NOT NULL,
      data TEXT, task_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE (source, external_id)
    );
    CREATE INDEX items_status ON items(status, due_at);
    CREATE TABLE metrics (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, provider TEXT, model TEXT,
      task_id TEXT, latency_ms REAL, cost_usd REAL, input_tokens INTEGER, output_tokens INTEGER,
      ok INTEGER NOT NULL DEFAULT 1, data TEXT
    );
    CREATE INDEX metrics_kind ON metrics(kind, at);
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY, title TEXT, task_id TEXT, meta TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, at INTEGER NOT NULL, provider TEXT,
      model TEXT, role TEXT NOT NULL, content TEXT NOT NULL, usage TEXT
    );
    CREATE INDEX messages_conv ON messages(conversation_id, id);
    "#,
    // 3: agents' questions are answered through the approval queue
    r#"
    ALTER TABLE approvals ADD COLUMN answer TEXT;
    "#,
    // 4: remote devices (agents on other machines)
    crate::store::remote::SCHEMA,
];

pub fn migrate(c: &mut Connection) -> rusqlite::Result<()> {
    let version: i64 = c.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    for (i, sql) in MIGRATIONS.iter().enumerate() {
        let target = (i + 1) as i64;
        if version < target {
            let t = c.transaction()?;
            t.execute_batch(sql)?;
            t.pragma_update(None, "user_version", target)?;
            t.commit()?;
        }
    }
    Ok(())
}

pub fn kv_get(c: &Connection, key: &str) -> R<Option<Value>> {
    let text: Option<String> = c
        .query_row("SELECT value FROM kv WHERE key = ?1", params![key], |r| r.get(0))
        .map(Some)
        .or_else(|e| if matches!(e, rusqlite::Error::QueryReturnedNoRows) { Ok(None) } else { Err(e) })?;
    Ok(text.and_then(|t| serde_json::from_str(&t).ok()))
}

pub fn kv_set(c: &Connection, key: &str, value: &Value, now: i64) -> R<()> {
    c.execute(
        "INSERT INTO kv (key, value, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        params![key, value.to_string(), now],
    )?;
    Ok(())
}

/// Next value of a named monotonic counter (lock fencing tokens).
pub fn next_seq(c: &Connection, name: &str, now: i64) -> R<i64> {
    let key = format!("seq:{name}");
    let next = kv_get(c, &key)?.and_then(|v| v.as_i64()).unwrap_or(0) + 1;
    kv_set(c, &key, &Value::from(next), now)?;
    Ok(next)
}

pub fn optional<T>(r: rusqlite::Result<T>) -> R<Option<T>> {
    match r {
        Ok(v) => Ok(Some(v)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(e) => Err(RpcError::from(e)),
    }
}
