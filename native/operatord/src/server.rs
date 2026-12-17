//! IPC: newline-delimited JSON. Locally over a Unix socket in a 0700 directory: a connection must
//! come from the same OS user (peer credentials) and present the token from the 0600 token file
//! in its first message. Remotely (optional) over TLS: a paired device presents its own token and
//! gets the narrower remote role (store::remote). Requests run concurrently per connection;
//! long-polling methods (`task.lease`, `task.wait`, `lock.acquire`, `approval.wait`) wait on
//! change notifications.

use crate::db::{Db, Event, Tx};
use crate::error::{RpcError, R};
use crate::params::P;
use crate::store::remote::{self, Device};
use crate::store::{authz, automation, config, connectors, events, intel, items, journal, locks, memory, misc, tasks, workers, world};
use crate::util::{ct_eq, now_ms, PROTOCOL, VERSION};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{broadcast, mpsc, Notify};
use tokio::time::{timeout, Duration, Instant};

const MAX_LINE: usize = 8 * 1024 * 1024;
/// The hello is small; nobody unauthenticated gets to make the daemon buffer more than this.
const MAX_HELLO: usize = 64 * 1024;

enum Line {
    Text(String),
    TooLong,
    Eof,
}

/// Newline-delimited reader that never holds more than `max` bytes of one line: the rest of an
/// oversized line is read and dropped. Cancel-safe (state lives here, not in the future), so it
/// can sit in a select! next to other branches.
struct Lines<R> {
    r: R,
    buf: Vec<u8>,
    too_long: bool,
}

impl<R: AsyncBufRead + Unpin> Lines<R> {
    fn new(r: R) -> Self {
        Lines { r, buf: Vec::new(), too_long: false }
    }

    /// With `drain` false an oversized line is reported as soon as it passes `max` (the caller
    /// then closes the connection) instead of being read to its end.
    async fn next(&mut self, max: usize, drain: bool) -> std::io::Result<Line> {
        loop {
            let chunk = self.r.fill_buf().await?;
            if chunk.is_empty() {
                let out = if self.too_long {
                    Line::TooLong
                } else if self.buf.is_empty() {
                    Line::Eof
                } else {
                    Line::Text(String::from_utf8(std::mem::take(&mut self.buf)).map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?)
                };
                self.too_long = false;
                return Ok(out);
            }
            let (take, done) = match chunk.iter().position(|&b| b == b'\n') {
                Some(i) => (i, true),
                None => (chunk.len(), false),
            };
            if !self.too_long {
                if self.buf.len() + take > max {
                    self.too_long = true;
                    self.buf = Vec::new();
                    if !drain {
                        return Ok(Line::TooLong);
                    }
                } else {
                    self.buf.extend_from_slice(&chunk[..take]);
                }
            }
            self.r.consume(if done { take + 1 } else { take });
            if done {
                if std::mem::take(&mut self.too_long) {
                    return Ok(Line::TooLong);
                }
                let mut line = String::from_utf8(std::mem::take(&mut self.buf)).map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
                if line.ends_with('\r') {
                    line.pop();
                }
                return Ok(Line::Text(line));
            }
        }
    }
}

pub struct State {
    pub db: Db,
    pub bus: broadcast::Sender<Event>,
    pub tasks_changed: Notify,
    pub locks_changed: Notify,
    pub approvals_changed: Notify,
    /// Agent processes authenticate with `token`; the owner's UI and CLI with `owner_token`.
    pub token: String,
    pub owner_token: String,
    pub started: Instant,
    pub started_at_ms: i64,
    pub data_dir: PathBuf,
    waiters: Mutex<HashMap<String, Vec<(u64, i64)>>>,
    waiter_seq: AtomicU64,
    sub_seq: AtomicU64,
    pub connections: AtomicU64,
    pub requests: AtomicU64,
    /// Supervised worker processes by name (status, pid, restarts), maintained by the supervisor.
    pub processes: Mutex<HashMap<String, Value>>,
    pub shutdown: Notify,
    /// Asks the supervisor to re-read workers.json (start new, restart changed, stop removed).
    pub reload: Notify,
    /// The remote listener, when it is on.
    pub remote: Mutex<Option<crate::remote::RemoteInfo>>,
    /// Revoked device ids: their open sessions close at once.
    pub revoked: broadcast::Sender<String>,
    /// The owner's global stop. While set, no task is leased, every authorization check is
    /// refused and no lock is granted, whatever an agent or model asks for. It survives restarts.
    pub halted: AtomicBool,
    /// Clients that serve calls for others (the Chrome bridge), and the calls waiting on them.
    pub endpoints: crate::endpoints::Endpoints,
    pub conn_seq: AtomicU64,
    /// Set once shutdown begins: health reports it, so a start that finds this daemon waits for
    /// it instead of calling it hung.
    pub stopping: AtomicBool,
    /// Safe mode: {on, reason, since, unclean_starts} or null. Workers do not run while it is on.
    pub safe_mode: Mutex<Value>,
    /// The Operator app that manages this daemon ({conn, app info}), while its connection is open.
    /// Older copies of Operator cannot stop or reconfigure the daemon while a newer app owns it.
    pub owner_app: Mutex<Option<(u64, Value)>>,
}

impl State {
    pub fn new(db: Db, token: String, owner_token: String, data_dir: PathBuf) -> Arc<State> {
        let (bus, _) = broadcast::channel(4096);
        Arc::new(State {
            db,
            bus,
            tasks_changed: Notify::new(),
            locks_changed: Notify::new(),
            approvals_changed: Notify::new(),
            token,
            owner_token,
            started: Instant::now(),
            started_at_ms: now_ms(),
            data_dir,
            waiters: Mutex::new(HashMap::new()),
            waiter_seq: AtomicU64::new(1),
            sub_seq: AtomicU64::new(1),
            connections: AtomicU64::new(0),
            requests: AtomicU64::new(0),
            processes: Mutex::new(HashMap::new()),
            shutdown: Notify::new(),
            reload: Notify::new(),
            remote: Mutex::new(None),
            revoked: broadcast::channel(64).0,
            halted: AtomicBool::new(false),
            endpoints: crate::endpoints::Endpoints::default(),
            conn_seq: AtomicU64::new(1),
            stopping: AtomicBool::new(false),
            safe_mode: Mutex::new(Value::Null),
            owner_app: Mutex::new(None),
        })
    }

    pub fn publish(&self, events: Vec<Event>) {
        let (mut t, mut l, mut a) = (false, false, false);
        for e in events {
            // A worker's goodbye also wakes parked lease requests, so its own returns at once.
            t |= e.kind.starts_with("task.") || e.kind == "worker.offline";
            l |= e.kind.starts_with("lock.");
            a |= e.kind.starts_with("approval.");
            let _ = self.bus.send(e);
        }
        if t {
            self.tasks_changed.notify_waiters();
        }
        if l {
            self.locks_changed.notify_waiters();
        }
        if a {
            self.approvals_changed.notify_waiters();
        }
    }

    pub async fn write<T: Send + 'static>(&self, source: &str, f: impl FnOnce(&mut Tx) -> R<T> + Send + 'static) -> R<T> {
        let (out, events) = self.db.write(source.to_string(), f).await?;
        self.publish(events);
        Ok(out)
    }

    pub async fn read<T: Send + 'static>(&self, f: impl FnOnce(&rusqlite::Connection) -> R<T> + Send + 'static) -> R<T> {
        self.db.run(move |c| f(c)).await
    }
}

/// Removes a lock waiter even if the request future is dropped (client went away).
struct WaiterGuard {
    state: Arc<State>,
    id: u64,
    resources: Vec<String>,
}

impl Drop for WaiterGuard {
    fn drop(&mut self) {
        let mut w = self.state.waiters.lock().unwrap();
        for r in &self.resources {
            if let Some(q) = w.get_mut(r) {
                q.retain(|(id, _)| *id != self.id);
                if q.is_empty() {
                    w.remove(r);
                }
            }
        }
        drop(w);
        self.state.locks_changed.notify_waiters();
    }
}

pub async fn serve(listener: UnixListener, state: Arc<State>) {
    loop {
        match listener.accept().await {
            Ok((stream, _)) => {
                let state = state.clone();
                tokio::spawn(async move {
                    state.connections.fetch_add(1, Ordering::Relaxed);
                    let _ = handle(stream, state.clone()).await;
                    state.connections.fetch_sub(1, Ordering::Relaxed);
                });
            }
            Err(e) => {
                eprintln!("operatord: accept failed: {e}");
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

fn reply(id: &Value, result: R<Value>) -> String {
    match result {
        Ok(v) => json!({ "id": id, "result": v }).to_string(),
        Err(e) => json!({ "id": id, "error": e.to_json() }).to_string(),
    }
}

async fn handle(mut stream: UnixStream, state: Arc<State>) -> std::io::Result<()> {
    let same_user = stream.peer_cred().map(|c| c.uid() == unsafe { libc::getuid() }).unwrap_or(false);
    if !same_user {
        let msg = json!({ "id": null, "error": { "code": "unauthorized", "message": "connections are accepted only from the same user" } });
        let _ = stream.write_all(format!("{msg}\n").as_bytes()).await;
        return Ok(());
    }
    session(stream, state, false).await
}

/// One client connection, local (Unix socket) or remote (TLS).
pub async fn session<S>(stream: S, state: Arc<State>, is_remote: bool) -> std::io::Result<()>
where
    S: AsyncRead + AsyncWrite + Send + 'static,
{
    let (read, mut write) = tokio::io::split(stream);
    let (out, mut out_rx) = mpsc::channel::<String>(4096);
    let writer = tokio::spawn(async move {
        while let Some(mut line) = out_rx.recv().await {
            line.push('\n');
            if write.write_all(line.as_bytes()).await.is_err() {
                break;
            }
        }
        let _ = write.shutdown().await;
    });
    let mut lines = Lines::new(BufReader::with_capacity(64 * 1024, read));
    let conn = state.conn_seq.fetch_add(1, Ordering::Relaxed);
    let mut subs: HashMap<String, tokio::task::JoinHandle<()>> = HashMap::new();
    let workers_here: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let deny = |msg: &str| json!({ "id": null, "error": { "code": "unauthorized", "message": msg } }).to_string();

    // The first message must be a valid hello within five seconds.
    let first = match timeout(Duration::from_secs(5), lines.next(MAX_HELLO, false)).await {
        Ok(Ok(Line::Text(l))) => l,
        _ => {
            let _ = out.send(deny("expected hello")).await;
            drop(out);
            let _ = writer.await;
            return Ok(());
        }
    };
    let hello: Value = serde_json::from_str(&first).unwrap_or(Value::Null);
    let hp = P(hello.get("params").unwrap_or(&Value::Null));
    let is_hello = hello.get("method").and_then(Value::as_str) == Some("hello");
    let (role, device): (Role, Option<Arc<Device>>) = if is_remote {
        // A remote device presents the token it was paired with; only its hash is stored.
        let presented = hp.opt_str("device_token").unwrap_or("").to_string();
        let found = if is_hello { state.write("daemon", move |tx| remote::authenticate(tx, &presented)).await.ok().flatten() } else { None };
        match found {
            Some(d) => (Role::Remote, Some(Arc::new(d))),
            None => (Role::None, None),
        }
    } else {
        let presented = hp.opt_str("token").unwrap_or("");
        // Compare against both tokens every time so timing does not reveal which one matched.
        let as_owner = ct_eq(presented.as_bytes(), state.owner_token.as_bytes());
        let as_agent = ct_eq(presented.as_bytes(), state.token.as_bytes());
        let role = match (is_hello, as_owner, as_agent) {
            (true, true, _) => Role::Owner,
            (true, false, true) => Role::Agent,
            _ => Role::None,
        };
        (role, None)
    };
    if role == Role::None {
        if is_remote {
            tokio::time::sleep(Duration::from_millis(300)).await; // slows guessing over the network
        }
        let _ = out.send(deny("invalid token")).await;
        drop(out);
        let _ = writer.await;
        return Ok(());
    }
    let client_protocol = hp.i64_or("protocol", PROTOCOL);
    if client_protocol > PROTOCOL {
        let _ = out.send(json!({ "id": hello.get("id"), "error": { "code": "protocol", "message": format!("daemon speaks protocol {PROTOCOL}; upgrade operatord") } }).to_string()).await;
        drop(out);
        let _ = writer.await;
        return Ok(());
    }
    let client = hp.get("client").cloned().unwrap_or(json!({}));
    let source = match &device {
        Some(d) => crate::util::truncate(&format!("remote:{}", d.name), 64),
        None => crate::util::truncate(P(&client).opt_str("name").unwrap_or("client"), 64),
    };
    let _ = out
        .send(json!({ "id": hello.get("id"), "result": { "daemon": "operatord", "version": VERSION, "protocol": PROTOCOL, "pid": std::process::id(), "now": now_ms(), "role": role.name(), "device_id": device.as_ref().map(|d| d.id.clone()) } }).to_string())
        .await;
    let mut revoked = state.revoked.subscribe();

    loop {
        let line = tokio::select! {
            l = lines.next(MAX_LINE, true) => match l {
                Ok(Line::Text(l)) => l,
                Ok(Line::TooLong) => {
                    let _ = out.send(reply(&Value::Null, Err(RpcError::bad("request is larger than 8 MB")))).await;
                    continue;
                }
                _ => break,
            },
            r = revoked.recv(), if device.is_some() => {
                let d = device.as_ref().unwrap();
                let gone = match r {
                    Ok(id) => id == d.id,
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        let id = d.id.clone();
                        !state.read(move |c| remote::still_valid(c, &id)).await.unwrap_or(false)
                    }
                    Err(_) => false,
                };
                if gone {
                    let _ = out.send(deny("this device was revoked")).await;
                    break;
                }
                continue;
            }
        };
        if line.trim().is_empty() {
            continue;
        }
        let req: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(e) => {
                let _ = out.send(reply(&Value::Null, Err(RpcError::bad(format!("invalid json: {e}"))))).await;
                continue;
            }
        };
        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let method = req.get("method").and_then(Value::as_str).unwrap_or("").to_string();
        let params = req.get("params").cloned().unwrap_or(json!({}));
        state.requests.fetch_add(1, Ordering::Relaxed);
        match method.as_str() {
            "app.register" if device.is_none() => {
                let result = if role != Role::Owner {
                    Err(RpcError::forbidden("only the owner's app can register"))
                } else if let Some(err) = register_refused(&state, conn, &app_info(&client, &params)) {
                    Err(err)
                } else {
                    let info = app_info(&client, &params);
                    let previous = state.owner_app.lock().unwrap().replace((conn, info.clone())).map(|(_, a)| a);
                    let data = json!({ "app": info, "previous": previous });
                    let _ = state.write("daemon", move |tx| tx.emit("app.registered", None, data)).await;
                    Ok(json!({ "ok": true, "app": info, "daemon": { "version": VERSION, "build": crate::util::BUILD } }))
                };
                let _ = out.send(reply(&id, result)).await;
            }
            "daemon.shutdown" | "process.reload" if device.is_none() && change_refused(&state, conn, &client, &method).is_some() => {
                if let Some((err, detail)) = change_refused(&state, conn, &client, &method) {
                    let _ = state.write("daemon", move |tx| tx.emit("install.conflict", None, detail)).await;
                    let _ = out.send(reply(&id, Err(err))).await;
                }
            }
            "endpoint.register" | "endpoint.reply" | "endpoint.unregister" => {
                let result = if device.is_some() {
                    Err(RpcError::forbidden("a remote device cannot serve calls"))
                } else {
                    endpoint_session(&state, conn, &out, &source, &method, &params).await
                };
                let _ = out.send(reply(&id, result)).await;
            }
            "event.subscribe" => {
                let sub_id = format!("sub_{}", state.sub_seq.fetch_add(1, Ordering::Relaxed));
                let p = P(&params);
                let mut types = p.strs("types");
                let task = p.opt_str("task_id").map(str::to_string);
                if let Some(d) = device.clone() {
                    // A device follows only messages sent to a task it holds.
                    let pp = params.clone();
                    if let Err(e) = state.read(move |c| remote::check(c, &d, "event.subscribe", P(&pp))).await {
                        let _ = out.send(reply(&id, Err(e))).await;
                        continue;
                    }
                    types = vec!["task.message".to_string()];
                }
                let rx = state.bus.subscribe(); // before reading the backlog, so nothing falls in between
                let since = match p.opt_i64("since") {
                    Some(s) if s >= 0 => s,
                    _ => match state.read(|c| events::latest_seq(c)).await {
                        Ok(s) => s,
                        Err(e) => {
                            let _ = out.send(reply(&id, Err(e))).await;
                            continue;
                        }
                    },
                };
                let _ = out.send(reply(&id, Ok(json!({ "subscription_id": sub_id, "since": since })))).await;
                let handle = tokio::spawn(stream_events(state.clone(), out.clone(), sub_id.clone(), rx, since, types, task));
                subs.insert(sub_id, handle);
            }
            "event.unsubscribe" => {
                let sid = P(&params).opt_str("subscription_id").unwrap_or("").to_string();
                let found = subs.remove(&sid).map(|h| h.abort()).is_some();
                let _ = out.send(reply(&id, Ok(json!({ "ok": found })))).await;
            }
            _ => {
                let state = state.clone();
                let out = out.clone();
                let source = source.clone();
                let workers_here = workers_here.clone();
                let device = device.clone();
                tokio::spawn(async move {
                    let result = match device {
                        Some(d) => dispatch_remote(&state, d, &source, &method, params).await,
                        None => dispatch_as(&state, role, &source, &method, params).await,
                    };
                    if method == "worker.register" {
                        if let Some(wid) = result.as_ref().ok().and_then(|r| r["id"].as_str()) {
                            let mut w = workers_here.lock().unwrap();
                            if !w.iter().any(|x| x == wid) {
                                w.push(wid.to_string());
                            }
                        }
                    }
                    let _ = out.send(reply(&id, result)).await;
                });
            }
        }
    }
    for (_, h) in subs {
        h.abort();
    }
    let gone_app = {
        let mut owner = state.owner_app.lock().unwrap();
        if owner.as_ref().map(|(c, _)| *c) == Some(conn) {
            owner.take().map(|(_, a)| a)
        } else {
            None
        }
    };
    if let Some(app) = gone_app {
        let _ = state.write("daemon", move |tx| tx.emit("app.unregistered", None, json!({ "app": app }))).await;
    }
    for name in state.endpoints.connection_closed(conn) {
        let _ = state.write("daemon", move |tx| tx.emit("endpoint.disconnected", None, json!({ "name": name }))).await;
    }
    if let Some(d) = &device {
        let (id, name) = (d.id.clone(), d.name.clone());
        let _ = state.write("daemon", move |tx| tx.emit("remote.disconnected", None, json!({ "id": id, "name": name }))).await;
    }
    // A worker process that died takes its connection with it. Give it a moment to reconnect
    // (a daemon-side hiccup, a client reconnect), then end its leases so its tasks recover fast.
    let gone: Vec<String> = workers_here.lock().unwrap().clone();
    if !gone.is_empty() {
        let state = state.clone();
        let at = now_ms();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(3000)).await;
            for wid in gone {
                let _ = state.write("daemon", move |tx| tasks::expire_worker_leases(tx, &wid, at)).await;
            }
        });
    }
    drop(out);
    let _ = writer.await;
    Ok(())
}

/// A remote device's request: allowed methods only, and only on its own work.
async fn dispatch_remote(state: &Arc<State>, device: Arc<Device>, source: &str, method: &str, params: Value) -> R<Value> {
    if !params.is_object() {
        return Err(RpcError::bad("params must be an object"));
    }
    let (m, p, d) = (method.to_string(), params.clone(), device.clone());
    state.read(move |c| remote::check(c, &d, &m, P(&p))).await?;
    let mut params = params;
    if let Some(o) = params.as_object_mut() {
        o.retain(|k, _| !k.starts_with('_'));
    }
    match method {
        "task.lease" => {
            params["_remote"] = json!(true);
            params["_device"] = json!(device.id);
        }
        // Subtasks a device creates run only on that device (see tasks::lease).
        "task.create_graph" => {
            if let Some(nodes) = params.get_mut("tasks").and_then(Value::as_array_mut) {
                for n in nodes {
                    if !n["requirements"].is_object() {
                        n["requirements"] = json!({});
                    }
                    n["requirements"]["device"] = json!(device.id);
                }
            }
        }
        _ => {}
    }
    dispatch(state, source, method, params).await
}

async fn stream_events(
    state: Arc<State>,
    out: mpsc::Sender<String>,
    sub_id: String,
    mut rx: broadcast::Receiver<Event>,
    since: i64,
    types: Vec<String>,
    task: Option<String>,
) {
    let mut last = since;
    let send = |e: &Event| json!({ "subscription": sub_id, "event": e }).to_string();
    loop {
        // Backlog (initial replay, or after the live channel lagged).
        let (t, k) = (types.clone(), task.clone());
        let backlog = state.read(move |c| events::list(c, last, &t, k.as_deref(), 20_000)).await.unwrap_or_default();
        for e in &backlog {
            if out.send(send(e)).await.is_err() {
                return;
            }
            last = e.seq;
        }
        if backlog.len() >= 20_000 {
            continue;
        }
        loop {
            match rx.recv().await {
                Ok(e) => {
                    if e.seq <= last {
                        continue;
                    }
                    last = e.seq;
                    if events::matches(&e, &types, task.as_deref()) && out.send(send(&e)).await.is_err() {
                        return;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => break,
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    }
}

macro_rules! write {
    ($state:expr, $source:expr, $params:expr, $f:path) => {{
        let p = $params;
        $state.write($source, move |tx| $f(tx, P(&p))).await
    }};
}

macro_rules! read {
    ($state:expr, $params:expr, $f:path) => {{
        let p = $params;
        $state.read(move |c| $f(c, P(&p))).await
    }};
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Role {
    None,
    Agent,
    /// A paired device on another machine (store::remote limits what it can reach).
    Remote,
    Owner,
}

impl Role {
    pub fn name(self) -> &'static str {
        match self {
            Role::Owner => "owner",
            Role::Agent => "agent",
            Role::Remote => "remote",
            Role::None => "none",
        }
    }
}

/// Methods that change who may do what, or that speak for the owner. Agents (and so the models
/// driving them) cannot approve their own requests, widen policy or install automations.
pub const OWNER_ONLY: &[&str] = &[
    "approval.decide",
    "authz.rules.add",
    "authz.rules.remove",
    "automation.add",
    "automation.remove",
    "automation.set_enabled",
    "memory.correct",
    "item.accept",
    "daemon.shutdown",
    "process.reload",
    "remote.pair",
    "remote.list",
    "remote.revoke",
    "world.forget",
    "objective.upsert",
    "objective.remove",
    "problem.dismiss",
    "problem.reopen",
    "skill.set_status",
    "connector.set_status",
    "control.halt",
    "control.resume",
    "app.register",
    "daemon.safe_mode",
    "config.set",
    "config.history",
];

pub async fn dispatch_as(state: &Arc<State>, role: Role, source: &str, method: &str, mut params: Value) -> R<Value> {
    // Parameters starting with _ are set by the server itself, never by a caller.
    if let Some(o) = params.as_object_mut() {
        o.retain(|k, _| !k.starts_with('_'));
    }
    if role != Role::Owner && OWNER_ONLY.contains(&method) {
        return Err(RpcError::forbidden(format!("{method} needs the owner's credentials")));
    }
    if role != Role::Owner && method == "memory.put" {
        // Only the owner's word outranks other evidence in contradiction resolution.
        if let Some(src) = params.get("source").and_then(Value::as_str) {
            if src.starts_with("owner") {
                params["source"] = json!(format!("agent:{source}"));
            }
        }
    }
    if method == "world.upsert" || method == "world.link" {
        // What the owner states outranks what agents infer, so only the owner speaks as the owner.
        let given = params.get("source").and_then(Value::as_str).map(str::to_string);
        let src = match (role, given) {
            (Role::Owner, Some(s)) => s,
            (Role::Owner, None) => "owner".to_string(),
            (_, Some(s)) if !s.starts_with("owner") => s,
            _ => format!("agent:{source}"),
        };
        params["source"] = json!(src);
    }
    if role != Role::Owner && method == "memory.merge" {
        return Err(RpcError::forbidden("memory.merge needs the owner's credentials"));
    }
    // Calls to the owner's browser carry the caller's role, so they are answered here.
    if method == "endpoint.call" {
        return endpoint_call(state, role, source, params).await;
    }
    if method == "endpoint.list" {
        return Ok(state.endpoints.list());
    }
    dispatch(state, source, method, params).await
}

/// Registration and answers come from the endpoint's own connection, so they are handled with it.
async fn endpoint_session(state: &Arc<State>, conn: u64, out: &mpsc::Sender<String>, source: &str, method: &str, params: &Value) -> R<Value> {
    match method {
        "endpoint.register" => endpoint_register(state, conn, out, source, params).await,
        "endpoint.unregister" => endpoint_unregister(state, conn, source, params).await,
        _ => endpoint_reply(state, conn, params),
    }
}

async fn endpoint_register(state: &Arc<State>, conn: u64, out: &mpsc::Sender<String>, source: &str, params: &Value) -> R<Value> {
    let p = P(params);
    let name = p.str("name")?.to_string();
    if !crate::endpoints::valid_name(&name) {
        return Err(RpcError::bad("an endpoint name uses lowercase letters, digits, '.', '_' and '-'"));
    }
    let info = p.get("info").cloned().unwrap_or(json!({}));
    if !info.is_object() || info.to_string().len() > 8192 {
        return Err(RpcError::bad("info must be an object of at most 8 KB"));
    }
    let now = now_ms();
    if let Some(old) = state.endpoints.register(&name, conn, out.clone(), info.clone(), source, now) {
        let _ = old.send(json!({ "endpoint_notice": { "name": name, "state": "replaced" } }).to_string()).await;
    }
    let (n, i) = (name.clone(), info);
    state.write(source, move |tx| tx.emit("endpoint.connected", None, json!({ "name": n, "info": i }))).await?;
    Ok(json!({ "ok": true, "name": name, "since": now }))
}

async fn endpoint_unregister(state: &Arc<State>, conn: u64, source: &str, params: &Value) -> R<Value> {
    let p = P(params);
    let name = p.str("name")?.to_string();
    let removed = state.endpoints.unregister(&name, conn);
    if removed {
        let n = name.clone();
        state.write(source, move |tx| tx.emit("endpoint.disconnected", None, json!({ "name": n }))).await?;
    }
    Ok(json!({ "ok": removed }))
}

fn endpoint_reply(state: &Arc<State>, conn: u64, params: &Value) -> R<Value> {
    let p = P(params);
    let call_id = p.opt_i64("call_id").filter(|v| *v > 0).ok_or_else(|| RpcError::bad("call_id is required"))? as u64;
    let ok = state.endpoints.reply(conn, call_id, p.get("result").cloned(), p.get("error"));
    Ok(json!({ "ok": ok }))
}

/// A call to an endpoint (the owner's browser). While the owner's stop is on, only calls that
/// read (`effect: "read"`) go through; anything that may change something is refused here, before
/// it reaches the browser.
async fn endpoint_call(state: &Arc<State>, role: Role, source: &str, params: Value) -> R<Value> {
    let p = P(&params);
    let name = p.str("name")?.to_string();
    let method = p.str("method")?.to_string();
    if !crate::endpoints::valid_method(&method) {
        return Err(RpcError::bad("invalid endpoint method"));
    }
    let effect = match p.opt_str("effect").unwrap_or("act") {
        "read" => "read",
        _ => "act",
    };
    if effect == "act" && state.halted.load(Ordering::SeqCst) {
        return Err(RpcError::new("halted", "Operator is stopped. Resume it before Operator acts in your browser."));
    }
    let args = p.get("params").cloned().unwrap_or(json!({}));
    if !args.is_object() {
        return Err(RpcError::bad("params must be an object"));
    }
    let timeout_ms = p.i64_or("timeout_ms", crate::endpoints::DEFAULT_TIMEOUT_MS);
    state.endpoints.call(&name, &method, args, effect, role.name(), source, timeout_ms).await
}

pub async fn dispatch(state: &Arc<State>, source: &str, method: &str, params: Value) -> R<Value> {
    if !params.is_object() {
        return Err(RpcError::bad("params must be an object"));
    }
    match method {
        "ping" => Ok(json!({ "pong": now_ms() })),
        "health" => health(state).await,
        "control.status" => control_status(state).await,
        "control.halt" => control_set(state, source, true, params).await,
        "control.resume" => control_set(state, source, false, params).await,
        "process.list" => Ok(json!(state.processes.lock().unwrap().values().cloned().collect::<Vec<_>>())),
        "daemon.shutdown" => {
            state.shutdown.notify_one();
            Ok(json!({ "ok": true }))
        }
        "process.reload" => {
            state.reload.notify_one();
            Ok(json!({ "ok": true }))
        }
        "app.get" => Ok(json!({ "app": state.owner_app.lock().unwrap().as_ref().map(|(_, a)| a.clone()) })),
        "daemon.safe_mode" => {
            if params.get("on").and_then(Value::as_bool) == Some(false) {
                leave_safe_mode(state, source).await
            } else {
                Err(RpcError::bad("safe mode is entered by starting operatord with --safe-mode; pass {\"on\": false} to leave it"))
            }
        }
        // tasks
        "task.create" => write!(state, source, params, tasks::create),
        "task.create_graph" => write!(state, source, params, tasks::create_graph),
        "task.get" => {
            let id = P(&params).str("id")?.to_string();
            state.read(move |c| tasks::must_get(c, &id)).await
        }
        "task.list" => read!(state, params, tasks::list),
        "task.lease" => lease(state, source, params).await,
        "task.heartbeat" | "task.checkpoint" => write!(state, source, params, tasks::heartbeat),
        "task.complete" => write!(state, source, params, tasks::complete),
        "task.fail" => write!(state, source, params, tasks::fail),
        "task.cancel" => write!(state, source, params, tasks::cancel),
        "task.cancelled" => write!(state, source, params, tasks::cancelled),
        "task.release" => write!(state, source, params, tasks::release),
        "task.block" => write!(state, source, params, tasks::block),
        "task.unblock" => write!(state, source, params, tasks::unblock),
        "task.wait" => wait_tasks(state, params).await,
        "task.message" => {
            let p = P(&params);
            let to = p.str("to_task_id")?.to_string();
            let from = p.opt_str("from_task_id").map(str::to_string);
            let data = p.val("data");
            state
                .write(source, move |tx| {
                    tasks::must_get(tx.c, &to)?;
                    tx.emit("task.message", Some(&to), json!({ "from_task_id": from, "data": data }))?;
                    Ok(json!({ "seq": tx.events.last().map(|e| e.seq) }))
                })
                .await
        }
        // workers
        "worker.register" => write!(state, source, params, workers::register),
        "worker.heartbeat" => write!(state, source, params, workers::heartbeat),
        "worker.goodbye" => write!(state, source, params, workers::goodbye),
        "worker.list" => state.read(|c| workers::list(c)).await,
        // locks
        "lock.acquire" if state.halted.load(Ordering::SeqCst) => Err(RpcError::forbidden("Operator is stopped. Resume it to continue.")),
        "lock.acquire" => acquire(state, source, params).await,
        "lock.renew" => {
            let p = P(&params);
            let (r, h, t, ttl) = (p.str("resource")?.to_string(), p.str("holder")?.to_string(), p.i64_or("token", -1), p.i64_or("ttl_ms", 30_000).clamp(1_000, 600_000));
            state.write(source, move |tx| locks::renew(tx, &r, &h, t, ttl)).await
        }
        "lock.release" => {
            let p = P(&params);
            let (r, h, t) = (p.str("resource")?.to_string(), p.str("holder")?.to_string(), p.opt_i64("token"));
            state.write(source, move |tx| Ok(json!({ "released": locks::release(tx, &r, &h, t)? }))).await
        }
        "lock.list" => state.read(|c| locks::list(c)).await,
        // events
        "event.publish" => write!(state, source, params, events::publish),
        "event.list" => {
            let p = P(&params);
            let (since, types, task, limit) = (p.i64_or("since", 0), p.strs("types"), p.opt_str("task_id").map(str::to_string), p.i64_or("limit", 500).clamp(1, 5000));
            // since_at: only events at or after this time (ms), e.g. the last day's task outcomes.
            let since_at = p.opt_i64("since_at");
            let list = state
                .read(move |c| {
                    let since = match since_at {
                        Some(at) => since.max(events::seq_before(c, at)?),
                        None => since,
                    };
                    events::list(c, since, &types, task.as_deref(), limit)
                })
                .await?;
            Ok(json!(list))
        }
        // journal
        "journal.begin" => write!(state, source, params, journal::begin),
        "journal.update" => write!(state, source, params, journal::update),
        "journal.verify" => write!(state, source, params, journal::verify),
        "journal.reconcile" => write!(state, source, params, journal::reconcile),
        "journal.list" => read!(state, params, journal::list),
        "journal.get" => {
            let id = P(&params).str("id")?.to_string();
            state.read(move |c| journal::get(c, &id)).await
        }
        // authorization
        "authz.check" if state.halted.load(Ordering::SeqCst) => Ok(json!({
            "decision": "deny", "reason": "Operator is stopped. Resume it to continue.", "rule_id": null, "halted": true
        })),
        "authz.check" => write!(state, source, params, authz::check),
        "authz.rules.add" => write!(state, source, params, authz::add_rule),
        "authz.rules.remove" => write!(state, source, params, authz::remove_rule),
        "authz.rules.list" => state.read(|c| authz::list_rules(c)).await,
        "approval.list" => read!(state, params, authz::list_approvals),
        "approval.get" => {
            let id = P(&params).str("id")?.to_string();
            state.read(move |c| authz::get_approval(c, &id)).await
        }
        "approval.decide" => write!(state, source, params, authz::decide),
        "approval.wait" => wait_approval(state, params).await,
        // knowledge
        "memory.put" => write!(state, source, params, memory::put),
        "memory.correct" => write!(state, source, params, memory::correct),
        "memory.forget" => write!(state, source, params, memory::forget),
        "memory.used" => write!(state, source, params, memory::used),
        "memory.embed" => write!(state, source, params, memory::embed),
        "memory.merge" => write!(state, source, params, memory::merge),
        "memory.search" => read!(state, params, memory::search),
        "memory.changes" => read!(state, params, memory::changes),
        "memory.get" => {
            let id = P(&params).str("id")?.to_string();
            state.read(move |c| memory::get(c, &id)).await
        }
        "memory.stats" => state.read(|c| memory::stats(c)).await,
        // automation and inbox
        "automation.add" => write!(state, source, params, automation::add),
        "automation.remove" => write!(state, source, params, automation::remove),
        "automation.set_enabled" => write!(state, source, params, automation::set_enabled),
        "automation.list" => state.read(|c| automation::list(c)).await,
        "item.upsert" => write!(state, source, params, items::upsert),
        "item.update" => write!(state, source, params, items::update),
        "item.accept" => write!(state, source, params, items::accept),
        "item.list" => read!(state, params, items::list),
        "briefing" => read!(state, params, items::briefing),
        "automation.propose" => write!(state, source, params, automation::propose),
        // the personal world model
        "world.upsert" => write!(state, source, params, world::upsert),
        "world.link" => write!(state, source, params, world::link),
        "world.unlink" => write!(state, source, params, world::unlink),
        "world.forget" => write!(state, source, params, world::forget),
        "world.get" => read!(state, params, world::get_full),
        "world.search" => read!(state, params, world::search),
        "world.overview" => read!(state, params, world::overview),
        // objectives, problems, skills, outcomes
        "objective.upsert" => write!(state, source, params, intel::objective_upsert),
        "objective.propose" => write!(state, source, params, intel::objective_propose),
        "objective.list" => read!(state, params, intel::objective_list),
        "objective.claim_due" => write!(state, source, params, intel::objective_claim_due),
        "objective.progress" => write!(state, source, params, intel::objective_progress),
        "objective.remove" => write!(state, source, params, intel::objective_remove),
        "problem.report" => write!(state, source, params, intel::problem_report),
        "problem.claim" => write!(state, source, params, intel::problem_claim),
        "problem.transition" => write!(state, source, params, intel::problem_transition),
        "problem.release" => write!(state, source, params, intel::problem_release),
        "problem.dismiss" => write!(state, source, params, intel::problem_dismiss),
        "problem.reopen" => write!(state, source, params, intel::problem_reopen),
        "problem.list" => read!(state, params, intel::problem_list),
        "problem.get" => {
            let id = P(&params).str("id")?.to_string();
            state.read(move |c| intel::problem_get(c, &id)).await
        }
        "skill.put" => write!(state, source, params, intel::skill_put),
        "skill.get" => read!(state, params, intel::skill_get),
        "skill.list" => read!(state, params, intel::skill_list),
        "skill.record_run" => write!(state, source, params, intel::skill_record_run),
        "skill.set_status" => write!(state, source, params, intel::skill_set_status),
        "outcome.record" => write!(state, source, params, intel::outcome_record),
        "outcomes.summary" => read!(state, params, intel::outcomes_summary),
        // connectors Operator generated for itself
        "connector.propose" => write!(state, source, params, connectors::propose),
        "connector.record_test" => write!(state, source, params, connectors::record_test),
        "connector.set_status" => write!(state, source, params, connectors::set_status),
        "connector.list" => read!(state, params, connectors::list),
        "connector.get" => read!(state, params, connectors::get_p),
        // metrics, conversations, kv
        "metrics.record" => write!(state, source, params, misc::metric),
        "metrics.summary" => read!(state, params, misc::summary),
        "metrics.for_task" => read!(state, params, misc::for_task),
        "conversation.append" => write!(state, source, params, misc::conversation_append),
        "conversation.get" => read!(state, params, misc::conversation_get),
        "conversation.list" => read!(state, params, misc::conversation_list),
        "kv.get" => read!(state, params, misc::kv_read),
        "kv.set" => write!(state, source, params, misc::kv_write),
        "config.get" => read!(state, params, config::get),
        "config.set" => write!(state, source, params, config::set),
        "config.history" => read!(state, params, config::history),
        // remote devices
        "remote.pair" => {
            let info = state.remote.lock().unwrap().clone();
            let info = info.ok_or_else(|| RpcError::new("unavailable", "remote workers are off: start operatord with --remote ADDR"))?;
            state.write(source, move |tx| remote::pair(tx, P(&params), &info.fingerprint, Some(info.port))).await
        }
        "remote.list" => state.read(|c| remote::list(c)).await,
        "remote.revoke" => {
            let r = write!(state, source, params, remote::revoke)?;
            if let Some(id) = r["id"].as_str() {
                let _ = state.revoked.send(id.to_string());
            }
            Ok(r)
        }
        _ => Err(RpcError::new("unknown_method", format!("unknown method {method}"))),
    }
}

pub fn safe_mode_on(state: &State) -> bool {
    state.safe_mode.lock().unwrap()["on"].as_bool().unwrap_or(false)
}

pub async fn enter_safe_mode(state: &Arc<State>, reason: &str, unclean_starts: u64) {
    let v = json!({ "on": true, "reason": reason, "since": now_ms(), "unclean_starts": unclean_starts });
    *state.safe_mode.lock().unwrap() = v.clone();
    let _ = state.write("daemon", move |tx| tx.emit("daemon.safe_mode", None, v)).await;
}

/// Leaves safe mode: forgets the crash history and starts the workers from workers.json.
async fn leave_safe_mode(state: &Arc<State>, source: &str) -> R<Value> {
    let was = safe_mode_on(state);
    *state.safe_mode.lock().unwrap() = Value::Null;
    let by = source.to_string();
    state
        .write("daemon", move |tx| {
            crate::db::kv_set(tx.c, "daemon:unclean_starts", &json!([]), tx.now)?;
            tx.emit("daemon.safe_mode", None, json!({ "on": false, "by": by }))
        })
        .await?;
    if was {
        state.reload.notify_one();
    }
    Ok(json!({ "ok": true, "was_on": was }))
}

/// The app an owner connection says it is, recorded on `app.register`.
fn app_info(client: &Value, params: &Value) -> Value {
    let p = P(params);
    let t = |v: Option<&str>, max: usize| v.map(|v| crate::util::truncate(v, max));
    json!({
        "version": t(p.opt_str("version"), 40), "build": t(p.opt_str("build"), 20), "path": t(p.opt_str("path"), 1024),
        "executable": t(p.opt_str("executable"), 1024), "channel": t(p.opt_str("channel"), 20),
        "pid": p.opt_i64("pid").or_else(|| client.get("pid").and_then(Value::as_i64)),
        "registered_at": now_ms(),
    })
}

/// An app may not take the registration from a newer app that is still connected (an outdated
/// copy reconnecting after the newer one restarted the daemon).
fn register_refused(state: &State, conn: u64, info: &Value) -> Option<RpcError> {
    let owner = state.owner_app.lock().unwrap();
    let (oc, app) = owner.as_ref()?;
    if *oc == conn {
        return None;
    }
    let ord = crate::lifecycle::newer(info["version"].as_str().unwrap_or("0"), info["build"].as_str(), app["version"].as_str().unwrap_or("0"), app["build"].as_str());
    (ord == std::cmp::Ordering::Less).then(|| {
        RpcError::new(
            "conflict",
            format!(
                "Operator {} is managed by the newer Operator {} ({}). This copy is outdated; quit it.",
                info["version"].as_str().unwrap_or("?"),
                app["version"].as_str().unwrap_or("?"),
                app["path"].as_str().unwrap_or("another copy")
            ),
        )
    })
}

/// A client older than the registered app (or one that does not say its version, as Operator 16
/// to 17.1 do) may not stop or reload the daemon while that app is connected.
fn change_refused(state: &State, conn: u64, client: &Value, method: &str) -> Option<(RpcError, Value)> {
    let owner = state.owner_app.lock().unwrap();
    let (oc, app) = owner.as_ref()?;
    if *oc == conn {
        return None;
    }
    let av = app["version"].as_str().unwrap_or("0");
    let ab = app["build"].as_str();
    let cv = client.get("version").and_then(Value::as_str);
    let cb = client.get("build").and_then(Value::as_str);
    let older = match cv {
        None => true,
        Some(v) => crate::lifecycle::newer(v, cb, av, ab) == std::cmp::Ordering::Less,
    };
    if !older {
        return None;
    }
    let who = match cv {
        Some(v) => format!("Operator {v}"),
        None => "An older copy of Operator (16 to 17.1)".to_string(),
    };
    let pid = client.get("pid").and_then(Value::as_i64);
    let msg = format!(
        "{who}{} tried to {} Operator's core, which Operator {} ({}) manages. It was not allowed. Quit the older copy; Operator's Health Center can archive it.",
        pid.map(|p| format!(" (pid {p})")).unwrap_or_default(),
        if method == "daemon.shutdown" { "stop" } else { "reconfigure" },
        av,
        app["path"].as_str().unwrap_or("the app")
    );
    let detail = json!({ "method": method, "client": client, "owner": app });
    Some((RpcError::new("conflict", msg), detail))
}

async fn health(state: &Arc<State>) -> R<Value> {
    let (counts, workers, locks, seq, approvals, schema) = state
        .read(|c| {
            Ok((
                tasks::counts(c)?,
                workers::list(c)?,
                locks::list(c)?,
                events::latest_seq(c)?,
                authz::list_approvals(c, P(&json!({ "status": "pending" })))?,
                crate::db::schema_version(c)?,
            ))
        })
        .await?;
    let online = workers.as_array().map_or(0, |w| w.iter().filter(|x| x["status"] == "online").count());
    Ok(json!({
        "ok": true, "version": VERSION, "build": crate::util::BUILD, "protocol": PROTOCOL, "pid": std::process::id(),
        "schema": schema, "schema_supported": crate::db::SCHEMA_VERSION,
        "uptime_ms": state.started.elapsed().as_millis() as i64, "started_at": state.started_at_ms,
        "connections": state.connections.load(Ordering::Relaxed), "requests": state.requests.load(Ordering::Relaxed),
        "tasks": counts, "workers": { "online": online, "list": workers }, "locks": locks, "event_seq": seq,
        "pending_approvals": approvals.as_array().map_or(0, |a| a.len()),
        "halted": state.halted.load(Ordering::SeqCst),
        "endpoints": state.endpoints.list(),
        "stopping": state.stopping.load(Ordering::SeqCst),
        "safe_mode": state.safe_mode.lock().unwrap().clone(),
        "owner_app": state.owner_app.lock().unwrap().as_ref().map(|(_, a)| a.clone()),
        "processes": state.processes.lock().unwrap().values().cloned().collect::<Vec<_>>(),
        "data_dir": state.data_dir.display().to_string()
    }))
}

fn wait_ms(p: P, max: i64) -> Duration {
    Duration::from_millis(p.i64_or("wait_ms", 0).clamp(0, max) as u64)
}

/// Reads the stored stop state into memory (at startup).
pub async fn load_control(state: &Arc<State>) -> R<()> {
    let v = state.read(|c| crate::db::kv_get(c, "daemon:control")).await?;
    let halted = v.as_ref().and_then(|v| v.get("halted")).and_then(Value::as_bool).unwrap_or(false);
    state.halted.store(halted, Ordering::SeqCst);
    Ok(())
}

async fn control_status(state: &Arc<State>) -> R<Value> {
    let v = state.read(|c| crate::db::kv_get(c, "daemon:control")).await?.unwrap_or(Value::Null);
    Ok(json!({
        "halted": state.halted.load(Ordering::SeqCst),
        "reason": v.get("reason").cloned().unwrap_or(Value::Null),
        "by": v.get("by").cloned().unwrap_or(Value::Null),
        "at": v.get("at").cloned().unwrap_or(Value::Null),
    }))
}

/// The global stop. Halting is immediate: the flag is set before the transaction, so a lease or
/// check racing with it is refused. Running tasks are asked (by the control.halted event) to hand
/// themselves back with their checkpoints; they are not cancelled, and resume after control.resume.
async fn control_set(state: &Arc<State>, source: &str, halt: bool, params: Value) -> R<Value> {
    let reason = crate::util::truncate(P(&params).opt_str("reason").unwrap_or(if halt { "Stopped by the owner." } else { "" }), 300);
    if halt {
        state.halted.store(true, Ordering::SeqCst);
    }
    let by = source.to_string();
    let out = state
        .write(source, move |tx| {
            let running: Vec<String> = tx
                .c
                .prepare("SELECT id FROM tasks WHERE status = 'running' AND lease_owner IS NOT NULL")?
                .query_map([], |r| r.get(0))?
                .collect::<Result<_, _>>()?;
            crate::db::kv_set(tx.c, "daemon:control", &json!({ "halted": halt, "reason": reason, "by": by, "at": tx.now }), tx.now)?;
            if halt {
                tx.emit("control.halted", None, json!({ "reason": reason, "by": by, "running": running }))?;
            } else {
                tx.emit("control.resumed", None, json!({ "by": by }))?;
            }
            Ok(json!({ "ok": true, "halted": halt, "running": running }))
        })
        .await;
    if out.is_ok() && !halt {
        state.halted.store(false, Ordering::SeqCst);
    }
    // Parked lease and lock requests re-check the flag.
    state.tasks_changed.notify_waiters();
    state.locks_changed.notify_waiters();
    out
}

async fn lease(state: &Arc<State>, source: &str, params: Value) -> R<Value> {
    let deadline = Instant::now() + wait_ms(P(&params), 60_000);
    loop {
        let notified = state.tasks_changed.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if state.halted.load(Ordering::SeqCst) {
            let now = Instant::now();
            if now >= deadline {
                return Ok(json!([]));
            }
            let _ = timeout((deadline - now).min(Duration::from_secs(1)), notified).await;
            continue;
        }
        let p = params.clone();
        let got = state.write(source, move |tx| tasks::lease(tx, P(&p))).await?;
        let now = Instant::now();
        if got.as_array().map_or(false, |a| !a.is_empty()) || now >= deadline {
            return Ok(got);
        }
        // Wake on any task change, and at least every second for delayed (not_before) tasks.
        let _ = timeout((deadline - now).min(Duration::from_secs(1)), notified).await;
    }
}

async fn wait_tasks(state: &Arc<State>, params: Value) -> R<Value> {
    let ids = P(&params).strs("ids");
    if ids.is_empty() || ids.len() > 500 {
        return Err(RpcError::bad("ids must list 1 to 500 tasks"));
    }
    let deadline = Instant::now() + wait_ms(P(&params), 600_000);
    loop {
        let notified = state.tasks_changed.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let ids2 = ids.clone();
        let (done, list) = state.read(move |c| tasks::snapshot(c, &ids2)).await?;
        let now = Instant::now();
        if done || now >= deadline {
            return Ok(json!({ "done": done, "tasks": list }));
        }
        let _ = timeout((deadline - now).min(Duration::from_secs(5)), notified).await;
    }
}

async fn wait_approval(state: &Arc<State>, params: Value) -> R<Value> {
    let id = P(&params).str("id")?.to_string();
    let deadline = Instant::now() + wait_ms(P(&params), 600_000);
    loop {
        let notified = state.approvals_changed.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let id2 = id.clone();
        let a = state.read(move |c| authz::get_approval(c, &id2)).await?;
        let now = Instant::now();
        if a["status"] != "pending" || now >= deadline {
            return Ok(a);
        }
        let _ = timeout((deadline - now).min(Duration::from_secs(5)), notified).await;
    }
}

/// Acquires one of `resource`/`resources`. Waiters queue per resource by priority, then arrival;
/// only the head of a queue may take a free lock, so a stream of newcomers cannot starve it.
async fn acquire(state: &Arc<State>, source: &str, params: Value) -> R<Value> {
    let p = P(&params);
    let resources: Vec<String> = match p.opt_str("resource") {
        Some(r) => vec![r.to_string()],
        None => p.strs("resources"),
    };
    if resources.is_empty() || resources.len() > 64 {
        return Err(RpcError::bad("give resource or 1 to 64 resources"));
    }
    if let Some(bad) = resources.iter().find(|r| !locks::valid_resource(r)) {
        return Err(RpcError::bad(format!("invalid resource name {bad}")));
    }
    let holder = p.str("holder")?.to_string();
    let task_id = p.opt_str("task_id").map(str::to_string);
    let ttl = p.i64_or("ttl_ms", 30_000).clamp(1_000, 600_000);
    let priority = p.i64_or("priority", 0);
    let deadline = Instant::now() + wait_ms(p, 3_600_000);
    let id = state.waiter_seq.fetch_add(1, Ordering::Relaxed);
    {
        let mut w = state.waiters.lock().unwrap();
        for r in &resources {
            w.entry(r.clone()).or_default().push((id, priority));
        }
    }
    let _guard = WaiterGuard { state: state.clone(), id, resources: resources.clone() };
    loop {
        let notified = state.locks_changed.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let heads: Vec<String> = {
            let w = state.waiters.lock().unwrap();
            resources
                .iter()
                .filter(|r| {
                    w.get(*r)
                        .and_then(|q| q.iter().max_by(|a, b| a.1.cmp(&b.1).then(b.0.cmp(&a.0))))
                        .map_or(false, |(head, _)| *head == id)
                })
                .cloned()
                .collect()
        };
        let (all, h, t) = (resources.clone(), holder.clone(), task_id.clone());
        let got = state
            .write(source, move |tx| {
                // Re-entrant: a holder renews what it already has without queueing behind others.
                for r in &all {
                    let mine: Option<String> = crate::db::optional(tx.c.query_row(
                        "SELECT holder FROM locks WHERE resource = ?1 AND expires_at >= ?2",
                        rusqlite::params![r, tx.now],
                        |row| row.get(0),
                    ))?;
                    if mine.as_deref() == Some(h.as_str()) {
                        return locks::try_acquire(tx, r, &h, t.as_deref(), ttl);
                    }
                }
                for r in &heads {
                    if let Some(v) = locks::try_acquire(tx, r, &h, t.as_deref(), ttl)? {
                        return Ok(Some(v));
                    }
                }
                Ok(None)
            })
            .await?;
        if let Some(v) = got {
            return Ok(v);
        }
        let now = Instant::now();
        if now >= deadline {
            return Ok(json!({ "acquired": false }));
        }
        let _ = timeout((deadline - now).min(Duration::from_millis(500)), notified).await;
    }
}
