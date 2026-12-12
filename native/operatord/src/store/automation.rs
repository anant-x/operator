//! Event-driven automation. A rule watches an event type, matches fields of the event, and either
//! starts a task (mode `auto`, for workflows the owner pre-authorized) or files a suggestion in
//! the inbox (mode `suggest`). Rules run inside the transaction that emitted the event, so a
//! trigger is never lost to a crash between "event stored" and "task created".

use crate::db::Tx;
use crate::error::{RpcError, R};
use crate::params::{parse_json, P};
use crate::store::{items, tasks};
use crate::util::{get_path, render_template, truncate, value_text};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

fn op_matches(actual: Option<&Value>, cond: &Value) -> bool {
    let Value::Object(ops) = cond else {
        return actual == Some(cond);
    };
    if ops.is_empty() {
        return actual.is_some();
    }
    ops.iter().all(|(op, want)| match op.as_str() {
        "eq" => actual == Some(want),
        "ne" => actual != Some(want),
        "exists" => actual.is_some() == want.as_bool().unwrap_or(true),
        "contains" => match actual {
            Some(Value::String(s)) => s.to_lowercase().contains(&value_text(want).to_lowercase()),
            Some(Value::Array(a)) => a.contains(want),
            _ => false,
        },
        "prefix" => actual.map_or(false, |a| value_text(a).starts_with(&value_text(want))),
        "in" => want.as_array().map_or(false, |list| actual.map_or(false, |a| list.contains(a))),
        "gte" => matches!((actual.and_then(Value::as_f64), want.as_f64()), (Some(a), Some(b)) if a >= b),
        "lte" => matches!((actual.and_then(Value::as_f64), want.as_f64()), (Some(a), Some(b)) if a <= b),
        _ => false,
    })
}

pub fn matches(rule_match: &Value, ctx: &Value) -> bool {
    match rule_match {
        Value::Object(m) => m.iter().all(|(path, cond)| op_matches(get_path(ctx, path), cond)),
        _ => true,
    }
}

fn type_matches(pattern: &str, kind: &str) -> bool {
    pattern == "*" || pattern == kind || (pattern.ends_with('*') && kind.starts_with(&pattern[..pattern.len() - 1]))
}

pub fn add(tx: &mut Tx, p: P) -> R<Value> {
    let name = p.str("name")?;
    let event_type = p.str("event_type")?;
    let task = p.get("task").cloned().ok_or_else(|| RpcError::bad("task template is required"))?;
    P(&task).str("kind")?;
    P(&task).str("goal")?;
    let mode = p.opt_str("mode").unwrap_or("suggest");
    if !["auto", "suggest"].contains(&mode) {
        return Err(RpcError::bad("mode must be auto or suggest"));
    }
    let m = p.get("match").cloned().unwrap_or(json!({}));
    let id = p.opt_str("id").map(str::to_string).unwrap_or_else(|| crate::util::new_id("auto"));
    tx.c.execute(
        "INSERT INTO automations (id, name, event_type, match, task, mode, cooldown_ms, enabled, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, event_type = excluded.event_type, match = excluded.match,
           task = excluded.task, mode = excluded.mode, cooldown_ms = excluded.cooldown_ms",
        params![id, name, event_type, m.to_string(), task.to_string(), mode, p.i64_or("cooldown_ms", 0).max(0), tx.now],
    )?;
    tx.emit("automation.added", None, json!({ "id": id, "name": name, "event_type": event_type, "mode": mode }))?;
    get(tx.c, &id)
}

/// automation.propose (agents): an automation Operator found worth having, from repeated work.
/// It is stored disabled and switched on here only when the owner's standing rules allow
/// automation of this kind (category "automation"); the model's own judgement never enables it.
pub fn propose(tx: &mut Tx, p: P) -> R<Value> {
    let name = p.str("name")?;
    let event_type = p.str("event_type")?;
    let task = p.get("task").cloned().ok_or_else(|| RpcError::bad("task template is required"))?;
    let kind = P(&task).str("kind")?.to_string();
    let goal = P(&task).str("goal")?.to_string();
    let mode = p.opt_str("mode").unwrap_or("suggest");
    if !["auto", "suggest"].contains(&mode) {
        return Err(RpcError::bad("mode must be auto or suggest"));
    }
    let m = p.get("match").cloned().unwrap_or(json!({}));
    // The same proposal twice is one automation.
    let same: Option<String> = crate::db::optional(tx.c.query_row(
        "SELECT id FROM automations WHERE event_type = ?1 AND match = ?2 AND task = ?3",
        params![event_type, m.to_string(), task.to_string()],
        |r| r.get(0),
    ))?;
    if let Some(id) = same {
        return Ok(json!({ "automation": get(tx.c, &id)?, "decision": "exists", "created": false }));
    }
    let check = crate::store::authz::check(
        tx,
        P(&json!({ "category": "automation", "kind": kind, "goal": goal, "summary": format!("Automate: {name}"), "default": "ask", "create_approval": false })),
    )?;
    let enabled = check["decision"] == "allow";
    let id = crate::util::new_id("auto");
    tx.c.execute(
        "INSERT INTO automations (id, name, event_type, match, task, mode, cooldown_ms, enabled, created_at, proposed_by, evidence)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![id, truncate(name, 200), event_type, m.to_string(), task.to_string(), mode, p.i64_or("cooldown_ms", 0).max(0), enabled as i64, tx.now,
                tx.source, p.json_text("evidence").map(|e| truncate(&e, 4000))],
    )?;
    tx.emit("automation.proposed", None, json!({ "id": id, "name": name, "event_type": event_type, "enabled": enabled, "decision": check["decision"] }))?;
    Ok(json!({ "automation": get(tx.c, &id)?, "decision": check["decision"], "reason": check["reason"], "created": true }))
}

pub fn get(c: &Connection, id: &str) -> R<Value> {
    list(c)?
        .as_array()
        .and_then(|a| a.iter().find(|r| r["id"] == id).cloned())
        .ok_or_else(|| RpcError::not_found(format!("no automation {id}")))
}

pub fn list(c: &Connection) -> R<Value> {
    let rows: Vec<Value> = c
        .prepare("SELECT id, name, event_type, match, task, mode, cooldown_ms, enabled, last_fired, fired_count, created_at, proposed_by, evidence FROM automations ORDER BY created_at")?
        .query_map([], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?, "event_type": r.get::<_, String>(2)?,
                "match": parse_json(r.get(3)?), "task": parse_json(r.get(4)?), "mode": r.get::<_, String>(5)?,
                "cooldown_ms": r.get::<_, i64>(6)?, "enabled": r.get::<_, i64>(7)? != 0, "last_fired": r.get::<_, Option<i64>>(8)?,
                "fired_count": r.get::<_, i64>(9)?, "created_at": r.get::<_, i64>(10)?,
                "proposed_by": r.get::<_, Option<String>>(11)?, "evidence": parse_json(r.get(12)?)
            }))
        })?
        .collect::<Result<_, _>>()?;
    Ok(json!(rows))
}

pub fn remove(tx: &mut Tx, p: P) -> R<Value> {
    let n = tx.c.execute("DELETE FROM automations WHERE id = ?1", params![p.str("id")?])?;
    Ok(json!({ "removed": n > 0 }))
}

pub fn set_enabled(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    tx.c.execute("UPDATE automations SET enabled = ?1 WHERE id = ?2", params![p.bool_or("enabled", true) as i64, id])?;
    get(tx.c, id)
}

/// Evaluates enabled rules against the events emitted so far in this transaction. Events that
/// automation itself produces are not re-evaluated, so rules cannot loop.
pub fn on_events(tx: &mut Tx) -> R<()> {
    if tx.events.is_empty() || tx.source == "automation" {
        return Ok(());
    }
    let rules: Vec<(String, String, String, String, String, i64, Option<i64>)> = tx
        .c
        .prepare("SELECT id, event_type, match, task, mode, cooldown_ms, last_fired FROM automations WHERE enabled = 1")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)))?
        .collect::<Result<_, _>>()?;
    if rules.is_empty() {
        return Ok(());
    }
    let snapshot: Vec<_> = tx.events.clone();
    let outer = std::mem::replace(&mut tx.source, "automation".into());
    let result = (|| -> R<()> {
        for e in &snapshot {
            if e.source == "automation" {
                continue;
            }
            let ctx = json!({ "type": e.kind, "task_id": e.task_id, "source": e.source, "seq": e.seq, "data": e.data });
            for (id, event_type, m, task, mode, cooldown, last) in &rules {
                if !type_matches(event_type, &e.kind) || !matches(&parse_json(Some(m.clone())), &ctx) {
                    continue;
                }
                let fired_recently: Option<i64> = tx.c.query_row("SELECT last_fired FROM automations WHERE id = ?1", params![id], |r| r.get(0))?;
                if let Some(t) = fired_recently.or(*last) {
                    if *cooldown > 0 && tx.now - t < *cooldown {
                        continue;
                    }
                }
                fire(tx, id, &parse_json(Some(task.clone())), mode, &ctx, e.seq)?;
            }
        }
        Ok(())
    })();
    tx.source = outer;
    result
}

fn fire(tx: &mut Tx, rule_id: &str, template: &Value, mode: &str, ctx: &Value, seq: i64) -> R<()> {
    let goal = truncate(&render_template(P(template).opt_str("goal").unwrap_or(""), ctx), 20_000);
    let dedupe = P(template)
        .opt_str("dedupe")
        .map(|d| render_template(d, ctx))
        .filter(|d| !d.is_empty())
        .unwrap_or_else(|| seq.to_string());
    let key = format!("auto:{rule_id}:{dedupe}");
    let mut input = template.get("input").cloned().unwrap_or(json!({}));
    if !input.is_object() {
        input = json!({});
    }
    input["event"] = ctx.clone();
    let mut fired = Value::Null;
    if mode == "auto" {
        let mut spec = template.clone();
        spec["goal"] = json!(goal);
        spec["input"] = input;
        spec["idempotency_key"] = json!(key);
        spec["source"] = json!(format!("automation:{rule_id}"));
        let task = tasks::create(tx, P(&spec))?;
        if task.get("deduplicated").is_none() {
            fired = json!({ "task_id": task["id"] });
        }
    } else {
        let mut task = template.clone();
        task["goal"] = json!(goal);
        task["input"] = input;
        let spec = json!({
            "kind": "suggestion", "title": goal, "source": "automation", "external_id": key,
            "importance": P(template).f64_or("importance", 0.6), "due_at": template.get("due_at").cloned(),
            "data": { "rule_id": rule_id, "task": task }
        });
        let item = items::upsert(tx, P(&spec))?;
        if item["created"] == true {
            fired = json!({ "item_id": item["item"]["id"] });
        }
    }
    if !fired.is_null() {
        tx.c.execute(
            "UPDATE automations SET last_fired = ?1, fired_count = fired_count + 1 WHERE id = ?2",
            params![tx.now, rule_id],
        )?;
        tx.emit("automation.fired", None, json!({ "rule_id": rule_id, "mode": mode, "event_seq": seq, "result": fired }))?;
    }
    Ok(())
}
