//! Action journal. Every consequential action gets a durable identity and intent before it runs,
//! a status while and after it runs, and a verification record. An idempotency key makes a
//! repeat of an already-successful action a no-op; an action that was in flight when its worker
//! died becomes `uncertain` and must be reconciled before anything retries it.

use crate::db::{optional, Tx};
use crate::error::{RpcError, R};
use crate::params::{parse_json, P};
use crate::util::truncate;
use rusqlite::{params, Connection, Row};
use serde_json::{json, Value};

const STATUSES: [&str; 6] = ["executing", "succeeded", "failed", "uncertain", "skipped", "verified"];
const COLS: &str = "id, task_id, worker_id, kind, intent, idempotency_key, status, attempts, consequential, result, error, verification, created_at, updated_at";

fn row(r: &Row) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": r.get::<_, String>(0)?, "task_id": r.get::<_, Option<String>>(1)?, "worker_id": r.get::<_, Option<String>>(2)?,
        "kind": r.get::<_, String>(3)?, "intent": parse_json(r.get(4)?), "idempotency_key": r.get::<_, Option<String>>(5)?,
        "status": r.get::<_, String>(6)?, "attempts": r.get::<_, i64>(7)?, "consequential": r.get::<_, i64>(8)? != 0,
        "result": parse_json(r.get(9)?), "error": r.get::<_, Option<String>>(10)?, "verification": parse_json(r.get(11)?),
        "created_at": r.get::<_, i64>(12)?, "updated_at": r.get::<_, i64>(13)?
    }))
}

pub fn get(c: &Connection, id: &str) -> R<Value> {
    optional(c.query_row(&format!("SELECT {COLS} FROM actions WHERE id = ?1"), params![id], row))?
        .ok_or_else(|| RpcError::not_found(format!("no action {id}")))
}

fn set_status(tx: &mut Tx, id: &str, status: &str) -> R<()> {
    tx.c.execute("UPDATE actions SET status = ?1, updated_at = ?2 WHERE id = ?3", params![status, tx.now, id])?;
    Ok(())
}

pub fn begin(tx: &mut Tx, p: P) -> R<Value> {
    let kind = p.str("kind")?;
    let intent = p.get("intent").cloned().ok_or_else(|| RpcError::bad("intent is required"))?;
    let task = p.opt_str("task_id");
    let key = p.opt_str("idempotency_key");
    if let Some(key) = key {
        let existing: Option<(String, String)> = optional(tx.c.query_row(
            "SELECT id, status FROM actions WHERE idempotency_key = ?1",
            params![key],
            |r| Ok((r.get(0)?, r.get(1)?)),
        ))?;
        if let Some((id, status)) = existing {
            match status.as_str() {
                "succeeded" | "verified" | "skipped" => {
                    tx.c.execute(
                        "INSERT INTO metrics (at, kind, task_id, ok, data) VALUES (?1, 'duplicate_prevented', ?2, 1, ?3)",
                        params![tx.now, task, json!({ "action_id": id, "kind": kind }).to_string()],
                    )?;
                    tx.emit("journal.duplicate_prevented", task, json!({ "action_id": id, "kind": kind }))?;
                    return Ok(json!({ "action": get(tx.c, &id)?, "duplicate": true }));
                }
                "executing" | "uncertain" => {
                    set_status(tx, &id, "uncertain")?;
                    tx.emit("journal.reconcile_needed", task, json!({ "action_id": id, "kind": kind }))?;
                    return Ok(json!({ "action": get(tx.c, &id)?, "reconcile": true }));
                }
                _ => {
                    tx.c.execute(
                        "UPDATE actions SET status = 'executing', attempts = attempts + 1, error = NULL, worker_id = ?1,
                           task_id = COALESCE(?2, task_id), updated_at = ?3 WHERE id = ?4",
                        params![p.opt_str("worker_id"), task, tx.now, id],
                    )?;
                    tx.emit("journal.begin", task, json!({ "action_id": id, "kind": kind, "retry": true }))?;
                    return Ok(json!({ "action": get(tx.c, &id)?, "retry": true }));
                }
            }
        }
    }
    let id = crate::util::new_id("act");
    let consequential = p.bool_or("consequential", true);
    tx.c.execute(
        "INSERT INTO actions (id, task_id, worker_id, kind, intent, idempotency_key, status, consequential, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'executing', ?7, ?8, ?8)",
        params![id, task, p.opt_str("worker_id"), kind, intent.to_string(), key, consequential as i64, tx.now],
    )?;
    tx.emit("journal.begin", task, json!({ "action_id": id, "kind": kind, "consequential": consequential }))?;
    Ok(json!({ "action": get(tx.c, &id)? }))
}

pub fn update(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let status = p.str("status")?;
    if !STATUSES.contains(&status) || status == "verified" {
        return Err(RpcError::bad("status must be executing, succeeded, failed, uncertain or skipped"));
    }
    let action = get(tx.c, id)?;
    tx.c.execute(
        "UPDATE actions SET status = ?1, result = COALESCE(?2, result), error = ?3, updated_at = ?4 WHERE id = ?5",
        params![status, p.json_text("result"), p.opt_str("error").map(|e| truncate(e, 2000)), tx.now, id],
    )?;
    tx.emit(&format!("journal.{status}"), action["task_id"].as_str(), json!({ "action_id": id, "kind": action["kind"] }))?;
    get(tx.c, id)
}

/// Records whether an action demonstrably took effect. A failed verification marks it failed so
/// that a retry is allowed.
pub fn verify(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let verified = p.get("verified").and_then(|v| v.as_bool()).ok_or_else(|| RpcError::bad("verified is required"))?;
    let action = get(tx.c, id)?;
    let record = json!({ "verified": verified, "evidence": p.val("evidence"), "by": p.opt_str("by"), "at": tx.now });
    tx.c.execute(
        "UPDATE actions SET status = ?1, verification = ?2, updated_at = ?3 WHERE id = ?4",
        params![if verified { "verified" } else { "failed" }, record.to_string(), tx.now, id],
    )?;
    tx.emit(
        if verified { "journal.verified" } else { "journal.verification_failed" },
        action["task_id"].as_str(),
        json!({ "action_id": id, "kind": action["kind"] }),
    )?;
    get(tx.c, id)
}

/// Settles an uncertain action after checking the outside world: `happened` (do not repeat),
/// `not_happened` (safe to retry) or `unknown` (stays uncertain; the owner decides).
pub fn reconcile(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let outcome = p.str("outcome")?;
    let action = get(tx.c, id)?;
    let status = match outcome {
        "happened" => "succeeded",
        "not_happened" => "failed",
        "unknown" => "uncertain",
        _ => return Err(RpcError::bad("outcome must be happened, not_happened or unknown")),
    };
    let record = json!({ "reconciled": outcome, "evidence": p.val("evidence"), "at": tx.now });
    tx.c.execute(
        "UPDATE actions SET status = ?1, verification = ?2, updated_at = ?3 WHERE id = ?4",
        params![status, record.to_string(), tx.now, id],
    )?;
    tx.emit("journal.reconciled", action["task_id"].as_str(), json!({ "action_id": id, "outcome": outcome }))?;
    get(tx.c, id)
}

/// Actions that were executing when their task's lease expired: the outcome is unknown.
pub fn mark_uncertain(tx: &mut Tx, task_id: &str) -> R<usize> {
    let ids: Vec<String> = tx
        .c
        .prepare("SELECT id FROM actions WHERE task_id = ?1 AND status = 'executing'")?
        .query_map(params![task_id], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    for id in &ids {
        set_status(tx, id, "uncertain")?;
        tx.emit("journal.uncertain", Some(task_id), json!({ "action_id": id }))?;
    }
    Ok(ids.len())
}

/// journal.list: by task, status, and idempotency-key prefix (the actions the engine ran for a problem).
pub fn list(c: &Connection, p: P) -> R<Value> {
    let limit = p.i64_or("limit", 200).clamp(1, 1000);
    let rows: Vec<Value> = c
        .prepare(&format!(
            "SELECT {COLS} FROM actions WHERE (?1 IS NULL OR task_id = ?1) AND (?2 IS NULL OR status = ?2)
               AND (?4 IS NULL OR substr(idempotency_key, 1, length(?4)) = ?4)
             ORDER BY created_at, rowid LIMIT ?3"
        ))?
        .query_map(params![p.opt_str("task_id"), p.opt_str("status"), limit, p.opt_str("key_prefix")], row)?
        .collect::<Result<_, _>>()?;
    Ok(json!(rows))
}
