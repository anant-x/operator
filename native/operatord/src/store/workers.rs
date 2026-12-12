//! Worker discovery: workers register their kinds, capabilities and capacity, then heartbeat.

use crate::db::{optional, Tx};
use crate::error::{RpcError, R};
use crate::params::{parse_json, P};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

pub const OFFLINE_AFTER_MS: i64 = 15_000;

pub fn register(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.opt_str("id").map(str::to_string).unwrap_or_else(|| crate::util::new_id("worker"));
    if id.len() > 128 {
        return Err(RpcError::bad("worker id is too long"));
    }
    let name = p.opt_str("name").unwrap_or(&id).to_string();
    let kinds = p.strs("kinds");
    if kinds.is_empty() {
        return Err(RpcError::bad("kinds is required"));
    }
    let capacity = p.i64_or("capacity", 1).clamp(1, 64);
    tx.c.execute(
        "INSERT INTO workers (id, name, kinds, capabilities, capacity, pid, meta, status, registered_at, last_seen)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'online', ?8, ?8)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, kinds = excluded.kinds, capabilities = excluded.capabilities,
           capacity = excluded.capacity, pid = excluded.pid, meta = excluded.meta, status = 'online', last_seen = excluded.last_seen",
        params![id, name, json!(kinds).to_string(), json!(p.strs("capabilities")).to_string(), capacity, p.opt_i64("pid"), p.json_text("meta"), tx.now],
    )?;
    tx.emit("worker.online", None, json!({ "id": id, "name": name, "kinds": kinds, "capacity": capacity }))?;
    get(tx.c, &id)
}

pub fn touch(tx: &mut Tx, id: &str) -> R<()> {
    let was: Option<String> = optional(tx.c.query_row("SELECT status FROM workers WHERE id = ?1", params![id], |r| r.get(0)))?;
    // A worker that said goodbye stays stopped until it registers again: a heartbeat still in
    // flight when it shut down must not bring it back.
    tx.c.execute(
        "UPDATE workers SET last_seen = ?1, status = CASE status WHEN 'stopped' THEN 'stopped' ELSE 'online' END WHERE id = ?2",
        params![tx.now, id],
    )?;
    if was.as_deref() == Some("offline") {
        tx.emit("worker.online", None, json!({ "id": id, "reconnected": true }))?;
    }
    Ok(())
}

pub fn heartbeat(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let exists: Option<String> = optional(tx.c.query_row("SELECT id FROM workers WHERE id = ?1", params![id], |r| r.get(0)))?;
    if exists.is_none() {
        return Err(RpcError::not_found(format!("worker {id} is not registered")));
    }
    touch(tx, id)?;
    if let Some(load) = p.get("load") {
        tx.c.execute("UPDATE workers SET meta = json_set(COALESCE(meta, '{}'), '$.load', json(?1)) WHERE id = ?2", params![load.to_string(), id])?;
    }
    Ok(json!({ "ok": true }))
}

/// A worker shutting down. It is marked stopped (not merely offline): no task is leased to it
/// again until it registers anew, and a lease request it still has parked returns at once.
pub fn goodbye(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    tx.c.execute("UPDATE workers SET status = 'stopped', last_seen = ?1 WHERE id = ?2", params![tx.now, id])?;
    tx.emit("worker.offline", None, json!({ "id": id, "reason": "goodbye" }))?;
    // Anything it still holds goes back to the queue on the next reaper tick.
    tx.c.execute("UPDATE tasks SET lease_expires = ?1 WHERE lease_owner = ?2 AND status IN ('running', 'waiting')", params![tx.now - 1, id])?;
    Ok(json!({ "ok": true }))
}

/// Refuses work to a worker that has said goodbye.
pub fn ensure_not_stopped(tx: &Tx, id: &str) -> R<()> {
    let status: Option<String> = optional(tx.c.query_row("SELECT status FROM workers WHERE id = ?1", params![id], |r| r.get(0)))?;
    if status.as_deref() == Some("stopped") {
        return Err(RpcError::conflict(format!("worker {id} has stopped; register again to lease tasks")));
    }
    Ok(())
}

pub fn reap(tx: &mut Tx) -> R<usize> {
    let stale: Vec<String> = tx
        .c
        .prepare("SELECT id FROM workers WHERE status = 'online' AND last_seen < ?1")?
        .query_map(params![tx.now - OFFLINE_AFTER_MS], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    for id in &stale {
        tx.c.execute("UPDATE workers SET status = 'offline' WHERE id = ?1", params![id])?;
        tx.emit("worker.offline", None, json!({ "id": id, "reason": "silent" }))?;
    }
    Ok(stale.len())
}

fn row(r: &rusqlite::Row) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?, "kinds": parse_json(r.get(2)?),
        "capabilities": parse_json(r.get(3)?), "capacity": r.get::<_, i64>(4)?, "pid": r.get::<_, Option<i64>>(5)?,
        "meta": parse_json(r.get(6)?), "status": r.get::<_, String>(7)?, "registered_at": r.get::<_, i64>(8)?,
        "last_seen": r.get::<_, i64>(9)?
    }))
}

const COLS: &str = "id, name, kinds, capabilities, capacity, pid, meta, status, registered_at, last_seen";

pub fn get(c: &Connection, id: &str) -> R<Value> {
    optional(c.query_row(&format!("SELECT {COLS} FROM workers WHERE id = ?1"), params![id], row))?
        .ok_or_else(|| RpcError::not_found(format!("no worker {id}")))
}

pub fn list(c: &Connection) -> R<Value> {
    let rows: Vec<Value> = c
        .prepare(&format!("SELECT {COLS} FROM workers ORDER BY status = 'online' DESC, last_seen DESC LIMIT 200"))?
        .query_map([], row)?
        .collect::<Result<_, _>>()?;
    Ok(json!(rows))
}
