//! Keeps agent host processes alive. `workers.json` in the daemon directory lists commands to run;
//! each gets the socket path and token file in its environment, its output in `logs/<name>.log`,
//! and is restarted with exponential backoff when it exits (unless its policy says otherwise).

use crate::server::State;
use crate::util::now_ms;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use tokio::process::Command;
use tokio::sync::watch;
use tokio::time::{sleep, timeout, Duration, Instant};

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ProcSpec {
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub cwd: Option<String>,
    /// always | on-failure | never
    #[serde(default = "default_restart")]
    pub restart: String,
    /// Consecutive quick failures (each run under a minute) before giving up.
    #[serde(default = "default_max_restarts")]
    pub max_restarts: u32,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    /// How long a process gets after SIGTERM before SIGKILL. Agent hosts use it to hand running
    /// tasks back with their checkpoints.
    #[serde(default = "default_stop_timeout")]
    pub stop_timeout_ms: u64,
}

fn default_stop_timeout() -> u64 {
    5000
}

fn default_restart() -> String {
    "on-failure".into()
}
fn default_max_restarts() -> u32 {
    10
}
fn default_enabled() -> bool {
    true
}

pub fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 64 && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub fn load(path: &Path) -> Result<Vec<ProcSpec>, String> {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("read {}: {e}", path.display())),
    };
    let specs: Vec<ProcSpec> = serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut seen = std::collections::HashSet::new();
    for s in &specs {
        if !valid_name(&s.name) {
            return Err(format!("worker name {:?} must be 1-64 letters, digits, - or _", s.name));
        }
        if !seen.insert(s.name.clone()) {
            return Err(format!("worker name {} is listed twice", s.name));
        }
        if !matches!(s.restart.as_str(), "always" | "on-failure" | "never") {
            return Err(format!("worker {}: restart must be always, on-failure or never", s.name));
        }
    }
    Ok(specs.into_iter().filter(|s| s.enabled).collect())
}

pub struct Context {
    pub socket: PathBuf,
    pub token_file: PathBuf,
    pub logs: PathBuf,
}

type Running = HashMap<String, (ProcSpec, watch::Sender<bool>, tokio::task::JoinHandle<()>)>;

/// Runs every spec until `stop` flips to true, then terminates the children (SIGTERM, then SIGKILL).
/// On `state.reload` (the `process.reload` call or SIGHUP) workers.json is read again: new
/// entries start, changed ones restart, removed ones stop, and ones that had given up get
/// another chance. Unchanged running processes are left alone.
pub async fn run(state: Arc<State>, path: PathBuf, specs: Vec<ProcSpec>, ctx: Arc<Context>, mut stop: watch::Receiver<bool>) {
    let mut running: Running = HashMap::new();
    sync(&state, &ctx, &mut running, specs).await;
    loop {
        tokio::select! {
            _ = stop.changed() => break,
            _ = state.reload.notified() => match load(&path) {
                Ok(specs) => {
                    sync(&state, &ctx, &mut running, specs).await;
                    let names: Vec<String> = running.keys().cloned().collect();
                    emit(&state, "daemon.process.reloaded", json!({ "workers": names })).await;
                }
                Err(e) => emit(&state, "daemon.process.reload_failed", json!({ "error": e })).await,
            },
        }
    }
    for (_, (_, tx, handle)) in running.drain() {
        let _ = tx.send(true);
        let _ = handle.await;
    }
}

async fn sync(state: &Arc<State>, ctx: &Arc<Context>, running: &mut Running, specs: Vec<ProcSpec>) {
    let wanted: HashMap<String, ProcSpec> = specs.into_iter().map(|s| (s.name.clone(), s)).collect();
    let names: Vec<String> = running.keys().cloned().collect();
    for name in names {
        let (spec, _, handle) = &running[&name];
        let keep = wanted.get(&name) == Some(spec) && !handle.is_finished();
        if keep {
            continue;
        }
        let (_, tx, handle) = running.remove(&name).expect("present");
        let _ = tx.send(true);
        let _ = handle.await;
        if !wanted.contains_key(&name) {
            state.processes.lock().unwrap().remove(&name);
        }
    }
    for (name, spec) in wanted {
        if running.contains_key(&name) {
            continue;
        }
        let (tx, rx) = watch::channel(false);
        let handle = tokio::spawn(keep_alive(state.clone(), spec.clone(), ctx.clone(), rx));
        running.insert(name, (spec, tx, handle));
    }
}

fn set_status(state: &State, name: &str, v: Value) {
    state.processes.lock().unwrap().insert(name.to_string(), v);
}

async fn emit(state: &State, kind: &'static str, data: Value) {
    let _ = state.write("daemon", move |tx| tx.emit(kind, None, data)).await;
}

fn open_log(dir: &Path, name: &str) -> std::io::Result<std::fs::File> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join(format!("{name}.log"));
    if std::fs::metadata(&path).map(|m| m.len() > 10 * 1024 * 1024).unwrap_or(false) {
        let _ = std::fs::rename(&path, dir.join(format!("{name}.log.1")));
    }
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new().create(true).append(true).mode(0o600).open(path)
}

async fn keep_alive(state: Arc<State>, spec: ProcSpec, ctx: Arc<Context>, mut stop: watch::Receiver<bool>) {
    let mut quick_failures: u32 = 0;
    let mut restarts: u64 = 0;
    loop {
        if *stop.borrow() {
            return;
        }
        let log = match open_log(&ctx.logs, &spec.name) {
            Ok(f) => f,
            Err(e) => {
                set_status(&state, &spec.name, json!({ "name": spec.name, "status": "failed", "error": format!("log: {e}") }));
                return;
            }
        };
        let mut cmd = Command::new(&spec.command);
        cmd.args(&spec.args)
            .envs(&spec.env)
            .env("OPERATOR_DAEMON_SOCKET", &ctx.socket)
            .env("OPERATOR_DAEMON_TOKEN_FILE", &ctx.token_file)
            .env("OPERATOR_SUPERVISED", &spec.name)
            // A daemon killed outright cannot stop its children: with this they can tell it is gone.
            .env("OPERATOR_DAEMON_PID", std::process::id().to_string())
            .stdin(Stdio::null())
            .stdout(log.try_clone().map(Stdio::from).unwrap_or_else(|_| Stdio::null()))
            .stderr(Stdio::from(log))
            .kill_on_drop(true);
        if let Some(cwd) = &spec.cwd {
            cmd.current_dir(cwd);
        }
        let started = Instant::now();
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let error = format!("spawn {}: {e}", spec.command);
                set_status(&state, &spec.name, json!({ "name": spec.name, "status": "failed", "error": error, "restarts": restarts }));
                emit(&state, "daemon.process.failed", json!({ "name": spec.name, "error": error })).await;
                quick_failures += 1;
                if quick_failures > spec.max_restarts || !backoff(&mut stop, quick_failures).await {
                    return;
                }
                restarts += 1;
                continue;
            }
        };
        let pid = child.id();
        set_status(&state, &spec.name, json!({ "name": spec.name, "status": "running", "pid": pid, "started_at": now_ms(), "restarts": restarts }));
        emit(&state, "daemon.process.started", json!({ "name": spec.name, "pid": pid, "restarts": restarts })).await;

        let status = tokio::select! {
            s = child.wait() => s.ok(),
            _ = stop.changed() => {
                if let Some(pid) = pid {
                    unsafe { libc::kill(pid as i32, libc::SIGTERM); }
                }
                if timeout(Duration::from_millis(spec.stop_timeout_ms.clamp(1000, 60_000)), child.wait()).await.is_err() {
                    let _ = child.kill().await;
                }
                set_status(&state, &spec.name, json!({ "name": spec.name, "status": "stopped", "restarts": restarts }));
                return;
            }
        };
        use std::os::unix::process::ExitStatusExt;
        let (code, signal) = status.map(|s| (s.code(), s.signal())).unwrap_or((None, None));
        let success = code == Some(0);
        let ran = started.elapsed();
        emit(&state, "daemon.process.exited", json!({ "name": spec.name, "pid": pid, "code": code, "signal": signal, "ran_ms": ran.as_millis() as i64 })).await;
        let restart = match spec.restart.as_str() {
            "always" => true,
            "on-failure" => !success,
            _ => false,
        };
        if !restart {
            set_status(&state, &spec.name, json!({ "name": spec.name, "status": "exited", "code": code, "signal": signal, "restarts": restarts }));
            return;
        }
        quick_failures = if ran > Duration::from_secs(60) { 1 } else { quick_failures + 1 };
        if quick_failures > spec.max_restarts {
            set_status(&state, &spec.name, json!({ "name": spec.name, "status": "failed", "code": code, "signal": signal, "restarts": restarts, "error": "restarted too often" }));
            emit(&state, "daemon.process.gave_up", json!({ "name": spec.name, "restarts": restarts })).await;
            return;
        }
        set_status(&state, &spec.name, json!({ "name": spec.name, "status": "restarting", "code": code, "signal": signal, "restarts": restarts }));
        if !backoff(&mut stop, quick_failures).await {
            return;
        }
        restarts += 1;
    }
}

/// Sleeps 0.5s, 1s, 2s … up to 30s. Returns false when asked to stop meanwhile.
async fn backoff(stop: &mut watch::Receiver<bool>, n: u32) -> bool {
    let ms = (500u64 << n.saturating_sub(1).min(6)).min(30_000);
    tokio::select! {
        _ = sleep(Duration::from_millis(ms)) => true,
        _ = stop.changed() => false,
    }
}
