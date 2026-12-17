//! Task registry, dependency graph, priority scheduler and lease-based recovery.
//!
//! A task is leased to one worker at a time. Only the lease owner can heartbeat, complete or fail
//! it (fencing), so a worker that lost its lease cannot finish a task that was handed to another.

use crate::db::{optional, Tx};
use crate::error::{RpcError, R};
use crate::params::{parse_json, P};
use crate::store::{journal, locks};
use crate::util::truncate;
use rusqlite::{params, Connection, Row};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};

pub const TERMINAL: [&str; 3] = ["completed", "failed", "cancelled"];
const COLS: &str = "id, parent_id, kind, goal, input, priority, status, requirements, attempts, max_attempts, \
  lease_owner, lease_expires, cancel_requested, checkpoint, progress, result, error, verified, idempotency_key, \
  tags, source, waiting_reason, not_before, deadline, created_at, updated_at, started_at, finished_at, requeued_at, last_heartbeat";

pub fn is_terminal(status: &str) -> bool {
    TERMINAL.contains(&status)
}

fn row_json(r: &Row) -> rusqlite::Result<Value> {
    let verified: Option<i64> = r.get("verified")?;
    Ok(json!({
        "id": r.get::<_, String>("id")?,
        "parent_id": r.get::<_, Option<String>>("parent_id")?,
        "kind": r.get::<_, String>("kind")?,
        "goal": r.get::<_, String>("goal")?,
        "input": parse_json(r.get("input")?),
        "priority": r.get::<_, i64>("priority")?,
        "status": r.get::<_, String>("status")?,
        "requirements": parse_json(r.get("requirements")?),
        "attempts": r.get::<_, i64>("attempts")?,
        "max_attempts": r.get::<_, i64>("max_attempts")?,
        "lease_owner": r.get::<_, Option<String>>("lease_owner")?,
        "lease_expires": r.get::<_, Option<i64>>("lease_expires")?,
        "cancel_requested": r.get::<_, i64>("cancel_requested")? != 0,
        "checkpoint": parse_json(r.get("checkpoint")?),
        "progress": parse_json(r.get("progress")?),
        "result": parse_json(r.get("result")?),
        "error": r.get::<_, Option<String>>("error")?,
        "verified": verified.map(|v| v != 0),
        "idempotency_key": r.get::<_, Option<String>>("idempotency_key")?,
        "tags": parse_json(r.get("tags")?),
        "source": r.get::<_, Option<String>>("source")?,
        "waiting_reason": r.get::<_, Option<String>>("waiting_reason")?,
        "not_before": r.get::<_, i64>("not_before")?,
        "deadline": r.get::<_, Option<i64>>("deadline")?,
        "created_at": r.get::<_, i64>("created_at")?,
        "updated_at": r.get::<_, i64>("updated_at")?,
        "started_at": r.get::<_, Option<i64>>("started_at")?,
        "finished_at": r.get::<_, Option<i64>>("finished_at")?,
    }))
}

pub fn get(c: &Connection, id: &str) -> R<Option<Value>> {
    let task = optional(c.query_row(&format!("SELECT {COLS} FROM tasks WHERE id = ?1"), params![id], row_json))?;
    let Some(mut task) = task else { return Ok(None) };
    let deps: Vec<String> = c
        .prepare("SELECT depends_on FROM task_deps WHERE task_id = ?1")?
        .query_map(params![id], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    task["deps"] = json!(deps);
    Ok(Some(task))
}

pub fn must_get(c: &Connection, id: &str) -> R<Value> {
    get(c, id)?.ok_or_else(|| RpcError::not_found(format!("no task {id}")))
}

fn status_of(c: &Connection, id: &str) -> R<Option<String>> {
    optional(c.query_row("SELECT status FROM tasks WHERE id = ?1", params![id], |r| r.get(0)))
}

fn valid_kind(kind: &str) -> bool {
    !kind.is_empty()
        && kind.len() <= 32
        && kind.chars().next().map_or(false, |c| c.is_ascii_lowercase())
        && kind.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

/// Creates one task whose dependencies are already-existing task ids.
fn insert(tx: &mut Tx, p: P, deps: &[String]) -> R<Value> {
    let kind = p.str("kind")?;
    if !valid_kind(kind) {
        return Err(RpcError::bad("kind must be lowercase letters, digits, _ or -"));
    }
    let goal = p.str("goal")?;
    if goal.chars().count() > 20_000 {
        return Err(RpcError::bad("goal is longer than 20000 characters"));
    }
    if let Some(key) = p.opt_str("idempotency_key") {
        let existing: Option<String> =
            optional(tx.c.query_row("SELECT id FROM tasks WHERE idempotency_key = ?1", params![key], |r| r.get(0)))?;
        if let Some(id) = existing {
            let mut task = must_get(tx.c, &id)?;
            task["deduplicated"] = json!(true);
            return Ok(task);
        }
    }
    let parent = p.opt_str("parent_id");
    if let Some(parent) = parent {
        if status_of(tx.c, parent)?.is_none() {
            return Err(RpcError::not_found(format!("no parent task {parent}")));
        }
    }
    let mut failed_dep = None;
    for dep in deps {
        match status_of(tx.c, dep)? {
            None => return Err(RpcError::not_found(format!("no dependency task {dep}"))),
            Some(s) if s == "failed" || s == "cancelled" => failed_dep = Some(dep.clone()),
            _ => {}
        }
    }
    let requirements = p.get("requirements").cloned().unwrap_or(json!({}));
    if !requirements.is_object() {
        return Err(RpcError::bad("requirements must be an object"));
    }
    let id = crate::util::new_id("task");
    let priority = p.i64_or("priority", 0).clamp(-100, 100);
    let max_attempts = p.i64_or("max_attempts", 3).clamp(1, 20);
    let (status, error) = match &failed_dep {
        Some(dep) => ("failed", Some(format!("dependency {dep} did not complete"))),
        None => ("queued", None),
    };
    tx.c.execute(
        "INSERT INTO tasks (id, parent_id, kind, goal, input, priority, status, requirements, max_attempts, error,
           idempotency_key, tags, source, not_before, deadline, created_at, updated_at, finished_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?16, ?17)",
        params![
            id, parent, kind, goal, p.json_text("input"), priority, status, requirements.to_string(), max_attempts, error,
            p.opt_str("idempotency_key"), p.json_text("tags"), p.opt_str("source"), p.i64_or("not_before", 0),
            p.opt_i64("deadline"), tx.now, if failed_dep.is_some() { Some(tx.now) } else { None }
        ],
    )?;
    for dep in deps {
        tx.c.execute("INSERT OR IGNORE INTO task_deps (task_id, depends_on) VALUES (?1, ?2)", params![id, dep])?;
    }
    let event = if failed_dep.is_some() { "task.failed" } else { "task.created" };
    tx.emit(
        event,
        Some(&id),
        json!({ "kind": kind, "goal": truncate(goal, 200), "priority": priority, "deps": deps, "parent_id": parent, "error": error }),
    )?;
    must_get(tx.c, &id)
}

pub fn create(tx: &mut Tx, p: P) -> R<Value> {
    let deps = p.strs("deps");
    insert(tx, p, &deps)
}

/// Creates a whole dependency graph atomically. Each node has a `ref`; `deps` may name refs in
/// the batch or existing task ids. Cycles are rejected.
pub fn create_graph(tx: &mut Tx, p: P) -> R<Value> {
    let nodes = match p.get("tasks") {
        Some(Value::Array(a)) if !a.is_empty() && a.len() <= 200 => a.clone(),
        _ => return Err(RpcError::bad("tasks must be a non-empty array of at most 200 nodes")),
    };
    let mut by_ref: HashMap<String, usize> = HashMap::new();
    for (i, n) in nodes.iter().enumerate() {
        let r = P(n).str("ref")?.to_string();
        if by_ref.insert(r.clone(), i).is_some() {
            return Err(RpcError::bad(format!("duplicate ref {r}")));
        }
    }
    // Kahn's algorithm over in-batch edges.
    let mut indegree = vec![0usize; nodes.len()];
    let mut edges: Vec<Vec<usize>> = vec![vec![]; nodes.len()];
    for (i, n) in nodes.iter().enumerate() {
        for d in P(n).strs("deps") {
            if let Some(&j) = by_ref.get(&d) {
                edges[j].push(i);
                indegree[i] += 1;
            }
        }
    }
    let mut queue: VecDeque<usize> = (0..nodes.len()).filter(|&i| indegree[i] == 0).collect();
    let mut order = Vec::with_capacity(nodes.len());
    while let Some(i) = queue.pop_front() {
        order.push(i);
        for &k in &edges[i] {
            indegree[k] -= 1;
            if indegree[k] == 0 {
                queue.push_back(k);
            }
        }
    }
    if order.len() != nodes.len() {
        return Err(RpcError::bad("the task graph has a cycle"));
    }
    let mut ids: Map<String, Value> = Map::new();
    let mut created = Vec::new();
    for i in order {
        let n = &nodes[i];
        let deps: Vec<String> = P(n)
            .strs("deps")
            .into_iter()
            .map(|d| ids.get(&d).and_then(|v| v.as_str()).map(str::to_string).unwrap_or(d))
            .collect();
        let mut node = n.clone();
        if node.get("parent_id").is_none() {
            if let Some(parent) = p.opt_str("parent_id") {
                node["parent_id"] = json!(parent);
            }
        }
        let task = insert(tx, P(&node), &deps)?;
        ids.insert(P(n).str("ref")?.to_string(), task["id"].clone());
        created.push(task);
    }
    Ok(json!({ "ids": ids, "tasks": created }))
}

pub fn list(c: &Connection, p: P) -> R<Value> {
    let limit = p.i64_or("limit", 100).clamp(1, 500);
    let mut sql = format!("SELECT {COLS} FROM tasks WHERE 1=1");
    let mut args: Vec<String> = vec![];
    let statuses = p.strs("status");
    if !statuses.is_empty() {
        sql.push_str(&format!(" AND status IN ({})", vec!["?"; statuses.len()].join(",")));
        args.extend(statuses);
    }
    if let Some(kind) = p.opt_str("kind") {
        sql.push_str(" AND kind = ?");
        args.push(kind.into());
    }
    if let Some(parent) = p.opt_str("parent_id") {
        sql.push_str(" AND parent_id = ?");
        args.push(parent.into());
    }
    sql.push_str(&format!(" ORDER BY created_at DESC LIMIT {limit}"));
    let rows: Vec<Value> = c
        .prepare(&sql)?
        .query_map(rusqlite::params_from_iter(args.iter()), row_json)?
        .collect::<Result<_, _>>()?;
    Ok(json!(rows))
}

/// Leases up to `max` eligible tasks to a worker: queued, due, every dependency completed, kind
/// served by the worker, and required capabilities present. Older tasks gain one priority point
/// per ten minutes of waiting so low-priority work is not starved.
pub fn lease(tx: &mut Tx, p: P) -> R<Value> {
    let worker = p.str("worker_id")?.to_string();
    crate::store::workers::ensure_not_stopped(tx, &worker)?;
    let kinds: HashSet<String> = p.strs("kinds").into_iter().collect();
    let caps: HashSet<String> = p.strs("capabilities").into_iter().collect();
    let max = p.i64_or("max", 1).clamp(1, 16) as usize;
    let lease_ms = p.i64_or("lease_ms", 30_000).clamp(2_000, 600_000);
    // Set by the server (never by the client) for a paired device on another machine: it does not
    // get tasks meant for the owner's own screen or marked to stay on this machine.
    let remote_caller = p.bool_or("_remote", false);
    // Work a device created stays on that device: a task with requirements.device goes only to
    // that device's workers, and never to a local one.
    let caller_device = if remote_caller { p.opt_str("_device") } else { None };
    let candidates: Vec<(String, String, Option<String>, Option<i64>)> = tx
        .c
        .prepare(
            "SELECT id, kind, requirements, requeued_at FROM tasks t
             WHERE status = 'queued' AND not_before <= ?1
               AND NOT EXISTS (SELECT 1 FROM task_deps d JOIN tasks u ON u.id = d.depends_on
                               WHERE d.task_id = t.id AND u.status != 'completed')
             ORDER BY (priority + (?1 - created_at) / 600000.0) DESC, created_at ASC LIMIT 500",
        )?
        .query_map(params![tx.now], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
        .collect::<Result<_, _>>()?;
    let mut leased = Vec::new();
    for (id, kind, req, requeued_at) in candidates {
        if leased.len() >= max {
            break;
        }
        if !kinds.is_empty() && !kinds.contains("*") && !kinds.contains(&kind) {
            continue;
        }
        let req = parse_json(req);
        let needs: Vec<String> = P(&req).strs("capabilities");
        if !needs.iter().all(|n| caps.contains(n)) {
            continue;
        }
        match P(&req).get("device") {
            None | Some(Value::Null) => {}
            Some(d) => {
                if caller_device.is_none() || d.as_str() != caller_device {
                    continue;
                }
            }
        }
        if remote_caller {
            let local_only: bool = tx.c.query_row(
                "SELECT COALESCE(json_extract(input, '$.display') = 'physical', 0) OR COALESCE(json_extract(requirements, '$.local') = 1, 0) FROM tasks WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )?;
            if local_only {
                continue;
            }
        }
        let changed = tx.c.execute(
            "UPDATE tasks SET status = 'running', lease_owner = ?1, lease_expires = ?2, attempts = attempts + 1,
               started_at = COALESCE(started_at, ?3), updated_at = ?3, last_heartbeat = ?3, waiting_reason = NULL,
               requeued_at = NULL
             WHERE id = ?4 AND status = 'queued'",
            params![worker, tx.now + lease_ms, tx.now, id],
        )?;
        if changed == 0 {
            continue;
        }
        if let Some(since) = requeued_at {
            // Time from the last sign of life before a crash to the task running again.
            tx.c.execute(
                "INSERT INTO metrics (at, kind, task_id, latency_ms, ok, data) VALUES (?1, 'recovery', ?2, ?3, 1, ?4)",
                params![tx.now, id, (tx.now - since) as f64, json!({ "worker_id": worker }).to_string()],
            )?;
        }
        let task = must_get(tx.c, &id)?;
        tx.emit("task.leased", Some(&id), json!({ "worker_id": worker, "attempt": task["attempts"] }))?;
        leased.push(task);
    }
    if !leased.is_empty() {
        crate::store::workers::touch(tx, &worker)?;
    }
    Ok(json!(leased))
}

/// Loads a task and checks that `worker_id` holds its lease.
fn owned(tx: &Tx, id: &str, worker: &str) -> R<Value> {
    let task = must_get(tx.c, id)?;
    let status = task["status"].as_str().unwrap_or("");
    if task["lease_owner"].as_str() != Some(worker) || !(status == "running" || status == "waiting") {
        return Err(RpcError::conflict(format!("worker {worker} does not hold the lease on {id} (status {status})")));
    }
    Ok(task)
}

pub fn heartbeat(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let worker = p.str("worker_id")?;
    owned(tx, id, worker)?;
    let lease_ms = p.i64_or("lease_ms", 30_000).clamp(2_000, 600_000);
    tx.c.execute(
        "UPDATE tasks SET lease_expires = ?1, last_heartbeat = ?2, updated_at = ?2,
           checkpoint = COALESCE(?3, checkpoint), progress = COALESCE(?4, progress) WHERE id = ?5",
        params![tx.now + lease_ms, tx.now, p.json_text("checkpoint"), p.json_text("progress"), id],
    )?;
    if p.get("checkpoint").is_some() {
        tx.emit("task.checkpoint", Some(id), json!({ "worker_id": worker }))?;
    }
    if let Some(progress) = p.get("progress") {
        tx.emit("task.progress", Some(id), progress.clone())?;
    }
    crate::store::workers::touch(tx, worker)?;
    let cancel: i64 = tx.c.query_row("SELECT cancel_requested FROM tasks WHERE id = ?1", params![id], |r| r.get(0))?;
    Ok(json!({ "ok": true, "cancel_requested": cancel != 0, "lease_expires": tx.now + lease_ms }))
}

fn record_outcome(tx: &mut Tx, task: &Value, ok: bool, verified: Option<bool>) -> R<()> {
    let started = task["started_at"].as_i64().unwrap_or(tx.now);
    tx.c.execute(
        "INSERT INTO metrics (at, kind, task_id, latency_ms, ok, data) VALUES (?1, 'task', ?2, ?3, ?4, ?5)",
        params![
            tx.now,
            task["id"].as_str(),
            (tx.now - started) as f64,
            ok as i64,
            json!({ "kind": task["kind"], "verified": verified, "attempts": task["attempts"] }).to_string()
        ],
    )?;
    Ok(())
}

pub fn complete(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let worker = p.str("worker_id")?;
    let task = owned(tx, id, worker)?;
    let verified = p.get("verified").and_then(|v| v.as_bool());
    tx.c.execute(
        "UPDATE tasks SET status = 'completed', result = ?1, verified = ?2, lease_owner = NULL, lease_expires = NULL,
           waiting_reason = NULL, finished_at = ?3, updated_at = ?3 WHERE id = ?4",
        params![p.json_text("result"), verified.map(|v| v as i64), tx.now, id],
    )?;
    locks::release_task(tx, id)?;
    record_outcome(tx, &task, true, verified)?;
    let summary = p.get("result").and_then(|r| r.get("summary")).and_then(|s| s.as_str()).map(|s| truncate(s, 300));
    tx.emit("task.completed", Some(id), json!({ "kind": task["kind"], "verified": verified, "summary": summary }))?;
    // Announce dependents that just became runnable.
    let ready: Vec<String> = tx
        .c
        .prepare(
            "SELECT t.id FROM task_deps d JOIN tasks t ON t.id = d.task_id WHERE d.depends_on = ?1 AND t.status = 'queued'
               AND NOT EXISTS (SELECT 1 FROM task_deps d2 JOIN tasks u ON u.id = d2.depends_on
                               WHERE d2.task_id = t.id AND u.status != 'completed')",
        )?
        .query_map(params![id], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    for r in ready {
        tx.emit("task.ready", Some(&r), json!({ "after": id }))?;
    }
    must_get(tx.c, id)
}

/// Retries of transient failures one task may have (each spaced out by the worker, up to 15 min).
pub const MAX_TRANSIENT_RETRIES: i64 = 12;
const MAX_TRANSIENT_DELAY_MS: i64 = 15 * 60_000;

pub fn fail(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let worker = p.str("worker_id")?;
    let task = owned(tx, id, worker)?;
    let error = truncate(p.opt_str("error").unwrap_or("failed"), 4000);
    // What kind of failure the worker found (network, rate_limit, auth...), for the owner and
    // the Health Center's failure knowledge.
    let kind = p.opt_str("kind").map(|k| truncate(k, 40));
    let attempts = task["attempts"].as_i64().unwrap_or(1);
    let max_attempts = task["max_attempts"].as_i64().unwrap_or(1);
    // A transient failure (the network, the Mac sleeping, a provider's rate limit or outage) is
    // not the task's own: it does not use one of the task's attempts, and has its own bound so a
    // task cannot wait forever.
    let transient = p.bool_or("transient", false);
    let transient_used: i64 = if transient {
        tx.c.query_row(
            "SELECT COUNT(*) FROM events WHERE task_id = ?1 AND type = 'task.retry_scheduled' AND json_extract(data, '$.transient') = 1",
            params![id],
            |r| r.get(0),
        )?
    } else {
        0
    };
    locks::release_task(tx, id)?;
    let retry = p.bool_or("retryable", false) && if transient { transient_used < MAX_TRANSIENT_RETRIES } else { attempts < max_attempts };
    if retry {
        // A transient failure waits longer each time it repeats (the network may be down for a
        // while): retry_in_ms is the first wait, doubled per earlier transient retry, at most 15 min.
        let delay = if transient {
            let base = p.opt_i64("retry_in_ms").unwrap_or(30_000).clamp(1_000, MAX_TRANSIENT_DELAY_MS);
            base.saturating_mul(1i64 << transient_used.clamp(0, 10)).min(MAX_TRANSIENT_DELAY_MS)
        } else {
            p.opt_i64("retry_in_ms").unwrap_or_else(|| (1000i64 << attempts.min(6)).min(60_000)).clamp(0, 3_600_000)
        };
        tx.c.execute(
            "UPDATE tasks SET status = 'queued', error = ?1, lease_owner = NULL, lease_expires = NULL, not_before = ?2,
               updated_at = ?3, attempts = CASE WHEN ?5 THEN MAX(attempts - 1, 0) ELSE attempts END WHERE id = ?4",
            params![error, tx.now + delay, tx.now, id, transient],
        )?;
        let mut data = json!({ "error": error, "attempt": attempts, "retry_in_ms": delay, "kind": kind });
        if transient {
            data["transient"] = json!(true);
            data["transient_retries"] = json!(transient_used + 1);
        }
        tx.emit("task.retry_scheduled", Some(id), data)?;
    } else {
        tx.c.execute(
            "UPDATE tasks SET status = 'failed', error = ?1, lease_owner = NULL, lease_expires = NULL, finished_at = ?2,
               updated_at = ?2 WHERE id = ?3",
            params![error, tx.now, id],
        )?;
        record_outcome(tx, &task, false, None)?;
        tx.emit("task.failed", Some(id), json!({ "kind": task["kind"], "error": error, "failure_kind": kind, "transient_retries": transient_used }))?;
        cascade_fail(tx, id)?;
    }
    must_get(tx.c, id)
}

/// Fails (or asks to cancel) every task that depends on `id`, transitively.
fn cascade_fail(tx: &mut Tx, id: &str) -> R<()> {
    let mut stack = vec![id.to_string()];
    while let Some(cur) = stack.pop() {
        let dependents: Vec<(String, String, Option<String>)> = tx
            .c
            .prepare("SELECT t.id, t.status, t.lease_owner FROM task_deps d JOIN tasks t ON t.id = d.task_id WHERE d.depends_on = ?1")?
            .query_map(params![cur], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<Result<_, _>>()?;
        for (dep, status, owner) in dependents {
            if is_terminal(&status) {
                continue;
            }
            let reason = format!("dependency {cur} did not complete");
            if owner.is_some() {
                tx.c.execute("UPDATE tasks SET cancel_requested = 1, updated_at = ?1 WHERE id = ?2", params![tx.now, dep])?;
                tx.emit("task.cancel_requested", Some(&dep), json!({ "reason": reason }))?;
            } else {
                tx.c.execute(
                    "UPDATE tasks SET status = 'failed', error = ?1, finished_at = ?2, updated_at = ?2 WHERE id = ?3",
                    params![reason, tx.now, dep],
                )?;
                tx.emit("task.failed", Some(&dep), json!({ "error": reason }))?;
                stack.push(dep);
            }
        }
    }
    Ok(())
}

/// Worker acknowledges a cancellation request.
pub fn cancelled(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let worker = p.str("worker_id")?;
    owned(tx, id, worker)?;
    finish_cancel(tx, id, p.opt_str("reason").unwrap_or("cancelled"))?;
    must_get(tx.c, id)
}

pub fn finish_cancel(tx: &mut Tx, id: &str, reason: &str) -> R<()> {
    tx.c.execute(
        "UPDATE tasks SET status = 'cancelled', error = ?1, lease_owner = NULL, lease_expires = NULL, finished_at = ?2,
           updated_at = ?2 WHERE id = ?3",
        params![reason, tx.now, id],
    )?;
    locks::release_task(tx, id)?;
    tx.emit("task.cancelled", Some(id), json!({ "reason": reason }))?;
    cascade_fail(tx, id)
}

/// Cancels a task. Unleased tasks stop at once; leased ones are asked to stop and acknowledge.
/// With `cascade` (default) children and dependents are cancelled too.
pub fn cancel(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    must_get(tx.c, id)?;
    let reason = p.opt_str("reason").unwrap_or("cancelled by owner").to_string();
    let mut targets = vec![id.to_string()];
    if p.bool_or("cascade", true) {
        let mut i = 0;
        while i < targets.len() {
            let cur = targets[i].clone();
            let more: Vec<String> = tx
                .c
                .prepare("SELECT id FROM tasks WHERE parent_id = ?1 UNION SELECT task_id FROM task_deps WHERE depends_on = ?1")?
                .query_map(params![cur], |r| r.get(0))?
                .collect::<Result<_, _>>()?;
            for m in more {
                if !targets.contains(&m) {
                    targets.push(m);
                }
            }
            i += 1;
        }
    }
    let mut affected = Vec::new();
    for t in targets {
        let (status, owner): (String, Option<String>) =
            tx.c.query_row("SELECT status, lease_owner FROM tasks WHERE id = ?1", params![t], |r| Ok((r.get(0)?, r.get(1)?)))?;
        if is_terminal(&status) {
            continue;
        }
        if owner.is_some() {
            tx.c.execute("UPDATE tasks SET cancel_requested = 1, updated_at = ?1 WHERE id = ?2", params![tx.now, t])?;
            tx.emit("task.cancel_requested", Some(&t), json!({ "reason": reason }))?;
        } else {
            finish_cancel(tx, &t, &reason)?;
        }
        affected.push(t);
    }
    Ok(json!({ "affected": affected }))
}

/// The worker is waiting on the owner or another task. Its locks are released so other agents
/// can use the mouse and keyboard meanwhile; the lease stays with the worker.
pub fn block(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let worker = p.str("worker_id")?;
    owned(tx, id, worker)?;
    let reason = truncate(p.opt_str("reason").unwrap_or("waiting"), 500);
    tx.c.execute(
        "UPDATE tasks SET status = 'waiting', waiting_reason = ?1, updated_at = ?2 WHERE id = ?3",
        params![reason, tx.now, id],
    )?;
    locks::release_task(tx, id)?;
    tx.emit("task.waiting", Some(id), json!({ "reason": reason }))?;
    must_get(tx.c, id)
}

pub fn unblock(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let worker = p.str("worker_id")?;
    owned(tx, id, worker)?;
    tx.c.execute(
        "UPDATE tasks SET status = 'running', waiting_reason = NULL, updated_at = ?1 WHERE id = ?2",
        params![tx.now, id],
    )?;
    tx.emit("task.resumed", Some(id), json!({}))?;
    must_get(tx.c, id)
}

/// A worker hands a task back (it is shutting down): requeued without spending an attempt. Any
/// action it had in flight becomes uncertain, exactly as after a crash.
pub fn release(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let worker = p.str("worker_id")?;
    owned(tx, id, worker)?;
    journal::mark_uncertain(tx, id)?;
    locks::release_task(tx, id)?;
    tx.c.execute(
        "UPDATE tasks SET status = 'queued', lease_owner = NULL, lease_expires = NULL, waiting_reason = NULL,
           attempts = MAX(attempts - 1, 0), updated_at = ?1 WHERE id = ?2",
        params![tx.now, id],
    )?;
    tx.emit("task.released", Some(id), json!({ "worker_id": worker, "reason": p.opt_str("reason") }))?;
    must_get(tx.c, id)
}

/// The worker's connection dropped and it did not come back: its leases end now, so the reaper
/// requeues its tasks on the next tick instead of waiting for the lease to run out.
pub fn expire_worker_leases(tx: &mut Tx, worker: &str, disconnected_at: i64) -> R<usize> {
    let back: Option<i64> = optional(tx.c.query_row("SELECT last_seen FROM workers WHERE id = ?1", params![worker], |r| r.get(0)))?;
    if back.map_or(false, |seen| seen > disconnected_at) {
        return Ok(0);
    }
    let n = tx.c.execute(
        "UPDATE tasks SET lease_expires = ?1 WHERE lease_owner = ?2 AND status IN ('running', 'waiting')",
        params![tx.now - 1, worker],
    )?;
    Ok(n)
}

/// For `task.wait`: are all of these tasks finished?
pub fn snapshot(c: &Connection, ids: &[String]) -> R<(bool, Vec<Value>)> {
    let mut all = true;
    let mut out = Vec::new();
    for id in ids {
        let t = must_get(c, id)?;
        all &= is_terminal(t["status"].as_str().unwrap_or(""));
        out.push(t);
    }
    Ok((all, out))
}

/// Periodic recovery: expired leases are requeued (their in-flight actions become uncertain and
/// their locks are freed), expired locks and approvals are cleared, silent workers go offline.
pub fn reap(tx: &mut Tx) -> R<usize> {
    let expired: Vec<(String, i64, i64, i64, Option<i64>)> = tx
        .c
        .prepare(
            "SELECT id, attempts, max_attempts, cancel_requested, last_heartbeat FROM tasks
             WHERE status IN ('running', 'waiting') AND lease_expires < ?1",
        )?
        .query_map(params![tx.now], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?
        .collect::<Result<_, _>>()?;
    let mut changed = expired.len();
    for (id, attempts, max_attempts, cancel, last_heartbeat) in expired {
        journal::mark_uncertain(tx, &id)?;
        locks::release_task(tx, &id)?;
        if cancel != 0 {
            finish_cancel(tx, &id, "cancelled; worker stopped responding")?;
        } else if attempts < max_attempts {
            tx.c.execute(
                "UPDATE tasks SET status = 'queued', lease_owner = NULL, lease_expires = NULL, waiting_reason = NULL,
                   requeued_at = ?1, updated_at = ?2 WHERE id = ?3",
                params![last_heartbeat.unwrap_or(tx.now), tx.now, id],
            )?;
            tx.emit("task.lease_expired", Some(&id), json!({ "requeued": true, "attempt": attempts }))?;
        } else {
            tx.c.execute(
                "UPDATE tasks SET status = 'failed', error = ?1, lease_owner = NULL, lease_expires = NULL, finished_at = ?2,
                   updated_at = ?2 WHERE id = ?3",
                params![format!("worker stopped responding after {attempts} attempts"), tx.now, id],
            )?;
            tx.emit("task.failed", Some(&id), json!({ "error": "lease expired", "attempts": attempts }))?;
            cascade_fail(tx, &id)?;
        }
    }
    changed += locks::reap(tx)?;
    changed += crate::store::workers::reap(tx)?;
    changed += crate::store::authz::reap(tx)?;
    Ok(changed)
}

pub fn counts(c: &Connection) -> R<Value> {
    let mut m = Map::new();
    let mut stmt = c.prepare("SELECT status, COUNT(*) FROM tasks GROUP BY status")?;
    for row in stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))? {
        let (s, n) = row?;
        m.insert(s, json!(n));
    }
    Ok(Value::Object(m))
}
