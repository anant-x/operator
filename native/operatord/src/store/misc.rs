//! Metrics (model calls, task outcomes, recovery, duplicates), persistent AI conversations, and a
//! small key-value store for connector cursors and settings.

use crate::db::{kv_get, kv_set, optional, Tx};
use crate::error::{RpcError, R};
use crate::params::{parse_json, P};
use crate::util::truncate;
use rusqlite::{params, Connection};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

pub fn metric(tx: &mut Tx, p: P) -> R<Value> {
    let kind = p.str("kind")?;
    if kind.len() > 64 {
        return Err(RpcError::bad("kind is too long"));
    }
    tx.c.execute(
        "INSERT INTO metrics (at, kind, provider, model, task_id, latency_ms, cost_usd, input_tokens, output_tokens, ok, data)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![tx.now, kind, p.opt_str("provider"), p.opt_str("model"), p.opt_str("task_id"), p.opt_f64("latency_ms"),
                p.opt_f64("cost_usd"), p.opt_i64("input_tokens"), p.opt_i64("output_tokens"), p.bool_or("ok", true) as i64, p.json_text("data")],
    )?;
    Ok(json!({ "ok": true }))
}

fn percentile(sorted: &[f64], q: f64) -> Option<f64> {
    if sorted.is_empty() {
        return None;
    }
    let idx = ((sorted.len() as f64 - 1.0) * q).round() as usize;
    Some(sorted[idx.min(sorted.len() - 1)])
}

fn latency_stats(mut v: Vec<f64>) -> Value {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    json!({ "count": v.len(), "p50_ms": percentile(&v, 0.5), "p95_ms": percentile(&v, 0.95), "max_ms": v.last() })
}

/// The measurements recorded for one task (model calls, latency, cost), for its execution receipt.
pub fn for_task(c: &Connection, p: P) -> R<Value> {
    let id = p.str("task_id")?;
    let rows: Vec<Value> = c
        .prepare("SELECT at, kind, provider, model, latency_ms, cost_usd, input_tokens, output_tokens, ok FROM metrics WHERE task_id = ?1 ORDER BY at LIMIT 500")?
        .query_map(params![id], |r| {
            Ok(json!({ "at": r.get::<_, i64>(0)?, "kind": r.get::<_, String>(1)?, "provider": r.get::<_, Option<String>>(2)?, "model": r.get::<_, Option<String>>(3)?,
              "latency_ms": r.get::<_, Option<f64>>(4)?, "cost_usd": r.get::<_, Option<f64>>(5)?, "input_tokens": r.get::<_, Option<i64>>(6)?,
              "output_tokens": r.get::<_, Option<i64>>(7)?, "ok": r.get::<_, i64>(8)? != 0 }))
        })?
        .collect::<Result<_, _>>()?;
    Ok(json!(rows))
}

/// Aggregates for dashboards and benchmarks: per-provider cost and latency, task success,
/// verification rejections (caught false completions), prevented duplicates and recovery time.
pub fn summary(c: &Connection, p: P) -> R<Value> {
    let since = p.i64_or("since", crate::util::now_ms() - 7 * 86_400_000);
    let rows: Vec<(String, Option<String>, Option<String>, Option<f64>, Option<f64>, Option<i64>, Option<i64>, i64, Option<String>)> = c
        .prepare("SELECT kind, provider, model, latency_ms, cost_usd, input_tokens, output_tokens, ok, data FROM metrics WHERE at >= ?1")?
        .query_map(params![since], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?)))?
        .collect::<Result<_, _>>()?;
    let mut providers: BTreeMap<String, (i64, i64, f64, i64, i64, Vec<f64>)> = BTreeMap::new();
    let (mut tasks_total, mut tasks_ok, mut verified, mut unverified) = (0, 0, 0, 0);
    let (mut claims, mut rejected, mut dup_prevented, mut dup_executed) = (0, 0, 0, 0);
    let mut recovery = Vec::new();
    let mut task_latency = Vec::new();
    let mut total_cost = 0.0;
    for (kind, provider, model, latency, cost, input, output, ok, data) in rows {
        match kind.as_str() {
            "model_call" => {
                let key = format!("{}/{}", provider.unwrap_or_default(), model.unwrap_or_default());
                let e = providers.entry(key).or_insert((0, 0, 0.0, 0, 0, vec![]));
                e.0 += 1;
                e.1 += ok;
                e.2 += cost.unwrap_or(0.0);
                e.3 += input.unwrap_or(0);
                e.4 += output.unwrap_or(0);
                if let Some(l) = latency {
                    e.5.push(l);
                }
                total_cost += cost.unwrap_or(0.0);
            }
            "task" => {
                tasks_total += 1;
                tasks_ok += ok;
                if let Some(l) = latency {
                    task_latency.push(l);
                }
                match parse_json(data).get("verified").and_then(Value::as_bool) {
                    Some(true) => verified += 1,
                    Some(false) => unverified += 1,
                    None => {}
                }
            }
            "completion_claim" => {
                claims += 1;
                if ok == 0 {
                    rejected += 1;
                }
            }
            "duplicate_prevented" => dup_prevented += 1,
            "duplicate_executed" => dup_executed += 1,
            "recovery" => recovery.extend(latency),
            _ => {}
        }
    }
    let mut prov = Map::new();
    for (k, (n, ok, cost, input, output, lat)) in providers {
        prov.insert(k, json!({ "calls": n, "ok": ok, "cost_usd": cost, "input_tokens": input, "output_tokens": output, "latency": latency_stats(lat) }));
    }
    Ok(json!({
        "since": since,
        "providers": prov,
        "cost_usd": total_cost,
        "tasks": { "finished": tasks_total, "succeeded": tasks_ok, "success_rate": if tasks_total > 0 { tasks_ok as f64 / tasks_total as f64 } else { 0.0 },
                   "verified": verified, "unverified": unverified, "latency": latency_stats(task_latency) },
        "completion_claims": { "total": claims, "rejected_by_verifier": rejected },
        "duplicates": { "prevented": dup_prevented, "executed": dup_executed },
        "recovery": latency_stats(recovery)
    }))
}

pub fn conversation_append(tx: &mut Tx, p: P) -> R<Value> {
    let id = match p.opt_str("conversation_id") {
        Some(id) => {
            let exists: Option<String> = optional(tx.c.query_row("SELECT id FROM conversations WHERE id = ?1", params![id], |r| r.get(0)))?;
            if exists.is_none() {
                tx.c.execute(
                    "INSERT INTO conversations (id, title, task_id, meta, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
                    params![id, p.opt_str("title"), p.opt_str("task_id"), p.json_text("meta"), tx.now],
                )?;
            }
            id.to_string()
        }
        None => {
            let id = crate::util::new_id("conv");
            tx.c.execute(
                "INSERT INTO conversations (id, title, task_id, meta, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
                params![id, p.opt_str("title"), p.opt_str("task_id"), p.json_text("meta"), tx.now],
            )?;
            id
        }
    };
    let messages = match p.get("messages") {
        Some(Value::Array(a)) => a.clone(),
        _ => vec![json!({ "role": p.val("role"), "content": p.val("content"), "provider": p.val("provider"), "model": p.val("model"), "usage": p.val("usage") })],
    };
    for m in messages.iter().take(200) {
        let role = P(m).str("role")?;
        let content = m.get("content").cloned().unwrap_or(Value::Null);
        let text = content.to_string();
        if text.len() > 2_000_000 {
            return Err(RpcError::bad("message is larger than 2 MB"));
        }
        tx.c.execute(
            "INSERT INTO messages (conversation_id, at, provider, model, role, content, usage) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![id, tx.now, P(m).opt_str("provider"), P(m).opt_str("model"), role, text, P(m).json_text("usage")],
        )?;
    }
    tx.c.execute("UPDATE conversations SET updated_at = ?1 WHERE id = ?2", params![tx.now, id])?;
    Ok(json!({ "conversation_id": id, "appended": messages.len() }))
}

pub fn conversation_get(c: &Connection, p: P) -> R<Value> {
    let id = p.str("id")?;
    let conv: Option<Value> = optional(c.query_row(
        "SELECT id, title, task_id, meta, created_at, updated_at FROM conversations WHERE id = ?1",
        params![id],
        |r| Ok(json!({ "id": r.get::<_, String>(0)?, "title": r.get::<_, Option<String>>(1)?, "task_id": r.get::<_, Option<String>>(2)?,
                       "meta": parse_json(r.get(3)?), "created_at": r.get::<_, i64>(4)?, "updated_at": r.get::<_, i64>(5)? })),
    ))?;
    let mut conv = conv.ok_or_else(|| RpcError::not_found(format!("no conversation {id}")))?;
    let limit = p.i64_or("limit", 200).clamp(1, 2000);
    let mut msgs: Vec<Value> = c
        .prepare("SELECT at, provider, model, role, content, usage FROM messages WHERE conversation_id = ?1 ORDER BY id DESC LIMIT ?2")?
        .query_map(params![id, limit], |r| {
            Ok(json!({ "at": r.get::<_, i64>(0)?, "provider": r.get::<_, Option<String>>(1)?, "model": r.get::<_, Option<String>>(2)?,
                       "role": r.get::<_, String>(3)?, "content": parse_json(r.get(4)?), "usage": parse_json(r.get(5)?) }))
        })?
        .collect::<Result<_, _>>()?;
    msgs.reverse();
    conv["messages"] = json!(msgs);
    Ok(conv)
}

pub fn conversation_list(c: &Connection, p: P) -> R<Value> {
    let rows: Vec<Value> = c
        .prepare("SELECT c.id, c.title, c.task_id, c.updated_at, COUNT(m.id) FROM conversations c LEFT JOIN messages m ON m.conversation_id = c.id
                  WHERE (?1 IS NULL OR c.task_id = ?1) GROUP BY c.id ORDER BY c.updated_at DESC LIMIT 100")?
        .query_map(params![p.opt_str("task_id")], |r| {
            Ok(json!({ "id": r.get::<_, String>(0)?, "title": r.get::<_, Option<String>>(1)?, "task_id": r.get::<_, Option<String>>(2)?,
                       "updated_at": r.get::<_, i64>(3)?, "messages": r.get::<_, i64>(4)? }))
        })?
        .collect::<Result<_, _>>()?;
    Ok(json!(rows))
}

fn valid_key(k: &str) -> R<()> {
    if k.is_empty() || k.len() > 200 || k.starts_with("seq:") || k.starts_with("daemon:") {
        return Err(RpcError::bad("invalid key"));
    }
    Ok(())
}

pub fn kv_read(c: &Connection, p: P) -> R<Value> {
    let key = p.str("key")?;
    valid_key(key)?;
    Ok(json!({ "key": key, "value": kv_get(c, key)? }))
}

pub fn kv_write(tx: &mut Tx, p: P) -> R<Value> {
    let key = p.str("key")?;
    valid_key(key)?;
    let value = p.val("value");
    if value.to_string().len() > 1_000_000 {
        return Err(RpcError::bad("value is larger than 1 MB"));
    }
    kv_set(tx.c, key, &value, tx.now)?;
    Ok(json!({ "ok": true, "summary": truncate(&value.to_string(), 80) }))
}
