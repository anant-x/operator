//! Persistent event bus: every state change is an event with a global sequence number, so a
//! subscriber that reconnects resumes from its last `seq` without gaps.

use crate::db::{Event, Tx};
use crate::error::{RpcError, R};
use crate::params::{parse_json, P};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

/// Event namespaces only the daemon itself may emit, so clients cannot forge task or approval state.
// The intelligence layer acts on problem., objective., skill., world. and outcome. events, so
// only the daemon may emit them too.
pub const RESERVED: [&str; 19] = [
    "task.", "worker.", "lock.", "journal.", "approval.", "memory.", "daemon.", "automation.", "item.", "authz.", "remote.",
    "problem.", "objective.", "skill.", "world.", "outcome.", "control.", "endpoint.", "config.",
];

pub fn matches(e: &Event, types: &[String], task_id: Option<&str>) -> bool {
    if let Some(t) = task_id {
        if e.task_id.as_deref() != Some(t) {
            return false;
        }
    }
    types.is_empty() || types.iter().any(|p| p == "*" || e.kind == *p || (p.ends_with('.') && e.kind.starts_with(p.as_str())) || (p.ends_with('*') && e.kind.starts_with(&p[..p.len() - 1])))
}

pub fn publish(tx: &mut Tx, p: P) -> R<Value> {
    let kind = p.str("type")?;
    if kind.len() > 96 || !kind.contains('.') || !kind.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)) {
        return Err(RpcError::bad("type must look like namespace.name"));
    }
    if RESERVED.iter().any(|r| kind.starts_with(r)) {
        return Err(RpcError::forbidden(format!("{kind} is emitted only by the daemon")));
    }
    let data = p.val("data");
    if data.to_string().len() > 256 * 1024 {
        return Err(RpcError::bad("event data is larger than 256 KB"));
    }
    tx.emit(kind, p.opt_str("task_id"), data)?;
    let e = tx.events.last().cloned().expect("just emitted");
    Ok(json!({ "seq": e.seq }))
}

pub fn list(c: &Connection, since: i64, types: &[String], task_id: Option<&str>, limit: i64) -> R<Vec<Event>> {
    let mut out = Vec::new();
    let mut stmt = c.prepare("SELECT seq, at, type, task_id, source, data FROM events WHERE seq > ?1 ORDER BY seq LIMIT ?2")?;
    let mut cursor = since;
    // Page through until enough matches are found or the log ends.
    loop {
        let page: Vec<Event> = stmt
            .query_map(params![cursor, 1000], |r| {
                Ok(Event {
                    seq: r.get(0)?,
                    at: r.get(1)?,
                    kind: r.get(2)?,
                    task_id: r.get(3)?,
                    source: r.get(4)?,
                    data: parse_json(r.get(5)?),
                })
            })?
            .collect::<Result<_, _>>()?;
        let done = page.len() < 1000;
        for e in page {
            cursor = e.seq;
            if matches(&e, types, task_id) {
                out.push(e);
                if out.len() as i64 >= limit {
                    return Ok(out);
                }
            }
        }
        if done {
            return Ok(out);
        }
    }
}

/// The sequence number just before the first event at or after `at` (ms); the latest when none is.
pub fn seq_before(c: &Connection, at: i64) -> R<i64> {
    let first: Option<i64> = c.query_row("SELECT seq FROM events WHERE at >= ?1 ORDER BY seq LIMIT 1", params![at], |r| r.get(0)).optional()?;
    match first {
        Some(s) => Ok(s - 1),
        None => latest_seq(c),
    }
}

pub fn latest_seq(c: &Connection) -> R<i64> {
    Ok(c.query_row("SELECT COALESCE(MAX(seq), 0) FROM events", [], |r| r.get(0))?)
}

/// Keeps the log bounded: events older than `keep_ms`, beyond the newest `keep_rows`.
pub fn prune(c: &Connection, now: i64, keep_ms: i64, keep_rows: i64) -> R<usize> {
    Ok(c.execute(
        "DELETE FROM events WHERE at < ?1 AND seq <= (SELECT COALESCE(MAX(seq), 0) - ?2 FROM events)",
        params![now - keep_ms, keep_rows],
    )?)
}
