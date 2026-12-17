//! Endpoints: a connected client that serves calls for other clients. The Chrome native-messaging
//! host registers as "chrome"; the app and the agents reach the owner's browser with
//! `endpoint.call`, so the daemon authenticates both sides, applies the owner's global stop to
//! every call that changes something, and outlives either side: a caller gets a clear
//! "unavailable" while the browser is away, and the browser's host re-registers when it is back.

use crate::error::{RpcError, R};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tokio::sync::{mpsc, oneshot};
use tokio::time::{timeout, Duration};

pub const DEFAULT_TIMEOUT_MS: i64 = 30_000;
pub const MAX_TIMEOUT_MS: i64 = 600_000;

struct Endpoint {
    conn: u64,
    out: mpsc::Sender<String>,
    info: Value,
    since: i64,
    calls: u64,
    source: String,
}

#[derive(Default)]
pub struct Endpoints {
    by_name: Mutex<HashMap<String, Endpoint>>,
    /// call id -> (the connection serving it, the caller waiting for its answer)
    pending: Mutex<HashMap<u64, (u64, oneshot::Sender<R<Value>>)>>,
    seq: AtomicU64,
}

/// Lowercase name, as the owner sees it in the app ("chrome").
pub fn valid_name(s: &str) -> bool {
    !s.is_empty() && s.len() <= 32 && s.as_bytes()[0].is_ascii_lowercase() && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_.-".contains(&b))
}

pub fn valid_method(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.as_bytes()[0].is_ascii_lowercase() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.".contains(&b))
}

/// Error codes an endpoint may answer with; anything else becomes `endpoint_error`.
/// `unavailable`: the call never reached the endpoint. `interrupted` and `timeout`: it did, and
/// its answer was lost, so an action may have happened (callers record it as uncertain).
const CODES: &[&str] = &[
    "bad_request", "not_found", "forbidden", "conflict", "unavailable", "interrupted", "timeout", "halted", "not_authorized", "not_visible", "unverified",
    "failed", "busy", "cancelled",
];

fn static_code(s: &str) -> &'static str {
    CODES.iter().copied().find(|c| *c == s).unwrap_or("endpoint_error")
}

impl Endpoints {
    /// Registers `name` for this connection. Returns the connection it replaced, if any, so the
    /// caller can tell it (another browser profile connected).
    pub fn register(&self, name: &str, conn: u64, out: mpsc::Sender<String>, info: Value, source: &str, now: i64) -> Option<mpsc::Sender<String>> {
        let mut m = self.by_name.lock().unwrap();
        let old = m.insert(name.to_string(), Endpoint { conn, out, info, since: now, calls: 0, source: source.to_string() });
        old.filter(|o| o.conn != conn).map(|o| o.out)
    }

    /// Removes `name` if this connection holds it.
    pub fn unregister(&self, name: &str, conn: u64) -> bool {
        let mut m = self.by_name.lock().unwrap();
        if m.get(name).map(|e| e.conn) == Some(conn) {
            m.remove(name);
            return true;
        }
        false
    }

    /// A connection closed: its endpoints go away and calls waiting on it fail at once.
    pub fn connection_closed(&self, conn: u64) -> Vec<String> {
        let names: Vec<String> = {
            let mut m = self.by_name.lock().unwrap();
            let names: Vec<String> = m.iter().filter(|(_, e)| e.conn == conn).map(|(n, _)| n.clone()).collect();
            for n in &names {
                m.remove(n);
            }
            names
        };
        let gone: Vec<u64> = self.pending.lock().unwrap().iter().filter(|(_, (c, _))| *c == conn).map(|(id, _)| *id).collect();
        for id in gone {
            if let Some((_, tx)) = self.pending.lock().unwrap().remove(&id) {
                let _ = tx.send(Err(RpcError::new("interrupted", "The browser disconnected before answering.")));
            }
        }
        names
    }

    pub fn list(&self) -> Value {
        let m = self.by_name.lock().unwrap();
        let mut v: Vec<Value> = m
            .iter()
            .map(|(n, e)| json!({ "name": n, "info": e.info, "since": e.since, "calls": e.calls, "source": e.source }))
            .collect();
        v.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
        json!(v)
    }

    #[cfg(test)]
    pub fn is_connected(&self, name: &str) -> bool {
        self.by_name.lock().unwrap().contains_key(name)
    }

    /// Forwards one call to the endpoint and waits for its answer.
    #[allow(clippy::too_many_arguments)]
    pub async fn call(&self, name: &str, method: &str, params: Value, effect: &str, role: &str, source: &str, timeout_ms: i64) -> R<Value> {
        let id = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, rx) = oneshot::channel();
        let (out, conn) = {
            let mut m = self.by_name.lock().unwrap();
            let Some(e) = m.get_mut(name) else {
                return Err(RpcError::new("unavailable", format!("{} is not connected to Operator.", label(name))));
            };
            e.calls += 1;
            (e.out.clone(), e.conn)
        };
        self.pending.lock().unwrap().insert(id, (conn, tx));
        let push = json!({ "endpoint_call": { "call_id": id, "name": name, "method": method, "params": params, "effect": effect, "role": role, "source": source } });
        if out.send(push.to_string()).await.is_err() {
            self.pending.lock().unwrap().remove(&id);
            return Err(RpcError::new("unavailable", format!("{} is not connected to Operator.", label(name))));
        }
        match timeout(Duration::from_millis(timeout_ms.clamp(100, MAX_TIMEOUT_MS) as u64), rx).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => Err(RpcError::new("interrupted", format!("{} disconnected before answering.", label(name)))),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err(RpcError::new("timeout", format!("{} did not answer {method} within {} s.", label(name), timeout_ms / 1000)))
            }
        }
    }

    /// The endpoint's answer to a call it was sent; only the connection serving the call may answer.
    pub fn reply(&self, conn: u64, call_id: u64, result: Option<Value>, error: Option<&Value>) -> bool {
        let mut p = self.pending.lock().unwrap();
        match p.get(&call_id) {
            Some((c, _)) if *c == conn => {}
            _ => return false,
        }
        let (_, tx) = p.remove(&call_id).unwrap();
        let r = match error {
            Some(e) if !e.is_null() => {
                let code = static_code(e.get("code").and_then(Value::as_str).unwrap_or(""));
                let msg = crate::util::truncate(e.get("message").and_then(Value::as_str).unwrap_or("The browser could not do that."), 2000);
                Err(RpcError::new(code, msg))
            }
            _ => Ok(result.unwrap_or(Value::Null)),
        };
        let _ = tx.send(r);
        true
    }
}

fn label(name: &str) -> String {
    match name {
        "chrome" => "Google Chrome".to_string(),
        n => format!("The {n} endpoint"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_and_methods() {
        assert!(valid_name("chrome"));
        assert!(!valid_name("Chrome"));
        assert!(!valid_name(""));
        assert!(!valid_name("a b"));
        assert!(valid_method("page.act"));
        assert!(valid_method("tabs.list"));
        assert!(!valid_method("page act"));
        assert!(!valid_method("1abc"));
        assert_eq!(static_code("not_authorized"), "not_authorized");
        assert_eq!(static_code("weird"), "endpoint_error");
    }

    #[tokio::test]
    async fn call_reply_and_disconnect() {
        let e = std::sync::Arc::new(Endpoints::default());
        assert_eq!(e.call("chrome", "tabs.list", json!({}), "read", "agent", "t", 1000).await.unwrap_err().code, "unavailable");
        let (out, mut rx) = mpsc::channel(8);
        assert!(e.register("chrome", 7, out, json!({ "v": 1 }), "host", 1).is_none());
        let e2 = e.clone();
        let caller = tokio::spawn(async move { e2.call("chrome", "tabs.list", json!({}), "read", "agent", "t", 5000).await });
        let push: Value = serde_json::from_str(&rx.recv().await.unwrap()).unwrap();
        let id = push["endpoint_call"]["call_id"].as_u64().unwrap();
        assert!(!e.reply(8, id, Some(json!(1)), None), "another connection cannot answer");
        assert!(e.reply(7, id, Some(json!({ "tabs": [] })), None));
        assert_eq!(caller.await.unwrap().unwrap(), json!({ "tabs": [] }));
        // A call in flight fails when the endpoint's connection closes.
        let e3 = e.clone();
        let caller = tokio::spawn(async move { e3.call("chrome", "page.read", json!({}), "read", "agent", "t", 5000).await });
        let _ = rx.recv().await.unwrap();
        assert_eq!(e.connection_closed(7), vec!["chrome".to_string()]);
        assert_eq!(caller.await.unwrap().unwrap_err().code, "interrupted", "it reached the browser: its outcome is unknown");
        assert!(!e.is_connected("chrome"));
    }

    #[tokio::test]
    async fn errors_keep_known_codes_and_calls_time_out() {
        let e = std::sync::Arc::new(Endpoints::default());
        let (out, mut rx) = mpsc::channel(8);
        e.register("chrome", 1, out, json!({}), "host", 1);
        let e2 = e.clone();
        let caller = tokio::spawn(async move { e2.call("chrome", "page.act", json!({}), "act", "agent", "t", 5000).await });
        let push: Value = serde_json::from_str(&rx.recv().await.unwrap()).unwrap();
        let id = push["endpoint_call"]["call_id"].as_u64().unwrap();
        e.reply(1, id, None, Some(&json!({ "code": "not_authorized", "message": "not allowed on this site" })));
        let err = caller.await.unwrap().unwrap_err();
        assert_eq!((err.code, err.message.as_str()), ("not_authorized", "not allowed on this site"));
        let err = e.call("chrome", "page.read", json!({}), "read", "agent", "t", 150).await.unwrap_err();
        assert_eq!(err.code, "timeout");
        // A newer registration replaces the older connection, which is told.
        let (out2, _rx2) = mpsc::channel(8);
        assert!(e.register("chrome", 2, out2, json!({}), "host", 2).is_some());
        assert!(!e.unregister("chrome", 1));
        assert!(e.unregister("chrome", 2));
    }
}
