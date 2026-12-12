//! Remote workers: agents on other machines join over TLS with a per-device token the owner
//! issues (remote.pair) and can revoke (remote.revoke). Only a hash of the token is stored.
//!
//! A remote device is an agent with a narrower reach than a local one:
//! - only the worker, task-lifecycle, lock, journal and authorization methods its agents need
//!   (no memory, inbox, kv, listings, event firehose or owner methods);
//! - its worker ids, lock holders and lock resources carry its device id as a prefix, so it can
//!   never act as a local worker or take the owner's mouse and keyboard;
//! - it sees and changes only tasks its own workers hold (and their subtasks), their journal
//!   entries, approvals and conversations;
//! - it leases only the task kinds the owner allowed when pairing it.

use crate::db::{optional, Tx};
use crate::error::{RpcError, R};
use crate::params::{parse_json, P};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

/// Kinds a device may run unless the owner says otherwise when pairing. Desktop control of a
/// remote machine is opt-in.
pub const DEFAULT_KINDS: [&str; 5] = ["api", "research", "communication", "development", "browser"];

pub const SCHEMA: &str = r#"
    CREATE TABLE remote_devices (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, kinds TEXT NOT NULL,
      created_at INTEGER NOT NULL, last_seen INTEGER, revoked_at INTEGER
    );
"#;

#[derive(Debug, Clone)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub kinds: Vec<String>,
}

impl Device {
    pub fn prefix(&self) -> String {
        format!("{}/", self.id)
    }
}

pub fn hash_token(token: &str) -> String {
    hex(aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, token.as_bytes()).as_ref())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Issues a device token. The token is returned once and never stored.
pub fn pair(tx: &mut Tx, p: P, fingerprint: &str, port: Option<u16>) -> R<Value> {
    let name = crate::util::truncate(p.str("name")?.trim(), 64);
    if name.is_empty() {
        return Err(RpcError::bad("name is required"));
    }
    let mut kinds = p.strs("kinds");
    if kinds.is_empty() {
        kinds = DEFAULT_KINDS.iter().map(|s| s.to_string()).collect();
    }
    if kinds.iter().any(|k| k.is_empty() || k.len() > 64) {
        return Err(RpcError::bad("kinds must be short names"));
    }
    let id = crate::util::new_id("dev");
    let token = crate::util::random_token();
    tx.c.execute(
        "INSERT INTO remote_devices (id, name, token_hash, kinds, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![id, name, hash_token(&token), json!(kinds).to_string(), tx.now],
    )?;
    tx.emit("remote.paired", None, json!({ "id": id, "name": name, "kinds": kinds }))?;
    Ok(json!({ "device_id": id, "name": name, "kinds": kinds, "token": token, "fingerprint": fingerprint, "port": port, "host": p.opt_str("host") }))
}

pub fn list(c: &Connection) -> R<Value> {
    let rows: Vec<Value> = c
        .prepare("SELECT id, name, kinds, created_at, last_seen, revoked_at FROM remote_devices ORDER BY created_at DESC LIMIT 200")?
        .query_map([], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?, "kinds": parse_json(r.get(2)?),
                "created_at": r.get::<_, i64>(3)?, "last_seen": r.get::<_, Option<i64>>(4)?, "revoked_at": r.get::<_, Option<i64>>(5)?,
            }))
        })?
        .collect::<Result<_, _>>()?;
    Ok(json!(rows))
}

/// Revokes a device: its token stops working, its workers are stopped and the tasks they held go
/// back to the queue (in-flight actions become uncertain, as after any crash). The server also
/// closes its open connections.
pub fn revoke(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?.to_string();
    let changed = tx.c.execute("UPDATE remote_devices SET revoked_at = ?1 WHERE id = ?2 AND revoked_at IS NULL", params![tx.now, id])?;
    if changed == 0 {
        let exists: Option<String> = optional(tx.c.query_row("SELECT id FROM remote_devices WHERE id = ?1", params![id], |r| r.get(0)))?;
        return match exists {
            Some(_) => Ok(json!({ "id": id, "revoked": false, "already": true })),
            None => Err(RpcError::not_found(format!("device {id}"))),
        };
    }
    let pattern = format!("{}/%", like_escape(&id));
    let workers: Vec<String> = tx
        .c
        .prepare("SELECT id FROM workers WHERE id LIKE ?1 ESCAPE '\\'")?
        .query_map(params![pattern], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    for w in &workers {
        tx.c.execute("UPDATE workers SET status = 'stopped', last_seen = ?1 WHERE id = ?2", params![tx.now, w])?;
        tx.emit("worker.offline", None, json!({ "id": w, "reason": "revoked" }))?;
    }
    let requeued = tx.c.execute(
        "UPDATE tasks SET lease_expires = ?1 WHERE lease_owner LIKE ?2 ESCAPE '\\' AND status IN ('running', 'waiting')",
        params![tx.now - 1, pattern],
    )?;
    // Subtasks the device created could run only there; they end with it.
    let confined: Vec<String> = tx
        .c
        .prepare("SELECT id FROM tasks WHERE json_extract(requirements, '$.device') = ?1 AND status NOT IN ('completed', 'failed', 'cancelled')")?
        .query_map(params![id], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    for t in &confined {
        let live: bool = tx.c.query_row("SELECT status NOT IN ('completed', 'failed', 'cancelled') FROM tasks WHERE id = ?1", params![t], |r| r.get(0))?;
        if live {
            crate::store::tasks::finish_cancel(tx, t, "the device that created it was revoked")?;
        }
    }
    tx.emit("remote.revoked", None, json!({ "id": id, "workers": workers.len(), "tasks": requeued, "cancelled": confined.len() }))?;
    Ok(json!({ "id": id, "revoked": true, "workers_stopped": workers.len(), "tasks_requeued": requeued, "tasks_cancelled": confined.len() }))
}

fn like_escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
}

/// The device a token belongs to, unless it was revoked.
pub fn authenticate(tx: &mut Tx, token: &str) -> R<Option<Device>> {
    if token.len() < 32 || token.len() > 256 {
        return Ok(None);
    }
    let row: Option<(String, String, Option<String>)> = optional(tx.c.query_row(
        "SELECT id, name, kinds FROM remote_devices WHERE token_hash = ?1 AND revoked_at IS NULL",
        params![hash_token(token)],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    ))?;
    let Some((id, name, kinds)) = row else { return Ok(None) };
    tx.c.execute("UPDATE remote_devices SET last_seen = ?1 WHERE id = ?2", params![tx.now, id])?;
    tx.emit("remote.connected", None, json!({ "id": id, "name": name }))?;
    let kinds = P(&json!({ "k": parse_json(kinds) })).strs("k");
    Ok(Some(Device { id, name, kinds }))
}

pub fn still_valid(c: &Connection, device: &str) -> R<bool> {
    let revoked: Option<Option<i64>> = optional(c.query_row("SELECT revoked_at FROM remote_devices WHERE id = ?1", params![device], |r| r.get(0)))?;
    Ok(matches!(revoked, Some(None)))
}

/// Methods a remote device may call at all; `check` then limits each to the device's own work.
pub const ALLOWED: [&str; 34] = [
    "ping",
    "worker.register", "worker.heartbeat", "worker.goodbye",
    "task.lease", "task.heartbeat", "task.checkpoint", "task.complete", "task.fail", "task.cancelled", "task.release",
    "task.block", "task.unblock", "task.get", "task.create_graph", "task.wait", "task.message",
    "lock.acquire", "lock.renew", "lock.release",
    "journal.begin", "journal.update", "journal.verify", "journal.reconcile", "journal.list", "journal.get",
    "authz.check", "approval.wait",
    "event.publish", "event.subscribe",
    "metrics.record", "conversation.append", "conversation.get",
    "item.upsert",
];

fn deny(msg: impl Into<String>) -> RpcError {
    RpcError::forbidden(msg)
}

fn lease_owner(c: &Connection, task: &str) -> R<Option<String>> {
    Ok(optional(c.query_row("SELECT lease_owner FROM tasks WHERE id = ?1", params![task], |r| r.get::<_, Option<String>>(0)))?.flatten())
}

fn parent_of(c: &Connection, task: &str) -> R<Option<String>> {
    Ok(optional(c.query_row("SELECT parent_id FROM tasks WHERE id = ?1", params![task], |r| r.get::<_, Option<String>>(0)))?.flatten())
}

/// Checks that a remote device's call stays within its own work.
pub fn check(c: &Connection, d: &Device, method: &str, p: P) -> R<()> {
    if !ALLOWED.contains(&method) {
        return Err(deny(format!("{method} is not available to remote devices")));
    }
    let pre = d.prefix();
    let mine = |s: Option<&str>, what: &str| -> R<()> {
        match s {
            Some(v) if v.starts_with(&pre) && v.len() > pre.len() => Ok(()),
            _ => Err(deny(format!("{what} must start with {pre}"))),
        }
    };
    let holds = |task: Option<&str>| -> R<()> {
        let task = task.ok_or_else(|| RpcError::bad("task_id is required for remote devices"))?;
        match lease_owner(c, task)? {
            Some(o) if o.starts_with(&pre) => Ok(()),
            _ => Err(deny(format!("task {task} is not held by this device"))),
        }
    };
    // A task this device holds, or a subtask of one (which it created and may watch).
    let reaches = |task: &str| -> R<()> {
        if holds(Some(task)).is_ok() {
            return Ok(());
        }
        match parent_of(c, task)? {
            Some(parent) if holds(Some(&parent)).is_ok() => Ok(()),
            _ => Err(deny(format!("task {task} is not this device's"))),
        }
    };
    let kinds_ok = |kinds: &[String]| -> R<()> {
        if d.kinds.iter().any(|k| k == "*") {
            return Ok(());
        }
        if kinds.is_empty() || kinds.iter().any(|k| k == "*" || !d.kinds.contains(k)) {
            return Err(deny(format!("this device may run only: {}", d.kinds.join(", "))));
        }
        Ok(())
    };
    match method {
        "ping" => Ok(()),
        "worker.register" => {
            mine(p.opt_str("id"), "worker id")?;
            kinds_ok(&p.strs("kinds"))
        }
        "worker.heartbeat" | "worker.goodbye" => mine(p.opt_str("id"), "worker id"),
        "task.lease" => {
            mine(p.opt_str("worker_id"), "worker_id")?;
            kinds_ok(&p.strs("kinds"))
        }
        "task.heartbeat" | "task.checkpoint" | "task.complete" | "task.fail" | "task.cancelled" | "task.release" | "task.block" | "task.unblock" => {
            // The store also requires worker_id to be the task's current lease holder.
            mine(p.opt_str("worker_id"), "worker_id")
        }
        "task.get" => reaches(p.str("id")?),
        "task.create_graph" => {
            let parent = p.opt_str("parent_id");
            holds(parent)?;
            let nodes = match p.get("tasks") {
                Some(Value::Array(a)) => a.clone(),
                _ => return Err(RpcError::bad("tasks must be an array")),
            };
            let refs: Vec<String> = nodes.iter().filter_map(|n| n.get("ref").and_then(Value::as_str).map(str::to_string)).collect();
            for n in &nodes {
                let n = P(n);
                if n.opt_str("parent_id").is_some_and(|x| Some(x) != parent) {
                    return Err(deny("subtasks must belong to the task this device holds"));
                }
                kinds_ok(&[n.str("kind")?.to_string()])?;
                let physical = n.get("input").and_then(|i| i.get("display")).and_then(Value::as_str) == Some("physical");
                let local = n.get("requirements").and_then(|r| r.get("local")).is_some_and(|v| v == &json!(true) || v == &json!(1));
                if physical || local {
                    return Err(deny("a device cannot create tasks for the owner's screen or kept local"));
                }
                for dep in n.strs("deps") {
                    if !refs.contains(&dep) {
                        reaches(&dep)?;
                    }
                }
            }
            Ok(())
        }
        "task.wait" => {
            for id in p.strs("ids") {
                reaches(&id)?;
            }
            Ok(())
        }
        "task.message" => {
            let from = p.opt_str("from_task_id");
            holds(from)?;
            let from = from.unwrap_or_default();
            let to = p.str("to_task_id")?;
            let (to_parent, from_parent) = (parent_of(c, to)?, parent_of(c, from)?);
            let related = to_parent.as_deref() == Some(from) || from_parent.as_deref() == Some(to) || (to_parent.is_some() && to_parent == from_parent);
            if related {
                Ok(())
            } else {
                Err(deny("remote devices may message only the parent, subtasks or sibling subtasks of their own tasks"))
            }
        }
        "lock.acquire" => {
            mine(p.opt_str("holder"), "lock holder")?;
            holds(p.opt_str("task_id"))?;
            let resources = p.strs("resources");
            if resources.is_empty() {
                mine(p.opt_str("resource"), "lock resource")
            } else {
                resources.iter().try_for_each(|r| mine(Some(r), "lock resource"))
            }
        }
        "lock.renew" | "lock.release" => {
            mine(p.opt_str("holder"), "lock holder")?;
            mine(p.opt_str("resource"), "lock resource")
        }
        "journal.begin" => {
            if let Some(w) = p.opt_str("worker_id") {
                mine(Some(w), "worker_id")?;
            }
            holds(p.opt_str("task_id"))
        }
        "journal.update" | "journal.verify" | "journal.reconcile" | "journal.get" => {
            let id = p.str("id")?;
            let task: Option<Option<String>> = optional(c.query_row("SELECT task_id FROM actions WHERE id = ?1", params![id], |r| r.get(0)))?;
            match task {
                Some(Some(t)) => holds(Some(&t)),
                Some(None) => Err(deny("this action belongs to no task")),
                None => Err(RpcError::not_found(format!("action {id}"))),
            }
        }
        "journal.list" | "authz.check" | "metrics.record" => holds(p.opt_str("task_id")),
        "approval.wait" => {
            let id = p.str("id")?;
            let task: Option<Option<String>> = optional(c.query_row("SELECT task_id FROM approvals WHERE id = ?1", params![id], |r| r.get(0)))?;
            match task {
                Some(Some(t)) => holds(Some(&t)),
                _ => Err(deny("this approval is not this device's")),
            }
        }
        "event.publish" => {
            let kind = p.str("type")?;
            if !kind.starts_with("agent.") {
                return Err(deny("remote devices publish only agent.* events"));
            }
            holds(p.opt_str("task_id"))
        }
        // The server also narrows the subscription to messages for that task.
        "event.subscribe" => holds(p.opt_str("task_id")),
        "conversation.append" => {
            holds(p.opt_str("task_id"))?;
            if let Some(conv) = p.opt_str("conversation_id") {
                let task: Option<Option<String>> = optional(c.query_row("SELECT task_id FROM conversations WHERE id = ?1", params![conv], |r| r.get(0)))?;
                if let Some(t) = task {
                    if t.as_deref() != p.opt_str("task_id") {
                        reaches(t.as_deref().unwrap_or(""))?;
                    }
                }
            }
            Ok(())
        }
        "conversation.get" => {
            let id = p.str("id")?;
            let task: Option<Option<String>> = optional(c.query_row("SELECT task_id FROM conversations WHERE id = ?1", params![id], |r| r.get(0)))?;
            match task {
                Some(Some(t)) => reaches(&t),
                _ => Err(deny("this conversation is not this device's")),
            }
        }
        "item.upsert" => {
            let source = p.str("source")?;
            match source.strip_prefix("task:") {
                Some(t) => holds(Some(t)),
                None => Err(deny("remote devices add items only as task:<their task>")),
            }
        }
        _ => Err(deny(format!("{method} is not available to remote devices"))),
    }
}
