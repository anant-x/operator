// Data boundaries: what may leave the machine, to which provider.
//
// Providers carry a trust level: `local` (runs on this machine: everything allowed),
// `personal` (the owner has agreed to share personal data with it; secrets are still removed)
// and `public` (personal identifiers and screenshots are withheld). Requests carry a
// sensitivity: `public`, `personal` or `secret`. Secrets (keys, passwords, card numbers) never
// leave the machine, whatever the provider.
import { parts } from './messages.js';

const TRUST = { public: 0, personal: 1, local: 2 };

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE = /(?<!\w)(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)|\d{2,4})[\s.-]?\d{3,4}[\s.-]?\d{3,4}(?!\w)/g;
const KEYLIKE = /\b(?:sk-[A-Za-z0-9_-]{16,}|sk_live_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abp]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})\b/g;
const PASSWORD = /\b(password|passcode|passwd|pin|cvv|security code|api key|secret)(\s*(?:is|:|=)\s*)(\S+)/gi;
const CARD = /\b(?:\d[ -]?){13,19}\b/g;

function luhn(digits) {
  let sum = 0, alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) { n *= 2; if (n > 9) n -= 9; }
    sum += n; alt = !alt;
  }
  return sum % 10 === 0;
}

/** Removes secrets (always) and, when `personal` is set, personal identifiers. */
export function redactText(text, { personal = false } = {}) {
  const found = { secrets: 0, personal: 0 };
  let out = String(text)
    .replace(KEYLIKE, () => { found.secrets++; return '[redacted key]'; })
    .replace(PASSWORD, (_, w, sep) => { found.secrets++; return `${w}${sep}[redacted]`; })
    .replace(CARD, (m) => {
      const d = m.replace(/\D/g, '');
      if (d.length >= 13 && d.length <= 19 && luhn(d)) { found.secrets++; return '[redacted card]'; }
      return m;
    });
  if (personal) {
    out = out
      .replace(EMAIL, () => { found.personal++; return '[email]'; })
      .replace(PHONE, (m) => (m.replace(/\D/g, '').length >= 9 ? (found.personal++, '[phone]') : m));
  }
  return { text: out, found };
}

/**
 * Returns messages safe for `provider` plus a report of what was withheld. Throws when the
 * request is marked secret and the provider is not local.
 */
export function applyBoundary(messages, { trust = 'public', sensitivity = 'personal', images = true } = {}) {
  const level = TRUST[trust] ?? 0;
  const report = { secrets: 0, personal: 0, images: 0 };
  if (level === TRUST.local) return { messages, report };
  if (sensitivity === 'secret') throw Object.assign(Error('This request is marked secret and may only go to a local model.'), { boundary: true });
  const stripPersonal = sensitivity === 'personal' && level < TRUST.personal;
  const dropImages = !images || stripPersonal;
  const clean = (p) => {
    if (p.type === 'text') {
      const r = redactText(p.text, { personal: stripPersonal });
      report.secrets += r.found.secrets; report.personal += r.found.personal;
      return { ...p, text: r.text };
    }
    if (p.type === 'image' && dropImages) { report.images++; return { type: 'text', text: '[screenshot withheld by the data boundary]' }; }
    if (p.type === 'tool_result' && typeof p.content === 'string') {
      const r = redactText(p.content, { personal: stripPersonal });
      report.secrets += r.found.secrets; report.personal += r.found.personal;
      return { ...p, content: r.text };
    }
    if (p.type === 'tool_result' && Array.isArray(p.content)) return { ...p, content: p.content.map(clean) };
    return p;
  };
  const out = messages.map((m) => {
    if (m.native) {
      // Provider-native blocks cannot be partially rewritten; fall back to the neutral content.
      const { native, ...rest } = m;
      return { ...rest, content: parts(rest.content).map(clean) };
    }
    return { ...m, content: parts(m.content).map(clean) };
  });
  return { messages: out, report };
}
