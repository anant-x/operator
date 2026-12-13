//! Unified personal knowledge store shared by browser and desktop agents.
//!
//! Records carry a type (episodic, semantic, procedural, preference, ...), provenance, confidence
//! and timestamps. Facts with a subject and predicate are kept consistent: a repeat reinforces, a
//! different value supersedes the old one when it is at least about as confident, and a weaker
//! contradicting claim is stored as `contradicted` for review instead of overwriting. Owner
//! corrections always win. Retrieval fuses FTS5 (bm25) and cosine similarity over client-provided
//! embeddings with reciprocal-rank fusion. `changes`/`merge` give last-writer-wins sync.

use crate::db::{optional, Tx};
use crate::error::{RpcError, R};
use crate::params::{parse_json, P};
use crate::util::truncate;
use rusqlite::{params, Connection, Row};
use serde_json::{json, Value};
use std::collections::HashMap;

pub const TYPES: [&str; 8] = ["episodic", "semantic", "procedural", "preference", "profile", "project", "task", "decision"];
const MAX_CONTENT: usize = 4000;
const COLS: &str = "id, type, subject, predicate, content, value, confidence, source, provenance, device_id, task_id, status, \
  supersedes, superseded_by, created_at, updated_at, observed_at, embedding_model, uses, last_used";

fn row(r: &Row) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": r.get::<_, String>(0)?, "type": r.get::<_, String>(1)?, "subject": r.get::<_, Option<String>>(2)?,
        "predicate": r.get::<_, Option<String>>(3)?, "content": r.get::<_, String>(4)?, "value": r.get::<_, Option<String>>(5)?,
        "confidence": r.get::<_, f64>(6)?, "source": r.get::<_, String>(7)?, "provenance": parse_json(r.get(8)?),
        "device_id": r.get::<_, Option<String>>(9)?, "task_id": r.get::<_, Option<String>>(10)?, "status": r.get::<_, String>(11)?,
        "supersedes": r.get::<_, Option<String>>(12)?, "superseded_by": r.get::<_, Option<String>>(13)?,
        "created_at": r.get::<_, i64>(14)?, "updated_at": r.get::<_, i64>(15)?, "observed_at": r.get::<_, i64>(16)?,
        "embedding_model": r.get::<_, Option<String>>(17)?, "uses": r.get::<_, i64>(18)?, "last_used": r.get::<_, Option<i64>>(19)?
    }))
}

pub fn get(c: &Connection, id: &str) -> R<Value> {
    optional(c.query_row(&format!("SELECT {COLS} FROM memories WHERE id = ?1"), params![id], row))?
        .ok_or_else(|| RpcError::not_found(format!("no memory {id}")))
}

fn luhn(digits: &[u8]) -> bool {
    let mut sum = 0;
    for (i, d) in digits.iter().rev().enumerate() {
        let mut v = (*d - b'0') as u32;
        if i % 2 == 1 {
            v *= 2;
            if v > 9 {
                v -= 9;
            }
        }
        sum += v;
    }
    sum % 10 == 0
}

/// Refuses obvious secrets: card numbers, API keys, private keys, `password: ...`.
pub fn looks_secret(text: &str) -> bool {
    let lower = text.to_lowercase();
    if lower.contains("-----begin") || lower.contains("private key") {
        return true;
    }
    // "<secret word> is|was|:|= <value>", e.g. "my password is hunter2", "PIN: 4821".
    for word in ["password", "passwd", "passcode", "passphrase", "pwd", "api key", "api_key", "apikey", "secret key", "secret",
                 "pin", "pin code", "cvv", "cvc", "security code", "ssn", "social security number", "one-time code", "otp", "2fa code"] {
        let mut from = 0;
        while let Some(off) = lower[from..].find(word) {
            let start = from + off;
            from = start + word.len();
            let before_ok = lower[..start].chars().last().map_or(true, |c| !c.is_alphanumeric());
            let mut rest = lower[from..].trim_start();
            if !before_ok || rest.len() == lower[from..].len() && !rest.starts_with([':', '=']) {
                continue; // part of a longer word ("pinned", "passwords") or no separator
            }
            let mut had_separator = false;
            for sep in [":", "=", "is ", "was ", "is:", "-"] {
                if let Some(r) = rest.strip_prefix(sep) {
                    rest = r.trim_start();
                    had_separator = true;
                    break;
                }
            }
            if !had_separator {
                continue;
            }
            let value: String = rest.chars().take_while(|c| !c.is_whitespace()).collect();
            let value = value.trim_matches(|c: char| ".,;!?\"'".contains(c));
            let filler = ["the", "a", "an", "my", "your", "in", "on", "not", "set", "same", "changed", "reset", "required", "wrong", "correct", "saved", "stored"];
            if value.chars().count() >= 3 && !filler.contains(&value) {
                return true;
            }
        }
    }
    for prefix in ["sk-", "sk_live_", "ghp_", "github_pat_", "xoxb-", "aiza"] {
        if let Some(i) = lower.find(prefix) {
            let tail = &lower[i + prefix.len()..];
            if tail.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').count() >= 16 {
                return true;
            }
        }
    }
    has_card_shape(text)
}

/// Whether structured data holds a secret: every string is checked, with its key ("pin: 4821"),
/// at any depth. Numbers are counts, amounts and times, never card numbers: a millisecond
/// timestamp has a card number's length and passes the Luhn check one time in ten.
pub fn holds_secret(v: &serde_json::Value) -> bool {
    use serde_json::Value;
    match v {
        Value::String(s) => looks_secret(s),
        Value::Array(a) => a.iter().any(holds_secret),
        Value::Object(o) => o.iter().any(|(k, v)| match v {
            Value::String(s) => looks_secret(&format!("{k}: {s}")),
            _ => looks_secret(k) || holds_secret(v),
        }),
        _ => false,
    }
}

fn has_card_shape(text: &str) -> bool {
    // 13-19 digits possibly separated by single spaces or dashes, with no other characters between.
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i].is_ascii_digit() {
            let mut n = 0;
            let mut j = i;
            while j < chars.len() && (chars[j].is_ascii_digit() || ((chars[j] == ' ' || chars[j] == '-') && j + 1 < chars.len() && chars[j + 1].is_ascii_digit())) {
                if chars[j].is_ascii_digit() {
                    n += 1;
                }
                j += 1;
            }
            if (13..=19).contains(&n) {
                let digits: Vec<u8> = chars[i..j].iter().filter(|c| c.is_ascii_digit()).map(|c| *c as u8).collect();
                if luhn(&digits) {
                    return true;
                }
            }
            i = j.max(i + 1);
        } else {
            i += 1;
        }
    }
    false
}

fn encode(v: &[f32]) -> Vec<u8> {
    v.iter().flat_map(|f| f.to_le_bytes()).collect()
}

fn decode(b: &[u8]) -> Vec<f32> {
    b.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect()
}

fn cosine(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() || a.is_empty() {
        return 0.0;
    }
    let (mut dot, mut na, mut nb) = (0f32, 0f32, 0f32);
    for (x, y) in a.iter().zip(b) {
        dot += x * y;
        na += x * x;
        nb += y * y;
    }
    if na == 0.0 || nb == 0.0 {
        0.0
    } else {
        dot / (na.sqrt() * nb.sqrt())
    }
}

fn vector(p: P, key: &str) -> R<Option<Vec<f32>>> {
    match p.get(key) {
        None => Ok(None),
        Some(Value::Array(a)) if !a.is_empty() && a.len() <= 4096 => {
            Ok(Some(a.iter().map(|x| x.as_f64().unwrap_or(0.0) as f32).collect()))
        }
        _ => Err(RpcError::bad(format!("{key} must be an array of at most 4096 numbers"))),
    }
}

fn fts_upsert(c: &Connection, id: &str, content: &str, subject: Option<&str>) -> R<()> {
    c.execute("DELETE FROM memories_fts WHERE id = ?1", params![id])?;
    c.execute("INSERT INTO memories_fts (content, subject, id) VALUES (?1, ?2, ?3)", params![content, subject.unwrap_or(""), id])?;
    Ok(())
}

fn fts_delete(c: &Connection, id: &str) -> R<()> {
    c.execute("DELETE FROM memories_fts WHERE id = ?1", params![id])?;
    Ok(())
}

fn set_status(tx: &Tx, id: &str, status: &str, superseded_by: Option<&str>) -> R<()> {
    tx.c.execute(
        "UPDATE memories SET status = ?1, superseded_by = COALESCE(?2, superseded_by), updated_at = ?3 WHERE id = ?4",
        params![status, superseded_by, tx.now, id],
    )?;
    if status != "active" {
        fts_delete(tx.c, id)?;
    }
    Ok(())
}

fn insert(tx: &mut Tx, p: P, status: &str, supersedes: Option<&str>) -> R<String> {
    let id = p.opt_str("id").map(str::to_string).unwrap_or_else(|| crate::util::new_id("mem"));
    let content = truncate(p.str("content")?.trim(), MAX_CONTENT);
    let embedding = vector(p, "embedding")?;
    tx.c.execute(
        "INSERT INTO memories (id, type, subject, predicate, content, value, confidence, source, provenance, device_id, task_id,
           status, supersedes, created_at, updated_at, observed_at, embedding, embedding_model)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14, ?15, ?16, ?17)",
        params![
            id, p.opt_str("type").unwrap_or("semantic"), p.opt_str("subject"), p.opt_str("predicate"), content, p.opt_str("value"),
            p.f64_or("confidence", 0.7).clamp(0.0, 1.0), p.opt_str("source").unwrap_or("agent"), p.json_text("provenance"),
            p.opt_str("device_id"), p.opt_str("task_id"), status, supersedes, tx.now, p.i64_or("observed_at", tx.now),
            embedding.as_ref().map(|e| encode(e)), if embedding.is_some() { p.opt_str("embedding_model") } else { None }
        ],
    )?;
    if status == "active" {
        fts_upsert(tx.c, &id, &content, p.opt_str("subject"))?;
    }
    Ok(id)
}

pub fn put(tx: &mut Tx, p: P) -> R<Value> {
    let content = p.str("content")?.trim().to_string();
    let kind = p.opt_str("type").unwrap_or("semantic");
    if !TYPES.contains(&kind) {
        return Err(RpcError::bad(format!("type must be one of {}", TYPES.join(", "))));
    }
    if looks_secret(&content) || p.opt_str("value").map_or(false, looks_secret) {
        return Err(RpcError::forbidden("Secrets are never stored in memory."));
    }
    let confidence = p.f64_or("confidence", 0.7).clamp(0.0, 1.0);
    let subject = p.opt_str("subject").map(|s| s.trim().to_string());
    let predicate = p.opt_str("predicate").map(|s| s.trim().to_string());

    if let (Some(subject), Some(predicate)) = (&subject, &predicate) {
        let current: Option<(String, Option<String>, String, f64)> = optional(tx.c.query_row(
            "SELECT id, value, content, confidence FROM memories WHERE subject = ?1 COLLATE NOCASE
               AND predicate = ?2 COLLATE NOCASE AND status = 'active' ORDER BY updated_at DESC LIMIT 1",
            params![subject, predicate],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        ))?;
        if let Some((old_id, old_value, old_content, old_conf)) = current {
            let new_value = p.opt_str("value").map(str::to_string).unwrap_or_else(|| content.clone());
            let old_value = old_value.unwrap_or(old_content);
            if old_value.trim().eq_ignore_ascii_case(new_value.trim()) {
                let conf = (old_conf.max(confidence) + 0.05).min(1.0);
                tx.c.execute(
                    "UPDATE memories SET confidence = ?1, observed_at = ?2, updated_at = ?2 WHERE id = ?3",
                    params![conf, tx.now, old_id],
                )?;
                tx.emit("memory.reinforced", p.opt_str("task_id"), json!({ "id": old_id, "confidence": conf }))?;
                return Ok(json!({ "action": "reinforced", "memory": get(tx.c, &old_id)? }));
            }
            let owner = p.opt_str("source") == Some("owner") || p.opt_str("source") == Some("owner_correction");
            if owner || confidence + 0.15 >= old_conf {
                let id = insert(tx, p, "active", Some(&old_id))?;
                set_status(tx, &old_id, "superseded", Some(&id))?;
                tx.emit(
                    "memory.superseded",
                    p.opt_str("task_id"),
                    json!({ "id": id, "superseded": old_id, "subject": subject, "predicate": predicate, "old": old_value, "new": new_value }),
                )?;
                return Ok(json!({ "action": "superseded", "superseded": old_id, "memory": get(tx.c, &id)? }));
            }
            let id = insert(tx, p, "contradicted", None)?;
            tx.emit(
                "memory.conflict",
                p.opt_str("task_id"),
                json!({ "id": id, "conflicts_with": old_id, "subject": subject, "predicate": predicate, "kept": old_value, "claimed": new_value }),
            )?;
            return Ok(json!({ "action": "conflict", "conflicts_with": old_id, "memory": get(tx.c, &id)? }));
        }
    } else {
        let dup: Option<(String, f64)> = optional(tx.c.query_row(
            "SELECT id, confidence FROM memories WHERE type = ?1 AND content = ?2 COLLATE NOCASE AND status = 'active' LIMIT 1",
            params![kind, truncate(&content, MAX_CONTENT)],
            |r| Ok((r.get(0)?, r.get(1)?)),
        ))?;
        if let Some((id, conf)) = dup {
            let conf = (conf.max(confidence) + 0.05).min(1.0);
            tx.c.execute("UPDATE memories SET confidence = ?1, observed_at = ?2, updated_at = ?2 WHERE id = ?3", params![conf, tx.now, id])?;
            tx.emit("memory.reinforced", p.opt_str("task_id"), json!({ "id": id, "confidence": conf }))?;
            return Ok(json!({ "action": "reinforced", "memory": get(tx.c, &id)? }));
        }
    }
    let id = insert(tx, p, "active", None)?;
    tx.emit("memory.added", p.opt_str("task_id"), json!({ "id": id, "type": kind, "source": p.opt_str("source").unwrap_or("agent") }))?;
    Ok(json!({ "action": "added", "memory": get(tx.c, &id)? }))
}

/// An owner correction replaces a record with full confidence and keeps the history.
pub fn correct(tx: &mut Tx, p: P) -> R<Value> {
    let old_id = p.str("id")?;
    let old = get(tx.c, old_id)?;
    let content = p.str("content")?;
    if looks_secret(content) {
        return Err(RpcError::forbidden("Secrets are never stored in memory."));
    }
    let mut fields = json!({
        "content": content, "type": old["type"], "subject": old["subject"], "predicate": old["predicate"],
        "value": p.get("value").cloned().unwrap_or(Value::Null), "confidence": 1.0, "source": "owner_correction",
        "provenance": { "corrects": old_id, "previous": old["content"] }, "device_id": p.val("device_id")
    });
    if let Some(e) = p.get("embedding") {
        fields["embedding"] = e.clone();
        fields["embedding_model"] = p.val("embedding_model");
    }
    let id = insert(tx, P(&fields), "active", Some(old_id))?;
    set_status(tx, old_id, "superseded", Some(&id))?;
    tx.emit("memory.corrected", None, json!({ "id": id, "corrects": old_id }))?;
    Ok(json!({ "memory": get(tx.c, &id)?, "corrects": old_id }))
}

pub fn forget(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    get(tx.c, id)?;
    set_status(tx, id, "deleted", None)?;
    tx.c.execute("UPDATE memories SET embedding = NULL WHERE id = ?1", params![id])?;
    tx.emit("memory.forgotten", None, json!({ "id": id }))?;
    Ok(json!({ "ok": true }))
}

pub fn used(tx: &mut Tx, p: P) -> R<Value> {
    let ids = p.strs("ids");
    for id in &ids {
        tx.c.execute("UPDATE memories SET uses = uses + 1, last_used = ?1 WHERE id = ?2", params![tx.now, id])?;
    }
    Ok(json!({ "ok": true, "count": ids.len() }))
}

pub(crate) fn fts_query(q: &str) -> Option<String> {
    let words: Vec<String> = q
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.chars().count() >= 2)
        .take(16)
        .map(|w| format!("\"{}\"", w.to_lowercase()))
        .collect();
    if words.is_empty() {
        None
    } else {
        Some(words.join(" OR "))
    }
}

/// Hybrid retrieval: bm25 over FTS5 and cosine over embeddings, fused by reciprocal rank, then
/// weighted by confidence and a gentle recency boost.
pub fn search(c: &Connection, p: P) -> R<Value> {
    let limit = p.i64_or("limit", 10).clamp(1, 100) as usize;
    let types = p.strs("types");
    let type_ok = |t: &str| types.is_empty() || types.iter().any(|x| x == t);
    let query = p.opt_str("query").unwrap_or("");
    let qvec = vector(p, "vector")?;
    let model = p.opt_str("model");
    let now = crate::util::now_ms();
    let mut fused: HashMap<String, (f64, bool, bool)> = HashMap::new();

    if let Some(expr) = fts_query(query) {
        let ids: Vec<String> = c
            .prepare("SELECT id FROM memories_fts WHERE memories_fts MATCH ?1 ORDER BY bm25(memories_fts) LIMIT 200")?
            .query_map(params![expr], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        for (rank, id) in ids.into_iter().enumerate() {
            let e = fused.entry(id).or_insert((0.0, false, false));
            e.0 += 1.0 / (60.0 + rank as f64);
            e.1 = true;
        }
    }
    if let (Some(q), Some(model)) = (&qvec, model) {
        let mut scored: Vec<(String, f32)> = c
            .prepare("SELECT id, type, embedding FROM memories WHERE status = 'active' AND embedding_model = ?1 AND embedding IS NOT NULL")?
            .query_map(params![model], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Vec<u8>>(2)?)))?
            .filter_map(Result::ok)
            .filter(|(_, t, _)| type_ok(t))
            .map(|(id, _, blob)| (id, cosine(q, &decode(&blob))))
            .filter(|(_, s)| *s > 0.05)
            .collect();
        scored.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        for (rank, (id, _)) in scored.into_iter().take(200).enumerate() {
            let e = fused.entry(id).or_insert((0.0, false, false));
            e.0 += 1.0 / (60.0 + rank as f64);
            e.2 = true;
        }
    }
    let mut out: Vec<Value> = Vec::new();
    if fused.is_empty() && query.trim().is_empty() && qvec.is_none() {
        let rows: Vec<Value> = c
            .prepare(&format!("SELECT {COLS} FROM memories WHERE status = 'active' ORDER BY updated_at DESC LIMIT 500"))?
            .query_map([], row)?
            .collect::<Result<_, _>>()?;
        out = rows.into_iter().filter(|m| type_ok(m["type"].as_str().unwrap_or(""))).take(limit).collect();
        return Ok(json!(out));
    }
    for (id, (rrf, text, vec_hit)) in fused {
        let Ok(m) = get(c, &id) else { continue };
        if m["status"] != "active" || !type_ok(m["type"].as_str().unwrap_or("")) {
            continue;
        }
        let confidence = m["confidence"].as_f64().unwrap_or(0.5);
        let age_days = ((now - m["updated_at"].as_i64().unwrap_or(now)) as f64 / 86_400_000.0).max(0.0);
        let score = rrf * (0.5 + 0.5 * confidence) * (1.0 + 0.15 * (-age_days / 30.0).exp());
        let mut m = m;
        m["score"] = json!(score);
        m["match"] = json!(match (text, vec_hit) {
            (true, true) => "both",
            (true, false) => "text",
            _ => "vector",
        });
        out.push(m);
    }
    out.sort_by(|a, b| b["score"].as_f64().partial_cmp(&a["score"].as_f64()).unwrap_or(std::cmp::Ordering::Equal));
    out.truncate(limit);
    Ok(json!(out))
}

/// Records changed after `since` (any status), for sync. Embeddings stay local.
pub fn changes(c: &Connection, p: P) -> R<Value> {
    let since = p.i64_or("since", 0);
    let limit = p.i64_or("limit", 500).clamp(1, 2000);
    let rows: Vec<Value> = c
        .prepare(&format!("SELECT {COLS} FROM memories WHERE updated_at > ?1 ORDER BY updated_at, id LIMIT ?2"))?
        .query_map(params![since, limit], row)?
        .collect::<Result<_, _>>()?;
    let cursor = rows.last().and_then(|r| r["updated_at"].as_i64()).unwrap_or(since);
    Ok(json!({ "records": rows, "cursor": cursor }))
}

/// Last-writer-wins import: a record replaces the local copy when its `updated_at` is newer (ties
/// broken by device id). Statuses travel, so deletions and supersessions propagate.
pub fn merge(tx: &mut Tx, p: P) -> R<Value> {
    let records = match p.get("records") {
        Some(Value::Array(a)) => a.clone(),
        _ => return Err(RpcError::bad("records must be an array")),
    };
    let (mut inserted, mut updated, mut skipped) = (0, 0, 0);
    for rec in records.iter().take(5000) {
        let r = P(rec);
        let Ok(id) = r.str("id") else { skipped += 1; continue };
        let Ok(content) = r.str("content") else { skipped += 1; continue };
        if looks_secret(content) {
            skipped += 1;
            continue;
        }
        let updated_at = r.i64_or("updated_at", tx.now);
        let status = r.opt_str("status").unwrap_or("active");
        let kind = r.opt_str("type").filter(|t| TYPES.contains(t)).unwrap_or("semantic");
        let local: Option<(i64, Option<String>)> = optional(tx.c.query_row(
            "SELECT updated_at, device_id FROM memories WHERE id = ?1",
            params![id],
            |x| Ok((x.get(0)?, x.get(1)?)),
        ))?;
        let newer = match &local {
            None => true,
            Some((at, dev)) => updated_at > *at || (updated_at == *at && r.opt_str("device_id").unwrap_or("") > dev.as_deref().unwrap_or("")),
        };
        if !newer {
            skipped += 1;
            continue;
        }
        let args = params![
            id, kind, r.opt_str("subject"), r.opt_str("predicate"), truncate(content, MAX_CONTENT), r.opt_str("value"),
            r.f64_or("confidence", 0.7).clamp(0.0, 1.0), r.opt_str("source").unwrap_or("sync"), r.json_text("provenance"),
            r.opt_str("device_id"), r.opt_str("task_id"), status, r.opt_str("supersedes"), r.opt_str("superseded_by"),
            r.i64_or("created_at", updated_at), updated_at, r.i64_or("observed_at", updated_at)
        ];
        if local.is_none() {
            tx.c.execute(
                "INSERT INTO memories (id, type, subject, predicate, content, value, confidence, source, provenance, device_id, task_id,
                   status, supersedes, superseded_by, created_at, updated_at, observed_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
                args,
            )?;
            inserted += 1;
        } else {
            tx.c.execute(
                "UPDATE memories SET type = ?2, subject = ?3, predicate = ?4, content = ?5, value = ?6, confidence = ?7, source = ?8,
                   provenance = ?9, device_id = ?10, task_id = ?11, status = ?12, supersedes = ?13, superseded_by = ?14,
                   created_at = ?15, updated_at = ?16, observed_at = ?17, embedding = NULL, embedding_model = NULL WHERE id = ?1",
                args,
            )?;
            updated += 1;
        }
        if status == "active" {
            fts_upsert(tx.c, id, content, r.opt_str("subject"))?;
        } else {
            fts_delete(tx.c, id)?;
        }
    }
    if inserted + updated > 0 {
        tx.emit("memory.merged", None, json!({ "inserted": inserted, "updated": updated }))?;
    }
    Ok(json!({ "inserted": inserted, "updated": updated, "skipped": skipped }))
}

/// Stores an embedding computed by a client for an existing record.
pub fn embed(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let model = p.str("model")?;
    let v = vector(p, "embedding")?.ok_or_else(|| RpcError::bad("embedding is required"))?;
    let n = tx.c.execute("UPDATE memories SET embedding = ?1, embedding_model = ?2 WHERE id = ?3", params![encode(&v), model, id])?;
    Ok(json!({ "ok": n > 0 }))
}

pub fn stats(c: &Connection) -> R<Value> {
    let rows: Vec<Value> = c
        .prepare("SELECT type, status, COUNT(*) FROM memories GROUP BY type, status")?
        .query_map([], |r| Ok(json!({ "type": r.get::<_, String>(0)?, "status": r.get::<_, String>(1)?, "count": r.get::<_, i64>(2)? })))?
        .collect::<Result<_, _>>()?;
    Ok(json!(rows))
}
