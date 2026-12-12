//! Named resource locks with leases and fencing tokens. `input:physical` serializes the real
//! mouse and keyboard; pools such as `display:virtual:1..N` are claimed with any-of acquires.
//! Fair, priority-ordered waiting is handled by the server; this module is the durable state.

use crate::db::{next_seq, optional, Tx};
use crate::error::{RpcError, R};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

pub fn valid_resource(name: &str) -> bool {
    !name.is_empty() && name.len() <= 128 && name.chars().all(|c| c.is_ascii_alphanumeric() || ":._-/".contains(c))
}

/// Takes `resource` for `holder` if it is free (or already held by `holder`, which renews it).
pub fn try_acquire(tx: &mut Tx, resource: &str, holder: &str, task_id: Option<&str>, ttl_ms: i64) -> R<Option<Value>> {
    if !valid_resource(resource) {
        return Err(RpcError::bad(format!("invalid resource name {resource}")));
    }
    tx.c.execute("DELETE FROM locks WHERE resource = ?1 AND expires_at < ?2", params![resource, tx.now])?;
    let current: Option<(String, i64)> = optional(tx.c.query_row(
        "SELECT holder, token FROM locks WHERE resource = ?1",
        params![resource],
        |r| Ok((r.get(0)?, r.get(1)?)),
    ))?;
    let expires = tx.now + ttl_ms;
    match current {
        Some((h, token)) if h == holder => {
            tx.c.execute("UPDATE locks SET expires_at = ?1 WHERE resource = ?2", params![expires, resource])?;
            Ok(Some(json!({ "acquired": true, "resource": resource, "token": token, "expires_at": expires, "renewed": true })))
        }
        Some(_) => Ok(None),
        None => {
            let token = next_seq(tx.c, "lock", tx.now)?;
            tx.c.execute(
                "INSERT INTO locks (resource, holder, task_id, token, acquired_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![resource, holder, task_id, token, tx.now, expires],
            )?;
            tx.emit("lock.acquired", task_id, json!({ "resource": resource, "holder": holder, "token": token }))?;
            Ok(Some(json!({ "acquired": true, "resource": resource, "token": token, "expires_at": expires })))
        }
    }
}

pub fn renew(tx: &mut Tx, resource: &str, holder: &str, token: i64, ttl_ms: i64) -> R<Value> {
    let n = tx.c.execute(
        "UPDATE locks SET expires_at = ?1 WHERE resource = ?2 AND holder = ?3 AND token = ?4 AND expires_at >= ?5",
        params![tx.now + ttl_ms, resource, holder, token, tx.now],
    )?;
    if n == 0 {
        return Err(RpcError::conflict(format!("lock {resource} is not held by {holder} with token {token}")));
    }
    Ok(json!({ "ok": true, "expires_at": tx.now + ttl_ms }))
}

pub fn release(tx: &mut Tx, resource: &str, holder: &str, token: Option<i64>) -> R<bool> {
    let task: Option<Option<String>> = optional(tx.c.query_row(
        "SELECT task_id FROM locks WHERE resource = ?1 AND holder = ?2 AND (?3 IS NULL OR token = ?3)",
        params![resource, holder, token],
        |r| r.get(0),
    ))?;
    let Some(task) = task else { return Ok(false) };
    tx.c.execute("DELETE FROM locks WHERE resource = ?1 AND holder = ?2", params![resource, holder])?;
    tx.emit("lock.released", task.as_deref(), json!({ "resource": resource, "holder": holder }))?;
    Ok(true)
}

/// Frees every lock held for a task (it finished, failed, was cancelled, or is waiting on the owner).
pub fn release_task(tx: &mut Tx, task_id: &str) -> R<usize> {
    let held: Vec<(String, String)> = tx
        .c
        .prepare("SELECT resource, holder FROM locks WHERE task_id = ?1")?
        .query_map(params![task_id], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<_, _>>()?;
    for (resource, holder) in &held {
        tx.c.execute("DELETE FROM locks WHERE resource = ?1", params![resource])?;
        tx.emit("lock.released", Some(task_id), json!({ "resource": resource, "holder": holder, "reason": "task" }))?;
    }
    Ok(held.len())
}

pub fn reap(tx: &mut Tx) -> R<usize> {
    let expired: Vec<(String, String, Option<String>)> = tx
        .c
        .prepare("SELECT resource, holder, task_id FROM locks WHERE expires_at < ?1")?
        .query_map(params![tx.now], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<Result<_, _>>()?;
    for (resource, holder, task) in &expired {
        tx.c.execute("DELETE FROM locks WHERE resource = ?1", params![resource])?;
        tx.emit("lock.expired", task.as_deref(), json!({ "resource": resource, "holder": holder }))?;
    }
    Ok(expired.len())
}

pub fn list(c: &Connection) -> R<Value> {
    let rows: Vec<Value> = c
        .prepare("SELECT resource, holder, task_id, token, acquired_at, expires_at FROM locks ORDER BY resource")?
        .query_map([], |r| {
            Ok(json!({
                "resource": r.get::<_, String>(0)?, "holder": r.get::<_, String>(1)?, "task_id": r.get::<_, Option<String>>(2)?,
                "token": r.get::<_, i64>(3)?, "acquired_at": r.get::<_, i64>(4)?, "expires_at": r.get::<_, i64>(5)?
            }))
        })?
        .collect::<Result<_, _>>()?;
    Ok(json!(rows))
}
