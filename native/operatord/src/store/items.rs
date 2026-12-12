//! Personal inbox: commitments, deadlines, events, opportunities and suggestions from connectors,
//! messages and automation, ranked by importance and urgency, plus the daily briefing.

use crate::db::{optional, Tx};
use crate::error::{RpcError, R};
use crate::params::{parse_json, P};
use crate::store::tasks;
use crate::util::{local_day_start, truncate};
use rusqlite::{params, Connection, Row};
use serde_json::{json, Value};

pub const KINDS: [&str; 10] =
    ["commitment", "deadline", "event", "suggestion", "message", "opportunity", "travel", "document", "notice", "followup"];
const COLS: &str = "id, kind, title, detail, source, external_id, due_at, importance, status, data, task_id, created_at, updated_at";

fn row(r: &Row) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": r.get::<_, String>(0)?, "kind": r.get::<_, String>(1)?, "title": r.get::<_, String>(2)?,
        "detail": r.get::<_, Option<String>>(3)?, "source": r.get::<_, String>(4)?, "external_id": r.get::<_, Option<String>>(5)?,
        "due_at": r.get::<_, Option<i64>>(6)?, "importance": r.get::<_, f64>(7)?, "status": r.get::<_, String>(8)?,
        "data": parse_json(r.get(9)?), "task_id": r.get::<_, Option<String>>(10)?, "created_at": r.get::<_, i64>(11)?,
        "updated_at": r.get::<_, i64>(12)?
    }))
}

pub fn get(c: &Connection, id: &str) -> R<Value> {
    optional(c.query_row(&format!("SELECT {COLS} FROM items WHERE id = ?1"), params![id], row))?
        .ok_or_else(|| RpcError::not_found(format!("no item {id}")))
}

/// 0..1. Overdue is maximally urgent; otherwise urgency halves roughly every 33 hours.
pub fn urgency(due_at: Option<i64>, now: i64) -> f64 {
    match due_at {
        None => 0.15,
        Some(d) if d <= now => 1.0,
        Some(d) => (-((d - now) as f64 / 3_600_000.0) / 48.0).exp(),
    }
}

pub fn score(item: &Value, now: i64) -> f64 {
    let importance = item["importance"].as_f64().unwrap_or(0.5);
    0.55 * importance + 0.45 * urgency(item["due_at"].as_i64(), now)
}

/// Inserts or updates by `(source, external_id)`, so connectors can re-sync without duplicates.
pub fn upsert(tx: &mut Tx, p: P) -> R<Value> {
    let kind = p.str("kind")?;
    if !KINDS.contains(&kind) {
        return Err(RpcError::bad(format!("kind must be one of {}", KINDS.join(", "))));
    }
    let title = truncate(p.str("title")?, 500);
    let source = p.str("source")?;
    let external = p.opt_str("external_id");
    let importance = p.f64_or("importance", 0.5).clamp(0.0, 1.0);
    let existing: Option<String> = match external {
        Some(e) => optional(tx.c.query_row("SELECT id FROM items WHERE source = ?1 AND external_id = ?2", params![source, e], |r| r.get(0)))?,
        None => p.opt_str("id").map(str::to_string),
    };
    if let Some(id) = existing {
        tx.c.execute(
            "UPDATE items SET kind = ?1, title = ?2, detail = COALESCE(?3, detail), due_at = COALESCE(?4, due_at), importance = ?5,
               status = COALESCE(?6, status), data = COALESCE(?7, data), task_id = COALESCE(?8, task_id), updated_at = ?9 WHERE id = ?10",
            params![kind, title, p.opt_str("detail").map(|d| truncate(d, 4000)), p.opt_i64("due_at"), importance, p.opt_str("status"),
                    p.json_text("data"), p.opt_str("task_id"), tx.now, id],
        )?;
        tx.emit("item.updated", None, json!({ "id": id, "kind": kind, "title": title }))?;
        return Ok(json!({ "item": get(tx.c, &id)?, "created": false }));
    }
    let id = crate::util::new_id("item");
    tx.c.execute(
        "INSERT INTO items (id, kind, title, detail, source, external_id, due_at, importance, status, data, task_id, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12)",
        params![id, kind, title, p.opt_str("detail").map(|d| truncate(d, 4000)), source, external, p.opt_i64("due_at"), importance,
                p.opt_str("status").unwrap_or("open"), p.json_text("data"), p.opt_str("task_id"), tx.now],
    )?;
    let item = get(tx.c, &id)?;
    tx.emit(
        "item.created",
        None,
        json!({ "id": id, "kind": kind, "title": title, "source": source, "due_at": p.opt_i64("due_at"), "importance": importance, "score": score(&item, tx.now) }),
    )?;
    Ok(json!({ "item": item, "created": true }))
}

pub fn list(c: &Connection, p: P) -> R<Value> {
    let now = crate::util::now_ms();
    let statuses = { let s = p.strs("status"); if s.is_empty() { vec!["open".to_string()] } else { s } };
    let kinds = p.strs("kinds");
    let due_before = p.opt_i64("due_before");
    let limit = p.i64_or("limit", 100).clamp(1, 500) as usize;
    let rows: Vec<Value> = c
        .prepare(&format!("SELECT {COLS} FROM items ORDER BY updated_at DESC LIMIT 2000"))?
        .query_map([], row)?
        .collect::<Result<_, _>>()?;
    let mut out: Vec<Value> = rows
        .into_iter()
        .filter(|i| statuses.iter().any(|s| i["status"] == s.as_str()))
        .filter(|i| kinds.is_empty() || kinds.iter().any(|k| i["kind"] == k.as_str()))
        .filter(|i| due_before.map_or(true, |d| i["due_at"].as_i64().map_or(false, |x| x <= d)))
        .map(|mut i| {
            i["score"] = json!(score(&i, now));
            i
        })
        .collect();
    out.sort_by(|a, b| b["score"].as_f64().partial_cmp(&a["score"].as_f64()).unwrap_or(std::cmp::Ordering::Equal));
    out.truncate(limit);
    Ok(json!(out))
}

pub fn update(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let status = p.str("status")?;
    if !["open", "done", "dismissed", "snoozed", "accepted"].contains(&status) {
        return Err(RpcError::bad("status must be open, done, dismissed, snoozed or accepted"));
    }
    get(tx.c, id)?;
    tx.c.execute(
        "UPDATE items SET status = ?1, due_at = COALESCE(?2, due_at), updated_at = ?3 WHERE id = ?4",
        params![status, p.opt_i64("snooze_until"), tx.now, id],
    )?;
    tx.emit("item.updated", None, json!({ "id": id, "status": status }))?;
    get(tx.c, id)
}

/// Turns a suggestion into a real task using the template automation stored with it.
pub fn accept(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let item = get(tx.c, id)?;
    let template = item["data"]["task"].clone();
    if !template.is_object() {
        return Err(RpcError::bad("this item has no task to start"));
    }
    let mut spec = template;
    spec["idempotency_key"] = json!(format!("item:{id}"));
    spec["source"] = json!(format!("item:{id}"));
    let task = tasks::create(tx, P(&spec))?;
    tx.c.execute("UPDATE items SET status = 'accepted', task_id = ?1, updated_at = ?2 WHERE id = ?3", params![task["id"].as_str(), tx.now, id])?;
    tx.emit("item.accepted", task["id"].as_str(), json!({ "id": id, "task_id": task["id"] }))?;
    Ok(json!({ "item": get(tx.c, id)?, "task": task }))
}

/// One structured digest of what needs attention today.
pub fn briefing(c: &Connection, p: P) -> R<Value> {
    let now = p.i64_or("now", crate::util::now_ms());
    let day = local_day_start(now);
    let open = list(c, P(&json!({ "limit": 500 })))?;
    let open = open.as_array().cloned().unwrap_or_default();
    let pick = |f: &dyn Fn(&Value) -> bool| -> Vec<Value> { open.iter().filter(|i| f(i)).cloned().collect() };
    let due = |i: &Value| i["due_at"].as_i64();
    let overdue = pick(&|i| due(i).map_or(false, |d| d < now) && i["kind"] != "event");
    let today = pick(&|i| due(i).map_or(false, |d| d >= now && d < day + 86_400_000));
    let week = pick(&|i| due(i).map_or(false, |d| d >= day + 86_400_000 && d < day + 7 * 86_400_000));
    let suggestions = pick(&|i| i["kind"] == "suggestion");
    let commitments = pick(&|i| i["kind"] == "commitment" || i["kind"] == "followup");
    let approvals = crate::store::authz::list_approvals(c, P(&json!({ "status": "pending" })))?;
    let waiting = tasks::list(c, P(&json!({ "status": ["waiting"], "limit": 50 })))?;
    let running = tasks::list(c, P(&json!({ "status": ["running"], "limit": 50 })))?;
    let recent = |status: &str| -> R<Vec<Value>> {
        Ok(tasks::list(c, P(&json!({ "status": [status], "limit": 200 })))?
            .as_array()
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|t| t["finished_at"].as_i64().map_or(false, |f| f >= now - 86_400_000))
            .collect())
    };
    let completed = recent("completed")?;
    let failed = recent("failed")?;
    let unverified = completed.iter().filter(|t| t["verified"] == false).count();
    Ok(json!({
        "generated_at": now,
        "overdue": overdue, "due_today": today, "due_this_week": week,
        "commitments": commitments, "suggestions": suggestions,
        "needs_you": { "approvals": approvals, "waiting_tasks": waiting },
        "running": running, "completed_last_24h": completed, "failed_last_24h": failed,
        "counts": {
            "open_items": open.len(), "overdue": overdue.len(), "due_today": today.len(),
            "approvals": approvals.as_array().map_or(0, |a| a.len()), "completed": completed.len(),
            "unverified_completions": unverified, "failed": failed.len()
        }
    }))
}
