//! Connectors Operator writes for itself when it lacks a capability: a declarative description of
//! an outside API (an https base URL, how to authenticate, and its operations). They are data, not
//! code, and they start as proposals. The daemon, not the generator, decides what each operation
//! may do from its HTTP method; every operation that changes something must name a read operation
//! that verifies it; a connector's credential is its own keychain entry, so it can never borrow
//! another connector's access; and only the owner can enable one, after its tests passed.

use crate::db::{optional, Tx};
use crate::error::{RpcError, R};
use crate::params::{parse_json, P};
use crate::util::truncate;
use rusqlite::{params, Connection, Row};
use serde_json::{json, Value};

/// Migration 7: generated connectors, confirmed savings and amounts in the authorization log.
pub const SCHEMA: &str = r#"
    CREATE TABLE connectors (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, version INTEGER NOT NULL, status TEXT NOT NULL, spec TEXT NOT NULL,
      tests TEXT, purpose TEXT, proposed_by TEXT, decided_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    ALTER TABLE outcomes ADD COLUMN minutes_confirmed REAL;
    ALTER TABLE outcomes ADD COLUMN money_confirmed REAL;
    ALTER TABLE outcomes ADD COLUMN evidence TEXT;
    ALTER TABLE authz_log ADD COLUMN amount REAL;
    ALTER TABLE authz_log ADD COLUMN currency TEXT;
"#;

const STATUSES: [&str; 6] = ["proposed", "tested", "failed", "enabled", "disabled", "rejected"];
/// Categories a generated operation may declare for itself. Anything else (including "read" or
/// "prepare" for a method that changes something) is replaced by what the method implies.
const DECLARABLE: [&str; 5] = ["send", "delete", "purchase", "payment", "account"];
const HEADERS_REFUSED: [&str; 6] = ["host", "cookie", "content-length", "transfer-encoding", "connection", "proxy-authorization"];

fn ident(s: &str, max: usize) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && b.len() <= max && b[0].is_ascii_lowercase() && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_')
}

/// Hosts a connector may never reach: the owner's machine and network, and cloud metadata.
fn private_host(host: &str) -> bool {
    let h = host.trim_start_matches('[').trim_end_matches(']').to_lowercase();
    if h == "localhost" || h.ends_with(".localhost") || h.ends_with(".local") || h.ends_with(".internal") || h.ends_with(".home.arpa") {
        return true;
    }
    if let Ok(ip) = h.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v) => v.is_private() || v.is_loopback() || v.is_link_local() || v.is_unspecified() || v.octets()[0] == 100 && (64..128).contains(&v.octets()[1]),
            std::net::IpAddr::V6(v) => v.is_loopback() || v.is_unspecified() || (v.segments()[0] & 0xfe00) == 0xfc00 || (v.segments()[0] & 0xffc0) == 0xfe80,
        };
    }
    false
}

/// What an operation may do, from its method; a declaration can only make it stricter.
pub fn effective_category(method: &str, declared: Option<&str>) -> &'static str {
    let declared = declared.map(str::to_lowercase);
    let pick = |d: &str| DECLARABLE.iter().find(|x| **x == d).copied();
    match method {
        "GET" | "HEAD" => "read",
        "DELETE" => match declared.as_deref().and_then(pick) {
            Some("purchase") => "purchase",
            Some("payment") => "payment",
            _ => "delete",
        },
        _ => declared.as_deref().and_then(pick).unwrap_or("send"),
    }
}

/// Checks a proposed spec and returns it normalized: effective categories, the fixed credential
/// account, and nothing the daemon does not understand.
pub fn normalize(id: &str, spec: &Value) -> R<Value> {
    if !ident(id, 40) {
        return Err(RpcError::bad("id must be 2-40 lowercase letters, digits or _ and start with a letter"));
    }
    let s = P(spec);
    let name = truncate(s.opt_str("name").unwrap_or(id), 80);
    let base = s.str("base_url")?.trim_end_matches('/').to_string();
    let rest = base.strip_prefix("https://").ok_or_else(|| RpcError::bad("base_url must be https"))?;
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = host.rsplit_once('@').map_or(host, |(_, h)| h); // no credentials in the URL
    if rest.contains('@') {
        return Err(RpcError::bad("base_url must not contain credentials"));
    }
    let hostname = host.split(':').next().unwrap_or("");
    if hostname.is_empty() || private_host(hostname) {
        return Err(RpcError::bad("base_url must be a public host"));
    }
    let auth = s.get("auth").cloned().unwrap_or(json!({ "type": "none" }));
    let a = P(&auth);
    let kind = a.opt_str("type").unwrap_or("none");
    let auth = match kind {
        "none" => json!({ "type": "none" }),
        "bearer" => json!({ "type": "bearer" }),
        "header" => {
            let h = a.str("header")?.to_lowercase();
            if h.len() > 40 || !h.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-') || HEADERS_REFUSED.contains(&h.as_str()) {
                return Err(RpcError::bad("auth.header is not a header a connector may set"));
            }
            json!({ "type": "header", "header": h, "prefix": a.opt_str("prefix").map(|p| truncate(p, 20)) })
        }
        "query" => {
            let q = a.str("param")?;
            if !ident(q, 40) && !q.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-') {
                return Err(RpcError::bad("auth.param must be a plain parameter name"));
            }
            json!({ "type": "query", "param": q })
        }
        _ => return Err(RpcError::bad("auth.type must be none, bearer, header or query")),
    };
    let ops = s.get("operations").and_then(Value::as_array).ok_or_else(|| RpcError::bad("operations must be a list"))?;
    if ops.is_empty() || ops.len() > 30 {
        return Err(RpcError::bad("a connector has 1 to 30 operations"));
    }
    let mut out = vec![];
    let mut reads = std::collections::BTreeSet::new();
    for o in ops {
        let op = P(o);
        let oid = op.str("id")?;
        if !ident(oid, 40) {
            return Err(RpcError::bad(format!("operation id {oid} must be lowercase letters, digits or _")));
        }
        if out.iter().any(|x: &Value| x["id"] == oid) {
            return Err(RpcError::bad(format!("operation {oid} is defined twice")));
        }
        let method = op.str("method")?.to_uppercase();
        if !["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].contains(&method.as_str()) {
            return Err(RpcError::bad(format!("operation {oid}: method must be GET, HEAD, POST, PUT, PATCH or DELETE")));
        }
        let path = op.str("path")?;
        if !path.starts_with('/') || path.contains("..") || path.contains("://") || path.contains('#') || path.len() > 300 {
            return Err(RpcError::bad(format!("operation {oid}: path must start with / and stay on the base URL")));
        }
        let category = effective_category(&method, op.opt_str("category"));
        if category == "read" {
            reads.insert(oid.to_string());
        }
        out.push(json!({
            "id": oid, "method": method, "path": path, "category": category,
            "description": truncate(op.opt_str("description").unwrap_or(""), 300),
            "params": o.get("params").cloned().unwrap_or(json!({})),
            "body": o.get("body").cloned().unwrap_or(Value::Null),
            "verify_with": op.opt_str("verify_with"),
            "expect": o.get("expect").cloned().unwrap_or(Value::Null),
        }));
    }
    for o in &out {
        if o["category"] != "read" {
            let v = o["verify_with"].as_str().unwrap_or("");
            if !reads.contains(v) {
                return Err(RpcError::bad(format!(
                    "operation {} changes something, so verify_with must name one of this connector's read operations that confirms it",
                    o["id"].as_str().unwrap_or("")
                )));
            }
        }
    }
    Ok(json!({ "id": id, "name": name, "base_url": base, "auth": auth, "credential": format!("connector.{id}"), "operations": out,
               "docs_url": s.opt_str("docs_url").map(|d| truncate(d, 300)) }))
}

const COLS: &str = "id, name, version, status, spec, tests, purpose, proposed_by, decided_by, created_at, updated_at";

fn row(r: &Row) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?, "version": r.get::<_, i64>(2)?, "status": r.get::<_, String>(3)?,
        "spec": parse_json(r.get(4)?), "tests": parse_json(r.get(5)?), "purpose": r.get::<_, Option<String>>(6)?,
        "proposed_by": r.get::<_, Option<String>>(7)?, "decided_by": r.get::<_, Option<String>>(8)?,
        "created_at": r.get::<_, i64>(9)?, "updated_at": r.get::<_, i64>(10)?
    }))
}

pub fn get(c: &Connection, id: &str) -> R<Value> {
    optional(c.query_row(&format!("SELECT {COLS} FROM connectors WHERE id = ?1"), params![id], row))?
        .ok_or_else(|| RpcError::not_found(format!("no connector {id}")))
}

pub fn get_p(c: &Connection, p: P) -> R<Value> {
    get(c, p.str("id")?)
}

pub fn list(c: &Connection, p: P) -> R<Value> {
    let statuses = p.strs("status");
    let rows: Vec<Value> = c
        .prepare(&format!("SELECT {COLS} FROM connectors ORDER BY updated_at DESC"))?
        .query_map([], row)?
        .collect::<Result<_, _>>()?;
    Ok(json!(rows.into_iter().filter(|r| statuses.is_empty() || statuses.iter().any(|s| r["status"] == s.as_str())).collect::<Vec<_>>()))
}

/// connector.propose: a new connector, or a new version of one (which must be tested and enabled
/// again: a change never inherits the old version's approval).
pub fn propose(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let spec = normalize(id, p.get("spec").ok_or_else(|| RpcError::bad("spec is required"))?)?;
    let purpose = p.opt_str("purpose").map(|s| truncate(s, 1000));
    let existing: Option<Value> = optional(tx.c.query_row(&format!("SELECT {COLS} FROM connectors WHERE id = ?1"), params![id], row))?;
    // A connector's key belongs to the host it was written for: a new version cannot take it to
    // another host (that would send the owner's key wherever the new version points).
    if let Some(e) = &existing {
        let host = |v: &Value| v["base_url"].as_str().unwrap_or("").trim_start_matches("https://").split(['/', '?', '#']).next().unwrap_or("").to_lowercase();
        if host(&e["spec"]) != host(&spec) {
            return Err(RpcError::bad(format!("connector {id} talks to {}; a version for another host needs a new id (and its own key)", host(&e["spec"]))));
        }
    }
    let version = match &existing {
        Some(e) if e["spec"] == spec => return Ok(json!({ "connector": e, "changed": false })),
        Some(e) => e["version"].as_i64().unwrap_or(0) + 1,
        None => 1,
    };
    tx.c.execute(
        "INSERT INTO connectors (id, name, version, status, spec, tests, purpose, proposed_by, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'proposed', ?4, NULL, ?5, ?6, ?7, ?7)
         ON CONFLICT(id) DO UPDATE SET name = ?2, version = ?3, status = 'proposed', spec = ?4, tests = NULL, purpose = COALESCE(?5, purpose),
           proposed_by = ?6, decided_by = NULL, updated_at = ?7",
        params![id, spec["name"].as_str(), version, spec.to_string(), purpose, tx.source, tx.now],
    )?;
    tx.emit("connector.proposed", None, json!({ "id": id, "version": version, "name": spec["name"], "operations": spec["operations"].as_array().map_or(0, Vec::len) }))?;
    Ok(json!({ "connector": get(tx.c, id)?, "changed": true }))
}

/// connector.record_test: results of testing a version in isolation. Passing needs every tested
/// operation to pass and at least one read operation among them.
pub fn record_test(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let c = get(tx.c, id)?;
    let version = p.i64_or("version", c["version"].as_i64().unwrap_or(0));
    if version != c["version"].as_i64().unwrap_or(-1) {
        return Err(RpcError::conflict(format!("connector {id} is at version {}, not {version}", c["version"])));
    }
    if !["proposed", "tested", "failed"].contains(&c["status"].as_str().unwrap_or("")) {
        return Err(RpcError::conflict(format!("connector {id} is {}; propose a new version to test it again", c["status"].as_str().unwrap_or(""))));
    }
    let results = p.get("results").and_then(Value::as_array).cloned().unwrap_or_default();
    let ops = c["spec"]["operations"].as_array().cloned().unwrap_or_default();
    let category_of = |op: &str| ops.iter().find(|o| o["id"] == op).and_then(|o| o["category"].as_str()).map(str::to_string);
    let mut passed_read = false;
    let mut clean = vec![];
    for r in results.iter().take(60) {
        let op = P(r).str("operation")?;
        let cat = category_of(op).ok_or_else(|| RpcError::bad(format!("no operation {op}")))?;
        let ok = r.get("ok").and_then(Value::as_bool).unwrap_or(false);
        passed_read |= ok && cat == "read";
        clean.push(json!({ "operation": op, "ok": ok, "status": r.get("status"), "detail": truncate(P(r).opt_str("detail").unwrap_or(""), 500) }));
    }
    let ok = !clean.is_empty() && passed_read && clean.iter().all(|r| r["ok"] == true);
    let status = if ok { "tested" } else { "failed" };
    let tests = json!({ "at": tx.now, "ok": ok, "results": clean, "by": tx.source });
    tx.c.execute("UPDATE connectors SET status = ?1, tests = ?2, updated_at = ?3 WHERE id = ?4", params![status, tests.to_string(), tx.now, id])?;
    tx.emit("connector.tested", None, json!({ "id": id, "version": version, "ok": ok }))?;
    get(tx.c, id)
}

/// connector.set_status (owner only): enable a tested connector, or disable or reject one.
pub fn set_status(tx: &mut Tx, p: P) -> R<Value> {
    let id = p.str("id")?;
    let to = p.str("status")?;
    if !["enabled", "disabled", "rejected"].contains(&to) {
        return Err(RpcError::bad("status must be enabled, disabled or rejected"));
    }
    let c = get(tx.c, id)?;
    let from = c["status"].as_str().unwrap_or("").to_string();
    if to == "enabled" && !(from == "tested" || (from == "disabled" && c["tests"]["ok"] == true)) {
        return Err(RpcError::conflict(format!("connector {id} is {from}: only a connector whose tests passed can be enabled")));
    }
    debug_assert!(STATUSES.contains(&to));
    tx.c.execute("UPDATE connectors SET status = ?1, decided_by = ?2, updated_at = ?3 WHERE id = ?4", params![to, tx.source, tx.now, id])?;
    tx.emit("connector.status", None, json!({ "id": id, "from": from, "to": to, "version": c["version"] }))?;
    get(tx.c, id)
}
