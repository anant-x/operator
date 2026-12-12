// Execution-layer policy for Autopilot.
//
// The system prompt asks the model to call request_approval before sensitive
// actions, but a prompt is not a security boundary: text on a web page can talk
// a model out of asking. Every action therefore passes through evaluate() at the
// moment it is executed, whatever the model said or skipped. The owner's
// standing authorizations (~/.operator/autopilot-policy.json) decide what runs
// without prompts; a few floors cannot be switched off by that file.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseCombo } from './screen.js';

/** Categories that always go to the owner, whatever the policy file says. */
export const FLOOR_CATEGORIES = Object.freeze(['purchase', 'credentials']);

export const DEFAULT_POLICY = Object.freeze({
  // In full autonomy, request_approval for these categories is granted without asking.
  autoApprove: ['send', 'submit', 'delete', 'account', 'other'],
  // Opening these apps needs the owner: they can change the whole machine.
  protectedApps: ['Terminal', 'iTerm', 'iTerm2', 'Warp', 'Keychain Access', 'System Settings', 'System Preferences',
    'Activity Monitor', 'Disk Utility', 'Script Editor', 'Automator', 'xterm', 'gnome-terminal', 'konsole', 'Settings'],
  // If non-empty, open/download_file go only to these domains (and their subdomains) without asking.
  allowedDomains: [],
  // Never opened or downloaded from.
  blockedDomains: [],
  maxDownloadMb: 500,
  // A runaway loop cannot fire unlimited input: beyond this, actions are refused until it slows down.
  maxActionsPerMinute: 120,
});

const SYSTEM_COMBOS = new Set([
  'super+alt+Escape', // force quit
  'ctrl+alt+Delete',
  'super+ctrl+q',     // lock screen
  'super+shift+q',    // log out
  'super+alt+shift+q',
  'super+ctrl+Eject', 'super+alt+Eject', 'super+ctrl+alt+Eject', // restart / sleep / shut down
  'super+alt+Power', 'super+ctrl+Power',
  'ctrl+alt+BackSpace', // kill X session
]);

const SECRET_PATTERNS = [
  /\bsk-(ant-)?[A-Za-z0-9_-]{20,}/, // Anthropic / OpenAI style keys
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,   // GitHub tokens
  /\bAKIA[0-9A-Z]{16}\b/,           // AWS access key id
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/, // Slack tokens
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,      // Google API key
];

const DESTRUCTIVE_SHELL = [
  /\brm\s+-[a-zA-Z]*[rR][a-zA-Z]*\s+(\/|~|\*|\$HOME)/,
  /\bsudo\b/,
  /\bmkfs(\.\w+)?\b/,
  /\bdd\s+[^\n]*\bof=\/dev\//,
  /:\(\)\s*\{\s*:\|:&\s*\};:/,             // fork bomb
  /\b(curl|wget)\b[^|\n]*\|\s*(sudo\s+)?(ba|z|fi)?sh\b/,
  /\bchmod\s+-R\s+777\s+\//,
  /\bdiskutil\s+(erase|zero|secureErase)/i,
  /\bcsrutil\s+disable\b/,
  /\b(shutdown|reboot|halt)\b(\s+-[a-z]+)*\s*(now|-h|-r)?/,
  /\bgit\s+push\s+[^\n]*--force\b/,
  /\bDROP\s+(TABLE|DATABASE)\b/i,
];

/** Luhn check, so random long numbers (order ids, phone numbers) are not mistaken for cards. */
export function luhn(digits) {
  let sum = 0, double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) { d *= 2; if (d > 9) d -= 9; }
    sum += d; double = !double;
  }
  return sum % 10 === 0;
}

export function containsCardNumber(text) {
  for (const m of String(text).matchAll(/(?:\d[ -]?){12,18}\d/g)) {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) return true;
  }
  return false;
}

function hostOf(target) {
  try { return new URL(target).hostname.toLowerCase(); } catch { return null; }
}
const domainMatch = (host, list) => list.some((d) => host === d || host.endsWith('.' + d));

/** Merge the owner's file over the defaults; floors and types are enforced here. */
export function normalizePolicy(raw = {}) {
  const list = (v, fallback) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean) : [...fallback]);
  const num = (v, lo, hi, fallback) => (Number.isFinite(Number(v)) ? Math.min(Math.max(Number(v), lo), hi) : fallback);
  return {
    autoApprove: list(raw.autoApprove, DEFAULT_POLICY.autoApprove).filter((c) => !FLOOR_CATEGORIES.includes(c)),
    protectedApps: list(raw.protectedApps, DEFAULT_POLICY.protectedApps).map((a) => a.toLowerCase()),
    allowedDomains: list(raw.allowedDomains, DEFAULT_POLICY.allowedDomains).map((d) => d.toLowerCase().replace(/^\*\./, '')),
    blockedDomains: list(raw.blockedDomains, DEFAULT_POLICY.blockedDomains).map((d) => d.toLowerCase().replace(/^\*\./, '')),
    maxDownloadMb: num(raw.maxDownloadMb, 1, 4096, DEFAULT_POLICY.maxDownloadMb),
    maxActionsPerMinute: num(raw.maxActionsPerMinute, 10, 1200, DEFAULT_POLICY.maxActionsPerMinute),
  };
}

export async function loadPolicy(dir) {
  try { return normalizePolicy(JSON.parse(await readFile(join(dir, 'autopilot-policy.json'), 'utf8'))); }
  catch { return normalizePolicy(); }
}

const allow = (reason = '') => ({ decision: 'allow', reason });
const ask = (category, reason) => ({ decision: 'ask', category, reason });
const deny = (reason) => ({ decision: 'deny', reason });

export class ExecutionPolicy {
  constructor(policy = normalizePolicy(), { now = () => Date.now() } = {}) {
    this.policy = policy;
    this.now = now;
    this.recent = [];
  }

  /** Counts an input action; refuses once the per-minute budget is spent. */
  rate() {
    const t = this.now();
    this.recent = this.recent.filter((x) => t - x < 60000);
    if (this.recent.length >= this.policy.maxActionsPerMinute) {
      return deny(`More than ${this.policy.maxActionsPerMinute} input actions in a minute. Slow down: check the screen and plan before acting again.`);
    }
    this.recent.push(t);
    return allow();
  }

  /**
   * @param {{kind:'input'|'open'|'download'|'approval', name?:string, input?:any, target?:string, url?:string, category?:string, autonomy?:string}} a
   * @returns {{decision:'allow'|'ask'|'deny', category?:string, reason:string}}
   */
  evaluate(a) {
    const p = this.policy;
    switch (a.kind) {
      case 'input': {
        const r = this.rate();
        if (r.decision !== 'allow') return r;
        if (a.name === 'type') {
          const text = String(a.input?.text || '');
          if (containsCardNumber(text)) return ask('credentials', 'The text contains what looks like a payment card number.');
          if (SECRET_PATTERNS.some((re) => re.test(text))) return ask('credentials', 'The text contains what looks like an API key, token or private key.');
          if (DESTRUCTIVE_SHELL.some((re) => re.test(text))) return ask('system', 'The text looks like a command that can delete data or change the system.');
        }
        if (a.name === 'key' || a.name === 'hold_key') {
          let combo;
          try { const { mods, key } = parseCombo(a.input?.text); combo = [...mods, key].join('+'); } catch { return allow(); }
          if (SYSTEM_COMBOS.has(combo)) return ask('system', `${combo} can quit apps, lock, log out or shut down the computer.`);
        }
        return allow();
      }
      case 'open': {
        const target = String(a.target || '');
        const host = /^https?:\/\//i.test(target) ? hostOf(target) : null;
        if (host) return this.domain(host, 'open');
        if (p.protectedApps.includes(target.toLowerCase().replace(/\.app$/, ''))) {
          return ask('system', `${target} can change the whole computer, so opening it needs you.`);
        }
        return allow();
      }
      case 'download': {
        const host = hostOf(a.url);
        if (!host) return deny('Not a valid URL.');
        return this.domain(host, 'download');
      }
      case 'approval': {
        const category = String(a.category || 'other');
        if (FLOOR_CATEGORIES.includes(category)) return ask(category, 'Always confirmed by you.');
        if (a.autonomy === 'full' && p.autoApprove.includes(category)) return allow('Pre-authorized by your standing policy.');
        return ask(category, 'Needs your approval.');
      }
      default:
        return deny('Unknown action kind.');
    }
  }

  domain(host, verb) {
    const p = this.policy;
    if (domainMatch(host, p.blockedDomains)) return deny(`${host} is blocked by your policy.`);
    if (p.allowedDomains.length && !domainMatch(host, p.allowedDomains)) return ask('other', `${host} is not in your allowed domains (${verb}).`);
    return allow();
  }
}
