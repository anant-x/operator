//! The personal world model: the people, courses, projects, goals, organizations, places,
//! accounts, applications, trips, preferences and circumstances in the owner's life, and how
//! they relate. Connectors, agents and the owner keep it current; every module of the
//! intelligence layer reads the same model. Facts the owner stated outrank what agents inferred.

use crate::db::{optional, Tx};
use crate::error::{RpcError, R};
use crate::params::{parse_json, P};
use crate::store::memory::fts_query;
use crate::util::truncate;
use rusqlite::{params, Connection, Row};
use serde_json::{json, Map, Value};

pub const TYPES: [&str; 16] = [
    "person", "organization", "course", "project", "goal", "skill", "interest", "place", "account", "document",
    "application", "trip", "preference", "circumstance", "event", "subscription",
];

pub const SCHEMA: &str = r#"
    CREATE TABLE entities (
      id TEXT PRIMARY KEY, type TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL, summary TEXT, attrs TEXT,
      importance REAL NOT NULL DEFAULT 0.5, status TEXT NOT NULL DEFAULT 'active', source TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 0.7, owner_confirmed INTEGER NOT NULL DEFAULT 0, mentions INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_seen INTEGER NOT NULL,
      UNIQUE (type, key)
    );
    CREATE INDEX entities_type ON entities(type, status, importance DESC);
    CREATE VIRTUAL TABLE entities_fts USING fts5(name, summary, id UNINDEXED, tokenize = 'porter unicode61');
    CREATE TABLE relations (
      id TEXT PRIMARY KEY, subject_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE, predicate TEXT NOT NULL,
      object_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE, attrs TEXT, confidence REAL NOT NULL DEFAULT 0.7,
      source TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE (subject_id, predicate, object_id)
    );
    CREATE INDEX relations_object ON relations(object_id, predicate);
"#;

const COLS: &str = "id, type, key, name, summary, attrs, importance, status, source, confidence, owner_confirmed, mentions, created_at, updated_at, last_seen";

fn row(r: &Row) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": r.get::<_, String>(0)?, "type": r.get::<_, String>(1)?, "key": r.get::<_, String>(2)?, "name": r.get::<_, String>(3)?,
        "summary": r.get::<_, Option<String>>(4)?, "attrs": parse_json(r.get(5)?), "importance": r.get::<_, f64>(6)?,
        "status": r.get::<_, String>(7)?, "source": r.get::<_, String>(8)?, "confidence": r.get::<_, f64>(9)?,
        "owner_confirmed": r.get::<_, i64>(10)? != 0, "mentions": r.get::<_, i64>(11)?, "created_at": r.get::<_, i64>(12)?,
        "updated_at": r.get::<_, i64>(13)?, "last_seen": r.get::<_, i64>(14)?
    }))
}

/// Lowercase words joined by single spaces: "  Dr. Jane  Doe " and "dr jane doe" are one key.
pub fn normalize_key(s: &str) -> String {
    s.split(|c: char| !(c.is_alphanumeric() || c == '@' || c == '.' || c == '-' || c == '_' || c == '+'))
        .map(|w| w.trim_matches('.').to_lowercase())
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn is_owner(source: &str) -> bool {
    source.starts_with("owner")
}

pub fn get(c: &Connection, id: &str) -> R<Value> {
    optional(c.query_row(&format!("SELECT {COLS} FROM entities WHERE id = ?1"), params![id], row))?
        .ok_or_else(|| RpcError::not_found(format!("no entity {id}")))
}

fn find(c: &Connection, kind: &str, key: &str) -> R<Option<Value>> {
    optional(c.query_row(&format!("SELECT {COLS} FROM entities WHERE type = ?1 AND key = ?2"), params![kind, key], row))
}

fn index(c: &Connection, id: &str, name: &str, summary: Option<&str>) -> R<()> {
    c.execute("DELETE FROM entities_fts WHERE id = ?1", params![id])?;
    c.execute("INSERT INTO entities_fts (name, summary, id) VALUES (?1, ?2, ?3)", params![name, summary.unwrap_or(""), id])?;
    Ok(())
}

/// Resolves a reference to an entity id: {"id"} or {"type", "key"|"name"} (created when `create`).
fn resolve(tx: &mut Tx, r: &Value, source: &str, create: bool) -> R<String> {
    let p = P(r);
    if let Some(id) = p.opt_str("id") {
        get(tx.c, id)?;
        return Ok(id.to_string());
    }
    let kind = p.str("type")?;
    let key = normalize_key(p.opt_str("key").or(p.opt_str("name")).ok_or_else(|| RpcError::bad("an entity reference needs id, key or name"))?);
    if let Some(e) = find(tx.c, kind, &key)? {
        return Ok(e["id"].as_str().unwrap_or_default().to_string());
    }
    if !create {
        return Err(RpcError::not_found(format!("no {kind} {key}")));
    }
    let mut spec = r.clone();
    spec["source"] = json!(source);
    Ok(upsert_one(tx, P(&spec))?["id"].as_str().unwrap_or_default().to_string())
}

fn upsert_one(tx: &mut Tx, p: P) -> R<Value> {
    let kind = p.str("type")?;
    if !TYPES.contains(&kind) {
        return Err(RpcError::bad(format!("type must be one of {}", TYPES.join(", "))));
    }
    let name = truncate(p.str("name")?.trim(), 300);
    let key = normalize_key(p.opt_str("key").unwrap_or(&name));
    if key.is_empty() {
        return Err(RpcError::bad("the entity needs a name with letters or digits"));
    }
    let source = p.str("source")?.to_string();
    let owner = is_owner(&source);
    let summary = p.opt_str("summary").map(|s| truncate(s, 2000));
    let attrs = match p.get("attrs") {
        Some(Value::Object(m)) => Some(m.clone()),
        Some(_) => return Err(RpcError::bad("attrs must be an object")),
        None => None,
    };
    if let Some(m) = &attrs {
        if m.values().any(|v| crate::store::memory::looks_secret(&v.to_string())) {
            return Err(RpcError::bad("entity attributes cannot hold secrets"));
        }
    }
    let importance = p.opt_f64("importance").map(|v| v.clamp(0.0, 1.0));
    let confidence = p.f64_or("confidence", if owner { 1.0 } else { 0.7 }).clamp(0.0, 1.0);
    let status = p.opt_str("status");
    if let Some(s) = status {
        if !["active", "inactive", "archived"].contains(&s) {
            return Err(RpcError::bad("status must be active, inactive or archived"));
        }
    }
    if let Some(e) = find(tx.c, kind, &key)? {
        let id = e["id"].as_str().unwrap_or_default().to_string();
        let confirmed = e["owner_confirmed"].as_bool().unwrap_or(false);
        // An agent adds what it learned but does not overwrite what the owner said.
        let mut merged: Map<String, Value> = e["attrs"].as_object().cloned().unwrap_or_default();
        let owned: Vec<String> = merged.get("_owner_keys").and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect()).unwrap_or_default();
        let mut owner_keys = owned.clone();
        if let Some(m) = attrs {
            for (k, v) in m {
                if k.starts_with('_') || (!owner && owned.contains(&k)) {
                    continue;
                }
                if owner && !owner_keys.contains(&k) {
                    owner_keys.push(k.clone());
                }
                if v.is_null() { merged.remove(&k); } else { merged.insert(k, v); }
            }
        }
        if !owner_keys.is_empty() {
            merged.insert("_owner_keys".into(), json!(owner_keys));
        }
        let keep_text = confirmed && !owner;
        let new_name = if keep_text { e["name"].as_str().unwrap_or(&name).to_string() } else { name.clone() };
        let new_summary = if keep_text || summary.is_none() { e["summary"].as_str().map(String::from) } else { summary.clone() };
        let new_importance = if keep_text { e["importance"].as_f64().unwrap_or(0.5) } else { importance.unwrap_or(e["importance"].as_f64().unwrap_or(0.5)) };
        let new_status = if keep_text { e["status"].as_str().unwrap_or("active").to_string() } else { status.unwrap_or(e["status"].as_str().unwrap_or("active")).to_string() };
        let new_conf = if owner { 1.0 } else { e["confidence"].as_f64().unwrap_or(0.7).max(confidence) };
        tx.c.execute(
            "UPDATE entities SET name = ?1, summary = ?2, attrs = ?3, importance = ?4, status = ?5, confidence = ?6,
               owner_confirmed = MAX(owner_confirmed, ?7), mentions = mentions + 1, updated_at = ?8, last_seen = ?8 WHERE id = ?9",
            params![new_name, new_summary, Value::Object(merged).to_string(), new_importance, new_status, new_conf, owner as i64, tx.now, id],
        )?;
        index(tx.c, &id, &new_name, new_summary.as_deref())?;
        tx.emit("world.entity.updated", None, json!({ "id": id, "type": kind, "name": new_name }))?;
        return get(tx.c, &id);
    }
    let id = crate::util::new_id("ent");
    let mut stored = attrs.unwrap_or_default();
    if owner && !stored.is_empty() {
        let keys: Vec<Value> = stored.keys().map(|k| json!(k)).collect();
        stored.insert("_owner_keys".into(), Value::Array(keys));
    }
    tx.c.execute(
        &format!("INSERT INTO entities ({COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 1, ?12, ?12, ?12)"),
        params![id, kind, key, name, summary, Value::Object(stored).to_string(), importance.unwrap_or(0.5), status.unwrap_or("active"), source,
                confidence, owner as i64, tx.now],
    )?;
    index(tx.c, &id, &name, summary.as_deref())?;
    tx.emit("world.entity.created", None, json!({ "id": id, "type": kind, "name": name, "source": source }))?;
    get(tx.c, &id)
}

fn link_one(tx: &mut Tx, subject: &str, predicate: &str, object: &str, attrs: Option<&Value>, confidence: f64, source: &str) -> R<Value> {
    let predicate = normalize_key(predicate).replace(' ', "_");
    if predicate.is_empty() || predicate.len() > 64 {
        return Err(RpcError::bad("predicate must be a short word or phrase"));
    }
    if subject == object {
        return Err(RpcError::bad("an entity cannot relate to itself"));
    }
    let existing: Option<String> = optional(tx.c.query_row(
        "SELECT id FROM relations WHERE subject_id = ?1 AND predicate = ?2 AND object_id = ?3",
        params![subject, predicate, object],
        |r| r.get(0),
    ))?;
    let id = match existing {
        Some(id) => {
            tx.c.execute(
                "UPDATE relations SET attrs = COALESCE(?1, attrs), confidence = MAX(confidence, ?2), updated_at = ?3 WHERE id = ?4",
                params![attrs.map(Value::to_string), confidence, tx.now, id],
            )?;
            id
        }
        None => {
            let id = crate::util::new_id("rel");
            tx.c.execute(
                "INSERT INTO relations (id, subject_id, predicate, object_id, attrs, confidence, source, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
                params![id, subject, predicate, object, attrs.map(Value::to_string), confidence, source, tx.now],
            )?;
            tx.emit("world.relation.added", None, json!({ "id": id, "subject_id": subject, "predicate": predicate, "object_id": object }))?;
            id
        }
    };
    Ok(json!({ "id": id, "subject_id": subject, "predicate": predicate, "object_id": object }))
}

/// world.upsert: one entity (merged by type + key), optionally with relations to others:
/// relations: [{predicate, to: {type, name|key|id}, direction?: "out"|"in", attrs?}].
pub fn upsert(tx: &mut Tx, p: P) -> R<Value> {
    let source = p.str("source")?.to_string();
    let entity = upsert_one(tx, p)?;
    let id = entity["id"].as_str().unwrap_or_default().to_string();
    let mut links = vec![];
    if let Some(Value::Array(rels)) = p.get("relations") {
        for r in rels.iter().take(50) {
            let rp = P(r);
            let to = r.get("to").ok_or_else(|| RpcError::bad("each relation needs to"))?;
            let other = resolve(tx, to, &source, true)?;
            let conf = rp.f64_or("confidence", if is_owner(&source) { 1.0 } else { 0.7 }).clamp(0.0, 1.0);
            let (s, o) = if rp.opt_str("direction") == Some("in") { (other.as_str(), id.as_str()) } else { (id.as_str(), other.as_str()) };
            links.push(link_one(tx, s, rp.str("predicate")?, o, rp.get("attrs"), conf, &source)?);
        }
    }
    Ok(json!({ "entity": get(tx.c, &id)?, "relations": links }))
}

pub fn link(tx: &mut Tx, p: P) -> R<Value> {
    let source = p.str("source")?.to_string();
    let s = resolve(tx, p.get("subject").ok_or_else(|| RpcError::bad("subject is required"))?, &source, p.bool_or("create", false))?;
    let o = resolve(tx, p.get("object").ok_or_else(|| RpcError::bad("object is required"))?, &source, p.bool_or("create", false))?;
    let conf = p.f64_or("confidence", if is_owner(&source) { 1.0 } else { 0.7 }).clamp(0.0, 1.0);
    link_one(tx, &s, p.str("predicate")?, &o, p.get("attrs"), conf, &source)
}

pub fn unlink(tx: &mut Tx, p: P) -> R<Value> {
    let n = tx.c.execute("DELETE FROM relations WHERE id = ?1", params![p.str("id")?])?;
    Ok(json!({ "removed": n > 0 }))
}

/// Deletes an entity and its relations (owner only: the owner decides what Operator forgets).
pub fn forget(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let e = get(tx.c, id)?;
    tx.c.execute("DELETE FROM relations WHERE subject_id = ?1 OR object_id = ?1", params![id])?;
    tx.c.execute("DELETE FROM entities WHERE id = ?1", params![id])?;
    tx.c.execute("DELETE FROM entities_fts WHERE id = ?1", params![id])?;
    tx.emit("world.entity.forgotten", None, json!({ "id": id, "type": e["type"] }))?;
    Ok(json!({ "removed": true }))
}

fn relations_of(c: &Connection, id: &str) -> R<Vec<Value>> {
    let rows: Vec<Value> = c
        .prepare(
            "SELECT r.id, r.subject_id, r.predicate, r.object_id, r.attrs, r.confidence, r.source,
                    s.type, s.name, o.type, o.name
             FROM relations r JOIN entities s ON s.id = r.subject_id JOIN entities o ON o.id = r.object_id
             WHERE r.subject_id = ?1 OR r.object_id = ?1 ORDER BY r.updated_at DESC LIMIT 200",
        )?
        .query_map(params![id], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?, "subject_id": r.get::<_, String>(1)?, "predicate": r.get::<_, String>(2)?,
                "object_id": r.get::<_, String>(3)?, "attrs": parse_json(r.get(4)?), "confidence": r.get::<_, f64>(5)?,
                "source": r.get::<_, String>(6)?, "subject": { "type": r.get::<_, String>(7)?, "name": r.get::<_, String>(8)? },
                "object": { "type": r.get::<_, String>(9)?, "name": r.get::<_, String>(10)? }
            }))
        })?
        .collect::<Result<_, _>>()?;
    Ok(rows)
}

/// world.get: by id or by type + key/name, with its relations in both directions.
pub fn get_full(c: &Connection, p: P) -> R<Value> {
    let e = if let Some(id) = p.opt_str("id") {
        get(c, id)?
    } else {
        let kind = p.str("type")?;
        let key = normalize_key(p.opt_str("key").or(p.opt_str("name")).ok_or_else(|| RpcError::bad("id, key or name is required"))?);
        find(c, kind, &key)?.ok_or_else(|| RpcError::not_found(format!("no {kind} {key}")))?
    };
    let id = e["id"].as_str().unwrap_or_default().to_string();
    let mut out = e;
    out["relations"] = json!(relations_of(c, &id)?);
    Ok(out)
}

/// world.search: full text over names and summaries, filtered by type and status, ranked by
/// relevance, importance and how recently the entity was seen. Without a query: the most
/// important entities.
pub fn search(c: &Connection, p: P) -> R<Value> {
    let limit = p.i64_or("limit", 20).clamp(1, 200) as usize;
    let types = p.strs("types");
    let statuses = { let s = p.strs("status"); if s.is_empty() { vec!["active".to_string()] } else { s } };
    let now = crate::util::now_ms();
    let keep = |e: &Value| {
        (types.is_empty() || types.iter().any(|t| e["type"] == t.as_str())) && statuses.iter().any(|s| e["status"] == s.as_str())
    };
    let rank = |e: &Value, relevance: f64| {
        let age_days = ((now - e["last_seen"].as_i64().unwrap_or(now)) as f64 / 86_400_000.0).max(0.0);
        relevance * (0.5 + e["importance"].as_f64().unwrap_or(0.5)) * (0.6 + 0.4 * (-age_days / 60.0).exp())
    };
    let mut out: Vec<Value> = Vec::new();
    match fts_query(p.opt_str("query").unwrap_or("")) {
        Some(expr) => {
            let ids: Vec<String> = c
                .prepare("SELECT id FROM entities_fts WHERE entities_fts MATCH ?1 ORDER BY bm25(entities_fts) LIMIT 300")?
                .query_map(params![expr], |r| r.get(0))?
                .collect::<Result<_, _>>()?;
            for (i, id) in ids.iter().enumerate() {
                let Ok(mut e) = get(c, id) else { continue };
                if !keep(&e) {
                    continue;
                }
                e["score"] = json!(rank(&e, 1.0 / (1.0 + i as f64 * 0.15)));
                out.push(e);
            }
        }
        None => {
            let rows: Vec<Value> = c
                .prepare(&format!("SELECT {COLS} FROM entities ORDER BY importance DESC, last_seen DESC LIMIT 2000"))?
                .query_map([], row)?
                .collect::<Result<_, _>>()?;
            for mut e in rows.into_iter().filter(|e| keep(e)) {
                e["score"] = json!(rank(&e, 1.0));
                out.push(e);
            }
        }
    }
    out.sort_by(|a, b| b["score"].as_f64().partial_cmp(&a["score"].as_f64()).unwrap_or(std::cmp::Ordering::Equal));
    out.truncate(limit);
    if p.bool_or("with_relations", false) {
        for e in out.iter_mut() {
            let id = e["id"].as_str().unwrap_or_default().to_string();
            e["relations"] = json!(relations_of(c, &id)?);
        }
    }
    Ok(json!(out))
}

/// world.overview: counts per type and the most important active entities of each.
pub fn overview(c: &Connection, p: P) -> R<Value> {
    let per = p.i64_or("per_type", 5).clamp(1, 50);
    let counts: Vec<(String, i64)> = c
        .prepare("SELECT type, COUNT(*) FROM entities WHERE status = 'active' GROUP BY type ORDER BY type")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<_, _>>()?;
    let mut top = Map::new();
    for (kind, _) in &counts {
        let rows: Vec<Value> = c
            .prepare(&format!("SELECT {COLS} FROM entities WHERE status = 'active' AND type = ?1 ORDER BY importance DESC, last_seen DESC LIMIT ?2"))?
            .query_map(params![kind, per], row)?
            .collect::<Result<_, _>>()?;
        top.insert(kind.clone(), json!(rows));
    }
    let relations: i64 = c.query_row("SELECT COUNT(*) FROM relations", [], |r| r.get(0))?;
    let counts: Map<String, Value> = counts.into_iter().map(|(k, v)| (k, json!(v))).collect();
    Ok(json!({ "counts": counts, "top": top, "relations": relations }))
}
