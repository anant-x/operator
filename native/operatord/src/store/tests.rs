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
