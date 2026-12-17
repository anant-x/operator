//! The owner's configuration (v18): one versioned document the app, the agent host and the
//! Chrome extension all read, so a model change reaches running workers instead of waiting for a
//! restart. Every change bumps the revision, is kept in a short history, and is announced as a
//! `config.changed` event. Credentials are refused: keys live in the OS credential store.

use crate::db::{kv_get, kv_set, Tx};
use crate::error::{RpcError, R};
use crate::params::P;
use crate::util::truncate;
use rusqlite::Connection;
use serde_json::{json, Map, Value};

const KEY: &str = "config:current";
const HISTORY: &str = "config:history";
pub const SECTIONS: [&str; 5] = ["providers", "routing", "limits", "privacy", "chrome"];
const MAX_BYTES: usize = 256 * 1024;

pub fn current(c: &Connection) -> R<Value> {
    Ok(kv_get(c, KEY)?.unwrap_or_else(|| json!({ "revision": 0, "updated_at": null, "config": {} })))
}

pub fn get(c: &Connection, _p: P) -> R<Value> {
    current(c)
}

/// Field names and values that would put a credential into the configuration.
fn secret_in(v: &Value, path: &str) -> Option<String> {
    match v {
        Value::Object(m) => {
            for (k, x) in m {
                let lk = k.to_ascii_lowercase();
                let named = lk == "key" || lk.ends_with("_key") || lk.ends_with("apikey") || lk.contains("token") || lk.contains("secret") || lk.contains("password") || lk.contains("credential");
                // Counts and switches (max_tokens, token limits) are not credentials; strings are.
                if named && x.is_string() {
                    return Some(format!("{path}{k}"));
                }
                if let Some(s) = secret_in(x, &format!("{path}{k}.")) {
                    return Some(s);
                }
            }
            None
        }
        Value::Array(a) => a.iter().enumerate().find_map(|(i, x)| secret_in(x, &format!("{path}{i}."))),
        Value::String(s) => {
            let t = s.trim();
            let looks = (t.starts_with("sk-") && t.len() > 20) || (t.starts_with("AIza") && t.len() > 30) || t.starts_with("xai-") || t.starts_with("ghp_") || t.starts_with("github_pat_");
            looks.then(|| path.trim_end_matches('.').to_string())
        }
        _ => None,
    }
}

/// Objects merge key by key; null removes a key; anything else replaces.
fn merge(into: &mut Value, patch: &Value) {
    match (into, patch) {
        (Value::Object(a), Value::Object(b)) => {
            for (k, v) in b {
                if v.is_null() {
                    a.remove(k);
                } else if v.is_object() && a.get(k).map(Value::is_object).unwrap_or(false) {
                    merge(a.get_mut(k).unwrap(), v);
                } else {
                    a.insert(k.clone(), v.clone());
                }
            }
        }
        (slot, v) => *slot = v.clone(),
    }
}

pub fn set(tx: &mut Tx, p: P) -> R<Value> {
    let patch = p.val("patch");
    let Value::Object(sections) = &patch else { return Err(RpcError::bad("patch must be an object")) };
    for k in sections.keys() {
        if !SECTIONS.contains(&k.as_str()) {
            return Err(RpcError::bad(format!("unknown configuration section {k} (known: {})", SECTIONS.join(", "))));
        }
    }
    if let Some(field) = secret_in(&patch, "") {
        return Err(RpcError::bad(format!("{field} looks like a credential. Keys are kept in the OS credential store, never in the configuration.")));
    }
    let cur = current(tx.c)?;
    let revision = cur["revision"].as_i64().unwrap_or(0);
    if let Some(base) = p.opt_i64("base_revision") {
        if base != revision {
            return Err(RpcError::conflict(format!("the configuration changed (revision {revision}, not {base}); reload it and try again")));
        }
    }
    let mut config = if cur["config"].is_object() { cur["config"].clone() } else { Value::Object(Map::new()) };
    merge(&mut config, &patch);
    if config.to_string().len() > MAX_BYTES {
        return Err(RpcError::bad("the configuration would be larger than 256 KB"));
    }
    let by = truncate(p.opt_str("by").unwrap_or("owner"), 60);
    let next = json!({ "revision": revision + 1, "updated_at": tx.now, "by": by, "config": config });
    kv_set(tx.c, KEY, &next, tx.now)?;
    let mut history = match kv_get(tx.c, HISTORY)? {
        Some(Value::Array(a)) => a,
        _ => vec![],
    };
    history.push(json!({ "revision": revision + 1, "at": tx.now, "by": by, "sections": sections.keys().collect::<Vec<_>>(), "patch": truncate(&patch.to_string(), 2000) }));
    if history.len() > 50 {
        history.drain(..history.len() - 50);
    }
    kv_set(tx.c, HISTORY, &Value::Array(history), tx.now)?;
    tx.emit("config.changed", None, json!({ "revision": revision + 1, "sections": sections.keys().collect::<Vec<_>>(), "by": by }))?;
    Ok(next)
}

pub fn history(c: &Connection, _p: P) -> R<Value> {
    Ok(json!({ "history": kv_get(c, HISTORY)?.unwrap_or(json!([])) }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_are_refused_and_prices_are_not() {
        assert!(secret_in(&json!({ "providers": { "openai": { "api_key": "abc" } } }), "").is_some());
        assert!(secret_in(&json!({ "providers": { "gemini": { "model": "AIzaSyD-0123456789012345678901234567890" } } }), "").is_some());
        assert!(secret_in(&json!({ "providers": { "openai": { "model": "gpt-5", "prices": { "gpt-5": { "input": 1.25 } } } } }), "").is_none());
        assert!(secret_in(&json!({ "limits": { "max_tokens": 8000 } }), "").is_none(), "a token count is not a credential");
        assert!(secret_in(&json!({ "chrome": { "pairing_token": "abc" } }), "").is_some());
    }

    #[test]
    fn merge_replaces_merges_and_deletes() {
        let mut a = json!({ "providers": { "gemini": { "model": "x", "enabled": true }, "openai": { "model": "y" } } });
        merge(&mut a, &json!({ "providers": { "gemini": { "model": "z" }, "openai": null } }));
        assert_eq!(a, json!({ "providers": { "gemini": { "model": "z", "enabled": true } } }));
    }
}
