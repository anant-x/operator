use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};

/// The release version and build number, stamped by the release build (OPERATOR_VERSION,
/// OPERATOR_BUILD); a plain `cargo build` reports the crate version and build 0.
pub const VERSION: &str = match option_env!("OPERATOR_VERSION") {
    Some(v) => v,
    None => env!("CARGO_PKG_VERSION"),
};
pub const BUILD: &str = match option_env!("OPERATOR_BUILD") {
    Some(b) => b,
    None => "0",
};
/// Bumped when a request or response shape changes incompatibly. Clients send theirs in `hello`.
pub const PROTOCOL: i64 = 1;

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Time-ordered, collision-resistant id: `<prefix>_<millis base36><48 random bits hex>`.
pub fn new_id(prefix: &str) -> String {
    let r: u64 = rand::random();
    format!("{}_{}{:012x}", prefix, base36(now_ms() as u64), r & 0xffff_ffff_ffff)
}

fn base36(mut n: u64) -> String {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut out = Vec::new();
    loop {
        out.push(DIGITS[(n % 36) as usize]);
        n /= 36;
        if n == 0 {
            break;
        }
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

/// Constant-time comparison for the auth token.
pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

pub fn random_token() -> String {
    let bytes: [u8; 32] = rand::random();
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

/// Local (hour 0-23, weekday 0=Sunday) for standing-policy time windows.
pub fn local_hour_weekday(ms: i64) -> (i64, i64) {
    let secs = (ms / 1000) as libc::time_t;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    let ok = unsafe { !libc::localtime_r(&secs, &mut tm).is_null() };
    if ok {
        (tm.tm_hour as i64, tm.tm_wday as i64)
    } else {
        (((ms / 3_600_000) % 24), ((ms / 86_400_000 + 4) % 7))
    }
}

/// Start of the local day containing `ms`, for per-day counters.
pub fn local_day_start(ms: i64) -> i64 {
    let secs = (ms / 1000) as libc::time_t;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    if unsafe { libc::localtime_r(&secs, &mut tm).is_null() } {
        return ms - ms.rem_euclid(86_400_000);
    }
    let into_day = (tm.tm_hour as i64 * 3600 + tm.tm_min as i64 * 60 + tm.tm_sec as i64) * 1000 + ms.rem_euclid(1000);
    ms - into_day
}

/// Reads a dotted path (`a.b.0.c`) out of a JSON value.
pub fn get_path<'a>(v: &'a Value, path: &str) -> Option<&'a Value> {
    let mut cur = v;
    for part in path.split('.').filter(|p| !p.is_empty()) {
        cur = match cur {
            Value::Object(m) => m.get(part)?,
            Value::Array(a) => a.get(part.parse::<usize>().ok()?)?,
            _ => return None,
        };
    }
    Some(cur)
}

pub fn value_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// Replaces `{{path}}` placeholders with values from `ctx`.
pub fn render_template(template: &str, ctx: &Value) -> String {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        match after.find("}}") {
            Some(end) => {
                let key = after[..end].trim();
                out.push_str(&get_path(ctx, key).map(value_text).unwrap_or_default());
                rest = &after[end + 2..];
            }
            None => {
                out.push_str(&rest[start..]);
                rest = "";
            }
        }
    }
    out.push_str(rest);
    out
}

pub fn truncate(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        s.to_string()
    } else {
        s.chars().take(max_chars).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn ids_are_unique_and_prefixed() {
        let a = new_id("task");
        let b = new_id("task");
        assert!(a.starts_with("task_") && a != b);
    }

    #[test]
    fn templates_and_paths() {
        let ctx = json!({"data": {"title": "Quiz 3", "items": [{"n": 2}]}});
        assert_eq!(render_template("Prepare for {{data.title}} ({{data.items.0.n}}){{missing}}", &ctx), "Prepare for Quiz 3 (2)");
        assert_eq!(render_template("open {{ never", &ctx), "open {{ never");
    }

    #[test]
    fn constant_time_compare() {
        assert!(ct_eq(b"abc", b"abc"));
        assert!(!ct_eq(b"abc", b"abd"));
        assert!(!ct_eq(b"abc", b"ab"));
    }
}
