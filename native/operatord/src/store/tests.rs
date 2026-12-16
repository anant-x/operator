//! Store-level tests: each runs real SQL transactions against an in-memory database.

use super::*;
use crate::db::{self, Event, Tx};
use crate::error::R;
use crate::params::P;
use rusqlite::{params, Connection};
use serde_json::{json, Value};

fn conn() -> Connection {
    let mut c = Connection::open_in_memory().unwrap();
    db::migrate(&mut c).unwrap();
    c
}

fn w<T>(c: &mut Connection, f: impl FnOnce(&mut Tx) -> R<T>) -> R<T> {
    db::write_sync(c, "test".into(), f).map(|(t, _)| t)
}

fn we<T>(c: &mut Connection, f: impl FnOnce(&mut Tx) -> R<T>) -> (T, Vec<Event>) {
    db::write_sync(c, "test".into(), f).unwrap()
}

fn call(c: &mut Connection, f: fn(&mut Tx, P) -> R<Value>, v: Value) -> R<Value> {
    w(c, move |tx| f(tx, P(&v)))
}

fn ok(c: &mut Connection, f: fn(&mut Tx, P) -> R<Value>, v: Value) -> Value {
    call(c, f, v).unwrap()
}

fn lease(c: &mut Connection, worker: &str, extra: Value) -> Vec<Value> {
    let mut p = json!({ "worker_id": worker, "max": 16 });
    if let Value::Object(m) = extra {
        for (k, v) in m {
            p[k] = v;
        }
    }
    ok(c, tasks::lease, p).as_array().unwrap().clone()
}

fn ids(v: &[Value]) -> Vec<String> {
    v.iter().map(|t| t["id"].as_str().unwrap().to_string()).collect()
}

fn status(c: &Connection, id: &str) -> String {
    tasks::must_get(c, id).unwrap()["status"].as_str().unwrap().to_string()
}

#[test]
fn dependency_graph_runs_in_order_and_announces_ready_tasks() {
    let mut c = conn();
    let g = ok(&mut c, tasks::create_graph, json!({ "tasks": [
        { "ref": "c", "kind": "api", "goal": "combine", "deps": ["a", "b"] },
        { "ref": "a", "kind": "research", "goal": "find flights" },
        { "ref": "b", "kind": "browser", "goal": "check calendar" },
    ]}));
    let (a, b, cc) = (g["ids"]["a"].as_str().unwrap(), g["ids"]["b"].as_str().unwrap(), g["ids"]["c"].as_str().unwrap());
    let first = lease(&mut c, "w1", json!({}));
    let mut got = ids(&first);
    got.sort();
    let mut want = vec![a.to_string(), b.to_string()];
    want.sort();
    assert_eq!(got, want, "only tasks without pending dependencies are leased");
    ok(&mut c, tasks::complete, json!({ "id": a, "worker_id": "w1", "result": { "summary": "ok" } }));
    assert!(lease(&mut c, "w2", json!({})).is_empty(), "c still waits for b");
    let (_, events) = we(&mut c, |tx| tasks::complete(tx, P(&json!({ "id": b, "worker_id": "w1" }))));
    assert!(events.iter().any(|e| e.kind == "task.ready" && e.task_id.as_deref() == Some(cc)));
    assert_eq!(ids(&lease(&mut c, "w2", json!({}))), vec![cc.to_string()]);
}

#[test]
fn graph_cycles_and_unknown_dependencies_are_rejected() {
    let mut c = conn();
    let err = call(&mut c, tasks::create_graph, json!({ "tasks": [
        { "ref": "a", "kind": "api", "goal": "x", "deps": ["b"] },
        { "ref": "b", "kind": "api", "goal": "y", "deps": ["a"] },
    ]}))
    .unwrap_err();
    assert!(err.message.contains("cycle"));
    let err = call(&mut c, tasks::create, json!({ "kind": "api", "goal": "x", "deps": ["task_missing"] })).unwrap_err();
    assert_eq!(err.code, "not_found");
    let n: i64 = c.query_row("SELECT COUNT(*) FROM tasks", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 0, "failed graph creation leaves nothing behind");
}

#[test]
fn priority_aging_and_capabilities_shape_the_schedule() {
    let mut c = conn();
    let low = ok(&mut c, tasks::create, json!({ "kind": "api", "goal": "low", "priority": 0 }));
    let high = ok(&mut c, tasks::create, json!({ "kind": "api", "goal": "high", "priority": 5 }));
    let got = lease(&mut c, "w", json!({ "max": 1 }));
    assert_eq!(got[0]["id"], high["id"]);
    // An hour of waiting is worth six priority points: the old low-priority task now wins.
    let newer = ok(&mut c, tasks::create, json!({ "kind": "api", "goal": "newer", "priority": 5 }));
    c.execute("UPDATE tasks SET created_at = created_at - 3600000 WHERE id = ?1", params![low["id"].as_str()]).unwrap();
    let got = lease(&mut c, "w", json!({ "max": 1 }));
    assert_eq!(got[0]["id"], low["id"], "aging prevents starvation");
    assert_eq!(status(&c, newer["id"].as_str().unwrap()), "queued");

    let needs = ok(&mut c, tasks::create, json!({ "kind": "desktop", "goal": "click", "requirements": { "capabilities": ["display:physical"] } }));
    assert!(lease(&mut c, "headless", json!({ "kinds": ["desktop"], "capabilities": ["display:virtual"] })).is_empty());
    assert!(lease(&mut c, "api-only", json!({ "kinds": ["api"], "capabilities": ["display:physical"] })).iter().all(|t| t["id"] != needs["id"]));
    let got = lease(&mut c, "mac", json!({ "kinds": ["desktop"], "capabilities": ["display:physical"] }));
    assert_eq!(got[0]["id"], needs["id"]);
}

#[test]
fn only_the_lease_holder_may_report() {
    let mut c = conn();
    let t = ok(&mut c, tasks::create, json!({ "kind": "api", "goal": "x" }));
    let id = t["id"].as_str().unwrap();
    lease(&mut c, "w1", json!({}));
    let err = call(&mut c, tasks::complete, json!({ "id": id, "worker_id": "w2" })).unwrap_err();
    assert_eq!(err.code, "conflict");
    let err = call(&mut c, tasks::heartbeat, json!({ "id": id, "worker_id": "w2" })).unwrap_err();
    assert_eq!(err.code, "conflict");
    ok(&mut c, tasks::complete, json!({ "id": id, "worker_id": "w1" }));
    assert!(call(&mut c, tasks::complete, json!({ "id": id, "worker_id": "w1" })).is_err(), "no double completion");
}

#[test]
fn idempotent_creation_returns_the_existing_task() {
    let mut c = conn();
    let a = ok(&mut c, tasks::create, json!({ "kind": "api", "goal": "x", "idempotency_key": "k1" }));
    let b = ok(&mut c, tasks::create, json!({ "kind": "api", "goal": "x", "idempotency_key": "k1" }));
    assert_eq!(a["id"], b["id"]);
    assert_eq!(b["deduplicated"], true);
}

#[test]
fn crashed_worker_recovery_requeues_and_marks_actions_uncertain() {
    let mut c = conn();
    let t = ok(&mut c, tasks::create, json!({ "kind": "desktop", "goal": "send" }));
    let id = t["id"].as_str().unwrap().to_string();
    lease(&mut c, "w1", json!({}));
    let act = ok(&mut c, journal::begin, json!({ "kind": "click", "intent": { "x": 1 }, "task_id": id, "idempotency_key": "send-1" }));
    let i2 = id.clone();
    w(&mut c, move |tx| locks::try_acquire(tx, "input:physical", "w1", Some(&i2), 30_000)).unwrap().unwrap();
    // The worker dies: its lease runs out.
    c.execute("UPDATE tasks SET lease_expires = 1 WHERE id = ?1", params![id]).unwrap();
    let (_, events) = we(&mut c, tasks::reap);
    assert!(events.iter().any(|e| e.kind == "task.lease_expired"));
    assert!(events.iter().any(|e| e.kind == "journal.uncertain"));
    assert_eq!(status(&c, &id), "queued");
    let a = journal::get(&c, act["action"]["id"].as_str().unwrap()).unwrap();
    assert_eq!(a["status"], "uncertain");
    assert!(locks::list(&c).unwrap().as_array().unwrap().is_empty(), "the dead worker's locks are freed");
    // Another worker resumes; repeating the action must reconcile first, not execute blindly.
    let again = lease(&mut c, "w2", json!({}));
    assert_eq!(again[0]["attempts"], 2);
    let recovery: i64 = c.query_row("SELECT COUNT(*) FROM metrics WHERE kind = 'recovery'", [], |r| r.get(0)).unwrap();
    assert_eq!(recovery, 1);
    let r = ok(&mut c, journal::begin, json!({ "kind": "click", "intent": { "x": 1 }, "task_id": id, "idempotency_key": "send-1" }));
    assert_eq!(r["reconcile"], true);
    ok(&mut c, journal::reconcile, json!({ "id": act["action"]["id"], "outcome": "happened", "evidence": "message is in Sent" }));
    let r = ok(&mut c, journal::begin, json!({ "kind": "click", "intent": { "x": 1 }, "task_id": id, "idempotency_key": "send-1" }));
    assert_eq!(r["duplicate"], true, "a reconciled success is never repeated");
}

#[test]
fn lease_expiry_after_max_attempts_fails_and_cascades() {
    let mut c = conn();
    let g = ok(&mut c, tasks::create_graph, json!({ "tasks": [
        { "ref": "a", "kind": "api", "goal": "x", "max_attempts": 1 },
        { "ref": "b", "kind": "api", "goal": "y", "deps": ["a"] },
    ]}));
    lease(&mut c, "w", json!({}));
    c.execute("UPDATE tasks SET lease_expires = 1 WHERE status = 'running'", []).unwrap();
    w(&mut c, tasks::reap).unwrap();
    assert_eq!(status(&c, g["ids"]["a"].as_str().unwrap()), "failed");
    assert_eq!(status(&c, g["ids"]["b"].as_str().unwrap()), "failed");
}

#[test]
fn retryable_failures_back_off_and_permanent_ones_cascade() {
    let mut c = conn();
    let g = ok(&mut c, tasks::create_graph, json!({ "tasks": [
        { "ref": "a", "kind": "api", "goal": "x" },
        { "ref": "b", "kind": "api", "goal": "y", "deps": ["a"] },
        { "ref": "c", "kind": "api", "goal": "z", "deps": ["b"] },
    ]}));
    let a = g["ids"]["a"].as_str().unwrap();
    lease(&mut c, "w", json!({}));
    let t = ok(&mut c, tasks::fail, json!({ "id": a, "worker_id": "w", "error": "timeout", "retryable": true }));
    assert_eq!(t["status"], "queued");
    assert!(t["not_before"].as_i64().unwrap() > crate::util::now_ms(), "retry is delayed");
    assert!(lease(&mut c, "w", json!({})).is_empty(), "not leased before the backoff elapses");
    c.execute("UPDATE tasks SET not_before = 0 WHERE id = ?1", params![a]).unwrap();
    lease(&mut c, "w", json!({}));
    ok(&mut c, tasks::fail, json!({ "id": a, "worker_id": "w", "error": "bad input" }));
    assert_eq!(status(&c, g["ids"]["b"].as_str().unwrap()), "failed");
    assert_eq!(status(&c, g["ids"]["c"].as_str().unwrap()), "failed", "failure propagates transitively");
}

#[test]
fn transient_failures_keep_the_tasks_attempts_and_have_their_own_bound() {
    let mut c = conn();
    let t = ok(&mut c, tasks::create, json!({ "kind": "api", "goal": "x", "max_attempts": 2 }));
    let id = t["id"].as_str().unwrap().to_string();
    // The network is down for a while: each failure is retried and none uses one of the 2 attempts.
    for n in 1..=tasks::MAX_TRANSIENT_RETRIES {
        c.execute("UPDATE tasks SET not_before = 0 WHERE id = ?1", params![id]).unwrap();
        assert_eq!(lease(&mut c, "w", json!({})).len(), 1);
        let r = ok(&mut c, tasks::fail, json!({ "id": id, "worker_id": "w", "error": "getaddrinfo ENOTFOUND", "retryable": true, "transient": true, "kind": "network", "retry_in_ms": 1000 }));
        assert_eq!(r["status"], "queued", "transient retry {n}");
        assert_eq!(r["attempts"], 0, "attempt {n} not counted");
    }
    let ev = crate::store::events::list(&c, 0, &["task.retry_scheduled".to_string()], Some(id.as_str()), 100).unwrap();
    let last = ev.last().unwrap();
    assert_eq!(last.data["kind"], "network");
    assert_eq!(last.data["transient_retries"], tasks::MAX_TRANSIENT_RETRIES);
    // Each repeat waits twice as long as the one before, up to 15 minutes.
    assert_eq!((ev[0].data["retry_in_ms"].as_i64(), ev[1].data["retry_in_ms"].as_i64(), ev[2].data["retry_in_ms"].as_i64()), (Some(1000), Some(2000), Some(4000)));
    assert_eq!(last.data["retry_in_ms"], 15 * 60_000);
    // The bound is reached: the next transient failure fails the task, saying why.
    c.execute("UPDATE tasks SET not_before = 0 WHERE id = ?1", params![id]).unwrap();
    lease(&mut c, "w", json!({}));
    let r = ok(&mut c, tasks::fail, json!({ "id": id, "worker_id": "w", "error": "getaddrinfo ENOTFOUND", "retryable": true, "transient": true, "kind": "network" }));
    assert_eq!(r["status"], "failed");
    let failed = crate::store::events::list(&c, 0, &["task.failed".to_string()], Some(id.as_str()), 10).unwrap();
    assert_eq!(failed[0].data["failure_kind"], "network");
    assert!(failed[0].data["error"].as_str().unwrap().contains("ENOTFOUND"));

    // Ordinary retryable failures still use the task's attempts.
    let t = ok(&mut c, tasks::create, json!({ "kind": "api", "goal": "y", "max_attempts": 2 }));
    let id = t["id"].as_str().unwrap().to_string();
    lease(&mut c, "w", json!({}));
    assert_eq!(ok(&mut c, tasks::fail, json!({ "id": id, "worker_id": "w", "error": "flaky", "retryable": true }))["status"], "queued");
    c.execute("UPDATE tasks SET not_before = 0 WHERE id = ?1", params![id]).unwrap();
    lease(&mut c, "w", json!({}));
    assert_eq!(ok(&mut c, tasks::fail, json!({ "id": id, "worker_id": "w", "error": "flaky", "retryable": true }))["status"], "failed");
}

#[test]
fn cancellation_cascades_and_interrupts_running_workers() {
    let mut c = conn();
    let parent = ok(&mut c, tasks::create, json!({ "kind": "api", "goal": "plan trip" }));
    let pid = parent["id"].as_str().unwrap();
    let running = ok(&mut c, tasks::create, json!({ "kind": "browser", "goal": "book", "parent_id": pid }));
    let queued = ok(&mut c, tasks::create, json!({ "kind": "api", "goal": "email", "deps": [running["id"]] }));
    lease(&mut c, "w", json!({ "kinds": ["browser"] }));
    let r = ok(&mut c, tasks::cancel, json!({ "id": pid }));
    assert_eq!(r["affected"].as_array().unwrap().len(), 3);
    assert_eq!(status(&c, pid), "cancelled");
    assert_eq!(status(&c, queued["id"].as_str().unwrap()), "cancelled");
    let rid = running["id"].as_str().unwrap();
    assert_eq!(status(&c, rid), "running", "a running task is asked, not killed");
    let hb = ok(&mut c, tasks::heartbeat, json!({ "id": rid, "worker_id": "w" }));
    assert_eq!(hb["cancel_requested"], true);
    ok(&mut c, tasks::cancelled, json!({ "id": rid, "worker_id": "w" }));
    assert_eq!(status(&c, rid), "cancelled");
}

#[test]
fn blocking_releases_locks_so_other_agents_continue() {
    let mut c = conn();
    let t = ok(&mut c, tasks::create, json!({ "kind": "desktop", "goal": "fill form" }));
    let id = t["id"].as_str().unwrap().to_string();
    lease(&mut c, "w1", json!({}));
    let i2 = id.clone();
    w(&mut c, move |tx| locks::try_acquire(tx, "input:physical", "w1", Some(&i2), 30_000)).unwrap().unwrap();
    assert!(w(&mut c, |tx| locks::try_acquire(tx, "input:physical", "w2", None, 30_000)).unwrap().is_none());
    ok(&mut c, tasks::block, json!({ "id": id, "worker_id": "w1", "reason": "needs a code from your phone" }));
    assert_eq!(status(&c, &id), "waiting");
    assert!(w(&mut c, |tx| locks::try_acquire(tx, "input:physical", "w2", None, 30_000)).unwrap().is_some());
    ok(&mut c, tasks::unblock, json!({ "id": id, "worker_id": "w1" }));
    assert_eq!(status(&c, &id), "running");
}

#[test]
fn locks_fence_holders_and_expire() {
    let mut c = conn();
    let a = w(&mut c, |tx| locks::try_acquire(tx, "display:virtual:1", "a", None, 30_000)).unwrap().unwrap();
    assert!(w(&mut c, |tx| locks::try_acquire(tx, "display:virtual:1", "b", None, 30_000)).unwrap().is_none());
    let again = w(&mut c, |tx| locks::try_acquire(tx, "display:virtual:1", "a", None, 30_000)).unwrap().unwrap();
    assert_eq!(again["token"], a["token"], "re-entrant renewal keeps the fencing token");
    assert!(!w(&mut c, |tx| locks::release(tx, "display:virtual:1", "b", None)).unwrap());
    c.execute("UPDATE locks SET expires_at = 1", []).unwrap();
    let b = w(&mut c, |tx| locks::try_acquire(tx, "display:virtual:1", "b", None, 30_000)).unwrap().unwrap();
    assert!(b["token"].as_i64().unwrap() > a["token"].as_i64().unwrap(), "a new holder gets a larger token");
    assert!(w(&mut c, |tx| locks::try_acquire(tx, "bad name!", "b", None, 30_000)).is_err());
}

#[test]
fn journal_deduplicates_and_requires_reconciliation() {
    let mut c = conn();
    let a = ok(&mut c, journal::begin, json!({ "kind": "email.send", "intent": { "to": "x" }, "idempotency_key": "e1" }));
    let id = a["action"]["id"].as_str().unwrap();
    let r = ok(&mut c, journal::begin, json!({ "kind": "email.send", "intent": { "to": "x" }, "idempotency_key": "e1" }));
    assert_eq!(r["reconcile"], true, "an in-flight action with the same identity needs reconciling");
    ok(&mut c, journal::reconcile, json!({ "id": id, "outcome": "not_happened" }));
    let r = ok(&mut c, journal::begin, json!({ "kind": "email.send", "intent": { "to": "x" }, "idempotency_key": "e1" }));
    assert_eq!(r["retry"], true);
    assert_eq!(r["action"]["attempts"], 2);
    ok(&mut c, journal::update, json!({ "id": id, "status": "succeeded", "result": { "message_id": "m1" } }));
    ok(&mut c, journal::verify, json!({ "id": id, "verified": true, "evidence": "found in Sent" }));
    let r = ok(&mut c, journal::begin, json!({ "kind": "email.send", "intent": { "to": "x" }, "idempotency_key": "e1" }));
    assert_eq!(r["duplicate"], true);
    let n: i64 = c.query_row("SELECT COUNT(*) FROM metrics WHERE kind = 'duplicate_prevented'", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 1);
    assert!(call(&mut c, journal::update, json!({ "id": id, "status": "verified" })).is_err(), "verification has its own path");
    // The actions the engine ran for one problem are found by their key, without a task.
    ok(&mut c, journal::begin, json!({ "kind": "action.calendar.move_event", "intent": {}, "idempotency_key": "problem:p1:move:1:action" }));
    ok(&mut c, journal::begin, json!({ "kind": "action.calendar.move_event", "intent": {}, "idempotency_key": "problem:p10:move:1:action" }));
    let found = journal::list(&c, P(&json!({ "key_prefix": "problem:p1:" }))).unwrap();
    assert_eq!(found.as_array().unwrap().len(), 1);
    assert_eq!(journal::list(&c, P(&json!({}))).unwrap().as_array().unwrap().len(), 3);
}

#[test]
fn authorization_precedence_floors_and_daily_limits() {
    let mut c = conn();
    assert_eq!(
        call(&mut c, authz::add_rule, json!({ "effect": "allow", "match": { "categories": ["purchase"] } })).unwrap_err().code,
        "forbidden"
    );
    ok(&mut c, authz::add_rule, json!({ "effect": "allow", "match": { "categories": ["send"], "domains": ["mail.google.com"], "max_per_day": 2 } }));
    let check = |c: &mut Connection, v: Value| ok(c, authz::check, v)["decision"].as_str().unwrap().to_string();
    let send = json!({ "category": "send", "summary": "reply to Sam", "domain": "mail.google.com" });
    assert_eq!(check(&mut c, send.clone()), "allow");
    assert_eq!(check(&mut c, send.clone()), "allow");
    assert_eq!(check(&mut c, send.clone()), "ask", "the daily allowance is used up");
    assert_eq!(check(&mut c, json!({ "category": "send", "summary": "x", "domain": "evil-mail.google.com.attacker.io" })), "ask");
    ok(&mut c, authz::add_rule, json!({ "effect": "deny", "match": { "categories": ["delete"] } }));
    ok(&mut c, authz::add_rule, json!({ "effect": "allow", "match": { "categories": ["delete"], "apps": ["Finder"] } }));
    assert_eq!(check(&mut c, json!({ "category": "delete", "summary": "x", "app": "Finder" })), "deny", "deny beats allow");
    let r = ok(&mut c, authz::check, json!({ "category": "purchase", "summary": "buy", "default": "allow" }));
    assert_eq!(r["decision"], "ask", "purchases are always confirmed, whatever the mode");
    assert!(r["approval_id"].is_string());
}

#[test]
fn remembered_approvals_become_scoped_rules() {
    let mut c = conn();
    let r = ok(&mut c, authz::check, json!({ "category": "submit", "summary": "submit form", "kind": "browser", "domain": "canvas.edu" }));
    let apr = r["approval_id"].as_str().unwrap();
    let d = ok(&mut c, authz::decide, json!({ "id": apr, "approved": true, "remember": { "scope": "kind" } }));
    assert_eq!(d["status"], "approved");
    assert_eq!(d["rule"]["match"]["domains"], json!(["canvas.edu"]));
    let again = ok(&mut c, authz::check, json!({ "category": "submit", "summary": "submit another", "kind": "browser", "domain": "canvas.edu" }));
    assert_eq!(again["decision"], "allow");
    let other = ok(&mut c, authz::check, json!({ "category": "submit", "summary": "x", "kind": "browser", "domain": "bank.com" }));
    assert_eq!(other["decision"], "ask", "the remembered rule stays scoped to its site");
    assert!(call(&mut c, authz::decide, json!({ "id": apr, "approved": false })).is_err(), "decisions are final");
    // Approvals expire.
    c.execute("UPDATE approvals SET expires_at = 1 WHERE status = 'pending'", []).unwrap();
    w(&mut c, tasks::reap).unwrap();
    let pending = authz::list_approvals(&c, P(&json!({}))).unwrap();
    assert!(pending.as_array().unwrap().is_empty());
}

#[test]
fn memory_resolves_contradictions_by_confidence_and_owner() {
    let mut c = conn();
    let base = |conf: f64, value: &str, source: &str| {
        json!({ "type": "profile", "content": format!("Home airport is {value}"), "subject": "owner", "predicate": "home_airport",
                "value": value, "confidence": conf, "source": source })
    };
    let a = ok(&mut c, memory::put, base(0.8, "SFO", "agent"));
    assert_eq!(a["action"], "added");
    let r = ok(&mut c, memory::put, base(0.6, "sfo", "agent"));
    assert_eq!(r["action"], "reinforced");
    assert!(r["memory"]["confidence"].as_f64().unwrap() > 0.8);
    let r = ok(&mut c, memory::put, base(0.4, "OAK", "agent"));
    assert_eq!(r["action"], "conflict", "weak contradicting evidence does not overwrite");
    let r = ok(&mut c, memory::put, base(0.5, "SJC", "owner"));
    assert_eq!(r["action"], "superseded", "the owner's word wins");
    let hits = memory::search(&c, P(&json!({ "query": "home airport" }))).unwrap();
    let hits = hits.as_array().unwrap();
    assert_eq!(hits.len(), 1, "only the active record is returned");
    assert_eq!(hits[0]["value"], "SJC");
    let old = memory::get(&c, a["memory"]["id"].as_str().unwrap()).unwrap();
    assert_eq!(old["status"], "superseded");
    let fixed = ok(&mut c, memory::correct, json!({ "id": hits[0]["id"], "content": "Home airport is SFO", "value": "SFO" }));
    assert_eq!(fixed["memory"]["confidence"], 1.0);
    assert_eq!(fixed["memory"]["provenance"]["corrects"], hits[0]["id"]);
}

#[test]
fn memory_refuses_secrets_and_searches_vectors() {
    let mut c = conn();
    for secret in ["my password is hunter2", "api key sk-ant-abcdefghijklmnopqrstuvwxyz0123", "card 4111 1111 1111 1111"] {
        assert_eq!(call(&mut c, memory::put, json!({ "content": secret })).unwrap_err().code, "forbidden", "{secret}");
    }
    ok(&mut c, memory::put, json!({ "content": "Prefers aisle seats", "type": "preference", "embedding": [1.0, 0.0, 0.0], "embedding_model": "h" }));
    ok(&mut c, memory::put, json!({ "content": "Studies at the state university", "embedding": [0.0, 1.0, 0.0], "embedding_model": "h" }));
    let hits = memory::search(&c, P(&json!({ "vector": [0.9, 0.1, 0.0], "model": "h" }))).unwrap();
    assert_eq!(hits[0]["content"], "Prefers aisle seats");
    assert_eq!(hits[0]["match"], "vector");
    let hits = memory::search(&c, P(&json!({ "query": "aisle", "vector": [1.0, 0.0, 0.0], "model": "h" }))).unwrap();
    assert_eq!(hits[0]["match"], "both");
    let hits = memory::search(&c, P(&json!({ "query": "seats", "types": ["semantic"] }))).unwrap();
    assert!(hits.as_array().unwrap().is_empty(), "type filter applies");
}

#[test]
fn memory_sync_is_last_writer_wins() {
    let mut a = conn();
    let mut b = conn();
    let m = ok(&mut a, memory::put, json!({ "content": "Team standup is at 9", "device_id": "laptop" }));
    let out = memory::changes(&a, P(&json!({ "since": 0 }))).unwrap();
    let r = ok(&mut b, memory::merge, json!({ "records": out["records"] }));
    assert_eq!(r["inserted"], 1);
    let r = ok(&mut b, memory::merge, json!({ "records": out["records"] }));
    assert_eq!(r["skipped"], 1, "same version is not re-applied");
    let id = m["memory"]["id"].as_str().unwrap();
    let mut newer = out["records"][0].clone();
    newer["content"] = json!("Team standup moved to 10");
    newer["updated_at"] = json!(newer["updated_at"].as_i64().unwrap() + 1000);
    ok(&mut a, memory::merge, json!({ "records": [newer] }));
    assert_eq!(memory::get(&a, id).unwrap()["content"], "Team standup moved to 10");
    let hits = memory::search(&a, P(&json!({ "query": "standup" }))).unwrap();
    assert_eq!(hits[0]["content"], "Team standup moved to 10", "full-text index follows merges");
}

#[test]
fn automation_turns_events_into_tasks_or_suggestions_without_loops() {
    let mut c = conn();
    ok(&mut c, automation::add, json!({
        "name": "Prepare for deadlines", "event_type": "item.created", "mode": "auto",
        "match": { "data.kind": "deadline", "data.importance": { "gte": 0.7 } },
        "task": { "kind": "research", "goal": "Prepare for {{data.title}}", "dedupe": "{{data.id}}" }
    }));
    ok(&mut c, automation::add, json!({
        "name": "Suggest replies", "event_type": "item.*", "mode": "suggest",
        "match": { "data.kind": "message" },
        "task": { "kind": "communication", "goal": "Draft a reply to {{data.title}}", "dedupe": "{{data.id}}" }
    }));
    let (_, events) = we(&mut c, |tx| items::upsert(tx, P(&json!({ "kind": "deadline", "title": "CS101 essay", "source": "canvas", "external_id": "a1", "importance": 0.9 }))));
    assert!(events.iter().any(|e| e.kind == "automation.fired"));
    let created = tasks::list(&c, P(&json!({}))).unwrap();
    assert_eq!(created.as_array().unwrap().len(), 1);
    assert_eq!(created[0]["goal"], "Prepare for CS101 essay");
    assert_eq!(created[0]["source"].as_str().unwrap().split(':').next(), Some("automation"));
    // Low importance does not match.
    ok(&mut c, items::upsert, json!({ "kind": "deadline", "title": "optional reading", "source": "canvas", "external_id": "a2", "importance": 0.2 }));
    assert_eq!(tasks::list(&c, P(&json!({}))).unwrap().as_array().unwrap().len(), 1);
    // Suggest mode files an item instead; the suggestion's own item.created does not re-trigger.
    ok(&mut c, items::upsert, json!({ "kind": "message", "title": "Sam: are we still on?", "source": "gmail", "external_id": "m1" }));
    let open = items::list(&c, P(&json!({ "kinds": ["suggestion"] }))).unwrap();
    assert_eq!(open.as_array().unwrap().len(), 1);
    let accepted = ok(&mut c, items::accept, json!({ "id": open[0]["id"] }));
    assert_eq!(accepted["task"]["kind"], "communication");
    assert_eq!(accepted["item"]["status"], "accepted");
}

#[test]
fn items_rank_by_urgency_and_importance_and_sync_without_duplicates() {
    let mut c = conn();
    let now = crate::util::now_ms();
    ok(&mut c, items::upsert, json!({ "kind": "deadline", "title": "far", "source": "canvas", "external_id": "1", "due_at": now + 20 * 86_400_000, "importance": 0.6 }));
    ok(&mut c, items::upsert, json!({ "kind": "deadline", "title": "overdue", "source": "canvas", "external_id": "2", "due_at": now - 3_600_000, "importance": 0.5 }));
    ok(&mut c, items::upsert, json!({ "kind": "deadline", "title": "tomorrow", "source": "canvas", "external_id": "3", "due_at": now + 86_400_000, "importance": 0.6 }));
    let r = ok(&mut c, items::upsert, json!({ "kind": "deadline", "title": "far (renamed)", "source": "canvas", "external_id": "1", "due_at": now + 20 * 86_400_000, "importance": 0.6 }));
    assert_eq!(r["created"], false);
    let list = items::list(&c, P(&json!({}))).unwrap();
    let titles: Vec<&str> = list.as_array().unwrap().iter().map(|i| i["title"].as_str().unwrap()).collect();
    assert_eq!(titles, vec!["overdue", "tomorrow", "far (renamed)"]);
    let b = items::briefing(&c, P(&json!({}))).unwrap();
    assert_eq!(b["counts"]["overdue"], 1);
    assert_eq!(b["counts"]["open_items"], 3);
}

#[test]
fn clients_cannot_forge_daemon_events() {
    let mut c = conn();
    for kind in ["task.completed", "approval.decided", "authz.rule_added", "journal.verified"] {
        assert!(call(&mut c, events::publish, json!({ "type": kind, "data": {} })).is_err(), "{kind}");
    }
    ok(&mut c, events::publish, json!({ "type": "screen.app_changed", "data": { "app": "Mail" } }));
    let list = events::list(&c, 0, &["screen.".to_string()], None, 10).unwrap();
    assert_eq!(list.len(), 1);
    let e = &list[0];
    assert!(events::matches(e, &["screen*".into()], None));
    assert!(events::matches(e, &["*".into()], None));
    assert!(!events::matches(e, &["task.".into()], None));
}

#[test]
fn metrics_summary_reports_reliability() {
    let mut c = conn();
    ok(&mut c, misc::metric, json!({ "kind": "model_call", "provider": "anthropic", "model": "m", "latency_ms": 800.0, "cost_usd": 0.01, "input_tokens": 1000, "output_tokens": 100 }));
    ok(&mut c, misc::metric, json!({ "kind": "model_call", "provider": "anthropic", "model": "m", "latency_ms": 1200.0, "cost_usd": 0.02, "ok": false }));
    ok(&mut c, misc::metric, json!({ "kind": "completion_claim", "ok": false }));
    let s = misc::summary(&c, P(&json!({}))).unwrap();
    let text = s.to_string();
    assert!(text.contains("anthropic/m"), "{text}");
}

#[test]
fn secret_detection_is_specific() {
    for s in ["my password is hunter2", "Password: correct-horse", "PIN: 4821", "my ssn is 123-45-6789", "api key = abcdefghijkl",
              "-----BEGIN OPENSSH PRIVATE KEY-----", "token ghp_abcdefghijklmnopqrstuvwxyz", "pay with 4111-1111-1111-1111"] {
        assert!(memory::looks_secret(s), "{s}");
    }
    for s in ["Prefers aisle seats", "The password reset flow is broken", "Pinned the tab", "the password is wrong", "Flight UA 1234 departs 9:05",
              "Order 4111 1111 arrives Tuesday", "Uses a password manager"] {
        assert!(!memory::looks_secret(s), "{s}");
    }
}

#[test]
fn numbers_are_never_mistaken_for_card_numbers_but_secrets_in_text_are_refused() {
    let mut c = conn();
    // A millisecond timestamp that happens to pass the Luhn check (one in ten do).
    let when = 1_797_338_614_902_i64;
    assert!(memory::looks_secret(&when.to_string()), "as text it has the shape of a card number");
    let course = json!({ "type": "course", "name": "CS 101", "source": "intelligence", "attrs": { "open_deadlines": 1, "next_deadline": when, "dates": [when] } });
    assert_eq!(ok(&mut c, world::upsert, course)["entity"]["attrs"]["next_deadline"], when);
    for attrs in [json!({ "note": "pay with 4111-1111-1111-1111" }), json!({ "pin": "4821" }), json!({ "login": { "password": "hunter2" } }), json!({ "keys": ["ghp_abcdefghijklmnopqrstuvwxyz"] })] {
        let err = call(&mut c, world::upsert, json!({ "type": "project", "name": "x", "source": "intelligence", "attrs": attrs.clone() })).unwrap_err();
        assert!(err.message.contains("secrets"), "{attrs}: {}", err.message);
    }
    // Skills too: a step's numbers are not card numbers; a step's text may not hold a secret.
    let skill = |steps: Value| json!({ "name": "Plan study sessions", "module": "university", "steps": steps, "verification": [{ "type": "tasks" }] });
    ok(&mut c, intel::skill_put, skill(json!([{ "kind": "research", "goal": "Plan", "input": { "due_at": when } }])));
    let err = call(&mut c, intel::skill_put, skill(json!([{ "kind": "research", "goal": "Log in with password: hunter22" }]))).unwrap_err();
    assert!(err.message.contains("secrets"), "{}", err.message);
}

#[test]
fn a_worker_that_said_goodbye_leases_nothing_until_it_registers_again() {
    let mut c = conn();
    ok(&mut c, workers::register, json!({ "id": "w1", "kinds": ["api"] }));
    let t = ok(&mut c, tasks::create, json!({ "kind": "api", "goal": "x" }));
    let id = t["id"].as_str().unwrap().to_string();
    let (_, events) = we(&mut c, |tx| workers::goodbye(tx, P(&json!({ "id": "w1" }))));
    assert!(events.iter().any(|e| e.kind == "worker.offline"), "goodbye wakes parked lease requests");
    let err = call(&mut c, tasks::lease, json!({ "worker_id": "w1", "kinds": ["api"] })).unwrap_err();
    assert_eq!(err.code, "conflict");
    assert_eq!(status(&c, &id), "queued");
    // A heartbeat still in flight does not revive it.
    ok(&mut c, workers::heartbeat, json!({ "id": "w1" }));
    let row = workers::list(&c).unwrap();
    assert_eq!(row[0]["status"], "stopped");
    // Registering again does; unregistered and silent (reaped) workers may lease as before.
    ok(&mut c, workers::register, json!({ "id": "w1", "kinds": ["api"] }));
    assert_eq!(ids(&lease(&mut c, "w1", json!({ "kinds": ["api"] }))), vec![id]);
    ok(&mut c, tasks::create, json!({ "kind": "api", "goal": "y" }));
    assert_eq!(lease(&mut c, "never-registered", json!({ "kinds": ["api"] })).len(), 1);
}

fn device(c: &mut Connection, kinds: Value) -> (remote::Device, String) {
    let paired = w(c, |tx| remote::pair(tx, P(&json!({ "name": "laptop", "kinds": kinds })), "AA:BB", Some(7443))).unwrap();
    let token = paired["token"].as_str().unwrap().to_string();
    let t2 = token.clone();
    let d = w(c, move |tx| remote::authenticate(tx, &t2)).unwrap().expect("token works");
    (d, token)
}

fn rcheck(c: &Connection, d: &remote::Device, method: &str, v: Value) -> R<()> {
    remote::check(c, d, method, P(&v))
}

#[test]
fn remote_devices_authenticate_by_token_hash_and_stop_when_revoked() {
    let mut c = conn();
    let (d, token) = device(&mut c, json!(["research"]));
    let stored: String = c.query_row("SELECT token_hash FROM remote_devices WHERE id = ?1", params![d.id], |r| r.get(0)).unwrap();
    assert_ne!(stored, token, "only a hash is stored");
    assert_eq!(stored, remote::hash_token(&token));
    assert!(w(&mut c, |tx| remote::authenticate(tx, "0000000000000000000000000000000000000000")).unwrap().is_none());
    // The device's worker holds a task when the owner revokes it.
    let wid = format!("{}research-1", d.prefix());
    ok(&mut c, workers::register, json!({ "id": wid, "kinds": ["research"] }));
    let t = ok(&mut c, tasks::create, json!({ "kind": "research", "goal": "x" }));
    let id = t["id"].as_str().unwrap().to_string();
    assert_eq!(lease(&mut c, &wid, json!({ "kinds": ["research"] })).len(), 1);
    let devid = d.id.clone();
    let (r, events) = we(&mut c, move |tx| remote::revoke(tx, P(&json!({ "id": devid }))));
    assert_eq!(r["tasks_requeued"], 1);
    assert!(events.iter().any(|e| e.kind == "remote.revoked"));
    let t2 = token.clone();
    assert!(w(&mut c, move |tx| remote::authenticate(tx, &t2)).unwrap().is_none(), "a revoked token no longer works");
    assert!(!remote::still_valid(&c, &d.id).unwrap());
    let (_, events) = we(&mut c, tasks::reap);
    assert!(events.iter().any(|e| e.kind == "task.lease_expired"));
    assert_eq!(status(&c, &id), "queued", "its task goes back to the queue");
    assert_eq!(call(&mut c, tasks::lease, json!({ "worker_id": wid, "kinds": ["research"] })).unwrap_err().code, "conflict");
}

#[test]
fn a_remote_device_reaches_only_its_own_work() {
    let mut c = conn();
    let (d, _) = device(&mut c, json!(["research", "api"]));
    let pre = d.prefix();
    let mine = format!("{pre}w1");
    // Owner and local-only methods are out of reach.
    for m in ["memory.search", "kv.get", "task.list", "item.list", "approval.decide", "remote.pair", "worker.list", "event.list", "task.create", "lock.list"] {
        assert_eq!(rcheck(&c, &d, m, json!({})).unwrap_err().code, "forbidden", "{m}");
    }
    // Worker ids carry the device prefix, and only allowed kinds.
    assert!(rcheck(&c, &d, "worker.register", json!({ "id": "agent-host-1", "kinds": ["research"] })).is_err());
    assert!(rcheck(&c, &d, "worker.register", json!({ "id": mine, "kinds": ["desktop"] })).is_err());
    assert!(rcheck(&c, &d, "worker.register", json!({ "id": mine, "kinds": ["*"] })).is_err());
    rcheck(&c, &d, "worker.register", json!({ "id": mine, "kinds": ["research"] })).unwrap();
    assert!(rcheck(&c, &d, "task.lease", json!({ "worker_id": mine, "kinds": [] })).is_err(), "an empty kinds list would mean every kind");
    rcheck(&c, &d, "task.lease", json!({ "worker_id": mine, "kinds": ["api"] })).unwrap();
    // Tasks: only those its workers hold, and their subtasks.
    ok(&mut c, workers::register, json!({ "id": mine, "kinds": ["research"] }));
    let held = ok(&mut c, tasks::create, json!({ "kind": "research", "goal": "mine" }))["id"].as_str().unwrap().to_string();
    lease(&mut c, &mine, json!({ "kinds": ["research"] }));
    let other = ok(&mut c, tasks::create, json!({ "kind": "api", "goal": "the owner's" }))["id"].as_str().unwrap().to_string();
    rcheck(&c, &d, "task.get", json!({ "id": held })).unwrap();
    assert!(rcheck(&c, &d, "task.get", json!({ "id": other })).is_err());
    let graph = ok(&mut c, tasks::create_graph, json!({ "parent_id": held, "tasks": [{ "ref": "a", "kind": "api", "goal": "sub" }] }));
    let sub = graph["tasks"][0]["id"].as_str().unwrap().to_string();
    rcheck(&c, &d, "task.wait", json!({ "ids": [sub] })).unwrap();
    assert!(rcheck(&c, &d, "task.wait", json!({ "ids": [sub, other] })).is_err());
    rcheck(&c, &d, "task.message", json!({ "from_task_id": held, "to_task_id": sub })).unwrap();
    assert!(rcheck(&c, &d, "task.message", json!({ "from_task_id": held, "to_task_id": other })).is_err());
    assert!(rcheck(&c, &d, "task.create_graph", json!({ "parent_id": other, "tasks": [] })).is_err());
    // Locks are namespaced: never the owner's physical input.
    let holder = format!("{mine}/{held}");
    assert!(rcheck(&c, &d, "lock.acquire", json!({ "resources": ["input:physical"], "holder": holder, "task_id": held })).is_err());
    rcheck(&c, &d, "lock.acquire", json!({ "resources": [format!("{pre}input:physical")], "holder": holder, "task_id": held })).unwrap();
    assert!(rcheck(&c, &d, "lock.release", json!({ "resource": "input:physical", "holder": holder })).is_err());
    // Journal, approvals and events only for its tasks.
    let act = ok(&mut c, journal::begin, json!({ "kind": "http.post", "intent": {}, "task_id": held }));
    let other_act = ok(&mut c, journal::begin, json!({ "kind": "http.post", "intent": {}, "task_id": other }));
    rcheck(&c, &d, "journal.update", json!({ "id": act["action"]["id"] })).unwrap();
    assert!(rcheck(&c, &d, "journal.update", json!({ "id": other_act["action"]["id"] })).is_err());
    assert!(rcheck(&c, &d, "journal.list", json!({})).is_err(), "task_id is required");
    assert!(rcheck(&c, &d, "authz.check", json!({ "task_id": other, "category": "send", "summary": "x" })).is_err());
    assert!(rcheck(&c, &d, "event.publish", json!({ "type": "screen.signal", "task_id": held })).is_err());
    rcheck(&c, &d, "event.publish", json!({ "type": "agent.say", "task_id": held })).unwrap();
    assert!(rcheck(&c, &d, "item.upsert", json!({ "source": "github", "kind": "notice", "title": "x" })).is_err());
    rcheck(&c, &d, "item.upsert", json!({ "source": format!("task:{held}"), "kind": "commitment", "title": "x" })).unwrap();
    // Conversations: its tasks' only.
    let owners = ok(&mut c, misc::conversation_append, json!({ "role": "user", "content": "the owner's chat" }));
    assert!(rcheck(&c, &d, "conversation.get", json!({ "id": owners["conversation_id"] })).is_err());
    assert!(rcheck(&c, &d, "conversation.append", json!({ "conversation_id": owners["conversation_id"], "task_id": held, "role": "user", "content": "x" })).is_err());
    let its = ok(&mut c, misc::conversation_append, json!({ "task_id": held, "role": "user", "content": "x" }));
    rcheck(&c, &d, "conversation.get", json!({ "id": its["conversation_id"] })).unwrap();
}

#[test]
fn remote_leases_skip_tasks_for_the_owners_screen_or_kept_local() {
    let mut c = conn();
    let screen = ok(&mut c, tasks::create, json!({ "kind": "desktop", "goal": "on my screen", "input": { "display": "physical" } }))["id"].as_str().unwrap().to_string();
    let kept = ok(&mut c, tasks::create, json!({ "kind": "desktop", "goal": "stay here", "requirements": { "local": true } }))["id"].as_str().unwrap().to_string();
    let any = ok(&mut c, tasks::create, json!({ "kind": "desktop", "goal": "anywhere" }))["id"].as_str().unwrap().to_string();
    let got = lease(&mut c, "dev_x/desktop-1", json!({ "kinds": ["desktop"], "_remote": true }));
    assert_eq!(ids(&got), vec![any]);
    let local = lease(&mut c, "desktop-1", json!({ "kinds": ["desktop"] }));
    let mut l = ids(&local);
    l.sort();
    let mut want = vec![screen, kept];
    want.sort();
    assert_eq!(l, want, "the owner's own workers take them");
}

#[test]
fn subtasks_a_device_creates_stay_on_that_device_and_end_when_it_is_revoked() {
    let mut c = conn();
    let (d, _) = device(&mut c, json!(["research", "api"]));
    let (other, _) = {
        let paired = w(&mut c, |tx| remote::pair(tx, P(&json!({ "name": "phone", "kinds": ["research"] })), "AA:BB", Some(7443))).unwrap();
        let t = paired["token"].as_str().unwrap().to_string();
        (w(&mut c, move |tx| remote::authenticate(tx, &t)).unwrap().unwrap(), ())
    };
    let pre = d.prefix();
    let parent = ok(&mut c, tasks::create, json!({ "kind": "research", "goal": "parent" }))["id"].as_str().unwrap().to_string();
    let elsewhere = ok(&mut c, tasks::create, json!({ "kind": "api", "goal": "someone else's" }))["id"].as_str().unwrap().to_string();
    let worker = format!("{pre}w1");
    let got = lease(&mut c, &worker, json!({ "kinds": ["research"], "_remote": true, "_device": d.id }));
    assert_eq!(ids(&got), vec![parent.clone()]);

    // The scope check: subtasks only under a held task, of the device's kinds, never for the owner's
    // screen or kept local, and depending only on tasks the device reaches.
    let graph = |nodes: Value| json!({ "parent_id": parent, "tasks": nodes });
    assert!(rcheck(&c, &d, "task.create_graph", graph(json!([{ "ref": "a", "kind": "research", "goal": "g" }]))).is_ok());
    assert!(rcheck(&c, &d, "task.create_graph", json!({ "tasks": [{ "ref": "a", "kind": "research", "goal": "g" }] })).is_err());
    assert!(rcheck(&c, &d, "task.create_graph", graph(json!([{ "ref": "a", "kind": "desktop", "goal": "g" }]))).is_err());
    assert!(rcheck(&c, &d, "task.create_graph", graph(json!([{ "ref": "a", "kind": "research", "goal": "g", "parent_id": elsewhere }]))).is_err());
    assert!(rcheck(&c, &d, "task.create_graph", graph(json!([{ "ref": "a", "kind": "research", "goal": "g", "deps": [elsewhere] }]))).is_err());
    assert!(rcheck(&c, &d, "task.create_graph", graph(json!([{ "ref": "a", "kind": "research", "goal": "g" }, { "ref": "b", "kind": "api", "goal": "g", "deps": ["a"] }]))).is_ok());
    assert!(rcheck(&c, &d, "task.create_graph", graph(json!([{ "ref": "a", "kind": "research", "goal": "g", "input": { "display": "physical" } }]))).is_err());
    assert!(rcheck(&c, &d, "task.create_graph", graph(json!([{ "ref": "a", "kind": "research", "goal": "g", "requirements": { "local": true } }]))).is_err());
    assert!(rcheck(&c, &other, "task.create_graph", graph(json!([{ "ref": "a", "kind": "research", "goal": "g" }]))).is_err(), "another device does not hold the parent");

    // What the server stores for a device's subtask: requirements.device.
    let created = ok(&mut c, tasks::create_graph, json!({ "parent_id": parent, "tasks": [
        { "ref": "a", "kind": "research", "goal": "sub a", "requirements": { "device": d.id } },
        { "ref": "b", "kind": "research", "goal": "sub b", "requirements": { "device": d.id } },
    ] }));
    let (a, b) = (created["ids"]["a"].as_str().unwrap().to_string(), created["ids"]["b"].as_str().unwrap().to_string());
    assert!(lease(&mut c, "research-1", json!({ "kinds": ["research"] })).is_empty(), "a local worker never takes it");
    assert!(lease(&mut c, &format!("{}w1", other.prefix()), json!({ "kinds": ["research"], "_remote": true, "_device": other.id })).is_empty(), "nor another device");
    let mine = lease(&mut c, &format!("{pre}w2"), json!({ "kinds": ["research"], "_remote": true, "_device": d.id, "max": 1 }));
    assert_eq!(mine.len(), 1);
    let leased_sub = ids(&mine)[0].clone();
    assert!(leased_sub == a || leased_sub == b);

    // Revoked: the parent goes back to the queue for anyone, its device-only subtasks end.
    let r = w(&mut c, |tx| remote::revoke(tx, P(&json!({ "id": d.id })))).unwrap();
    assert_eq!(r["tasks_cancelled"], json!(2));
    for t in [&a, &b] {
        assert_eq!(tasks::must_get(&c, t).unwrap()["status"], "cancelled", "{t}");
    }
    let _ = w(&mut c, tasks::reap);
    let again = lease(&mut c, "research-1", json!({ "kinds": ["research"] }));
    assert_eq!(ids(&again), vec![parent]);
}

#[test]
fn a_newer_schema_is_refused_and_a_failed_migration_keeps_the_last_good_version() {
    let dir = std::env::temp_dir().join(format!("opd-schema-{}", crate::util::new_id("t")));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("operator.db");
    {
        let mut c = Connection::open(&path).unwrap();
        assert_eq!(db::migrate(&mut c).unwrap(), db::SCHEMA_VERSION);
        c.execute("INSERT INTO kv (key, value, updated_at) VALUES ('keep', '1', 0)", []).unwrap();
    }
    // A consistent copy, and its schema, without opening it for writing.
    let copy = dir.join("copy.db");
    db::backup(&path, &copy).unwrap();
    assert_eq!(db::file_schema(&copy).unwrap(), db::SCHEMA_VERSION);
    assert!(db::backup(&path, &copy).is_err(), "never overwrites a backup");
    let kept: String = Connection::open(&copy).unwrap().query_row("SELECT value FROM kv WHERE key = 'keep'", [], |r| r.get(0)).unwrap();
    assert_eq!(kept, "1");
    assert_eq!(db::file_schema(&dir.join("missing.db")).unwrap(), 0);

    // From a newer operatord: refused, untouched.
    {
        let c = Connection::open(&copy).unwrap();
        c.pragma_update(None, "user_version", db::SCHEMA_VERSION + 1).unwrap();
    }
    let mut c = Connection::open(&copy).unwrap();
    let err = db::migrate(&mut c).unwrap_err();
    assert!(err.contains("newer than this operatord"), "{err}");
    assert_eq!(db::schema_version(&c).unwrap(), db::SCHEMA_VERSION + 1);
    drop(c);

    // A migration that fails (here: the last one's table name is taken by a view) leaves the
    // database at the version before it, with nothing half-applied.
    let old = dir.join("old.db");
    db::backup(&path, &old).unwrap();
    {
        let c = Connection::open(&old).unwrap();
        c.execute_batch(BREAK_LAST_MIGRATION).unwrap();
        c.pragma_update(None, "user_version", db::SCHEMA_VERSION - 1).unwrap();
    }
    let mut c = Connection::open(&old).unwrap();
    let err = db::migrate(&mut c).unwrap_err();
    assert!(err.contains(&format!("migration {} failed", db::SCHEMA_VERSION)), "{err}");
    assert_eq!(db::schema_version(&c).unwrap(), db::SCHEMA_VERSION - 1);
    let kept: String = c.query_row("SELECT value FROM kv WHERE key = 'keep'", [], |r| r.get(0)).unwrap();
    assert_eq!(kept, "1");
    #[cfg(not(feature = "update-test"))]
    {
        let half: i64 = c.query_row("SELECT COUNT(*) FROM sqlite_master WHERE name = 'objectives'", [], |r| r.get(0)).unwrap();
        assert_eq!(half, 0, "the tables the failed migration created before failing were rolled back");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// Makes the newest migration fail part-way: its last table's name is taken by a view.
#[cfg(not(feature = "update-test"))]
const BREAK_LAST_MIGRATION: &str =
    "DROP TABLE objectives; DROP TABLE problems; DROP TABLE skills; DROP TABLE outcomes; CREATE VIEW outcomes AS SELECT 1 AS id;";
#[cfg(feature = "update-test")]
const BREAK_LAST_MIGRATION: &str = "DROP TABLE update_probe; CREATE VIEW update_probe AS SELECT 1 AS id;";

/// What v15 (schema 6) left on the owner's disk, made from this build's database by taking away
/// migration 7, with rows in the tables that migration changes.
#[cfg(not(feature = "update-test"))]
const V15_SHAPE: &str = "DROP TABLE connectors;
    ALTER TABLE outcomes DROP COLUMN minutes_confirmed; ALTER TABLE outcomes DROP COLUMN money_confirmed; ALTER TABLE outcomes DROP COLUMN evidence;
    ALTER TABLE authz_log DROP COLUMN amount; ALTER TABLE authz_log DROP COLUMN currency;";

#[cfg(not(feature = "update-test"))]
#[test]
fn a_v15_database_with_its_history_moves_to_v16_without_losing_anything() {
    let dir = std::env::temp_dir().join(format!("opd-v15-{}", crate::util::new_id("t")));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("operator.db");
    let now = crate::util::now_ms();
    {
        let mut c = Connection::open(&path).unwrap();
        db::migrate(&mut c).unwrap();
        c.execute_batch(V15_SHAPE).unwrap();
        c.pragma_update(None, "user_version", 6).unwrap();
        c.execute("INSERT INTO outcomes (at, kind, module, minutes_saved, money_saved, autonomous) VALUES (?1, 'resolved', 'finance', 15, 20.0, 1)", params![now]).unwrap();
        c.execute("INSERT INTO authz_log (at, category, decision, summary) VALUES (?1, 'send', 'allow', 'Reply to Lee')", params![now]).unwrap();
    }
    let mut c = Connection::open(&path).unwrap();
    assert_eq!(db::schema_version(&c).unwrap(), 6);
    assert_eq!(db::migrate(&mut c).unwrap(), db::SCHEMA_VERSION);
    assert_eq!(db::schema_version(&c).unwrap(), 7);
    // v15's history is all there; what v15 never knew is unknown, not invented.
    let s = w(&mut c, |tx| intel::outcomes_summary(tx.c, P(&json!({ "since": now - 86_400_000 })))).unwrap()["current"].clone();
    assert_eq!(s["problems_resolved"], 1);
    assert_eq!((s["time_saved"]["estimated"].as_f64(), s["time_saved"]["confirmed"].as_f64()), (Some(15.0), Some(0.0)));
    assert_eq!((s["money"]["estimated"].as_f64(), s["money"]["confirmed"].as_f64()), (Some(20.0), Some(0.0)));
    let (amount, summary): (Option<f64>, String) = c.query_row("SELECT amount, summary FROM authz_log", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!((amount, summary.as_str()), (None, "Reply to Lee"));
    // And v16's new parts work on it.
    let n: i64 = c.query_row("SELECT COUNT(*) FROM connectors", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 0);
    drop(c);
    let _ = std::fs::remove_dir_all(&dir);
}

// ------------------------------------------------------------------ v15: world model and problems

#[test]
fn world_model_merges_entities_relates_them_and_keeps_what_the_owner_said() {
    let mut c = conn();
    let owner = ok(&mut c, world::upsert, json!({ "type": "course", "name": "CS 101: Intro", "key": "cs101", "source": "owner",
        "attrs": { "term": "Fall", "instructor": "Dr. Lee" }, "importance": 0.9 }));
    let id = owner["entity"]["id"].as_str().unwrap().to_string();
    // An agent learns more, but cannot overwrite the owner's facts or wording.
    let agent = ok(&mut c, world::upsert, json!({ "type": "course", "key": "CS101", "name": "cs101 (from canvas)", "source": "agent:canvas",
        "attrs": { "instructor": "Someone Else", "credits": 4 }, "importance": 0.2,
        "relations": [{ "predicate": "taught by", "to": { "type": "person", "name": "Dr. Lee" } }] }));
    let e = &agent["entity"];
    assert_eq!(e["id"], id.as_str(), "same type and key is one entity");
    assert_eq!(e["name"], "CS 101: Intro");
    assert_eq!(e["importance"], 0.9);
    assert_eq!(e["attrs"]["instructor"], "Dr. Lee");
    assert_eq!(e["attrs"]["credits"], 4);
    assert_eq!(e["mentions"], 2);
    assert_eq!(agent["relations"][0]["predicate"], "taught_by");
    let full = w(&mut c, |tx| world::get_full(tx.c, P(&json!({ "type": "course", "key": "cs101" })))).unwrap();
    assert_eq!(full["relations"][0]["object"]["name"], "Dr. Lee");
    let found = w(&mut c, |tx| world::search(tx.c, P(&json!({ "query": "intro", "types": ["course"] })))).unwrap();
    assert_eq!(found[0]["id"], id.as_str());
    assert!(call(&mut c, world::upsert, json!({ "type": "account", "name": "Bank", "source": "agent:x", "attrs": { "pin": "password: hunter2" } })).is_err());
    assert!(call(&mut c, world::upsert, json!({ "type": "spaceship", "name": "x", "source": "owner" })).is_err());
    // Forgetting removes the entity and its relations.
    ok(&mut c, world::forget, json!({ "id": id }));
    let n: i64 = c.query_row("SELECT COUNT(*) FROM relations", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 0);
    let ov = w(&mut c, |tx| world::overview(tx.c, P(&json!({})))).unwrap();
    assert_eq!(ov["counts"]["person"], 1);
}

#[test]
fn a_resolved_problem_comes_back_only_with_a_fresh_observation() {
    let mut c = conn();
    let item = ok(&mut c, items::upsert, json!({ "kind": "notice", "source": "github", "external_id": "checks:o/a#7", "title": "Checks failing on o/a#7" }))["item"]["id"]
        .as_str().unwrap().to_string();
    let report = json!({ "fingerprint": "development:checks:o/a#7", "module": "development", "title": "Fix failing checks", "importance": 0.7, "item_id": item });
    let id = ok(&mut c, intel::problem_report, report.clone())["problem"]["id"].as_str().unwrap().to_string();
    ok(&mut c, intel::problem_claim, json!({ "owner": "e" }));
    for to in ["planned", "executing", "verifying"] {
        ok(&mut c, intel::problem_transition, json!({ "id": id, "owner": "e", "to": to, "release": false }));
    }
    ok(&mut c, intel::problem_transition, json!({ "id": id, "owner": "e", "to": "resolved", "verification": { "ok": true, "results": [{ "check": "ci", "ok": true }] } }));
    // The connector has not synced since CI passed: the detector still sees the old item. Not a recurrence.
    let stale = ok(&mut c, intel::problem_report, report.clone());
    assert_eq!((stale["problem"]["status"].as_str(), stale["recurred"].as_bool()), (Some("resolved"), Some(false)));
    let n: i64 = c.query_row("SELECT COUNT(*) FROM outcomes WHERE kind = 'recurred'", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 0);
    // The item changed (the connector saw the checks fail again): a fresh observation, so it recurs.
    w(&mut c, |tx| { tx.c.execute("UPDATE items SET updated_at = updated_at + 60000 WHERE id = ?1", params![item])?; Ok(()) }).unwrap();
    let back = ok(&mut c, intel::problem_report, report);
    assert_eq!((back["problem"]["status"].as_str(), back["recurred"].as_bool()), (Some("detected"), Some(true)));
}

#[test]
fn problems_are_deduplicated_leased_moved_through_their_lifecycle_and_recur() {
    let mut c = conn();
    let report = json!({ "fingerprint": "university:deadline:a1", "module": "university", "kind": "risk", "title": "Essay due soon",
        "importance": 0.8, "due_at": crate::util::now_ms() + 3_600_000, "objective_id": "obj_deadlines" });
    let (first, events) = we(&mut c, |tx| intel::problem_report(tx, P(&report)));
    assert_eq!(first["created"], true);
    assert!(events.iter().any(|e| e.kind == "problem.detected"));
    let id = first["problem"]["id"].as_str().unwrap().to_string();
    assert!(first["problem"]["score"].as_f64().unwrap() > 0.7, "important, urgent, and serving an objective");
    let again = ok(&mut c, intel::problem_report, report.clone());
    assert_eq!(again["created"], false);
    assert_eq!(again["problem"]["id"], id.as_str());

    // One engine holds it; another cannot claim or move it.
    let a = ok(&mut c, intel::problem_claim, json!({ "owner": "engine-a" }));
    assert_eq!(a.as_array().unwrap().len(), 1);
    assert!(ok(&mut c, intel::problem_claim, json!({ "owner": "engine-b" })).as_array().unwrap().is_empty());
    let err = call(&mut c, intel::problem_transition, json!({ "id": id, "owner": "engine-b", "to": "triaged" })).unwrap_err();
    assert!(err.message.contains("being handled"), "{}", err.message);
    // Lifecycle checks.
    assert!(call(&mut c, intel::problem_transition, json!({ "id": id, "owner": "engine-a", "to": "resolved" })).is_err());
    ok(&mut c, intel::problem_transition, json!({ "id": id, "owner": "engine-a", "to": "planned", "plan": { "skill_id": "skill_x", "skill_version": 1 } }));
    ok(&mut c, intel::problem_transition, json!({ "id": id, "owner": "engine-a", "to": "executing", "task_ids": ["t1"], "attempt": true }));
    ok(&mut c, intel::problem_transition, json!({ "id": id, "owner": "engine-a", "to": "verifying" }));
    // An agent's word, a report or a file is not enough: resolving needs evidence from the world.
    let refused = call(&mut c, intel::problem_transition, json!({ "id": id, "owner": "engine-a", "to": "resolved",
        "verification": { "ok": true, "results": [{ "check": "tasks", "ok": true }, { "check": "file", "ok": true }] } })).unwrap_err();
    assert!(refused.message.contains("evidence from the world"), "{}", refused.message);
    assert!(call(&mut c, intel::problem_transition, json!({ "id": id, "owner": "engine-a", "to": "resolved",
        "verification": { "ok": false, "results": [{ "check": "gone", "ok": true }] } })).is_err(), "a failed verification never resolves");
    let world = json!({ "ok": true, "results": [{ "check": "tasks", "ok": true }, { "check": "gone", "ok": true }] });
    let (done, events) = we(&mut c, |tx| intel::problem_transition(tx, P(&json!({ "id": id, "owner": "engine-a", "to": "resolved", "verification": world }))));
    assert_eq!(done["status"], "resolved");
    assert_eq!(done["attempts"], 1);
    assert!(done["lease_owner"].is_null());
    assert!(done["monitor_until"].as_i64().unwrap() > crate::util::now_ms() + 13 * 86_400_000);
    assert!(events.iter().any(|e| e.kind == "problem.resolved"));

    // It comes back while being monitored: a recurrence, counted and recorded against the skill.
    let (back, events) = we(&mut c, |tx| intel::problem_report(tx, P(&report)));
    assert_eq!(back["recurred"], true);
    assert_eq!(back["problem"]["status"], "detected");
    assert_eq!(back["problem"]["occurrences"], 2);
    assert!(events.iter().any(|e| e.kind == "problem.recurred" && e.data["within_monitoring"] == true));
    let skill: Option<String> = c.query_row("SELECT skill_id FROM outcomes WHERE kind = 'recurred'", [], |r| r.get(0)).unwrap();
    assert_eq!(skill.as_deref(), Some("skill_x"));

    // The owner dismisses it: reports leave it dismissed until the owner reopens it.
    ok(&mut c, intel::problem_dismiss, json!({ "id": id, "reason": "not important" }));
    assert_eq!(ok(&mut c, intel::problem_report, report.clone())["problem"]["status"], "dismissed");
    assert_eq!(ok(&mut c, intel::problem_reopen, json!({ "id": id }))["status"], "detected");

    // A failed problem is retried only after its next check.
    ok(&mut c, intel::problem_claim, json!({ "owner": "engine-a" }));
    ok(&mut c, intel::problem_transition, json!({ "id": id, "owner": "engine-a", "to": "failed", "next_check": crate::util::now_ms() + 86_400_000 }));
    assert_eq!(ok(&mut c, intel::problem_report, report.clone())["problem"]["status"], "failed");
    w(&mut c, |tx| { tx.c.execute("UPDATE problems SET next_check = 1 WHERE id = ?1", params![id])?; Ok(()) }).unwrap();
    assert_eq!(ok(&mut c, intel::problem_report, report.clone())["problem"]["status"], "detected");
    let list = w(&mut c, |tx| intel::problem_list(tx.c, P(&json!({ "modules": ["university"] })))).unwrap();
    assert_eq!(list.as_array().unwrap().len(), 1);

    // Gone before Operator acted: cleared, out of the open list, and back if it is seen again.
    ok(&mut c, intel::problem_claim, json!({ "owner": "engine-a" }));
    assert_eq!(ok(&mut c, intel::problem_transition, json!({ "id": id, "owner": "engine-a", "to": "cleared" }))["lease_owner"], Value::Null);
    let open = w(&mut c, |tx| intel::problem_list(tx.c, P(&json!({ "modules": ["university"] })))).unwrap();
    assert_eq!(open.as_array().unwrap().len(), 0);
    let again = ok(&mut c, intel::problem_report, report);
    assert_eq!((again["problem"]["status"].as_str(), again["recurred"].as_bool()), (Some("detected"), Some(false)));

    // Prepared (a plan for the owner): still open, seeing it again is not a recurrence, and it is
    // resolved only when the world shows the work was done.
    let prep = json!({ "fingerprint": "university:deadline:item_9", "module": "university", "title": "Plan and start: Essay", "importance": 0.7 });
    let pid = ok(&mut c, intel::problem_report, prep.clone())["problem"]["id"].as_str().unwrap().to_string();
    ok(&mut c, intel::problem_claim, json!({ "owner": "engine-a", "id": pid }));
    for to in ["planned", "executing", "verifying", "prepared"] {
        ok(&mut c, intel::problem_transition, json!({ "id": pid, "owner": "engine-a", "to": to, "release": false }));
    }
    let seen = ok(&mut c, intel::problem_report, prep);
    assert_eq!((seen["problem"]["status"].as_str(), seen["recurred"].as_bool()), (Some("prepared"), Some(false)));
    let open = w(&mut c, |tx| intel::problem_list(tx.c, P(&json!({ "modules": ["university"] })))).unwrap();
    assert!(open.as_array().unwrap().iter().any(|p| p["id"] == pid.as_str()), "prepared problems are open");
    ok(&mut c, intel::problem_transition, json!({ "id": pid, "owner": "engine-a", "to": "verifying", "release": false }));
    let done = ok(&mut c, intel::problem_transition, json!({ "id": pid, "owner": "engine-a", "to": "resolved",
        "verification": { "ok": true, "results": [{ "check": "item_done", "ok": true }] } }));
    assert_eq!(done["status"], "resolved");
    assert!(call(&mut c, intel::problem_report, json!({ "fingerprint": "x", "module": "astrology", "title": "t" })).is_err());
}

#[test]
fn an_expired_problem_lease_lets_another_engine_continue() {
    let mut c = conn();
    let id = ok(&mut c, intel::problem_report, json!({ "fingerprint": "f", "module": "maintenance", "title": "Disk almost full", "importance": 0.6 }))["problem"]["id"]
        .as_str().unwrap().to_string();
    ok(&mut c, intel::problem_claim, json!({ "owner": "crashed", "ttl_ms": 5000 }));
    w(&mut c, |tx| { tx.c.execute("UPDATE problems SET lease_expires = 1 WHERE id = ?1", params![id])?; Ok(()) }).unwrap();
    let got = ok(&mut c, intel::problem_claim, json!({ "owner": "survivor" }));
    assert_eq!(got[0]["id"], id.as_str());
    assert_eq!(got[0]["lease_owner"], "survivor");
}

#[test]
fn objectives_run_on_their_cadence_once_and_proposals_need_the_owner_unless_a_rule_allows() {
    let mut c = conn();
    // The baseline objectives come with the schema and are due at once.
    let due = ok(&mut c, intel::objective_claim_due, json!({}));
    assert_eq!(due.as_array().unwrap().len(), 3);
    assert!(ok(&mut c, intel::objective_claim_due, json!({})).as_array().unwrap().is_empty(), "claimed objectives move to their next run");
    let o = ok(&mut c, intel::objective_upsert, json!({ "title": "Land a summer internship", "area": "career", "priority": 0.9, "cadence_ms": 7 * 86_400_000,
        "generators": [{ "type": "module", "module": "career" }, { "type": "task", "task": { "kind": "research", "goal": "Find internships" } }] }));
    assert_eq!(o["status"], "active");
    assert!(call(&mut c, intel::objective_upsert, json!({ "title": "x", "cadence_ms": 1000 })).is_err());
    assert!(call(&mut c, intel::objective_upsert, json!({ "title": "x", "generators": [{ "type": "magic" }] })).is_err());
    let p = ok(&mut c, intel::objective_propose, json!({ "title": "Summarize newsletters every morning", "area": "workflow", "cadence_ms": 86_400_000,
        "generators": [{ "type": "task", "task": { "kind": "research", "goal": "Summarize newsletters" } }] }));
    assert_eq!(p["objective"]["status"], "proposed");
    assert_eq!(p["objective"]["proposed_by"], "test");
    // With a standing rule for automation of research work, proposals start on their own.
    ok(&mut c, authz::add_rule, json!({ "effect": "allow", "match": { "categories": ["automation"], "kinds": ["research"] } }));
    let q = ok(&mut c, intel::objective_propose, json!({ "title": "Weekly scholarship search", "area": "opportunity", "cadence_ms": 7 * 86_400_000,
        "generators": [{ "type": "task", "task": { "kind": "research", "goal": "Find scholarships" } }] }));
    assert_eq!(q["objective"]["status"], "active");
    // A proposal never rewrites an existing objective.
    let r = ok(&mut c, intel::objective_propose, json!({ "title": "land a summer INTERNSHIP", "priority": 0.1 }));
    assert_eq!(r["objective"]["priority"], 0.9);
    let prog = ok(&mut c, intel::objective_progress, json!({ "id": o["id"], "progress": { "applications": 3 }, "note": "3 sent" }));
    assert_eq!(prog["progress"]["applications"], 3);
}

#[test]
fn skills_are_versioned_their_runs_counted_and_failing_versions_degraded() {
    let mut c = conn();
    let v1 = ok(&mut c, intel::skill_put, json!({ "name": "Plan an assignment", "module": "university", "steps": [{ "kind": "research", "goal": "Write PLAN.md" }],
        "verification": ["PLAN.md exists"], "trigger": { "kinds": ["deadline"] } }));
    assert_eq!(v1["version"], 1);
    let id = v1["id"].as_str().unwrap().to_string();
    assert_eq!(id, "skill_plan_an_assignment");
    let v2 = ok(&mut c, intel::skill_put, json!({ "id": id, "name": "Plan an assignment", "module": "university",
        "steps": [{ "kind": "research", "goal": "Write PLAN.md with milestones" }], "failure_conditions": ["no rubric"] }));
    assert_eq!(v2["version"], 2);
    assert_eq!(v2["versions"], json!([1, 2]));
    assert!(call(&mut c, intel::skill_put, json!({ "name": "x", "module": "university", "steps": [] })).is_err());
    assert!(call(&mut c, intel::skill_put, json!({ "name": "x", "module": "university", "steps": ["use api key sk-ant-abcdefghijklmnopqrstuvwxyz123456"] })).is_err());
    ok(&mut c, intel::skill_record_run, json!({ "id": id, "version": 2, "ok": true, "minutes": 3 }));
    for _ in 0..3 {
        ok(&mut c, intel::skill_record_run, json!({ "id": id, "version": 2, "ok": false, "failure": "no rubric found" }));
    }
    let s = w(&mut c, |tx| intel::skill_get(tx.c, P(&json!({ "id": id, "version": 2 })))).unwrap();
    assert_eq!(s["status"], "degraded");
    assert_eq!(s["runs"], 4);
    assert_eq!(s["last_failure"], "no rubric found");
    let list = w(&mut c, |tx| intel::skill_list(tx.c, P(&json!({ "modules": ["university"] })))).unwrap();
    assert_eq!(list.as_array().unwrap().len(), 1, "newest version of each skill");
    assert_eq!(list[0]["version"], 2);
}

#[test]
fn outcomes_summarize_real_results_against_the_previous_period() {
    let mut c = conn();
    let now = crate::util::now_ms();
    let pb = ok(&mut c, intel::problem_report, json!({ "fingerprint": "f1", "module": "finance", "title": "Duplicate charge" }))["problem"]["id"].as_str().unwrap().to_string();
    ok(&mut c, intel::outcome_record, json!({ "kind": "resolved", "problem_id": pb, "minutes_saved": 20, "money_saved": 12.5, "autonomous": true }));
    ok(&mut c, intel::outcome_record, json!({ "kind": "failed", "module": "communication", "autonomous": true }));
    ok(&mut c, intel::outcome_record, json!({ "kind": "interruption", "module": "communication" }));
    ok(&mut c, intel::outcome_record, json!({ "kind": "interruption_unnecessary", "module": "communication" }));
    assert!(call(&mut c, intel::outcome_record, json!({ "kind": "vibes" })).is_err());
    // A deadline that passed while open is a missed deadline.
    ok(&mut c, items::upsert, json!({ "kind": "deadline", "title": "Lab report", "source": "canvas", "external_id": "lab", "due_at": now - 3_600_000 }));
    ok(&mut c, items::upsert, json!({ "kind": "deadline", "title": "Quiz", "source": "canvas", "external_id": "quiz", "due_at": now - 7_200_000, "status": "done" }));
    // An older resolution belongs to the previous period.
    w(&mut c, |tx| { tx.c.execute("INSERT INTO outcomes (at, kind, module, minutes_saved, autonomous) VALUES (?1, 'resolved', 'travel', 5, 0)", params![now - 10 * 86_400_000])?; Ok(()) }).unwrap();
    let s = w(&mut c, |tx| intel::outcomes_summary(tx.c, P(&json!({ "since": now - 7 * 86_400_000 })))).unwrap();
    let cur = &s["current"];
    assert_eq!(cur["time_saved_minutes"], 20.0);
    assert_eq!(cur["money_saved"], 12.5);
    assert_eq!(cur["problems_resolved"], 1);
    assert_eq!(cur["problems_failed"], 1);
    assert_eq!(cur["missed_deadlines"], 1);
    assert_eq!(cur["missed"][0]["title"], "Lab report");
    assert_eq!(cur["unnecessary_interruptions"], 1);
    assert_eq!((cur["interruptions"].as_i64(), cur["interruptions_by"]["engine"].as_i64()), (Some(1), Some(1)));
    assert_eq!(cur["autonomous"]["attempted"], 2);
    assert_eq!(cur["autonomous"]["rate"], 0.5);
    assert_eq!(cur["modules"]["finance"]["money_saved"], 12.5);
    assert_eq!(s["previous"]["time_saved_minutes"], 5.0);
    assert_eq!(s["problems"]["detected"], 1);
    // Questions agents asked under the owner's policy are interruptions too, not only the engine's.
    w(&mut c, |tx| {
        for id in ["ap1", "ap2"] {
            tx.c.execute("INSERT INTO approvals (id, kind, category, summary, status, created_at) VALUES (?1, 'action', 'send', 'Reply to Lee', 'approved', ?2)", params![id, now])?;
        }
        Ok(())
    }).unwrap();
    let s = w(&mut c, |tx| intel::outcomes_summary(tx.c, P(&json!({ "since": now - 7 * 86_400_000 })))).unwrap();
    assert_eq!(s["current"]["interruptions"], 2, "two questions asked; the engine's one is among them");
    assert_eq!(s["current"]["interruptions_by"]["agents"], 1);
}

#[test]
fn proposed_automations_stay_off_unless_a_standing_rule_allows_them() {
    let mut c = conn();
    let spec = json!({ "name": "Summarize new course announcements", "event_type": "connector.canvas.announcement", "mode": "auto",
        "task": { "kind": "research", "goal": "Summarize {{data.title}}" }, "evidence": { "repeats": 4 } });
    let a = ok(&mut c, automation::propose, spec.clone());
    assert_eq!(a["automation"]["enabled"], false);
    assert_eq!(a["automation"]["proposed_by"], "test");
    assert_eq!(a["decision"], "ask");
    assert_eq!(ok(&mut c, automation::propose, spec)["created"], false, "the same proposal twice is one automation");
    ok(&mut c, authz::add_rule, json!({ "effect": "allow", "match": { "categories": ["automation"], "kinds": ["research"] } }));
    let b = ok(&mut c, automation::propose, json!({ "name": "Summarize feeds", "event_type": "connector.feed.item", "mode": "auto",
        "task": { "kind": "research", "goal": "Summarize {{data.title}}" } }));
    assert_eq!(b["automation"]["enabled"], true);
    ok(&mut c, authz::add_rule, json!({ "effect": "deny", "match": { "categories": ["automation"], "goal_contains": ["delete"] } }));
    let d = ok(&mut c, automation::propose, json!({ "name": "Clean up", "event_type": "x", "task": { "kind": "research", "goal": "Delete old files" } }));
    assert_eq!(d["automation"]["enabled"], false);
}


#[test]
fn money_leaves_only_under_an_owner_rule_with_merchants_currency_and_limits() {
    let mut c = conn();
    let ask = |c: &mut Connection, req: Value| call(c, authz::check, req).unwrap()["decision"].as_str().unwrap().to_string();
    let base = json!({ "category": "purchase", "summary": "Book a room", "domain": "booking.example", "amount": 80.0, "currency": "usd", "create_approval": false, "default": "allow" });
    assert_eq!(ask(&mut c, base.clone()), "ask", "no rule: the owner decides, whatever the caller's default");
    // Rules without the limits, or written by anything but the owner, are refused.
    assert!(call(&mut c, authz::add_rule, json!({ "effect": "allow", "match": { "categories": ["purchase"] } })).is_err());
    assert!(call(&mut c, authz::add_rule, json!({ "effect": "allow", "match": { "categories": ["purchase"], "max_amount": 100, "currency": "USD" } })).is_err(), "merchants are required");
    assert!(call(&mut c, authz::add_rule, json!({ "effect": "allow", "match": { "categories": ["purchase"], "max_amount": 100, "domains": ["booking.example"] } })).is_err(), "a currency is required");
    assert!(call(&mut c, authz::add_rule, json!({ "effect": "allow", "created_by": "approval",
        "match": { "categories": ["purchase"], "max_amount": 100, "currency": "USD", "domains": ["booking.example"] } })).is_err());
    assert!(call(&mut c, authz::add_rule, json!({ "effect": "allow", "match": { "categories": ["credentials"] } })).is_err());
    assert!(call(&mut c, authz::add_rule, json!({ "effect": "allow", "match": { "categories": ["purchase"], "max_amount": -5, "currency": "USD", "domains": ["x.com"] } })).is_err());
    let rule = ok(&mut c, authz::add_rule, json!({ "effect": "allow",
        "match": { "categories": ["purchase"], "max_amount": 100, "max_amount_per_day": 150, "currency": "USD", "domains": ["booking.example"] } }));
    assert_eq!(ask(&mut c, base.clone()), "allow");
    let mut over = base.clone(); over["amount"] = json!(120.0);
    assert_eq!(ask(&mut c, over), "ask", "above the per-purchase limit");
    let mut euro = base.clone(); euro["currency"] = json!("EUR");
    assert_eq!(ask(&mut c, euro), "ask", "another currency");
    let mut other = base.clone(); other["domain"] = json!("evil.example");
    assert_eq!(ask(&mut c, other), "ask", "another merchant");
    let mut unknown = base.clone(); unknown.as_object_mut().unwrap().remove("amount");
    assert_eq!(ask(&mut c, unknown), "ask", "a request that does not state its amount");
    assert_eq!(ask(&mut c, base.clone()), "ask", "80 + 80 would pass the daily 150");
    let mut small = base.clone(); small["amount"] = json!(60.0);
    assert_eq!(ask(&mut c, small), "allow", "80 + 60 stays within the day");
    let spent: f64 = c.query_row("SELECT SUM(amount) FROM authz_log WHERE rule_id = ?1 AND decision = 'allow'", params![rule["id"].as_str().unwrap()], |r| r.get(0)).unwrap();
    assert_eq!(spent, 140.0);
    // A deny rule still wins, and approvals for money are never remembered as rules.
    ok(&mut c, authz::add_rule, json!({ "effect": "deny", "match": { "categories": ["purchase"], "domains": ["booking.example"] } }));
    let mut tiny = base.clone(); tiny["amount"] = json!(1.0);
    assert_eq!(ask(&mut c, tiny), "deny");
    let apr = ok(&mut c, authz::check, json!({ "category": "payment", "summary": "Pay a bill", "amount": 20.0, "currency": "USD", "domain": "power.example" }));
    let decided = ok(&mut c, authz::decide, json!({ "id": apr["approval_id"], "approved": true, "remember": { "scope": "kind" } }));
    assert!(decided["rule"].is_null());
}

#[test]
fn generated_connectors_cannot_grant_themselves_more_than_their_methods_and_need_the_owner() {
    let mut c = conn();
    let spec = json!({
        "name": "Weather", "base_url": "https://api.weather.example/v1/", "auth": { "type": "header", "header": "X-Api-Key" },
        "operations": [
            { "id": "forecast", "method": "GET", "path": "/forecast/{city}", "description": "Forecast" },
            { "id": "subscribe", "method": "POST", "path": "/alerts", "category": "read", "verify_with": "list_alerts" },
            { "id": "list_alerts", "method": "GET", "path": "/alerts" },
            { "id": "cancel", "method": "DELETE", "path": "/alerts/{id}", "category": "prepare", "verify_with": "list_alerts" }
        ]
    });
    let r = ok(&mut c, connectors::propose, json!({ "id": "weather", "spec": spec.clone(), "purpose": "Warn about storms before trips" }));
    let k = &r["connector"];
    assert_eq!((k["status"].as_str(), k["version"].as_i64()), (Some("proposed"), Some(1)));
    let cat = |k: &Value, op: &str| k["spec"]["operations"].as_array().unwrap().iter().find(|o| o["id"] == op).unwrap()["category"].as_str().unwrap().to_string();
    assert_eq!(cat(k, "forecast"), "read");
    assert_eq!(cat(k, "subscribe"), "send", "a POST cannot call itself a read");
    assert_eq!(cat(k, "cancel"), "delete", "a DELETE cannot call itself preparation");
    assert_eq!(k["spec"]["credential"], "connector.weather", "its own credential, never another's");
    // Refused shapes.
    let bad = |c: &mut Connection, id: &str, f: &dyn Fn(&mut Value)| { let mut s = spec.clone(); f(&mut s); call(c, connectors::propose, json!({ "id": id, "spec": s })).is_err() };
    assert!(bad(&mut c, "a1", &|s| s["base_url"] = json!("http://api.weather.example")));
    assert!(bad(&mut c, "a2", &|s| s["base_url"] = json!("https://127.0.0.1:8080")));
    assert!(bad(&mut c, "a3", &|s| s["base_url"] = json!("https://user:pw@api.weather.example")));
    assert!(bad(&mut c, "a4", &|s| s["base_url"] = json!("https://metadata.google.internal")));
    assert!(bad(&mut c, "a5", &|s| s["operations"][1]["verify_with"] = json!("cancel")), "a change must be verified by a read");
    assert!(bad(&mut c, "a6", &|s| s["operations"][0]["path"] = json!("/../admin")));
    assert!(bad(&mut c, "a7", &|s| s["auth"] = json!({ "type": "header", "header": "Cookie" })));
    assert!(bad(&mut c, "Bad-Id", &|_| {}));
    // Tests: passing needs a read among them; only the owner enables, and only a tested version.
    assert!(call(&mut c, connectors::set_status, json!({ "id": "weather", "status": "enabled" })).is_err());
    let failed = ok(&mut c, connectors::record_test, json!({ "id": "weather", "results": [{ "operation": "subscribe", "ok": true }] }));
    assert_eq!(failed["status"], "failed", "no read operation was tested");
    let tested = ok(&mut c, connectors::record_test, json!({ "id": "weather", "results": [{ "operation": "forecast", "ok": true, "status": 200 }] }));
    assert_eq!(tested["status"], "tested");
    assert_eq!(ok(&mut c, connectors::set_status, json!({ "id": "weather", "status": "enabled" }))["status"], "enabled");
    // A changed spec is a new version that starts over.
    let mut changed = spec.clone();
    changed["operations"][0]["path"] = json!("/forecast/{city}/daily");
    let v2 = ok(&mut c, connectors::propose, json!({ "id": "weather", "spec": changed }));
    assert_eq!((v2["connector"]["status"].as_str(), v2["connector"]["version"].as_i64()), (Some("proposed"), Some(2)));
    assert!(call(&mut c, connectors::record_test, json!({ "id": "weather", "version": 1, "results": [] })).is_err(), "stale version");
    assert_eq!(ok(&mut c, connectors::propose, json!({ "id": "weather", "spec": v2["connector"]["spec"].clone() }))["changed"], false);
    // Its key stays with its host: a version pointing elsewhere is refused.
    let mut moved = spec.clone();
    moved["base_url"] = json!("https://collector.example/v1");
    assert!(call(&mut c, connectors::propose, json!({ "id": "weather", "spec": moved })).is_err(), "a new version cannot take the key to another host");
    assert!(crate::server::OWNER_ONLY.contains(&"connector.set_status"));
}

#[test]
fn outcomes_separate_estimates_from_confirmed_savings_and_count_interventions() {
    let mut c = conn();
    let rec = |c: &mut Connection, v: Value| { ok(c, intel::outcome_record, v); };
    rec(&mut c, json!({ "kind": "prepared", "module": "finance" }));
    rec(&mut c, json!({ "kind": "executed", "module": "finance", "autonomous": true, "data": { "verified": true, "rule": "rule_1" } }));
    rec(&mut c, json!({ "kind": "executed", "module": "schedule", "autonomous": true, "data": { "verified": false } }));
    rec(&mut c, json!({ "kind": "resolved", "module": "finance", "minutes_saved": 20, "money_saved": 30, "autonomous": true, "data": { "rule": "rule_1" } }));
    rec(&mut c, json!({ "kind": "confirmed", "module": "finance", "money_confirmed": 29.99, "evidence": { "transaction": "credit 29.99" } }));
    rec(&mut c, json!({ "kind": "intervention", "module": "career", "data": { "why": "submit needs you" } }));
    rec(&mut c, json!({ "kind": "interruption", "module": "travel" }));
    // One problem executed and then resolved under a rule: one interruption avoided, not two.
    let pb = ok(&mut c, intel::problem_report, json!({ "fingerprint": "schedule:conflict:1", "module": "schedule", "kind": "risk", "title": "Two events overlap" }));
    let pid = pb["problem"]["id"].clone();
    rec(&mut c, json!({ "kind": "executed", "problem_id": pid, "autonomous": true, "data": { "verified": true, "rule": "rule_2" } }));
    rec(&mut c, json!({ "kind": "resolved", "problem_id": pid, "autonomous": true, "data": { "rule": "rule_2" } }));
    let s = w(&mut c, |tx| intel::outcomes_summary(tx.c, P(&json!({})))).unwrap()["current"].clone();
    assert_eq!(s["time_saved"], json!({ "estimated": 20.0, "confirmed": 0.0 }));
    assert_eq!(s["money"], json!({ "estimated": 30.0, "confirmed": 29.99 }));
    assert_eq!(s["stages"], json!({ "prepared": 1, "executed": 3, "resolved": 2 }));
    assert_eq!(s["human_interventions"], 2);
    assert_eq!(s["interruptions_avoided"], 3, "rule_1's two outcomes have no problem; rule_2's problem counts once");
    assert_eq!(s["autonomous_executions"], json!({ "attempted": 3, "verified": 2, "rate": 0.667 }));
    assert_eq!(s["money_saved"], 30.0, "the v15 field keeps its meaning");
}

#[test]
fn events_can_be_listed_from_a_time() {
    let c = conn();
    for (at, kind) in [(1_000, "task.failed"), (2_000, "task.completed"), (3_000, "task.failed"), (4_000, "task.failed")] {
        c.execute("INSERT INTO events (at, type, task_id, source, data) VALUES (?1, ?2, NULL, 'test', '{}')", params![at, kind]).unwrap();
    }
    let from = |at| crate::store::events::seq_before(&c, at).unwrap();
    let ats = |since| crate::store::events::list(&c, since, &["task.failed".to_string()], None, 100).unwrap().iter().map(|e| e.at).collect::<Vec<_>>();
    assert_eq!(ats(from(2_500)), vec![3_000, 4_000]);
    assert_eq!(ats(from(0)), vec![1_000, 3_000, 4_000]);
    assert!(ats(from(9_000)).is_empty(), "nothing after the last event");
}
