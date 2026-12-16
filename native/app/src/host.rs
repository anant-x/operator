//! The desktop host: Operator's Node process (apps/desktop/shell.js, run by the bundled Node).
//! It owns the updater, the persistent core and the agents; this module starts it, relays the
//! windows' requests to it over stdin, routes its stdout messages, logs its stderr, and restarts
//! it if it crashes. Exit code 75 means "quit so the installer can put the new version in place".

use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::oneshot;

pub const EXIT_FOR_UPDATE: i32 = 75;

/// A message from the host, already parsed.
pub enum Inbound {
    Event(Value),
    Update(Value),
    Shell(Value),
    Ready(Value),
    Exited { code: Option<i32>, restarting: bool },
}

pub struct Host {
    stdin: Mutex<Option<ChildStdin>>,
    child: Mutex<Option<Child>>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
    next_id: AtomicU64,
    pub quitting: AtomicBool,
    restarts: Mutex<Vec<Instant>>,
    paths: Paths,
}

#[derive(Clone, Debug)]
pub struct Paths {
    pub node: PathBuf,
    pub script: PathBuf,
    pub resources: PathBuf,
    pub bundle: Option<PathBuf>,
    pub helpers: Option<PathBuf>,
    pub log: PathBuf,
}

/// Where the bundled Node and the host script are: inside Operator.app, or (development) the
/// repository this binary was built from.
pub fn locate() -> Paths {
    let exe = std::env::current_exe().unwrap_or_default();
    let contents = exe.parent().and_then(Path::parent).map(Path::to_path_buf);
    let bundled = contents.as_ref().filter(|c| c.join("Resources/apps/desktop/shell.js").is_file() && c.join("Helpers/node").is_file());
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/tmp"));
    let log = if cfg!(target_os = "macos") { home.join("Library/Logs/Operator/host.log") } else { home.join(".operator/logs/app.log") };
    if let Some(c) = bundled {
        return Paths {
            node: c.join("Helpers/node"),
            script: c.join("Resources/apps/desktop/shell.js"),
            resources: c.join("Resources"),
            bundle: c.parent().map(Path::to_path_buf),
            helpers: Some(c.join("Helpers")),
            log,
        };
    }
    let repo = std::env::var_os("OPERATOR_REPO")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../.."));
    Paths {
        node: std::env::var_os("OPERATOR_NODE").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("node")),
        script: repo.join("apps/desktop/shell.js"),
        resources: repo.clone(),
        bundle: None,
        helpers: None,
        log,
    }
}

fn open_log(path: &Path) -> Option<std::fs::File> {
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    // Bounded: start over when the log passes 5 MB, keeping one previous file.
    if std::fs::metadata(path).map(|m| m.len() > 5 * 1024 * 1024).unwrap_or(false) {
        let _ = std::fs::rename(path, path.with_extension("log.1"));
    }
    std::fs::OpenOptions::new().create(true).append(true).open(path).ok()
}

impl Host {
    pub fn new(paths: Paths) -> Arc<Host> {
        Arc::new(Host {
            stdin: Mutex::new(None),
            child: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            quitting: AtomicBool::new(false),
            restarts: Mutex::new(Vec::new()),
            paths,
        })
    }

    pub fn paths(&self) -> &Paths {
        &self.paths
    }

    /// Starts the host process. `on` receives everything it says, on a reader thread.
    pub fn start(self: &Arc<Self>, on: Arc<dyn Fn(Inbound) + Send + Sync>) -> Result<(), String> {
        let p = &self.paths;
        let mut cmd = Command::new(&p.node);
        cmd.arg(&p.script).current_dir(&p.resources).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        cmd.env("OPERATOR_APP_PID", std::process::id().to_string()).env("OPERATOR_MENU", "1").env("OPERATOR_SHELL", "tauri");
        if let Some(b) = &p.bundle {
            // The updater replaces this bundle and waits for this process to quit first.
            cmd.env("OPERATOR_APP_BUNDLE", b);
        }
        if let Some(h) = &p.helpers {
            let helper = h.join("OperatorMac");
            if helper.is_file() {
                cmd.env("OPERATOR_BUNDLED_HELPER", &helper);
            }
            let daemon = h.join("operatord");
            if daemon.is_file() && std::env::var_os("OPERATOR_DAEMON_BIN").is_none() {
                cmd.env("OPERATOR_BUNDLED_DAEMON", &daemon);
            }
        }
        // The same browser choice v16 made, so the dedicated profile keeps opening in it.
        let brave = "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";
        if cfg!(target_os = "macos") && std::env::var_os("OPERATOR_CHROMIUM").is_none() && Path::new(brave).is_file() {
            cmd.env("OPERATOR_CHROMIUM", brave);
        }
        // Apps started from Finder get a minimal PATH; tools Operator drives live in these.
        let path = std::env::var("PATH").unwrap_or_default();
        cmd.env("PATH", format!("{path}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"));
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let msg = format!("Could not start Operator's host ({}): {e}", p.node.display());
                if let Some(mut f) = open_log(&p.log) {
                    let _ = writeln!(f, "{msg}");
                }
                return Err(msg);
            }
        };
        let stdout = child.stdout.take().ok_or("no stdout")?;
        let stderr = child.stderr.take().ok_or("no stderr")?;
        *self.stdin.lock().unwrap() = child.stdin.take();
        *self.child.lock().unwrap() = Some(child);

        let log_path = p.log.clone();
        std::thread::spawn(move || {
            let mut log = open_log(&log_path);
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                if let Some(f) = log.as_mut() {
                    let _ = writeln!(f, "{line}");
                }
            }
        });

        let me = self.clone();
        let on2 = on.clone();
        std::thread::spawn(move || {
            let mut log = open_log(&me.paths.log);
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                let Some(json) = line.strip_prefix("@operator ") else {
                    if let Some(f) = log.as_mut() {
                        let _ = writeln!(f, "{line}");
                    }
                    continue;
                };
                let Ok(msg) = serde_json::from_str::<Value>(json) else { continue };
                match msg.get("type").and_then(Value::as_str).unwrap_or("") {
                    "rpc" => me.resolve(&msg),
                    "event" => on2(Inbound::Event(msg)),
                    "update" | "update.error" | "update.history" => on2(Inbound::Update(msg)),
                    "shell" => on2(Inbound::Shell(msg)),
                    "ready" => on2(Inbound::Ready(msg)),
                    _ => {}
                }
            }
            // stdout closed: the process is ending.
            let status = me.child.lock().unwrap().as_mut().and_then(|c| c.wait().ok());
            let code = status.and_then(|s| s.code());
            // Why it ended, for the log: a host killed at launch (by a signal) prints nothing itself.
            if !me.quitting.load(Ordering::SeqCst) {
                #[cfg(unix)]
                let signal = {
                    use std::os::unix::process::ExitStatusExt;
                    status.and_then(|s| s.signal())
                };
                #[cfg(not(unix))]
                let signal: Option<i32> = None;
                if let Some(f) = log.as_mut() {
                    let _ = match (code, signal) {
                        (_, Some(sig)) => writeln!(f, "Operator's host was stopped by signal {sig}."),
                        (Some(c), _) => writeln!(f, "Operator's host exited with code {c}."),
                        _ => writeln!(f, "Operator's host ended."),
                    };
                }
            }
            *me.stdin.lock().unwrap() = None;
            me.fail_pending("Operator's host stopped.");
            let restarting = code != Some(EXIT_FOR_UPDATE) && !me.quitting.load(Ordering::SeqCst) && me.may_restart();
            on2(Inbound::Exited { code, restarting });
            if restarting {
                let n = me.restarts.lock().unwrap().len() as u32;
                std::thread::sleep(Duration::from_millis(500 * 2u64.pow(n.min(5))));
                if !me.quitting.load(Ordering::SeqCst) {
                    if let Err(e) = me.start(on2.clone()) {
                        on2(Inbound::Shell(json!({ "action": "error", "message": e })));
                    }
                }
            }
        });
        Ok(())
    }

    /// At most five restarts in five minutes; then the window says what happened.
    fn may_restart(&self) -> bool {
        let mut r = self.restarts.lock().unwrap();
        let now = Instant::now();
        r.retain(|t| now.duration_since(*t) < Duration::from_secs(300));
        if r.len() >= 5 {
            return false;
        }
        r.push(now);
        true
    }

    fn resolve(&self, msg: &Value) {
        let Some(id) = msg.get("id").and_then(Value::as_u64) else { return };
        if let Some(tx) = self.pending.lock().unwrap().remove(&id) {
            let r = if msg.get("ok").and_then(Value::as_bool) == Some(true) {
                Ok(msg.get("result").cloned().unwrap_or(Value::Null))
            } else {
                Err(msg.get("error").and_then(Value::as_str).unwrap_or("The request failed.").to_string())
            };
            let _ = tx.send(r);
        }
    }

    fn fail_pending(&self, why: &str) {
        for (_, tx) in self.pending.lock().unwrap().drain() {
            let _ = tx.send(Err(why.to_string()));
        }
    }

    /// Writes one line to the host. Plain commands (quit, halt…) and JSON requests alike.
    pub fn send_line(&self, line: &str) -> Result<(), String> {
        let mut guard = self.stdin.lock().unwrap();
        let stdin = guard.as_mut().ok_or("Operator's host is not running.")?;
        stdin.write_all(line.as_bytes()).and_then(|_| stdin.write_all(b"\n")).and_then(|_| stdin.flush()).map_err(|e| e.to_string())
    }

    /// One request to the host; resolves with its reply.
    pub async fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        let line = json!({ "id": id, "method": method, "params": params }).to_string();
        if let Err(e) = self.send_line(&line) {
            self.pending.lock().unwrap().remove(&id);
            return Err(e);
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => Err("Operator's host stopped.".into()),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err("Operator's host did not answer in time.".into())
            }
        }
    }

    /// Asks the host to quit, then waits for it (and stops it if it does not).
    pub fn shutdown(&self, wait: Duration) {
        self.quitting.store(true, Ordering::SeqCst);
        let _ = self.send_line("quit");
        let end = Instant::now() + wait;
        loop {
            let done = match self.child.lock().unwrap().as_mut() {
                Some(c) => c.try_wait().map(|s| s.is_some()).unwrap_or(true),
                None => true,
            };
            if done {
                return;
            }
            if Instant::now() > end {
                if let Some(c) = self.child.lock().unwrap().as_mut() {
                    let _ = c.kill();
                }
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    pub fn running(&self) -> bool {
        self.stdin.lock().unwrap().is_some()
    }

    /// The bundled operatord, for the global stop when the host itself is unresponsive.
    pub fn daemon_binary(&self) -> Option<PathBuf> {
        if let Some(b) = std::env::var_os("OPERATOR_DAEMON_BIN") {
            return Some(PathBuf::from(b));
        }
        if let Some(h) = &self.paths.helpers {
            let d = h.join("operatord");
            if d.is_file() {
                return Some(d);
            }
        }
        let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../operatord/target/release/operatord");
        dev.is_file().then_some(dev)
    }
}
