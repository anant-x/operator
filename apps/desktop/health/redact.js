// Redaction for diagnostic reports. A report is meant to be shared (with a developer, in an
// issue), so it carries no secrets and as little personal information as still lets someone
// diagnose the problem. Values under secret-sounding keys are dropped whole; strings lose API
// keys, tokens, email addresses, phone numbers, URL query values and the home folder's path.
// Every replacement is counted, so the report says what was removed.

const SECRET_KEY = /(^|[_-])(api[_-]?key|apikey|key|token|secret|password|passwd|passphrase|authorization|auth|cookie|cookies|session|credential|credentials|private[_-]?key|signature|sig|pairing[_-]?secret)$/i;
// Fields whose names look secret but hold names or states (a kv key's name, where a key is kept).
const SAFE_KEY = /^(key_source|key|keys_configured|signature_ok|signature_status)$/i;

// Order matters: specific key shapes before the generic long-token rule.
const PATTERNS = [
  ['api_key', /\bsk-ant-[A-Za-z0-9_-]{16,}/g],
  ['api_key', /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g],
  ['api_key', /\bAIza[0-9A-Za-z_-]{30,}/g],
  ['api_key', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g],
  ['api_key', /\bxox[abprs]-[A-Za-z0-9-]{10,}/g],
  ['token', /\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{12,}/gi],
  ['token', /\b(x-goog-api-key|x-api-key|authorization)(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi],
  ['email', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g],
  ['phone', /\+\d[\d\s().-]{7,}\d/g],
  ['token', /\b(?=[A-Za-z0-9+/_=-]{40,}\b)(?=[^\s]*\d)(?=[^\s]*[A-Za-z])[A-Za-z0-9+/_=-]{40,}/g],
];
const QUERY_SECRET = /([?&](?:[^=&#\s]*?(?:token|key|secret|sig|signature|auth|code|session|password|state)[^=&#\s]*)=)[^&#\s"']+/gi;

export class Redactor {
  constructor({ home = null, user = null } = {}) {
    this.home = home && home.length > 1 ? home.replace(/\/+$/, '') : null;
    this.user = user || (this.home ? this.home.split('/').pop() : null);
    this.counts = {};
  }

  #count(kind, n = 1) { this.counts[kind] = (this.counts[kind] || 0) + n; }

  string(s) {
    let out = String(s);
    if (this.home && out.includes(this.home)) { this.#count('home_path', out.split(this.home).length - 1); out = out.split(this.home).join('~'); }
    out = out.replace(/(\/(?:Users|home)\/)([^/\s"']+)/g, (m, p, name) => { if (name === '<user>' || name === 'Shared') return m; this.#count('user_name'); return `${p}<user>`; });
    out = out.replace(QUERY_SECRET, (m, k) => { this.#count('url_secret'); return `${k}<redacted>`; });
    for (const [kind, re] of PATTERNS) {
      out = out.replace(re, (m, a, b) => {
        this.#count(kind);
        if (kind === 'token' && /^(Bearer|Basic|token)$/i.test(a || '')) return `${a} <redacted>`;
        if (kind === 'token' && b !== undefined && /[:=]/.test(b)) return `${a}${b}<redacted>`;
        return `<${kind}>`;
      });
    }
    if (this.user && this.user.length >= 3 && !/^(root|user|admin|runner)$/i.test(this.user)) {
      const re = new RegExp(`\\b${this.user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g');
      out = out.replace(re, () => { this.#count('user_name'); return '<user>'; });
    }
    return out;
  }

  /** A deep copy of `value` with secrets and personal data removed. */
  value(value, key = '', depth = 0) {
    if (depth > 12) return '<truncated>';
    if (value == null || typeof value === 'boolean' || typeof value === 'number') return value;
    if (typeof value === 'string') {
      if (key && SECRET_KEY.test(key) && !SAFE_KEY.test(key) && value) { this.#count('secret_field'); return '<redacted>'; }
      return this.string(value);
    }
    if (Array.isArray(value)) return value.slice(0, 500).map((v) => this.value(v, '', depth + 1));
    if (typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        if (SECRET_KEY.test(k) && !SAFE_KEY.test(k) && v && typeof v === 'object') { this.#count('secret_field'); out[k] = '<redacted>'; continue; }
        out[this.string(k)] = this.value(v, k, depth + 1);
      }
      return out;
    }
    return String(value);
  }
}

export function redact(value, opts) { const r = new Redactor(opts); return { value: r.value(value), counts: r.counts }; }
