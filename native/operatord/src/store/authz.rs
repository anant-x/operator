//! Standing authorization, decided by the daemon rather than by any model. Workers ask before a
//! consequential action; rules match on category, agent kind, app, domain, goal words, time of
//! day, weekday, a single task, a daily budget, and an amount. Deny rules win; credentials and
//! questions always go to the owner; money leaves only under a rule the owner wrote with a
//! merchant, a currency and a maximum amount; then allow rules; then the caller's default.
//! An `ask` creates an approval the owner answers from any client, optionally remembering it.

use crate::db::{optional, Tx};
use crate::error::{RpcError, R};
use crate::params::{parse_json, P};
use crate::util::{local_day_start, local_hour_weekday, truncate};
use rusqlite::{params, Connection, Row};
use serde_json::{json, Value};

/// Never pre-authorized by any rule. `question` is an agent asking the owner for information
/// only they have.
pub const ABSOLUTE: [&str; 2] = ["credentials", "question"];
/// Money leaving the owner's account. Pre-authorized only by an allow rule the owner wrote that
/// names the merchants (domains), a currency and a maximum amount, and only for a request that
/// states its amount; never by the caller's default or by a remembered approval.
pub const MONEY: [&str; 2] = ["purchase", "payment"];
/// Never remembered from an approval: each standing rule for these is written by the owner.
pub const FLOORS: [&str; 4] = ["purchase", "credentials", "question", "payment"];

/// An allow rule that may cover money: it limits the merchants, the currency and the amount.
fn money_rule(m: &Value) -> bool {
    m.get("max_amount").and_then(Value::as_f64).map_or(false, |a| a > 0.0)
        && P(m).opt_str("currency").map_or(false, |c| c.len() == 3)
        && !lower_list(m, "domains").is_empty()
}

fn lower_list(v: &Value, key: &str) -> Vec<String> {
    P(v).strs(key).into_iter().map(|s| s.to_lowercase()).collect()
}

fn domain_matches(rule: &str, host: &str) -> bool {
    let rule = rule.trim_start_matches("*.");
    host == rule || host.ends_with(&format!(".{rule}"))
}

/// Returns the rule's specificity if it matches the request.
fn rule_matches(m: &Value, req: &Value, now: i64) -> Option<usize> {
    let mut score = 0;
    let field = |k: &str| P(req).opt_str(k).unwrap_or("").to_lowercase();
    for (key, req_key) in [("categories", "category"), ("kinds", "kind"), ("apps", "app")] {
        let allowed = lower_list(m, key);
        if !allowed.is_empty() {
            if !allowed.contains(&field(req_key)) {
                return None;
            }
            score += 1;
        }
    }
    let domains = lower_list(m, "domains");
    if !domains.is_empty() {
        let host = field("domain");
        if host.is_empty() || !domains.iter().any(|d| domain_matches(d, &host)) {
            return None;
        }
        score += 1;
    }
    let words = lower_list(m, "goal_contains");
    if !words.is_empty() {
        let goal = field("goal");
        if !words.iter().any(|w| goal.contains(w.as_str())) {
            return None;
        }
        score += 1;
    }
    if let Some(max) = m.get("max_amount").and_then(Value::as_f64) {
        // A rule with a limit covers only requests that state an amount within it, in its currency.
        let amount = P(req).opt_f64("amount")?;
        let want = P(m).opt_str("currency").unwrap_or("").to_uppercase();
        if !(amount >= 0.0) || amount > max || want.is_empty() || want != P(req).opt_str("currency").unwrap_or("").to_uppercase() {
            return None;
        }
        score += 1;
    }
    if let Some(task) = P(m).opt_str("task_id") {
        if P(req).opt_str("task_id") != Some(task) {
            return None;
        }
        score += 2;
    }
    let (hour, weekday) = local_hour_weekday(now);
    if let Some(Value::Array(h)) = m.get("hours") {
        if let (Some(start), Some(end)) = (h.first().and_then(Value::as_i64), h.get(1).and_then(Value::as_i64)) {
            let inside = if start <= end { hour >= start && hour < end } else { hour >= start || hour < end };
            if !inside {
                return None;
            }
            score += 1;
        }
    }
    if let Some(Value::Array(days)) = m.get("weekdays") {
        if !days.iter().filter_map(Value::as_i64).any(|d| d == weekday) {
            return None;
        }
        score += 1;
    }
    Some(score)
}

pub fn add_rule(tx: &mut Tx, p: P) -> R<Value> {
    let effect = p.str("effect")?;
    if !["allow", "deny", "ask"].contains(&effect) {
        return Err(RpcError::bad("effect must be allow, deny or ask"));
    }
    let m = p.get("match").cloned().unwrap_or(json!({}));
    if !m.is_object() {
        return Err(RpcError::bad("match must be an object"));
    }
    if let Some(max) = m.get("max_amount") {
        if !max.as_f64().map_or(false, |a| a > 0.0 && a.is_finite()) {
            return Err(RpcError::bad("max_amount must be a positive number"));
        }
        if !P(&m).opt_str("currency").map_or(false, |c| c.len() == 3 && c.chars().all(|x| x.is_ascii_alphabetic())) {
            return Err(RpcError::bad("a rule with max_amount names its currency (a three-letter code such as USD)"));
        }
    }
    if let Some(day) = m.get("max_amount_per_day") {
        if !day.as_f64().map_or(false, |a| a > 0.0 && a.is_finite()) || m.get("max_amount").is_none() {
            return Err(RpcError::bad("max_amount_per_day must be a positive number, alongside max_amount"));
        }
    }
    if effect == "allow" {
        let cats = lower_list(&m, "categories");
        if cats.iter().any(|c| ABSOLUTE.contains(&c.as_str())) {
            return Err(RpcError::forbidden("credentials and questions for the owner cannot be pre-authorized"));
        }
        if cats.iter().any(|c| MONEY.contains(&c.as_str())) {
            if p.opt_str("created_by").unwrap_or("owner") != "owner" {
                return Err(RpcError::forbidden("only the owner writes standing rules for spending money"));
            }
            if !money_rule(&m) {
                return Err(RpcError::forbidden(
                    "a standing rule for purchases or payments names the merchants (domains), a currency and max_amount",
                ));
            }
        }
    }
    let id = crate::util::new_id("rule");
    tx.c.execute(
        "INSERT INTO rules (id, effect, match, note, created_by, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![id, effect, m.to_string(), p.opt_str("note"), p.opt_str("created_by").unwrap_or("owner"), tx.now, p.opt_i64("expires_at")],
    )?;
    tx.emit("authz.rule_added", None, json!({ "id": id, "effect": effect, "match": m }))?;
    Ok(json!({ "id": id, "effect": effect, "match": m }))
}

pub fn remove_rule(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let n = tx.c.execute("DELETE FROM rules WHERE id = ?1", params![id])?;
    if n > 0 {
        tx.emit("authz.rule_removed", None, json!({ "id": id }))?;
    }
    Ok(json!({ "removed": n > 0 }))
}

pub fn list_rules(c: &Connection) -> R<Value> {
    let rows: Vec<Value> = c
        .prepare("SELECT id, effect, match, note, created_by, uses, created_at, expires_at FROM rules ORDER BY created_at")?
        .query_map([], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?, "effect": r.get::<_, String>(1)?, "match": parse_json(r.get(2)?),
                "note": r.get::<_, Option<String>>(3)?, "created_by": r.get::<_, Option<String>>(4)?, "uses": r.get::<_, i64>(5)?,
                "created_at": r.get::<_, i64>(6)?, "expires_at": r.get::<_, Option<i64>>(7)?
            }))
        })?
        .collect::<Result<_, _>>()?;
    Ok(json!(rows))
}

fn log(tx: &Tx, rule: Option<&str>, req: &Value, decision: &str) -> R<()> {
    tx.c.execute(
        "INSERT INTO authz_log (at, rule_id, task_id, kind, category, decision, summary, amount, currency) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![tx.now, rule, P(req).opt_str("task_id"), P(req).opt_str("kind"), P(req).opt_str("category"), decision,
                P(req).opt_str("summary").map(|s| truncate(s, 300)), P(req).opt_f64("amount"),
                P(req).opt_str("currency").map(str::to_uppercase)],
    )?;
    Ok(())
}

pub fn check(tx: &mut Tx, p: P) -> R<Value> {
    let category = p.str("category")?.to_lowercase();
    let summary = truncate(p.str("summary")?, 1000);
    let req = p.0.clone();
    let rules: Vec<(String, String, String, Option<i64>)> = tx
        .c
        .prepare("SELECT id, effect, match, expires_at FROM rules WHERE expires_at IS NULL OR expires_at > ?1")?
        .query_map(params![tx.now], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
        .collect::<Result<_, _>>()?;
    let mut best: [Option<(usize, String, Value)>; 3] = [None, None, None]; // deny, allow, ask
    for (id, effect, m, _) in rules {
        let m = parse_json(Some(m));
        let Some(score) = rule_matches(&m, &req, tx.now) else { continue };
        let slot = match effect.as_str() {
            "deny" => 0,
            "allow" => 1,
            _ => 2,
        };
        if slot == 1 {
            if ABSOLUTE.contains(&category.as_str()) || (MONEY.contains(&category.as_str()) && !money_rule(&m)) {
                continue;
            }
            if let (Some(day), Some(amount)) = (m.get("max_amount_per_day").and_then(Value::as_f64), p.opt_f64("amount")) {
                let spent: f64 = tx.c.query_row(
                    "SELECT COALESCE(SUM(amount), 0) FROM authz_log WHERE rule_id = ?1 AND decision = 'allow' AND at >= ?2",
                    params![id, local_day_start(tx.now)],
                    |r| r.get(0),
                )?;
                if spent + amount > day + 1e-9 {
                    continue;
                }
            }
            if let Some(max) = m.get("max_per_day").and_then(Value::as_i64) {
                let used: i64 = tx.c.query_row(
                    "SELECT COUNT(*) FROM authz_log WHERE rule_id = ?1 AND decision = 'allow' AND at >= ?2",
                    params![id, local_day_start(tx.now)],
                    |r| r.get(0),
                )?;
                if used >= max {
                    continue;
                }
            }
        }
        if best[slot].as_ref().map_or(true, |(s, _, _)| score > *s) {
            best[slot] = Some((score, id, m));
        }
    }
    let default = p.opt_str("default").unwrap_or("ask");
    let (decision, reason, rule): (&str, String, Option<String>) = if let Some((_, id, _)) = &best[0] {
        ("deny", "Refused by a standing rule.".into(), Some(id.clone()))
    } else if ABSOLUTE.contains(&category.as_str()) {
        ("ask", "Credentials and questions for you are always yours to answer.".into(), None)
    } else if MONEY.contains(&category.as_str()) && best[1].is_none() {
        ("ask", "Spending money needs your approval unless a rule you wrote covers this merchant and amount.".into(), None)
    } else if let Some((_, id, _)) = &best[1] {
        ("allow", "Pre-authorized by a standing rule.".into(), Some(id.clone()))
    } else if let Some((_, id, _)) = &best[2] {
        ("ask", "A standing rule asks you first.".into(), Some(id.clone()))
    } else {
        match default {
            "allow" => ("allow", "Allowed by the task's autonomy setting.".into(), None),
            "deny" => ("deny", "Not allowed in this mode.".into(), None),
            _ => ("ask", "Needs your approval.".into(), None),
        }
    };
    if let (Some(id), "allow") = (&rule, decision) {
        tx.c.execute("UPDATE rules SET uses = uses + 1 WHERE id = ?1", params![id])?;
    }
    log(tx, rule.as_deref(), &req, decision)?;
    let mut out = json!({ "decision": decision, "reason": reason, "rule_id": rule });
    if decision == "ask" && p.bool_or("create_approval", true) {
        let id = crate::util::new_id("apr");
        let expires = tx.now + p.i64_or("expires_ms", 30 * 60_000).clamp(10_000, 7 * 86_400_000);
        tx.c.execute(
            "INSERT INTO approvals (id, task_id, kind, category, summary, context, status, created_at, expires_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', ?7, ?8)",
            params![id, p.opt_str("task_id"), p.opt_str("kind").unwrap_or(""), category, summary, req.to_string(), tx.now, expires],
        )?;
        tx.emit(
            "approval.requested",
            p.opt_str("task_id"),
            json!({ "id": id, "category": category, "summary": summary, "kind": p.opt_str("kind"), "app": p.opt_str("app"), "domain": p.opt_str("domain") }),
        )?;
        out["approval_id"] = json!(id);
    }
    Ok(out)
}

fn approval_row(r: &Row) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": r.get::<_, String>(0)?, "task_id": r.get::<_, Option<String>>(1)?, "kind": r.get::<_, String>(2)?,
        "category": r.get::<_, String>(3)?, "summary": r.get::<_, String>(4)?, "context": parse_json(r.get(5)?),
        "status": r.get::<_, String>(6)?, "remember": parse_json(r.get(7)?), "decided_by": r.get::<_, Option<String>>(8)?,
        "decided_at": r.get::<_, Option<i64>>(9)?, "created_at": r.get::<_, i64>(10)?, "expires_at": r.get::<_, Option<i64>>(11)?,
        "answer": r.get::<_, Option<String>>(12)?
    }))
}
const APR_COLS: &str = "id, task_id, kind, category, summary, context, status, remember, decided_by, decided_at, created_at, expires_at, answer";

pub fn get_approval(c: &Connection, id: &str) -> R<Value> {
    optional(c.query_row(&format!("SELECT {APR_COLS} FROM approvals WHERE id = ?1"), params![id], approval_row))?
        .ok_or_else(|| RpcError::not_found(format!("no approval {id}")))
}

pub fn list_approvals(c: &Connection, p: P) -> R<Value> {
    let rows: Vec<Value> = c
        .prepare(&format!("SELECT {APR_COLS} FROM approvals WHERE status = ?1 ORDER BY created_at DESC LIMIT 200"))?
        .query_map(params![p.opt_str("status").unwrap_or("pending")], approval_row)?
        .collect::<Result<_, _>>()?;
    Ok(json!(rows))
}

/// The owner's answer. With `remember`, an approval becomes a standing allow rule scoped to the
/// task, the agent kind, or always (never for purchases or credentials).
pub fn decide(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let approved = p.get("approved").and_then(Value::as_bool).ok_or_else(|| RpcError::bad("approved is required"))?;
    let a = get_approval(tx.c, id)?;
    if a["status"] != "pending" {
        return Err(RpcError::conflict(format!("approval {id} is already {}", a["status"].as_str().unwrap_or(""))));
    }
    let remember = p.get("remember").cloned();
    tx.c.execute(
        "UPDATE approvals SET status = ?1, remember = ?2, decided_by = ?3, decided_at = ?4, answer = ?5 WHERE id = ?6",
        params![if approved { "approved" } else { "denied" }, remember.as_ref().map(|r| r.to_string()), p.opt_str("decided_by").unwrap_or("owner"), tx.now,
                p.opt_str("answer").map(|a| crate::util::truncate(a, 4000)), id],
    )?;
    let category = a["category"].as_str().unwrap_or("").to_string();
    let mut rule = Value::Null;
    if let (true, Some(r)) = (approved, remember.as_ref()) {
        if !FLOORS.contains(&category.as_str()) {
            let mut m = json!({ "categories": [category] });
            let ctx = &a["context"];
            match P(r).opt_str("scope").unwrap_or("task") {
                "task" => m["task_id"] = a["task_id"].clone(),
                "kind" => m["kinds"] = json!([a["kind"]]),
                _ => {}
            }
            if let Some(app) = P(ctx).opt_str("app") {
                m["apps"] = json!([app]);
            }
            if let Some(domain) = P(ctx).opt_str("domain") {
                m["domains"] = json!([domain]);
            }
            let expires = P(r).opt_i64("ttl_ms").map(|t| tx.now + t);
            rule = add_rule(tx, P(&json!({ "effect": "allow", "match": m, "note": format!("Remembered from approval {id}"), "expires_at": expires, "created_by": "approval" })))?;
        }
    }
    tx.emit("approval.decided", a["task_id"].as_str(), json!({ "id": id, "approved": approved, "rule": rule }))?;
    let mut out = get_approval(tx.c, id)?;
    out["rule"] = rule;
    Ok(out)
}

pub fn reap(tx: &mut Tx) -> R<usize> {
    let expired: Vec<(String, Option<String>)> = tx
        .c
        .prepare("SELECT id, task_id FROM approvals WHERE status = 'pending' AND expires_at < ?1")?
        .query_map(params![tx.now], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<_, _>>()?;
    for (id, task) in &expired {
        tx.c.execute("UPDATE approvals SET status = 'expired', decided_at = ?1 WHERE id = ?2", params![tx.now, id])?;
        tx.emit("approval.expired", task.as_deref(), json!({ "id": id }))?;
    }
    Ok(expired.len())
}
