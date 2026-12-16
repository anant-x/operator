//! Who owns the daemon directory, and in what state. The instance lock records the holder's
//! identity (pid, process start time, executable, version), so another start can tell a healthy
//! daemon from a hung one, a stale lock or socket from a live one, and a reused pid or an
//! unrelated process from the real holder. `operatord inspect` reports this without needing the
//! daemon to answer; `operatord run --takeover` uses it to recover a hung holder safely.
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// What the lock file says about its holder. Records written before v18 hold only a pid.
#[derive(Debug, Clone, PartialEq)]
pub struct LockRecord {
    pub pid: i32,
    /// Process start time in ms since the epoch, as the OS reports it (absent in old records).
    pub start_ms: Option<i64>,
    pub exe: Option<String>,
    pub version: Option<String>,
    pub build: Option<String>,
    pub socket: Option<String>,
    pub safe_mode: bool,
}

impl LockRecord {
    pub fn parse(text: &str) -> Option<LockRecord> {
        let t = text.trim();
        if t.is_empty() {
            return None;
        }
        if let Ok(v @ Value::Object(_)) = serde_json::from_str::<Value>(t) {
            let pid = v.get("pid").and_then(Value::as_i64).filter(|p| *p > 0 && *p <= i32::MAX as i64)? as i32;
            let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
            return Some(LockRecord {
                pid,
                start_ms: v.get("start_ms").and_then(Value::as_i64),
                exe: s("exe"),
                version: s("version"),
                build: s("build"),
                socket: s("socket"),
                safe_mode: v.get("safe_mode").and_then(Value::as_bool).unwrap_or(false),
            });
        }
        let pid: i32 = t.lines().next()?.trim().parse().ok().filter(|p: &i32| *p > 0)?;
        Some(LockRecord { pid, start_ms: None, exe: None, version: None, build: None, socket: None, safe_mode: false })
    }

    pub fn to_json(&self) -> Value {
        json!({ "pid": self.pid, "start_ms": self.start_ms, "exe": self.exe, "version": self.version, "build": self.build,
                "socket": self.socket, "safe_mode": self.safe_mode })
    }

    /// This process, as it records itself in the lock.
    pub fn current(socket: &Path, safe_mode: bool) -> LockRecord {
        let pid = std::process::id() as i32;
        LockRecord {
            pid,
            start_ms: process_start_ms(pid),
            exe: std::env::current_exe().ok().map(|p| p.display().to_string()),
            version: Some(crate::util::VERSION.to_string()),
            build: Some(crate::util::BUILD.to_string()),
            socket: Some(socket.display().to_string()),
            safe_mode,
        }
    }
}

pub fn process_alive(pid: i32) -> bool {
    if pid <= 0 {
        return false;
    }
    let r = unsafe { libc::kill(pid, 0) };
    r == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// When a process started, in ms since the epoch. None when it cannot be read (gone, another user).
#[cfg(target_os = "linux")]
pub fn process_start_ms(pid: i32) -> Option<i64> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // The command name is in parentheses and may contain spaces: fields resume after the last ')'.
    let rest = &stat[stat.rfind(')')? + 2..];
    let ticks: i64 = rest.split_whitespace().nth(19)?.parse().ok()?;
    let btime: i64 = std::fs::read_to_string("/proc/stat").ok()?.lines().find_map(|l| l.strip_prefix("btime ")?.trim().parse().ok())?;
    let hz = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
    if hz <= 0 {
        return None;
    }
    Some(btime * 1000 + ticks * 1000 / hz as i64)
}

#[cfg(target_os = "macos")]
pub fn process_start_ms(pid: i32) -> Option<i64> {
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let n = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, &mut info as *mut _ as *mut libc::c_void, size) };
    if n != size {
        return None;
    }
    Some(info.pbi_start_tvsec as i64 * 1000 + info.pbi_start_tvusec as i64 / 1000)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn process_start_ms(_pid: i32) -> Option<i64> {
    None
}

/// The executable a process runs. On Linux a replaced or deleted file reads "… (deleted)".
#[cfg(target_os = "linux")]
pub fn process_exe(pid: i32) -> Option<PathBuf> {
    std::fs::read_link(format!("/proc/{pid}/exe")).ok()
}

#[cfg(target_os = "macos")]
pub fn process_exe(pid: i32) -> Option<PathBuf> {
    let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    let n = unsafe { libc::proc_pidpath(pid, buf.as_mut_ptr() as *mut libc::c_void, buf.len() as u32) };
    if n <= 0 {
        return None;
    }
    buf.truncate(n as usize);
    Some(PathBuf::from(String::from_utf8_lossy(&buf).into_owned()))
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn process_exe(_pid: i32) -> Option<PathBuf> {
    None
}

fn exe_name(p: &Path) -> String {
    let s = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    s.trim_end_matches(" (deleted)").to_string()
}

/// Is `rec.pid` still the process that wrote the lock? Its executable must be operatord and, when
/// the record has one, its start time must match (a reused pid starts later). An old record without
/// a start time is accepted only if the process started before the lock file was last written.
pub fn verify_holder(rec: &LockRecord, lock_written_ms: Option<i64>) -> Result<(), String> {
    if !process_alive(rec.pid) {
        return Err(format!("process {} is not running", rec.pid));
    }
    let exe = process_exe(rec.pid).ok_or_else(|| format!("cannot read the executable of process {}", rec.pid))?;
    if exe_name(&exe) != "operatord" {
        return Err(format!("process {} runs {}, not operatord", rec.pid, exe.display()));
    }
    let started = process_start_ms(rec.pid).ok_or_else(|| format!("cannot read when process {} started", rec.pid))?;
    match (rec.start_ms, lock_written_ms) {
        (Some(want), _) if (started - want).abs() > 2000 => {
            Err(format!("process {} started at {started}, not at {want} as the lock records: the pid was reused", rec.pid))
        }
        (Some(_), _) => Ok(()),
        (None, Some(written)) if started > written + 5000 => Err(format!("process {} started after the lock was written: the pid was reused", rec.pid)),
        (None, _) => Ok(()),
    }
}

pub enum LockProbe {
    Free,
    Held,
}

/// Is the instance lock held? Taking it for a moment is the only reliable test.
pub fn probe_lock(path: &Path) -> std::io::Result<LockProbe> {
    let f = match std::fs::OpenOptions::new().read(true).write(true).mode(0o600).open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(LockProbe::Free),
        Err(e) => return Err(e),
    };
    if unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
        unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_UN) };
        Ok(LockProbe::Free)
    } else {
        Ok(LockProbe::Held)
    }
}

/// What the socket did when asked to authenticate and report health.
#[derive(Debug)]
pub enum SocketProbe {
    Missing,
    Refused(String),
    /// Connected, but no answer in time: the process is alive and not serving.
    NoAnswer(&'static str),
    /// Answered but refused the token (it is responsive; the token file belongs to another start).
    Denied(String),
    Ok { version: String, build: String, pid: i64, stopping: bool, safe_mode: bool, latency_ms: i64 },
    Error(String),
}

impl SocketProbe {
    pub fn to_json(&self) -> Value {
        match self {
            SocketProbe::Missing => json!({ "state": "missing" }),
            SocketProbe::Refused(e) => json!({ "state": "refused", "error": e }),
            SocketProbe::NoAnswer(stage) => json!({ "state": "no_answer", "stage": stage }),
            SocketProbe::Denied(e) => json!({ "state": "denied", "error": e }),
            SocketProbe::Ok { version, build, pid, stopping, safe_mode, latency_ms } => {
                json!({ "state": "ok", "version": version, "build": build, "pid": pid, "stopping": stopping, "safe_mode": safe_mode, "latency_ms": latency_ms })
            }
            SocketProbe::Error(e) => json!({ "state": "error", "error": e }),
        }
    }
}

/// Authenticates as the owner and asks for health, within `timeout` overall.
pub fn probe_socket(socket: &Path, owner_token: &Path, timeout: Duration) -> SocketProbe {
    use std::os::unix::net::UnixStream;
    match std::fs::symlink_metadata(socket) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return SocketProbe::Missing,
        Err(e) => return SocketProbe::Error(e.to_string()),
        Ok(_) => {}
    }
    let started = Instant::now();
    let stream = match UnixStream::connect(socket) {
        Ok(s) => s,
        Err(e) => return SocketProbe::Refused(e.to_string()),
    };
    let token = std::fs::read_to_string(owner_token).map(|t| t.trim().to_string()).unwrap_or_default();
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let mut w = match stream.try_clone() {
        Ok(w) => w,
        Err(e) => return SocketProbe::Error(e.to_string()),
    };
    let hello = json!({ "id": 1, "method": "hello", "params": { "token": token, "protocol": crate::util::PROTOCOL,
        "client": { "name": "operatord-inspect", "version": crate::util::VERSION, "build": crate::util::BUILD } } });
    if writeln!(w, "{hello}\n{}", json!({ "id": 2, "method": "health", "params": {} })).is_err() {
        return SocketProbe::NoAnswer("write");
    }
    let mut reader = BufReader::new(stream);
    for stage in ["hello", "health"] {
        let mut line = String::new();
        let left = timeout.saturating_sub(started.elapsed());
        if left.is_zero() {
            return SocketProbe::NoAnswer(stage);
        }
        let _ = reader.get_ref().set_read_timeout(Some(left));
        match reader.read_line(&mut line) {
            Ok(0) => return SocketProbe::Refused(format!("closed the connection during {stage}")),
            Ok(_) => {}
            Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => return SocketProbe::NoAnswer(stage),
            Err(e) => return SocketProbe::Error(e.to_string()),
        }
        let v: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
        if let Some(err) = v.get("error") {
            let msg = err.get("message").and_then(Value::as_str).unwrap_or("refused").to_string();
            return SocketProbe::Denied(msg);
        }
        if stage == "health" {
            let r = &v["result"];
            return SocketProbe::Ok {
                version: r["version"].as_str().unwrap_or("").to_string(),
                build: r["build"].as_str().map(str::to_string).unwrap_or_else(|| "0".into()),
                pid: r["pid"].as_i64().unwrap_or(0),
                stopping: r["stopping"].as_bool().unwrap_or(false),
                safe_mode: r["safe_mode"]["on"].as_bool().unwrap_or(false),
                latency_ms: started.elapsed().as_millis() as i64,
            };
        }
    }
    SocketProbe::Error("unexpected end".into())
}

/// The overall state of a daemon directory. `code` is the exit status of `operatord inspect`.
pub struct Inspection {
    pub verdict: &'static str,
    pub code: i32,
    pub record: Option<LockRecord>,
    pub holder_verified: Result<(), String>,
    pub json: Value,
}

pub fn inspect(lock: &Path, socket: &Path, owner_token: &Path, timeout: Duration) -> Inspection {
    let text = std::fs::read_to_string(lock).unwrap_or_default();
    let record = LockRecord::parse(&text);
    let written = std::fs::metadata(lock).ok().and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64);
    let held = match probe_lock(lock) {
        Ok(LockProbe::Held) => true,
        Ok(LockProbe::Free) => false,
        Err(e) => {
            return Inspection {
                verdict: "error",
                code: 6,
                record,
                holder_verified: Err(e.to_string()),
                json: json!({ "verdict": "error", "summary": format!("Cannot read the instance lock {}: {e}", lock.display()) }),
            }
        }
    };
    let probe = probe_socket(socket, owner_token, timeout);
    let verified = match &record {
        Some(r) if held => verify_holder(r, written),
        Some(_) => Err("the lock is not held".into()),
        None => Err("the lock has no holder record".into()),
    };
    let pid = record.as_ref().map(|r| r.pid);
    let mut evidence: Vec<String> = Vec::new();
    evidence.push(if held { format!("instance lock held{}", pid.map(|p| format!(" (recorded pid {p})")).unwrap_or_default()) } else { "instance lock free".into() });
    evidence.push(format!("socket: {}", probe.to_json()));
    if held {
        evidence.push(match &verified {
            Ok(()) => "lock holder verified as the operatord process that wrote the lock".into(),
            Err(e) => format!("lock holder not verified: {e}"),
        });
    }
    let (verdict, code, summary): (&'static str, i32, String) = match (held, &probe) {
        (true, SocketProbe::Ok { stopping: true, .. }) => ("stopping", 0, "operatord is shutting down.".into()),
        (true, SocketProbe::Ok { version, build, .. }) => ("healthy", 0, format!("operatord {version} (build {build}) is running and answering.")),
        (true, SocketProbe::Denied(_)) => ("healthy", 0, "operatord is running and answering (the token file belongs to another start).".into()),
        (true, SocketProbe::NoAnswer(stage)) => match &verified {
            Ok(()) => ("hung", 4, format!("operatord (pid {}) holds the instance lock but did not answer the {stage} request in time.", pid.unwrap_or(0))),
            Err(_) => ("foreign_holder", 5, "The instance lock is held, the socket does not answer, and the holder could not be verified as operatord.".into()),
        },
        (true, _) => match &verified {
            Ok(()) => {
                let starting = record.as_ref().and_then(|r| r.start_ms).map(|s| crate::util::now_ms() - s < 15_000).unwrap_or(false);
                if starting {
                    ("starting", 0, "operatord started moments ago and is not serving yet.".into())
                } else {
                    ("unreachable", 4, format!("operatord (pid {}) holds the instance lock but its socket is gone or refuses connections.", pid.unwrap_or(0)))
                }
            }
            Err(_) => ("foreign_holder", 5, "The instance lock is held by a process that could not be verified as operatord.".into()),
        },
        (false, SocketProbe::Missing) => ("not_running", 1, "operatord is not running.".into()),
        (false, SocketProbe::Ok { .. }) | (false, SocketProbe::Denied(_)) => {
            ("foreign_listener", 5, "Something answers on the socket without holding the instance lock (another daemon directory or an old copy).".into())
        }
        (false, _) => ("stale_socket", 1, "operatord is not running; a socket file from an earlier run was left behind.".into()),
    };
    let json = json!({
        "verdict": verdict, "summary": summary,
        "lock": { "path": lock, "held": held, "record": record.as_ref().map(LockRecord::to_json), "written_ms": written },
        "holder": { "pid": pid, "verified": verified.is_ok(), "detail": verified.as_ref().err(),
                    "exe": pid.and_then(process_exe).map(|p| p.display().to_string()), "start_ms": pid.and_then(process_start_ms) },
        "socket": { "path": socket, "probe": probe.to_json() },
        "evidence": evidence,
        "inspector": { "version": crate::util::VERSION, "build": crate::util::BUILD },
    });
    Inspection { verdict, code, record, holder_verified: verified, json }
}

/// Stops a verified, unresponsive holder: SIGTERM, a bounded wait for the lock, then SIGKILL.
/// Refuses anything that is not verified as the recorded operatord process.
pub fn terminate_holder(lock: &Path, rec: &LockRecord, grace: Duration) -> Result<Value, String> {
    let written = std::fs::metadata(lock).ok().and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64);
    verify_holder(rec, written)?;
    let started = Instant::now();
    unsafe { libc::kill(rec.pid, libc::SIGTERM) };
    let freed = |limit: Duration| {
        let deadline = Instant::now() + limit;
        while Instant::now() < deadline {
            if matches!(probe_lock(lock), Ok(LockProbe::Free)) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    };
    if freed(grace) {
        return Ok(json!({ "pid": rec.pid, "signal": "SIGTERM", "ms": started.elapsed().as_millis() as i64 }));
    }
    // Check again before the hard stop: the pid must still be the same process.
    verify_holder(rec, written)?;
    unsafe { libc::kill(rec.pid, libc::SIGKILL) };
    if freed(Duration::from_secs(10)) {
        return Ok(json!({ "pid": rec.pid, "signal": "SIGKILL", "ms": started.elapsed().as_millis() as i64 }));
    }
    Err(format!("operatord (pid {}) did not release the instance lock after SIGKILL", rec.pid))
}

/// Dotted version comparison with an optional build tie-break: "18.0.0"+"120" > "17.1.0"+"95".
pub fn newer(a_version: &str, a_build: Option<&str>, b_version: &str, b_build: Option<&str>) -> std::cmp::Ordering {
    let parts = |v: &str| v.split(['.', '-', '+']).map(|p| p.parse::<u64>().unwrap_or(0)).take(3).collect::<Vec<_>>();
    let (a, b) = (parts(a_version), parts(b_version));
    for i in 0..3 {
        let (x, y) = (a.get(i).copied().unwrap_or(0), b.get(i).copied().unwrap_or(0));
        if x != y {
            return x.cmp(&y);
        }
    }
    let n = |s: Option<&str>| s.and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    n(a_build).cmp(&n(b_build))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cmp::Ordering;

    #[test]
    fn parses_old_and_new_lock_records() {
        assert_eq!(LockRecord::parse("4242\n").unwrap().pid, 4242);
        assert!(LockRecord::parse("").is_none());
        assert!(LockRecord::parse("garbage").is_none());
        let r = LockRecord::parse(r#"{"pid":7,"start_ms":1000,"exe":"/x/operatord","version":"18.0.0","build":"3","safe_mode":true}"#).unwrap();
        assert_eq!((r.pid, r.start_ms, r.safe_mode), (7, Some(1000), true));
        assert!(LockRecord::parse(r#"{"pid":-1}"#).is_none());
    }

    #[test]
    fn compares_versions_and_builds() {
        assert_eq!(newer("18.0.0", None, "17.1.0", None), Ordering::Greater);
        assert_eq!(newer("17.1.0", Some("95"), "17.1.0", Some("100")), Ordering::Less);
        assert_eq!(newer("18.0.0", Some("1"), "18.0.0", Some("1")), Ordering::Equal);
        assert_eq!(newer("18.0.0-beta", None, "18.0.0", None), Ordering::Equal);
    }

    #[test]
    fn this_process_has_a_start_time_and_executable() {
        let pid = std::process::id() as i32;
        let start = process_start_ms(pid).expect("start time");
        assert!((crate::util::now_ms() - start).abs() < 24 * 3600 * 1000);
        assert!(process_exe(pid).is_some());
        // The test binary is not named operatord, so it is never accepted as a lock holder.
        let rec = LockRecord { pid, start_ms: Some(start), exe: None, version: None, build: None, socket: None, safe_mode: false };
        assert!(verify_holder(&rec, None).unwrap_err().contains("not operatord"));
    }
}
