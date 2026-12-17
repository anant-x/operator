//! operatord: Operator's persistent core. Owns the task registry, event bus, scheduler, locks,
//! action journal, authorization policy and knowledge store, and serves them to the browser,
//! desktop and tool agents over an authenticated Unix socket, and optionally (--remote ADDR) to
//! paired agents on other machines over TLS.

mod db;
mod endpoints;
mod error;
mod lifecycle;
mod params;
mod remote;
mod server;
mod store;
mod supervisor;
mod util;

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::time::{interval, Duration, MissedTickBehavior};

struct Paths {
    dir: PathBuf,
    db: PathBuf,
    socket: PathBuf,
    token: PathBuf,
    owner_token: PathBuf,
    lock: PathBuf,
    workers: PathBuf,
    logs: PathBuf,
}

fn home_dir() -> PathBuf {
    if let Ok(h) = std::env::var("OPERATOR_HOME") {
        if !h.is_empty() {
            return PathBuf::from(h);
        }
    }
    PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into())).join(".operator")
}

fn paths(dir_flag: Option<String>) -> Paths {
    let dir = dir_flag
        .or_else(|| std::env::var("OPERATOR_DAEMON_DIR").ok().filter(|s| !s.is_empty()))
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join("daemon"));
    let socket = std::env::var("OPERATOR_DAEMON_SOCKET").ok().filter(|s| !s.is_empty()).map(PathBuf::from).unwrap_or_else(|| dir.join("operatord.sock"));
    Paths {
        db: dir.join("operator.db"),
        token: dir.join("token"),
        owner_token: dir.join("owner-token"),
        lock: dir.join("operatord.lock"),
        workers: dir.join("workers.json"),
        logs: dir.join("logs"),
        socket,
        dir,
    }
}

fn usage() -> ! {
    eprintln!(
        "operatord {}\n\nUsage:\n  operatord run [--dir DIR] [--remote ADDR]  run the daemon in the foreground; --remote also accepts\n                                             paired agents on other machines over TLS (e.g. 0.0.0.0:7443)\n  operatord run … --takeover                 if a verified operatord holds the lock but does not answer,\n                                             stop it (SIGTERM, then SIGKILL) and start in its place\n  operatord run … --safe-mode                start without workers (also automatic after repeated crashes)\n  operatord status [--dir DIR]               print health as JSON (exit 1 when not running)\n  operatord inspect [--dir DIR]              who holds the daemon directory and in what state, without\n                                             needing the daemon to answer (exit 0 healthy, 1 startable,\n                                             4 hung or unreachable, 5 held by something else)\n  operatord stop [--dir DIR]                 ask a running daemon to shut down\n  operatord terminate [--grace MS] [--dir DIR]  stop the verified lock holder when it does not stop on\n                                             request: SIGTERM, wait, then SIGKILL (exit 5 if unverified)\n  operatord halt [REASON] [--dir DIR]        stop all agent activity at once (survives restarts)\n  operatord resume [--dir DIR]               lift the stop\n  operatord paths [--dir DIR]                print socket, token and database paths\n  operatord remote pair NAME [--host HOST] [--kinds a,b]  pair a device; prints its one-time pairing JSON\n  operatord remote list                      list paired devices\n  operatord remote revoke DEVICE_ID          revoke a device (closes its sessions, requeues its tasks)\n  operatord schema [--db FILE]               the schema this build supports, and a database's (exit 3 when newer)\n  operatord migrate --db FILE                bring a database (e.g. a copy) to this build's schema\n  operatord backup [--db FILE] --to FILE     consistent copy of the database, safe while running\n  operatord version",
        util::VERSION
    );
    std::process::exit(2)
}

fn main() {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let mut dir = None;
    if let Some(i) = args.iter().position(|a| a == "--dir") {
        if i + 1 >= args.len() {
            usage();
        }
        dir = Some(args.remove(i + 1));
        args.remove(i);
    }
    let remote = take_flag(&mut args, "--remote").or_else(|| std::env::var("OPERATOR_REMOTE_LISTEN").ok().filter(|s| !s.is_empty()));
    let host = take_flag(&mut args, "--host");
    let kinds = take_flag(&mut args, "--kinds");
    let db_flag = take_flag(&mut args, "--db").map(PathBuf::from);
    let to_flag = take_flag(&mut args, "--to").map(PathBuf::from);
    let takeover = take_switch(&mut args, "--takeover");
    let safe_mode = take_switch(&mut args, "--safe-mode");
    let grace = take_flag(&mut args, "--grace").and_then(|g| g.parse::<u64>().ok());
    let p = paths(dir);
    match args.first().map(String::as_str) {
        Some("run") => std::process::exit(run(p, remote, takeover, safe_mode)),
        Some("inspect") => {
            let i = lifecycle::inspect(&p.lock, &p.socket, &p.owner_token, inspect_timeout());
            println!("{}", serde_json::to_string_pretty(&i.json).unwrap_or_default());
            std::process::exit(i.code)
        }
        Some("terminate") => std::process::exit(terminate_cmd(&p, grace)),
        Some("status") => std::process::exit(client_call(&p, "health", json!({}), true)),
        Some("stop") => std::process::exit(client_call(&p, "daemon.shutdown", json!({}), false)),
        // The global stop, usable when every other part of Operator is unresponsive.
        Some("halt") => std::process::exit(client_call(&p, "control.halt", json!({ "reason": args.get(1).map(String::as_str).unwrap_or("Stopped by the owner.") }), true)),
        Some("resume") => std::process::exit(client_call(&p, "control.resume", json!({}), true)),
        Some("remote") => {
            let (method, params) = match (args.get(1).map(String::as_str), args.get(2)) {
                (Some("pair"), Some(name)) => {
                    let kinds: Vec<&str> = kinds.as_deref().map(|k| k.split(',').map(str::trim).filter(|k| !k.is_empty()).collect()).unwrap_or_default();
                    ("remote.pair", json!({ "name": name, "host": host, "kinds": kinds }))
                }
                (Some("list"), _) => ("remote.list", json!({})),
                (Some("revoke"), Some(id)) => ("remote.revoke", json!({ "id": id })),
                _ => usage(),
            };
            std::process::exit(client_call(&p, method, params, true))
        }
        Some("paths") => {
            println!(
                "{}",
                json!({ "dir": p.dir, "socket": p.socket, "token": p.token, "owner_token": p.owner_token, "db": p.db, "workers": p.workers, "logs": p.logs })
            );
        }
        Some("version") | Some("--version") | Some("-V") => println!("{}", util::VERSION),
        Some("build") => println!("{}", json!({ "version": util::VERSION, "build": util::BUILD, "schema": db::SCHEMA_VERSION, "protocol": util::PROTOCOL })),
        Some("schema") => std::process::exit(schema_cmd(db_flag)),
        Some("migrate") => std::process::exit(migrate_cmd(db_flag)),
        Some("backup") => {
            let from = db_flag.unwrap_or_else(|| p.db.clone());
            let Some(to) = to_flag else { usage() };
            match db::backup(&from, &to) {
                Ok(()) => println!("{}", json!({ "ok": true, "to": to, "schema": db::file_schema(&to).unwrap_or(-1) })),
                Err(e) => {
                    println!("{}", json!({ "ok": false, "error": e }));
                    std::process::exit(1)
                }
            }
        }
        _ => usage(),
    }
}

/// The escalation after a graceful `daemon.shutdown` did not finish in time: stops the process
/// holding this directory's instance lock, but only once it is verified as the operatord that
/// wrote the lock (never a reused pid or another program with the same name).
/// Exit 0 when the lock is free afterwards, 5 when the holder cannot be verified, 1 on failure.
fn terminate_cmd(p: &Paths, grace: Option<u64>) -> i32 {
    let i = lifecycle::inspect(&p.lock, &p.socket, &p.owner_token, inspect_timeout());
    if !i.json["lock"]["held"].as_bool().unwrap_or(false) {
        println!("{}", json!({ "stopped": false, "verdict": i.verdict, "summary": "operatord is not running." }));
        return 0;
    }
    let refused = |why: String| {
        println!("{}", json!({ "stopped": false, "refused": why, "inspect": i.json }));
        5
    };
    let Some(rec) = i.record.clone() else { return refused("the lock has no holder record".into()) };
    if let Err(e) = &i.holder_verified {
        return refused(e.clone());
    }
    let grace = grace.or_else(|| std::env::var("OPERATOR_TAKEOVER_GRACE_MS").ok().and_then(|v| v.parse::<u64>().ok())).unwrap_or(8000);
    match lifecycle::terminate_holder(&p.lock, &rec, std::time::Duration::from_millis(grace.clamp(200, 120_000))) {
        Ok(how) => {
            println!("{}", json!({ "stopped": true, "how": how, "previous": rec.to_json(), "verdict": i.verdict }));
            0
        }
        Err(e) => {
            println!("{}", json!({ "stopped": false, "error": e, "inspect": i.json }));
            1
        }
    }
}

/// Exit 0 when this build can open the database, 3 when it is from a newer build, 1 on error.
fn schema_cmd(db_path: Option<PathBuf>) -> i32 {
    let Some(path) = db_path else {
        println!("{}", json!({ "supported": db::SCHEMA_VERSION }));
        return 0;
    };
    match db::file_schema(&path) {
        Ok(v) => {
            println!("{}", json!({ "user_version": v, "supported": db::SCHEMA_VERSION, "newer": v > db::SCHEMA_VERSION }));
            if v > db::SCHEMA_VERSION { 3 } else { 0 }
        }
        Err(e) => {
            println!("{}", json!({ "ok": false, "error": e }));
            1
        }
    }
}

fn migrate_cmd(db_path: Option<PathBuf>) -> i32 {
    let Some(path) = db_path else { usage() };
    let from = db::file_schema(&path).unwrap_or(0);
    let result = rusqlite::Connection::open(&path).map_err(|e| e.to_string()).and_then(|mut c| db::migrate(&mut c));
    match result {
        Ok(to) => {
            println!("{}", json!({ "ok": true, "from": from, "to": to }));
            0
        }
        Err(e) => {
            println!("{}", json!({ "ok": false, "from": from, "error": e }));
            1
        }
    }
}

fn take_switch(args: &mut Vec<String>, name: &str) -> bool {
    match args.iter().position(|a| a == name) {
        Some(i) => {
            args.remove(i);
            true
        }
        None => false,
    }
}

/// How long a probe waits for hello and health before calling the daemon unresponsive.
fn inspect_timeout() -> std::time::Duration {
    let ms = std::env::var("OPERATOR_INSPECT_TIMEOUT_MS").ok().and_then(|v| v.parse::<u64>().ok()).unwrap_or(3000);
    std::time::Duration::from_millis(ms.clamp(200, 30_000))
}

fn take_flag(args: &mut Vec<String>, name: &str) -> Option<String> {
    let i = args.iter().position(|a| a == name)?;
    if i + 1 >= args.len() {
        usage();
    }
    let v = args.remove(i + 1);
    args.remove(i);
    Some(v)
}

/// The daemon directory must belong to this user and be private: the socket and token live there.
fn prepare_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    let meta = std::fs::metadata(dir).map_err(|e| e.to_string())?;
    if meta.uid() != unsafe { libc::getuid() } {
        return Err(format!("{} belongs to another user", dir.display()));
    }
    if meta.permissions().mode() & 0o077 != 0 {
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Single instance: an exclusive flock held for the life of the process. The file records who
/// holds it (lifecycle::LockRecord), so another start can tell a hung holder from a healthy one.
fn take_lock(path: &Path) -> Result<Option<std::fs::File>, String> {
    use std::os::unix::io::AsRawFd;
    let f = std::fs::OpenOptions::new().create(true).truncate(false).read(true).write(true).mode(0o600).open(path).map_err(|e| e.to_string())?;
    if unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Ok(None);
    }
    Ok(Some(f))
}

fn write_lock_record(f: &mut std::fs::File, rec: &lifecycle::LockRecord) {
    use std::io::Seek;
    let _ = f.set_len(0);
    let _ = f.seek(std::io::SeekFrom::Start(0));
    let _ = writeln!(f, "{}", rec.to_json());
    let _ = f.sync_all();
}

/// The lock is held. Healthy holder: nothing to do (exit 0). Hung or unreachable holder: with
/// --takeover and a verified identity, stop it and take its place; otherwise explain (exit 4/5).
fn held_elsewhere(p: &Paths, takeover: bool) -> Result<Option<(std::fs::File, Value)>, i32> {
    let i = lifecycle::inspect(&p.lock, &p.socket, &p.owner_token, inspect_timeout());
    match i.verdict {
        "healthy" | "stopping" | "starting" => {
            eprintln!("operatord: already running ({}): {}", p.socket.display(), i.json["summary"].as_str().unwrap_or(""));
            println!("{}", json!({ "already_running": true, "inspect": i.json }));
            Err(0)
        }
        "hung" | "unreachable" if takeover => {
            let Some(rec) = i.record.clone() else { return Err(4) };
            if let Err(e) = &i.holder_verified {
                eprintln!("operatord: not taking over: {e}");
                return Err(5);
            }
            let grace = std::env::var("OPERATOR_TAKEOVER_GRACE_MS").ok().and_then(|v| v.parse::<u64>().ok()).unwrap_or(8000);
            eprintln!("operatord: {} Stopping it (pid {}).", i.json["summary"].as_str().unwrap_or(""), rec.pid);
            match lifecycle::terminate_holder(&p.lock, &rec, std::time::Duration::from_millis(grace.clamp(200, 60_000))) {
                Ok(how) => match take_lock(&p.lock) {
                    Ok(Some(f)) => Ok(Some((f, json!({ "previous": rec.to_json(), "verdict": i.verdict, "stopped": how, "evidence": i.json["evidence"] })))),
                    Ok(None) => {
                        eprintln!("operatord: another start took the lock first");
                        Err(0)
                    }
                    Err(e) => {
                        eprintln!("operatord: lock {}: {e}", p.lock.display());
                        Err(1)
                    }
                },
                Err(e) => {
                    eprintln!("operatord: takeover failed: {e}");
                    Err(4)
                }
            }
        }
        _ => {
            eprintln!("operatord: cannot start: {}", i.json["summary"].as_str().unwrap_or(""));
            println!("{}", json!({ "already_running": false, "inspect": i.json }));
            Err(if i.code == 0 { 4 } else { i.code })
        }
    }
}

/// A fresh token each start, written atomically with mode 0600.
fn write_token(path: &Path) -> Result<String, String> {
    let token = util::random_token();
    let tmp = path.with_extension("tmp");
    let _ = std::fs::remove_file(&tmp);
    let mut f = std::fs::OpenOptions::new().create_new(true).write(true).mode(0o600).open(&tmp).map_err(|e| e.to_string())?;
    f.write_all(token.as_bytes()).map_err(|e| e.to_string())?;
    f.sync_all().map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())?;
    Ok(token)
}

fn run(p: Paths, remote: Option<String>, takeover: bool, force_safe_mode: bool) -> i32 {
    unsafe { libc::umask(0o077) }; // database, WAL, logs and tokens are private to this user
    if let Err(e) = prepare_dir(&p.dir) {
        eprintln!("operatord: {e}");
        return 1;
    }
    if p.socket.as_os_str().len() > 100 {
        eprintln!("operatord: socket path {} is too long for a Unix socket; set OPERATOR_DAEMON_SOCKET", p.socket.display());
        return 1;
    }
    let (mut lock, recovered) = match take_lock(&p.lock) {
        Ok(Some(f)) => (f, None),
        Ok(None) => match held_elsewhere(&p, takeover) {
            Ok(Some((f, how))) => (f, Some(how)),
            Ok(None) => return 1,
            Err(code) => return code,
        },
        Err(e) => {
            eprintln!("operatord: lock {}: {e}", p.lock.display());
            return 1;
        }
    };
    write_lock_record(&mut lock, &lifecycle::LockRecord::current(&p.socket, force_safe_mode));
    let specs = match supervisor::load(&p.workers) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("operatord: {e}");
            return 1;
        }
    };
    let (token, owner_token) = match (write_token(&p.token), write_token(&p.owner_token)) {
        (Ok(t), Ok(o)) => (t, o),
        (Err(e), _) | (_, Err(e)) => {
            eprintln!("operatord: token: {e}");
            return 1;
        }
    };
    let database = match db::Db::open(&p.db) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("operatord: database: {e}");
            return 1;
        }
    };
    let _ = std::fs::set_permissions(&p.db, std::fs::Permissions::from_mode(0o600));
    let rt = match tokio::runtime::Builder::new_multi_thread().enable_all().worker_threads(4).build() {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("operatord: runtime: {e}");
            return 1;
        }
    };
    let code = rt.block_on(serve(p, database, token, owner_token, specs, remote, recovered, force_safe_mode, &mut lock));
    drop(lock);
    code
}

#[allow(clippy::too_many_arguments)]
async fn serve(p: Paths, database: db::Db, token: String, owner_token: String, specs: Vec<supervisor::ProcSpec>, remote: Option<String>,
    recovered: Option<Value>, force_safe_mode: bool, lock: &mut std::fs::File) -> i32 {
    let _ = std::fs::remove_file(&p.socket); // stale: we hold the instance lock
    let listener = match tokio::net::UnixListener::bind(&p.socket) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("operatord: bind {}: {e}", p.socket.display());
            return 1;
        }
    };
    let _ = std::fs::set_permissions(&p.socket, std::fs::Permissions::from_mode(0o600));
    let state = server::State::new(database, token, owner_token, p.dir.clone());

    // Record how the previous run ended; leases and journal entries it left behind are recovered
    // by the reaper (expired leases requeue, their in-flight actions become uncertain).
    let rec = recovered.clone();
    let previous = state
        .write("daemon", move |tx| {
            let clean = db::kv_get(tx.c, "daemon:clean_shutdown")?.unwrap_or(Value::Null);
            let last_alive = db::kv_get(tx.c, "daemon:last_alive")?.unwrap_or(Value::Null);
            let started_before = db::kv_get(tx.c, "daemon:started_at")?.is_some();
            // Crash-loop detection: starts that follow an unclean end within ten minutes.
            let mut unclean: Vec<i64> = db::kv_get(tx.c, "daemon:unclean_starts")?
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or_default();
            unclean.retain(|t| tx.now - t < 10 * 60_000);
            if started_before && clean != json!(true) {
                unclean.push(tx.now);
            }
            db::kv_set(tx.c, "daemon:unclean_starts", &json!(unclean), tx.now)?;
            db::kv_set(tx.c, "daemon:clean_shutdown", &json!(false), tx.now)?;
            db::kv_set(tx.c, "daemon:started_at", &json!(tx.now), tx.now)?;
            if let Some(r) = &rec {
                db::kv_set(tx.c, "daemon:last_takeover", &json!({ "at": tx.now, "detail": r }), tx.now)?;
                tx.emit("daemon.recovered", None, json!({ "action": "takeover", "detail": r }))?;
            }
            let previous = json!({ "clean_shutdown": clean, "last_alive": last_alive, "unclean_starts": unclean.len() });
            tx.emit("daemon.started", None, json!({ "version": util::VERSION, "build": util::BUILD, "pid": std::process::id(), "previous": previous }))?;
            Ok(previous)
        })
        .await;
    let previous = match previous {
        Ok(v) => v,
        Err(e) => {
            eprintln!("operatord: startup: {e}");
            return 1;
        }
    };
    let crash_loop = previous["unclean_starts"].as_u64().unwrap_or(0) >= 3 && std::env::var("OPERATOR_NO_SAFE_MODE").is_err();
    if force_safe_mode || crash_loop {
        let reason = if force_safe_mode {
            "Started in safe mode on request.".to_string()
        } else {
            format!("The core ended without shutting down cleanly {} times in ten minutes, so it started without its workers.", previous["unclean_starts"])
        };
        eprintln!("operatord: safe mode: {reason}");
        server::enter_safe_mode(&state, &reason, previous["unclean_starts"].as_u64().unwrap_or(0)).await;
        write_lock_record(lock, &lifecycle::LockRecord::current(&p.socket, true));
    }
    if let Err(e) = server::load_control(&state).await {
        eprintln!("operatord: startup: {e}");
        return 1;
    }

    tokio::spawn(server::serve(listener, state.clone()));
    if let Some(addr) = remote {
        match remote::listen(&addr, &p.dir, state.clone()).await {
            Ok(info) => println!("operatord remote listening on port {} fingerprint {}", info.port, info.fingerprint),
            Err(e) => {
                eprintln!("operatord: remote listener: {e}");
                return 1;
            }
        }
    }

    // Recovery loop: expired leases, locks, approvals, silent workers.
    let s = state.clone();
    tokio::spawn(async move {
        let mut tick = interval(Duration::from_millis(500));
        tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut n: u64 = 0;
        loop {
            tick.tick().await;
            n += 1;
            if let Err(e) = s.write("daemon", |tx| store::tasks::reap(tx)).await {
                eprintln!("operatord: reaper: {e}");
            }
            if n % 10 == 0 {
                let _ = s.write("daemon", |tx| db::kv_set(tx.c, "daemon:last_alive", &json!(tx.now), tx.now)).await;
            }
            if n % 7200 == 1 {
                // hourly: keep 30 days or the newest 200k events, whichever is more
                let _ = s.read(|c| store::events::prune(c, util::now_ms(), 30 * 86_400_000, 200_000)).await;
            }
        }
    });

    let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
    let ctx = Arc::new(supervisor::Context { socket: p.socket.clone(), token_file: p.token.clone(), logs: p.logs.clone() });
    let specs = if server::safe_mode_on(&state) { Vec::new() } else { specs };
    let sup = tokio::spawn(supervisor::run(state.clone(), p.workers.clone(), specs, ctx, stop_rx));

    // SIGHUP re-reads workers.json, like the owner's process.reload call.
    if let Ok(mut hup) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::hangup()) {
        let st = state.clone();
        tokio::spawn(async move {
            while hup.recv().await.is_some() {
                st.reload.notify_one();
            }
        });
    }

    println!("operatord {} ready {}", util::VERSION, p.socket.display());
    let _ = std::io::stdout().flush();

    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
    let mut int = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt()).ok();
    let reason = tokio::select! {
        _ = async { match term.as_mut() { Some(s) => { s.recv().await; } None => std::future::pending::<()>().await } } => "SIGTERM",
        _ = async { match int.as_mut() { Some(s) => { s.recv().await; } None => std::future::pending::<()>().await } } => "SIGINT",
        _ = state.shutdown.notified() => "requested",
    };

    state.stopping.store(true, std::sync::atomic::Ordering::SeqCst);
    let _ = stop_tx.send(true);
    // Each supervised process has its own stop timeout (agent hosts release their tasks first).
    let _ = tokio::time::timeout(Duration::from_secs(70), sup).await;
    let _ = state
        .write("daemon", move |tx| {
            tx.emit("daemon.stopped", None, json!({ "reason": reason }))?;
            db::kv_set(tx.c, "daemon:clean_shutdown", &json!(true), tx.now)?;
            db::kv_set(tx.c, "daemon:last_alive", &json!(tx.now), tx.now)
        })
        .await;
    let _ = state.read(|c| Ok(db::checkpoint(c)?)).await;
    let _ = std::fs::remove_file(&p.socket);
    eprintln!("operatord: stopped ({reason})");
    0
}

/// `status` / `stop`: a minimal synchronous client.
fn client_call(p: &Paths, method: &str, params: Value, print: bool) -> i32 {
    use std::os::unix::net::UnixStream;
    let token = match std::fs::read_to_string(&p.owner_token) {
        Ok(t) => t.trim().to_string(),
        Err(_) => {
            if print {
                println!("{}", json!({ "ok": false, "error": "not running" }));
            }
            return 1;
        }
    };
    let stream = match UnixStream::connect(&p.socket) {
        Ok(s) => s,
        Err(e) => {
            if print {
                println!("{}", json!({ "ok": false, "error": format!("not running: {e}") }));
            }
            return 1;
        }
    };
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
    let mut w = match stream.try_clone() {
        Ok(w) => w,
        Err(_) => return 1,
    };
    let hello = json!({ "id": 1, "method": "hello", "params": { "token": token, "protocol": util::PROTOCOL, "client": { "name": "operatord-cli", "version": util::VERSION, "build": util::BUILD } } });
    let req = json!({ "id": 2, "method": method, "params": params });
    if writeln!(w, "{hello}\n{req}").is_err() {
        return 1;
    }
    let mut reader = BufReader::new(stream);
    for _ in 0..2 {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            return 1;
        }
        let v: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
        if v.get("error").is_some() {
            println!("{}", v["error"]);
            return 1;
        }
        if v["id"] == 2 {
            if print {
                println!("{}", serde_json::to_string_pretty(&v["result"]).unwrap_or_default());
            }
            return 0;
        }
    }
    1
}
