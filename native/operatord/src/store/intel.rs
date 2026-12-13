//! The problem-solving layer's durable state: permanent objectives, problems (detected once by
//! fingerprint, then triaged, planned, executed, verified, resolved and monitored for
//! recurrence), the versioned skill library, and measured outcomes.
//!
//! Preparing is not solving: work that only produced something for the owner (a plan, a draft, a
//! report) leaves a problem `prepared` and still open. Only verification with evidence from the
//! world (the source no longer shows it, CI passed, the calendar changed, the message was
//! delivered, a transaction appeared...) can resolve it, and that rule is enforced here.
//!
//! Problems are leased like tasks, so two engines (or one restarted mid-way) never act on the
//! same problem twice, and every transition is checked against the lifecycle here rather than
//! trusted from the caller.

use crate::db::{optional, Tx};
use crate::error::{RpcError, R};
use crate::params::{parse_json, P};
use crate::store::{authz, items};
use crate::util::truncate;
use rusqlite::{params, Connection, Row};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

pub const SCHEMA: &str = r#"
    CREATE TABLE objectives (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, key TEXT NOT NULL UNIQUE, area TEXT NOT NULL, detail TEXT, entity_id TEXT,
      priority REAL NOT NULL DEFAULT 0.5, status TEXT NOT NULL, cadence_ms INTEGER NOT NULL DEFAULT 0, generators TEXT,
      success TEXT, progress TEXT, proposed_by TEXT, last_run INTEGER, next_run INTEGER, runs INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX objectives_due ON objectives(status, next_run);
    CREATE TABLE problems (
      id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL UNIQUE, module TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
      detail TEXT, evidence TEXT, entity_ids TEXT, objective_id TEXT, item_id TEXT, importance REAL NOT NULL, urgency REAL NOT NULL,
      score REAL NOT NULL, due_at INTEGER, status TEXT NOT NULL, plan TEXT, task_ids TEXT, verification TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, occurrences INTEGER NOT NULL DEFAULT 1, lease_owner TEXT, lease_expires INTEGER,
      next_check INTEGER, monitor_until INTEGER, resolved_at INTEGER, history TEXT, last_seen INTEGER NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX problems_status ON problems(status, score DESC);
    CREATE TABLE skills (
      id TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, module TEXT NOT NULL, status TEXT NOT NULL,
      trigger TEXT, prerequisites TEXT, steps TEXT NOT NULL, verification TEXT, failure_conditions TEXT, recovery TEXT,
      authorization TEXT, source TEXT NOT NULL, notes TEXT, runs INTEGER NOT NULL DEFAULT 0, successes INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0, total_minutes REAL NOT NULL DEFAULT 0, last_run INTEGER, last_failure TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (id, version)
    );
    CREATE INDEX skills_module ON skills(module, status);
    CREATE TABLE outcomes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, module TEXT, problem_id TEXT,
      skill_id TEXT, skill_version INTEGER, objective_id TEXT, task_id TEXT, minutes_saved REAL, money_saved REAL,
      autonomous INTEGER NOT NULL DEFAULT 0, data TEXT
    );
    CREATE INDEX outcomes_kind ON outcomes(kind, at);
    ALTER TABLE automations ADD COLUMN proposed_by TEXT;
    ALTER TABLE automations ADD COLUMN evidence TEXT;
    INSERT INTO objectives (id, title, key, area, detail, priority, status, cadence_ms, generators, success, proposed_by, next_run, created_at, updated_at)
    VALUES
      ('obj_deadlines', 'Never miss a deadline or commitment', 'never miss a deadline or commitment', 'schedule',
       'Watch every deadline, exam and commitment; plan early, flag clashes and recover anything that slips.', 0.8, 'active', 21600000,
       '[{"type":"module","module":"schedule"},{"type":"module","module":"university"}]', '{"metric":"missed_deadlines","target":0}', 'operator',
       0, CAST(strftime('%s','now') AS INTEGER) * 1000, CAST(strftime('%s','now') AS INTEGER) * 1000),
      ('obj_inbox', 'Answer what matters in my inbox', 'answer what matters in my inbox', 'communication',
       'Notice messages from people who matter that are waiting for an answer and prepare replies.', 0.6, 'active', 10800000,
       '[{"type":"module","module":"communication"}]', '{"metric":"unanswered_important","target":0}', 'operator',
       0, CAST(strftime('%s','now') AS INTEGER) * 1000, CAST(strftime('%s','now') AS INTEGER) * 1000),
      ('obj_health', 'Keep my computer and Operator healthy', 'keep my computer and operator healthy', 'maintenance',
       'Disk space, stale downloads, rejected tokens, failing connectors and failing tasks.', 0.5, 'active', 86400000,
       '[{"type":"module","module":"maintenance"}]', '{"metric":"open_maintenance_problems","target":0}', 'operator',
       0, CAST(strftime('%s','now') AS INTEGER) * 1000, CAST(strftime('%s','now') AS INTEGER) * 1000);
"#;

pub const AREAS: [&str; 15] = [
    "university", "career", "communication", "schedule", "finance", "travel", "development", "maintenance", "retrieval",
    "opportunity", "decision", "workflow", "capabilities", "discovery", "life",
];
pub const OPEN: [&str; 8] = ["detected", "triaged", "researching", "planned", "awaiting_owner", "executing", "verifying", "prepared"];

/// Verification checks that look at the world rather than at Operator's own work. A problem is
/// resolved only when at least one of them passed.
pub const WORLD_CHECKS: [&str; 12] =
    ["gone", "item_done", "action", "ci", "calendar", "delivered", "reply", "transaction", "confirmation", "owner_confirmed", "automation", "connector"];

/// Whether a verification has passing evidence from the world.
pub fn world_evidence(v: &Value) -> bool {
    v["ok"] != false
        && v["results"].as_array().map_or(false, |rs| {
            rs.iter().any(|r| r["ok"] == true && r["check"].as_str().map_or(false, |c| WORLD_CHECKS.contains(&c)))
        })
}

fn allowed(from: &str, to: &str) -> bool {
    let next: &[&str] = match from {
        "detected" => &["triaged", "researching", "planned", "awaiting_owner", "dismissed", "failed", "cleared"],
        "triaged" => &["triaged", "researching", "planned", "awaiting_owner", "dismissed", "failed", "cleared"],
        "researching" => &["planned", "awaiting_owner", "failed", "triaged", "cleared"],
        "planned" => &["awaiting_owner", "executing", "failed", "triaged", "planned", "cleared"],
        "awaiting_owner" => &["planned", "executing", "dismissed", "failed", "triaged", "awaiting_owner", "cleared"],
        "executing" => &["verifying", "planned", "failed", "executing"],
        "verifying" => &["resolved", "prepared", "planned", "failed"],
        // Prepared for the owner, still open: the next stage executes it, or the world shows it was done.
        "prepared" => &["planned", "awaiting_owner", "executing", "verifying", "triaged", "failed", "cleared", "prepared"],
        "failed" => &["planned", "triaged"],
        _ => &[],
    };
    next.contains(&to)
}

fn key_of(s: &str) -> String {
    crate::store::world::normalize_key(s)
}

// ------------------------------------------------------------------------------- objectives

const OBJ_COLS: &str = "id, title, area, detail, entity_id, priority, status, cadence_ms, generators, success, progress, proposed_by, last_run, next_run, runs, created_at, updated_at";

fn obj_row(r: &Row) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": r.get::<_, String>(0)?, "title": r.get::<_, String>(1)?, "area": r.get::<_, String>(2)?, "detail": r.get::<_, Option<String>>(3)?,
        "entity_id": r.get::<_, Option<String>>(4)?, "priority": r.get::<_, f64>(5)?, "status": r.get::<_, String>(6)?,
        "cadence_ms": r.get::<_, i64>(7)?, "generators": parse_json(r.get(8)?), "success": parse_json(r.get(9)?),
        "progress": parse_json(r.get(10)?), "proposed_by": r.get::<_, Option<String>>(11)?, "last_run": r.get::<_, Option<i64>>(12)?,
        "next_run": r.get::<_, Option<i64>>(13)?, "runs": r.get::<_, i64>(14)?, "created_at": r.get::<_, i64>(15)?, "updated_at": r.get::<_, i64>(16)?
    }))
}

pub fn objective_get(c: &Connection, id: &str) -> R<Value> {
    optional(c.query_row(&format!("SELECT {OBJ_COLS} FROM objectives WHERE id = ?1"), params![id], obj_row))?
        .ok_or_else(|| RpcError::not_found(format!("no objective {id}")))
}

fn validate_generators(v: &Value) -> R<()> {
    let Value::Array(list) = v else { return Err(RpcError::bad("generators must be a list")) };
    if list.len() > 20 {
        return Err(RpcError::bad("at most 20 generators"));
    }
    for g in list {
        match P(g).str("type")? {
            "module" => {
                P(g).str("module")?;
            }
            "task" => {
                let t = g.get("task").ok_or_else(|| RpcError::bad("a task generator needs task"))?;
                P(t).str("kind")?;
                P(t).str("goal")?;
            }
            other => return Err(RpcError::bad(format!("unknown generator type {other}"))),
        }
    }
    Ok(())
}

fn write_objective(tx: &mut Tx, p: P, status: &str, proposed_by: Option<&str>) -> R<Value> {
    let title = truncate(p.str("title")?.trim(), 300);
    let area = p.opt_str("area").unwrap_or("life");
    if !AREAS.contains(&area) {
        return Err(RpcError::bad(format!("area must be one of {}", AREAS.join(", "))));
    }
    let generators = p.val("generators");
    if !generators.is_null() {
        validate_generators(&generators)?;
    }
    let cadence = p.i64_or("cadence_ms", 0).max(0);
    if cadence > 0 && cadence < 15 * 60_000 {
        return Err(RpcError::bad("cadence_ms must be at least 15 minutes"));
    }
    let key = key_of(&title);
    let existing: Option<String> = match p.opt_str("id") {
        Some(id) => Some(objective_get(tx.c, id)?["id"].as_str().unwrap_or_default().to_string()),
        None => optional(tx.c.query_row("SELECT id FROM objectives WHERE key = ?1", params![key], |r| r.get(0)))?,
    };
    if let Some(id) = existing {
        if proposed_by.is_some() {
            return objective_get(tx.c, &id); // a proposal never rewrites an existing objective
        }
        tx.c.execute(
            "UPDATE objectives SET title = ?1, key = ?2, area = ?3, detail = COALESCE(?4, detail), entity_id = COALESCE(?5, entity_id),
               priority = ?6, status = ?7, cadence_ms = ?8, generators = COALESCE(?9, generators), success = COALESCE(?10, success),
               next_run = CASE WHEN ?8 > 0 AND (next_run IS NULL OR cadence_ms != ?8) THEN ?11 ELSE next_run END, updated_at = ?11 WHERE id = ?12",
            params![title, key, area, p.opt_str("detail"), p.opt_str("entity_id"), p.f64_or("priority", 0.5).clamp(0.0, 1.0), status, cadence,
                    p.json_text("generators"), p.json_text("success"), tx.now, id],
        )?;
        tx.emit("objective.updated", None, json!({ "id": id, "title": title, "status": status }))?;
        return objective_get(tx.c, &id);
    }
    let id = crate::util::new_id("obj");
    tx.c.execute(
        &format!("INSERT INTO objectives (id, key, title, area, detail, entity_id, priority, status, cadence_ms, generators, success, proposed_by, next_run, created_at, updated_at)
                  VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14)"),
        params![id, key, title, area, p.opt_str("detail"), p.opt_str("entity_id"), p.f64_or("priority", 0.5).clamp(0.0, 1.0), status, cadence,
                p.json_text("generators"), p.json_text("success"), proposed_by, if cadence > 0 { Some(tx.now) } else { None }, tx.now],
    )?;
    tx.emit("objective.added", None, json!({ "id": id, "title": title, "area": area, "status": status, "proposed_by": proposed_by }))?;
    objective_get(tx.c, &id)
}

/// objective.upsert (owner): creates or rewrites an objective.
pub fn objective_upsert(tx: &mut Tx, p: P) -> R<Value> {
    let status = p.opt_str("status").unwrap_or("active");
    if !["active", "paused", "achieved", "dropped"].contains(&status) {
        return Err(RpcError::bad("status must be active, paused, achieved or dropped"));
    }
    write_objective(tx, p, status, None)
}

/// objective.propose (agents): files a proposed objective. It becomes active on its own only
/// when the owner's standing rules allow automation of this kind; otherwise the owner decides.
pub fn objective_propose(tx: &mut Tx, p: P) -> R<Value> {
    let source = tx.source.clone();
    let title = p.str("title")?.to_string();
    let goal = p
        .get("generators")
        .and_then(Value::as_array)
        .map(|g| g.iter().filter_map(|x| x["task"]["goal"].as_str()).collect::<Vec<_>>().join(" "))
        .unwrap_or_default();
    let kinds: Vec<String> = p
        .get("generators")
        .and_then(Value::as_array)
        .map(|g| g.iter().filter_map(|x| x["task"]["kind"].as_str().map(String::from)).collect())
        .unwrap_or_default();
    let check = authz::check(
        tx,
        P(&json!({ "category": "automation", "kind": kinds.first().cloned().unwrap_or_default(), "goal": format!("{title} {goal}"),
                   "summary": format!("Operator proposes the objective: {title}"), "default": "ask", "create_approval": false })),
    )?;
    let status = if check["decision"] == "allow" { "active" } else { "proposed" };
    let o = write_objective(tx, p, status, Some(&source))?;
    Ok(json!({ "objective": o, "decision": check["decision"], "reason": check["reason"] }))
}

pub fn objective_list(c: &Connection, p: P) -> R<Value> {
    let statuses = p.strs("status");
    let rows: Vec<Value> = c
        .prepare(&format!("SELECT {OBJ_COLS} FROM objectives ORDER BY priority DESC, created_at"))?
        .query_map([], obj_row)?
        .collect::<Result<_, _>>()?;
    Ok(json!(rows.into_iter().filter(|o| statuses.is_empty() || statuses.iter().any(|s| o["status"] == s.as_str())).collect::<Vec<_>>()))
}

/// objective.claim_due: active objectives whose cadence has come round, each moved to its next
/// run in the same transaction (two engines never run the same objective twice).
pub fn objective_claim_due(tx: &mut Tx, p: P) -> R<Value> {
    let limit = p.i64_or("limit", 10).clamp(1, 100);
    let ids: Vec<(String, i64)> = tx
        .c
        .prepare("SELECT id, cadence_ms FROM objectives WHERE status = 'active' AND cadence_ms > 0 AND COALESCE(next_run, 0) <= ?1 ORDER BY priority DESC LIMIT ?2")?
        .query_map(params![tx.now, limit], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<_, _>>()?;
    let mut out = vec![];
    for (id, cadence) in ids {
        tx.c.execute("UPDATE objectives SET last_run = ?1, next_run = ?2, runs = runs + 1 WHERE id = ?3", params![tx.now, tx.now + cadence, id])?;
        out.push(objective_get(tx.c, &id)?);
    }
    Ok(json!(out))
}

pub fn objective_progress(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let o = objective_get(tx.c, id)?;
    let mut progress: Map<String, Value> = o["progress"].as_object().cloned().unwrap_or_default();
    if let Some(Value::Object(m)) = p.get("progress") {
        for (k, v) in m {
            progress.insert(k.clone(), v.clone());
        }
    }
    progress.insert("updated_at".into(), json!(tx.now));
    if let Some(note) = p.opt_str("note") {
        progress.insert("note".into(), json!(truncate(note, 500)));
    }
    tx.c.execute("UPDATE objectives SET progress = ?1, updated_at = ?2 WHERE id = ?3", params![Value::Object(progress).to_string(), tx.now, id])?;
    tx.emit("objective.progress", None, json!({ "id": id }))?;
    objective_get(tx.c, id)
}

pub fn objective_remove(tx: &mut Tx, p: P) -> R<Value> {
    let n = tx.c.execute("DELETE FROM objectives WHERE id = ?1", params![p.str("id")?])?;
    Ok(json!({ "removed": n > 0 }))
}

// --------------------------------------------------------------------------------- problems

const PB_COLS: &str = "id, fingerprint, module, kind, title, detail, evidence, entity_ids, objective_id, item_id, importance, urgency, score, due_at, status, \
  plan, task_ids, verification, attempts, occurrences, lease_owner, lease_expires, next_check, monitor_until, resolved_at, history, last_seen, created_at, updated_at";

fn pb_row(r: &Row) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": r.get::<_, String>(0)?, "fingerprint": r.get::<_, String>(1)?, "module": r.get::<_, String>(2)?, "kind": r.get::<_, String>(3)?,
        "title": r.get::<_, String>(4)?, "detail": r.get::<_, Option<String>>(5)?, "evidence": parse_json(r.get(6)?),
        "entity_ids": parse_json(r.get(7)?), "objective_id": r.get::<_, Option<String>>(8)?, "item_id": r.get::<_, Option<String>>(9)?,
        "importance": r.get::<_, f64>(10)?, "urgency": r.get::<_, f64>(11)?, "score": r.get::<_, f64>(12)?, "due_at": r.get::<_, Option<i64>>(13)?,
        "status": r.get::<_, String>(14)?, "plan": parse_json(r.get(15)?), "task_ids": parse_json(r.get(16)?), "verification": parse_json(r.get(17)?),
        "attempts": r.get::<_, i64>(18)?, "occurrences": r.get::<_, i64>(19)?, "lease_owner": r.get::<_, Option<String>>(20)?,
        "lease_expires": r.get::<_, Option<i64>>(21)?, "next_check": r.get::<_, Option<i64>>(22)?, "monitor_until": r.get::<_, Option<i64>>(23)?,
        "resolved_at": r.get::<_, Option<i64>>(24)?, "history": parse_json(r.get(25)?), "last_seen": r.get::<_, i64>(26)?,
        "created_at": r.get::<_, i64>(27)?, "updated_at": r.get::<_, i64>(28)?
    }))
}

pub fn problem_get(c: &Connection, id: &str) -> R<Value> {
    optional(c.query_row(&format!("SELECT {PB_COLS} FROM problems WHERE id = ?1"), params![id], pb_row))?
        .ok_or_else(|| RpcError::not_found(format!("no problem {id}")))
}

fn objective_priority(c: &Connection, id: Option<&str>) -> R<f64> {
    Ok(match id {
        Some(id) => optional(c.query_row("SELECT priority FROM objectives WHERE id = ?1 AND status = 'active'", params![id], |r| r.get::<_, f64>(0)))?.unwrap_or(0.3),
        None => 0.3,
    })
}

/// Priority of a problem: what it matters (importance), how soon (urgency), and how much the
/// objective it serves matters to the owner.
pub fn problem_score(importance: f64, urgency: f64, objective: f64) -> f64 {
    ((0.5 * importance + 0.35 * urgency + 0.15 * objective) * 1000.0).round() / 1000.0
}

fn push_history(c: &Connection, id: &str, entry: Value) -> R<()> {
    let h: Option<String> = c.query_row("SELECT history FROM problems WHERE id = ?1", params![id], |r| r.get(0))?;
    let mut list = parse_json(h).as_array().cloned().unwrap_or_default();
    list.push(entry);
    let start = list.len().saturating_sub(60);
    c.execute("UPDATE problems SET history = ?1 WHERE id = ?2", params![Value::Array(list[start..].to_vec()).to_string(), id])?;
    Ok(())
}

fn record_outcome(tx: &mut Tx, kind: &str, problem: &Value, extra: Value) -> R<()> {
    let p = P(&extra);
    tx.c.execute(
        "INSERT INTO outcomes (at, kind, module, problem_id, skill_id, skill_version, objective_id, task_id, minutes_saved, money_saved, autonomous, data,
           minutes_confirmed, money_confirmed, evidence)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
        params![tx.now, kind, problem["module"].as_str(), problem["id"].as_str(), p.opt_str("skill_id"), p.opt_i64("skill_version"),
                problem["objective_id"].as_str(), p.opt_str("task_id"), p.opt_f64("minutes_saved"), p.opt_f64("money_saved"),
                p.bool_or("autonomous", false) as i64, p.json_text("data"), p.opt_f64("minutes_confirmed"), p.opt_f64("money_confirmed"),
                p.json_text("evidence").map(|e| truncate(&e, 4000))],
    )?;
    tx.emit("outcome.recorded", None, json!({ "kind": kind, "module": problem["module"], "problem_id": problem["id"] }))?;
    Ok(())
}

/// Whether the item a report rests on has not changed since `at` (every upsert or update stamps it).
fn observed_before(c: &Connection, item_id: Option<&str>, at: Option<i64>) -> R<bool> {
    let (Some(item), Some(at)) = (item_id, at) else { return Ok(false) };
    let updated: Option<i64> = optional(c.query_row("SELECT updated_at FROM items WHERE id = ?1", params![item], |r| r.get(0)))?;
    Ok(updated.map_or(false, |u| u <= at))
}

/// problem.report: a detector saw a problem, risk or opportunity. Known fingerprints update the
/// open problem; a resolved one that comes back is a recurrence; a dismissed one stays dismissed.
pub fn problem_report(tx: &mut Tx, p: P) -> R<Value> {
    let fingerprint = truncate(p.str("fingerprint")?, 300);
    let module = p.str("module")?;
    if !AREAS.contains(&module) {
        return Err(RpcError::bad(format!("module must be one of {}", AREAS.join(", "))));
    }
    let kind = p.opt_str("kind").unwrap_or("problem");
    if !["problem", "risk", "opportunity"].contains(&kind) {
        return Err(RpcError::bad("kind must be problem, risk or opportunity"));
    }
    let title = truncate(p.str("title")?, 300);
    let importance = p.f64_or("importance", 0.5).clamp(0.0, 1.0);
    let due_at = p.opt_i64("due_at");
    let urgency = p.opt_f64("urgency").map(|u| u.clamp(0.0, 1.0)).unwrap_or_else(|| items::urgency(due_at, tx.now));
    let objective_id = p.opt_str("objective_id");
    let score = problem_score(importance, urgency, objective_priority(tx.c, objective_id)?);
    let evidence = p.json_text("evidence").map(|e| truncate(&e, 8000));
    let existing: Option<Value> = optional(tx.c.query_row(&format!("SELECT {PB_COLS} FROM problems WHERE fingerprint = ?1"), params![fingerprint], pb_row))?;
    if let Some(e) = existing {
        let id = e["id"].as_str().unwrap_or_default().to_string();
        let status = e["status"].as_str().unwrap_or_default().to_string();
        let refresh = |tx: &mut Tx| -> R<()> {
            tx.c.execute(
                "UPDATE problems SET title = ?1, detail = COALESCE(?2, detail), evidence = COALESCE(?3, evidence), importance = ?4, urgency = ?5,
                   score = ?6, due_at = COALESCE(?7, due_at), objective_id = COALESCE(?8, objective_id), item_id = COALESCE(?9, item_id),
                   entity_ids = COALESCE(?10, entity_ids), last_seen = ?11, updated_at = ?11 WHERE id = ?12",
                params![title, p.opt_str("detail").map(|d| truncate(d, 4000)), evidence, importance, urgency, score, due_at, objective_id,
                        p.opt_str("item_id"), p.json_text("entity_ids"), tx.now, id],
            )?;
            Ok(())
        };
        if OPEN.contains(&status.as_str()) {
            refresh(tx)?;
            return Ok(json!({ "problem": problem_get(tx.c, &id)?, "created": false, "recurred": false }));
        }
        let reopen = match status.as_str() {
            // A solution that prepared the owner (a plan, a draft) leaves the situation in place
            // until they act: seeing it again is expected, not a recurrence.
            // A detector re-reading the item it saw before the resolution has observed nothing
            // new (a connector that has not synced since CI passed, say): that is not the problem
            // coming back. A real recurrence arrives with a fresh observation.
            "resolved" => e["plan"]["persists"] != true && !observed_before(tx.c, p.opt_str("item_id"), e["resolved_at"].as_i64())?,
            "failed" => e["next_check"].as_i64().map_or(true, |t| t <= tx.now),
            "cleared" => true, // it went away before Operator acted, and is back
            _ => false, // dismissed: the owner said no
        };
        if !reopen {
            tx.c.execute("UPDATE problems SET last_seen = ?1 WHERE id = ?2", params![tx.now, id])?;
            return Ok(json!({ "problem": problem_get(tx.c, &id)?, "created": false, "recurred": false }));
        }
        refresh(tx)?;
        let recurred = status == "resolved";
        let within = recurred && e["monitor_until"].as_i64().map_or(false, |m| tx.now <= m);
        tx.c.execute(
            "UPDATE problems SET status = 'detected', occurrences = occurrences + ?1, lease_owner = NULL, lease_expires = NULL, next_check = NULL,
               verification = NULL WHERE id = ?2",
            params![recurred as i64, id],
        )?;
        push_history(tx.c, &id, json!({ "at": tx.now, "from": status, "to": "detected", "note": if recurred { "came back" } else { "detected again after failing" } }))?;
        let pb = problem_get(tx.c, &id)?;
        if recurred {
            let plan = e["plan"].clone();
            record_outcome(tx, "recurred", &pb, json!({ "skill_id": plan["skill_id"], "skill_version": plan["skill_version"],
                "data": { "within_monitoring": within, "resolved_at": e["resolved_at"], "occurrences": pb["occurrences"] } }))?;
            tx.emit("problem.recurred", None, json!({ "id": id, "module": module, "title": title, "within_monitoring": within, "occurrences": pb["occurrences"] }))?;
        } else {
            tx.emit("problem.detected", None, json!({ "id": id, "module": module, "kind": kind, "title": title, "score": score, "again": true }))?;
        }
        return Ok(json!({ "problem": pb, "created": false, "recurred": recurred }));
    }
    let id = crate::util::new_id("pb");
    tx.c.execute(
        &format!("INSERT INTO problems (id, fingerprint, module, kind, title, detail, evidence, entity_ids, objective_id, item_id, importance, urgency,
                  score, due_at, status, history, last_seen, created_at, updated_at)
                  VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 'detected', ?15, ?16, ?16, ?16)"),
        params![id, fingerprint, module, kind, title, p.opt_str("detail").map(|d| truncate(d, 4000)), evidence, p.json_text("entity_ids"),
                objective_id, p.opt_str("item_id"), importance, urgency, score, due_at,
                json!([{ "at": tx.now, "to": "detected", "by": tx.source }]).to_string(), tx.now],
    )?;
    tx.emit("problem.detected", None, json!({ "id": id, "module": module, "kind": kind, "title": title, "score": score }))?;
    Ok(json!({ "problem": problem_get(tx.c, &id)?, "created": true, "recurred": false }))
}

/// problem.claim: leases the highest-priority problems in the given states that nobody holds
/// and whose next check has come, for `ttl_ms`.
pub fn problem_claim(tx: &mut Tx, p: P) -> R<Value> {
    let owner = p.str("owner")?;
    let ttl = p.i64_or("ttl_ms", 120_000).clamp(5_000, 3_600_000);
    let limit = p.i64_or("limit", 1).clamp(1, 50) as usize;
    let statuses = { let s = p.strs("statuses"); if s.is_empty() { vec!["detected".to_string(), "triaged".to_string(), "planned".to_string()] } else { s } };
    let only = p.opt_str("id");
    let rows: Vec<Value> = tx
        .c
        .prepare(&format!("SELECT {PB_COLS} FROM problems WHERE (lease_owner IS NULL OR lease_expires < ?1 OR lease_owner = ?2)
                           AND COALESCE(next_check, 0) <= ?1 ORDER BY score DESC, created_at LIMIT 500"))?
        .query_map(params![tx.now, owner], pb_row)?
        .collect::<Result<_, _>>()?;
    let mut out = vec![];
    for pb in rows {
        if out.len() >= limit {
            break;
        }
        if !statuses.iter().any(|s| pb["status"] == s.as_str()) || only.map_or(false, |id| pb["id"] != id) {
            continue;
        }
        let id = pb["id"].as_str().unwrap_or_default().to_string();
        tx.c.execute("UPDATE problems SET lease_owner = ?1, lease_expires = ?2 WHERE id = ?3", params![owner, tx.now + ttl, id])?;
        out.push(problem_get(tx.c, &id)?);
    }
    Ok(json!(out))
}

fn held(tx: &Tx, pb: &Value, owner: &str) -> R<()> {
    match pb["lease_owner"].as_str() {
        Some(o) if o != owner && pb["lease_expires"].as_i64().unwrap_or(0) >= tx.now => {
            Err(RpcError::new("conflict", format!("problem {} is being handled by {o}", pb["id"].as_str().unwrap_or_default())))
        }
        _ => Ok(()),
    }
}

/// problem.transition: moves a problem along its lifecycle (checked here) and stores what the
/// step produced: plan, task ids, verification, next check, monitoring window.
pub fn problem_transition(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let owner = p.str("owner")?;
    let to = p.str("to")?;
    let pb = problem_get(tx.c, id)?;
    held(tx, &pb, owner)?;
    let from = pb["status"].as_str().unwrap_or_default().to_string();
    if !allowed(&from, to) {
        return Err(RpcError::bad(format!("a problem cannot go from {from} to {to}")));
    }
    if to == "resolved" {
        let v = p.get("verification").filter(|v| !v.is_null()).unwrap_or(&pb["verification"]);
        if !world_evidence(v) {
            return Err(RpcError::bad(format!(
                "a problem is resolved only on evidence from the world (a passing {} check): a plan, a draft, a report or an agent's claim prepares it, which is status prepared",
                WORLD_CHECKS.join(", ")
            )));
        }
    }
    let next_check = p.opt_i64("next_check");
    let monitor = if to == "resolved" { Some(tx.now + p.i64_or("monitor_ms", 14 * 86_400_000).clamp(0, 365 * 86_400_000)) } else { None };
    let release = p.bool_or("release", ["resolved", "failed", "dismissed", "cleared", "awaiting_owner"].contains(&to) || next_check.is_some());
    tx.c.execute(
        "UPDATE problems SET status = ?1, plan = COALESCE(?2, plan), task_ids = COALESCE(?3, task_ids), verification = COALESCE(?4, verification),
           next_check = ?5, monitor_until = COALESCE(?6, monitor_until), resolved_at = CASE WHEN ?1 = 'resolved' THEN ?7 ELSE resolved_at END,
           attempts = attempts + ?8, lease_owner = CASE WHEN ?9 THEN NULL ELSE lease_owner END,
           lease_expires = CASE WHEN ?9 THEN NULL ELSE lease_expires END, updated_at = ?7 WHERE id = ?10",
        params![to, p.json_text("plan"), p.json_text("task_ids"), p.json_text("verification"), next_check, monitor, tx.now,
                p.bool_or("attempt", false) as i64, release, id],
    )?;
    push_history(tx.c, id, json!({ "at": tx.now, "from": from, "to": to, "by": owner, "note": p.opt_str("note").map(|n| truncate(n, 300)) }))?;
    let out = problem_get(tx.c, id)?;
    tx.emit("problem.transition", None, json!({ "id": id, "module": out["module"], "from": from, "to": to, "title": out["title"] }))?;
    if to == "resolved" || to == "failed" {
        tx.emit(&format!("problem.{to}"), None, json!({ "id": id, "module": out["module"], "title": out["title"], "attempts": out["attempts"] }))?;
    }
    Ok(out)
}

pub fn problem_release(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let pb = problem_get(tx.c, id)?;
    held(tx, &pb, p.str("owner")?)?;
    tx.c.execute("UPDATE problems SET lease_owner = NULL, lease_expires = NULL, next_check = COALESCE(?1, next_check) WHERE id = ?2", params![p.opt_i64("next_check"), id])?;
    problem_get(tx.c, id)
}

/// problem.dismiss (owner): the owner does not want this handled. Detectors reporting it again
/// leave it dismissed, and the engine learns to weigh such problems lower.
pub fn problem_dismiss(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let pb = problem_get(tx.c, id)?;
    let from = pb["status"].as_str().unwrap_or_default().to_string();
    tx.c.execute("UPDATE problems SET status = 'dismissed', lease_owner = NULL, lease_expires = NULL, updated_at = ?1 WHERE id = ?2", params![tx.now, id])?;
    push_history(tx.c, id, json!({ "at": tx.now, "from": from, "to": "dismissed", "by": "owner", "note": p.opt_str("reason") }))?;
    tx.emit("problem.dismissed", None, json!({ "id": id, "module": pb["module"], "kind": pb["kind"], "title": pb["title"], "from": from, "reason": p.opt_str("reason") }))?;
    problem_get(tx.c, id)
}

/// problem.reopen (owner): brings back a dismissed or failed problem.
pub fn problem_reopen(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let pb = problem_get(tx.c, id)?;
    let from = pb["status"].as_str().unwrap_or_default().to_string();
    if OPEN.contains(&from.as_str()) {
        return Ok(pb);
    }
    tx.c.execute("UPDATE problems SET status = 'detected', next_check = NULL, lease_owner = NULL, lease_expires = NULL, updated_at = ?1 WHERE id = ?2", params![tx.now, id])?;
    push_history(tx.c, id, json!({ "at": tx.now, "from": from, "to": "detected", "by": "owner" }))?;
    tx.emit("problem.detected", None, json!({ "id": id, "module": pb["module"], "kind": pb["kind"], "title": pb["title"], "score": pb["score"], "reopened": true }))?;
    problem_get(tx.c, id)
}

pub fn problem_list(c: &Connection, p: P) -> R<Value> {
    let statuses = p.strs("status");
    let open = p.bool_or("open", statuses.is_empty());
    let modules = p.strs("modules");
    let limit = p.i64_or("limit", 100).clamp(1, 1000) as usize;
    let since = p.opt_i64("since");
    let rows: Vec<Value> = c
        .prepare(&format!("SELECT {PB_COLS} FROM problems ORDER BY score DESC, updated_at DESC LIMIT 5000"))?
        .query_map([], pb_row)?
        .collect::<Result<_, _>>()?;
    Ok(json!(rows
        .into_iter()
        .filter(|pb| {
            let s = pb["status"].as_str().unwrap_or_default();
            (statuses.is_empty() || statuses.iter().any(|x| x == s)) && (!open || OPEN.contains(&s) || !statuses.is_empty())
        })
        .filter(|pb| modules.is_empty() || modules.iter().any(|m| pb["module"] == m.as_str()))
        .filter(|pb| since.map_or(true, |t| pb["updated_at"].as_i64().unwrap_or(0) >= t))
        .take(limit)
        .collect::<Vec<_>>()))
}

// ----------------------------------------------------------------------------------- skills

const SK_COLS: &str = "id, version, name, module, status, trigger, prerequisites, steps, verification, failure_conditions, recovery, authorization, \
  source, notes, runs, successes, failures, total_minutes, last_run, last_failure, created_at, updated_at";

fn sk_row(r: &Row) -> rusqlite::Result<Value> {
    let runs: i64 = r.get(14)?;
    let successes: i64 = r.get(15)?;
    Ok(json!({
        "id": r.get::<_, String>(0)?, "version": r.get::<_, i64>(1)?, "name": r.get::<_, String>(2)?, "module": r.get::<_, String>(3)?,
        "status": r.get::<_, String>(4)?, "trigger": parse_json(r.get(5)?), "prerequisites": parse_json(r.get(6)?), "steps": parse_json(r.get(7)?),
        "verification": parse_json(r.get(8)?), "failure_conditions": parse_json(r.get(9)?), "recovery": parse_json(r.get(10)?),
        "authorization": parse_json(r.get(11)?), "source": r.get::<_, String>(12)?, "notes": r.get::<_, Option<String>>(13)?,
        "runs": runs, "successes": successes, "failures": r.get::<_, i64>(16)?, "total_minutes": r.get::<_, f64>(17)?,
        "success_rate": if runs > 0 { json!((successes as f64 / runs as f64 * 100.0).round() / 100.0) } else { Value::Null },
        "last_run": r.get::<_, Option<i64>>(18)?, "last_failure": r.get::<_, Option<String>>(19)?, "created_at": r.get::<_, i64>(20)?,
        "updated_at": r.get::<_, i64>(21)?
    }))
}

pub fn skill_get(c: &Connection, p: P) -> R<Value> {
    let id = p.str("id")?;
    let found = match p.opt_i64("version") {
        Some(v) => optional(c.query_row(&format!("SELECT {SK_COLS} FROM skills WHERE id = ?1 AND version = ?2"), params![id, v], sk_row))?,
        None => optional(c.query_row(
            &format!("SELECT {SK_COLS} FROM skills WHERE id = ?1 AND status != 'retired' ORDER BY version DESC LIMIT 1"),
            params![id],
            sk_row,
        ))?,
    };
    let mut s = found.ok_or_else(|| RpcError::not_found(format!("no skill {id}")))?;
    let versions: Vec<i64> = c.prepare("SELECT version FROM skills WHERE id = ?1 ORDER BY version")?.query_map(params![id], |r| r.get(0))?.collect::<Result<_, _>>()?;
    s["versions"] = json!(versions);
    Ok(s)
}

/// skill.put: a new version of a skill (the first version when the id is new). Earlier versions
/// stay, with their own statistics, so a regression can be traced to the version that caused it.
pub fn skill_put(tx: &mut Tx, p: P) -> R<Value> {
    let name = truncate(p.str("name")?.trim(), 200);
    let module = p.str("module")?;
    if !AREAS.contains(&module) {
        return Err(RpcError::bad(format!("module must be one of {}", AREAS.join(", "))));
    }
    let steps = p.val("steps");
    if !steps.as_array().map_or(false, |a| !a.is_empty() && a.len() <= 30) {
        return Err(RpcError::bad("steps must be a list of 1 to 30 steps"));
    }
    let id = p.opt_str("id").map(str::to_string).unwrap_or_else(|| format!("skill_{}", key_of(&name).replace(' ', "_").chars().take(60).collect::<String>()));
    let status = p.opt_str("status").unwrap_or("active");
    if !["active", "proposed"].contains(&status) {
        return Err(RpcError::bad("a new skill version is active or proposed"));
    }
    let text = [p.json_text("steps"), p.json_text("prerequisites"), p.json_text("recovery")].iter().flatten().cloned().collect::<Vec<_>>().join(" ");
    if crate::store::memory::looks_secret(&text) {
        return Err(RpcError::bad("skills cannot contain secrets"));
    }
    let version: i64 = tx.c.query_row("SELECT COALESCE(MAX(version), 0) + 1 FROM skills WHERE id = ?1", params![id], |r| r.get(0))?;
    tx.c.execute(
        &format!("INSERT INTO skills ({SK_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 0, 0, 0, 0, NULL, NULL, ?15, ?15)"),
        params![id, version, name, module, status, p.json_text("trigger"), p.json_text("prerequisites"), steps.to_string(), p.json_text("verification"),
                p.json_text("failure_conditions"), p.json_text("recovery"), p.json_text("authorization"), tx.source, p.opt_str("notes").map(|n| truncate(n, 2000)), tx.now],
    )?;
    tx.emit("skill.added", None, json!({ "id": id, "version": version, "name": name, "module": module, "status": status }))?;
    skill_get(tx.c, P(&json!({ "id": id, "version": version })))
}

/// skill.list: the newest usable version of each skill (or every version with all_versions).
pub fn skill_list(c: &Connection, p: P) -> R<Value> {
    let modules = p.strs("modules");
    let statuses = p.strs("status");
    let all = p.bool_or("all_versions", false);
    let rows: Vec<Value> = c
        .prepare(&format!("SELECT {SK_COLS} FROM skills ORDER BY id, version DESC"))?
        .query_map([], sk_row)?
        .collect::<Result<_, _>>()?;
    let mut seen = std::collections::HashSet::new();
    let out: Vec<Value> = rows
        .into_iter()
        .filter(|s| modules.is_empty() || modules.iter().any(|m| s["module"] == m.as_str()))
        .filter(|s| if statuses.is_empty() { s["status"] != "retired" } else { statuses.iter().any(|x| s["status"] == x.as_str()) })
        .filter(|s| all || seen.insert(s["id"].as_str().unwrap_or_default().to_string()))
        .collect();
    Ok(json!(out))
}

/// skill.record_run: the outcome of one use of a skill version. A version that fails more often
/// than it works (after three runs) is marked degraded and no longer chosen first.
pub fn skill_record_run(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let version = p.opt_i64("version").ok_or_else(|| RpcError::bad("version is required"))?;
    let ok = p.bool_or("ok", false);
    let n = tx.c.execute(
        "UPDATE skills SET runs = runs + 1, successes = successes + ?1, failures = failures + ?2, total_minutes = total_minutes + ?3,
           last_run = ?4, last_failure = CASE WHEN ?2 = 1 THEN ?5 ELSE last_failure END, updated_at = ?4 WHERE id = ?6 AND version = ?7",
        params![ok as i64, (!ok) as i64, p.f64_or("minutes", 0.0).max(0.0), tx.now, p.opt_str("failure").map(|f| truncate(f, 500)), id, version],
    )?;
    if n == 0 {
        return Err(RpcError::not_found(format!("no skill {id} version {version}")));
    }
    let s = skill_get(tx.c, P(&json!({ "id": id, "version": version })))?;
    let (runs, successes) = (s["runs"].as_i64().unwrap_or(0), s["successes"].as_i64().unwrap_or(0));
    if runs >= 3 && (successes as f64) / (runs as f64) < 0.5 && s["status"] == "active" {
        tx.c.execute("UPDATE skills SET status = 'degraded' WHERE id = ?1 AND version = ?2", params![id, version])?;
        tx.emit("skill.degraded", None, json!({ "id": id, "version": version, "runs": runs, "successes": successes }))?;
    }
    skill_get(tx.c, P(&json!({ "id": id, "version": version })))
}

/// skill.set_status (owner): activate a proposed or degraded version, or retire one.
pub fn skill_set_status(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let status = p.str("status")?;
    if !["active", "retired", "degraded", "proposed"].contains(&status) {
        return Err(RpcError::bad("status must be active, retired, degraded or proposed"));
    }
    let n = match p.opt_i64("version") {
        Some(v) => tx.c.execute("UPDATE skills SET status = ?1, updated_at = ?2 WHERE id = ?3 AND version = ?4", params![status, tx.now, id, v])?,
        None => tx.c.execute("UPDATE skills SET status = ?1, updated_at = ?2 WHERE id = ?3", params![status, tx.now, id])?,
    };
    if n == 0 {
        return Err(RpcError::not_found(format!("no skill {id}")));
    }
    tx.emit("skill.status", None, json!({ "id": id, "version": p.opt_i64("version"), "status": status }))?;
    Ok(json!({ "updated": n }))
}

// --------------------------------------------------------------------------------- outcomes

pub const OUTCOME_KINDS: [&str; 14] = [
    "resolved", "failed", "recurred", "missed_deadline", "interruption", "interruption_unnecessary", "saving", "automation_created",
    "automation_run", "preference",
    // v16: preparation and execution apart from resolution; the owner having to step in; a saving
    // confirmed afterwards by authoritative evidence (a refund on the statement, a lower charge).
    "prepared", "executed", "intervention", "confirmed",
];

pub fn outcome_record(tx: &mut Tx, p: P) -> R<Value> {
    let kind = p.str("kind")?;
    if !OUTCOME_KINDS.contains(&kind) {
        return Err(RpcError::bad(format!("kind must be one of {}", OUTCOME_KINDS.join(", "))));
    }
    let problem = match p.opt_str("problem_id") {
        Some(id) => problem_get(tx.c, id)?,
        None => json!({ "module": p.opt_str("module"), "objective_id": p.opt_str("objective_id") }),
    };
    let mut problem = problem;
    if problem["module"].is_null() {
        problem["module"] = json!(p.opt_str("module"));
    }
    record_outcome(tx, kind, &problem, p.0.clone())?;
    Ok(json!({ "ok": true }))
}

fn period(c: &Connection, from: i64, to: i64) -> R<Value> {
    type Row = (String, Option<String>, Option<f64>, Option<f64>, i64, Option<String>, Option<f64>, Option<f64>, String);
    let rows: Vec<Row> = c
        .prepare(
            "SELECT kind, module, minutes_saved, money_saved, autonomous, data, minutes_confirmed, money_confirmed, COALESCE(problem_id, 'outcome:' || id)
             FROM outcomes WHERE at >= ?1 AND at < ?2",
        )?
        .query_map(params![from, to], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?)))?
        .collect::<Result<_, _>>()?;
    let mut counts: BTreeMap<String, i64> = BTreeMap::new();
    let mut modules: BTreeMap<String, (i64, i64, f64, f64)> = BTreeMap::new();
    let (mut minutes, mut money, mut auto_tried, mut auto_ok, mut recurred_within) = (0.0, 0.0, 0, 0, 0);
    let (mut minutes_confirmed, mut money_confirmed, mut exec_auto, mut exec_auto_ok) = (0.0, 0.0, 0, 0);
    let mut avoided = std::collections::HashSet::new();
    for (kind, module, mins, cash, autonomous, data, mins_ok, cash_ok, subject) in rows {
        *counts.entry(kind.clone()).or_default() += 1;
        minutes_confirmed += mins_ok.unwrap_or(0.0);
        money_confirmed += cash_ok.unwrap_or(0.0);
        let d = parse_json(data.clone());
        if autonomous == 1 && ["resolved", "executed"].contains(&kind.as_str()) && d["rule"].is_string() {
            avoided.insert(subject); // done under a standing rule the owner wrote, without asking them: once per problem
        }
        if kind == "executed" && autonomous == 1 {
            exec_auto += 1;
            if d["verified"] == true {
                exec_auto_ok += 1;
            }
        }
        let m = modules.entry(module.unwrap_or_else(|| "other".into())).or_insert((0, 0, 0.0, 0.0));
        if ["resolved", "automation_run", "saving"].contains(&kind.as_str()) {
            minutes += mins.unwrap_or(0.0);
            money += cash.unwrap_or(0.0);
            m.2 += mins.unwrap_or(0.0);
            m.3 += cash.unwrap_or(0.0);
        }
        match kind.as_str() {
            "resolved" => {
                m.0 += 1;
                if autonomous == 1 {
                    auto_tried += 1;
                    auto_ok += 1;
                }
            }
            "failed" => {
                m.1 += 1;
                if autonomous == 1 {
                    auto_tried += 1;
                }
            }
            "automation_run" => {
                auto_tried += 1;
                if parse_json(data.clone())["ok"] != false {
                    auto_ok += 1;
                }
            }
            "recurred" => {
                if parse_json(data)["within_monitoring"] == true {
                    recurred_within += 1;
                }
            }
            _ => {}
        }
    }
    // Deadlines that passed while still open, and ones finished after they were due.
    let deadlines: Vec<(String, String, i64, String, i64)> = c
        .prepare("SELECT id, title, due_at, status, updated_at FROM items WHERE kind IN ('deadline', 'commitment', 'followup') AND due_at >= ?1 AND due_at < ?2")?
        .query_map(params![from, to.min(crate::util::now_ms())], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?
        .collect::<Result<_, _>>()?;
    let mut missed = vec![];
    let mut late = 0;
    for (id, title, due, status, updated) in deadlines {
        if ["open", "snoozed", "accepted"].contains(&status.as_str()) {
            missed.push(json!({ "id": id, "title": title, "due_at": due }));
        } else if status == "done" && updated > due + 3_600_000 {
            late += 1;
        }
    }
    let (finished, completed, verified): (i64, i64, i64) = c.query_row(
        "SELECT COUNT(*), COALESCE(SUM(status = 'completed'), 0), COALESCE(SUM(status = 'completed' AND verified = 1), 0)
         FROM tasks WHERE finished_at >= ?1 AND finished_at < ?2 AND status IN ('completed', 'failed')",
        params![from, to],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let count = |k: &str| *counts.get(k).unwrap_or(&0);
    // Every question put to the owner is an interruption, whether the engine asked before acting
    // or an agent's action needed approval under the owner's policy.
    let asked: i64 = c.query_row("SELECT COUNT(*) FROM approvals WHERE created_at >= ?1 AND created_at < ?2", params![from, to], |r| r.get(0))?;
    let interruptions = asked.max(count("interruption"));
    let rate = |a: i64, b: i64| if b > 0 { json!(((a as f64 / b as f64) * 1000.0).round() / 1000.0) } else { Value::Null };
    let round1 = |x: f64| (x * 10.0).round() / 10.0;
    let round2 = |x: f64| (x * 100.0).round() / 100.0;
    Ok(json!({
        "from": from, "to": to,
        "time_saved_minutes": round1(minutes),
        "money_saved": round2(money),
        // Estimates come from playbooks and models; confirmed savings from evidence or the owner.
        "time_saved": { "estimated": round1(minutes), "confirmed": round1(minutes_confirmed) },
        "money": { "estimated": round2(money), "confirmed": round2(money_confirmed) },
        "stages": { "prepared": count("prepared"), "executed": count("executed"), "resolved": count("resolved") },
        "human_interventions": count("interruption") + count("intervention"),
        "interruptions_avoided": avoided.len(),
        "autonomous_executions": { "attempted": exec_auto, "verified": exec_auto_ok, "rate": rate(exec_auto_ok, exec_auto) },
        "problems_resolved": count("resolved"),
        "problems_failed": count("failed"),
        "missed_deadlines": missed.len(), "late_deadlines": late, "missed": missed.into_iter().take(10).collect::<Vec<_>>(),
        "task_reliability": { "finished": finished, "completed": completed, "verified": verified, "rate": rate(completed, finished), "verified_rate": rate(verified, finished) },
        "interruptions": interruptions, "unnecessary_interruptions": count("interruption_unnecessary"),
        "interruptions_by": { "engine": count("interruption"), "agents": interruptions - count("interruption") },
        "recurring_failures": recurred_within, "recurrences": count("recurred"),
        "autonomous": { "attempted": auto_tried, "succeeded": auto_ok, "rate": rate(auto_ok, auto_tried) },
        "automations_created": count("automation_created"),
        "modules": modules.into_iter().map(|(k, (r, f, m, s))| (k, json!({ "resolved": r, "failed": f, "minutes_saved": m, "money_saved": s }))).collect::<Map<_, _>>(),
    }))
}

/// outcomes.summary: real-world results for a period and the one before it, for comparison.
/// Measures what changed in the owner's life, not how much machinery ran.
pub fn outcomes_summary(c: &Connection, p: P) -> R<Value> {
    let now = crate::util::now_ms();
    // Periods are [since, until); by default until is just after now, so what happened in this
    // very millisecond counts.
    let to = p.i64_or("until", now + 1);
    let from = p.i64_or("since", to - 7 * 86_400_000);
    let span = (to - from).max(3_600_000);
    let mut open: BTreeMap<String, i64> = BTreeMap::new();
    for (s, n) in c
        .prepare("SELECT status, COUNT(*) FROM problems GROUP BY status")?
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?
        .collect::<Result<Vec<_>, _>>()?
    {
        open.insert(s, n);
    }
    let chronic: i64 = c.query_row("SELECT COUNT(*) FROM problems WHERE occurrences >= 2 AND status != 'dismissed'", [], |r| r.get(0))?;
    Ok(json!({ "current": period(c, from, to)?, "previous": period(c, from - span, from)?, "problems": open, "chronic_problems": chronic }))
}
