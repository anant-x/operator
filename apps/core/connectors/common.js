// Shared pieces for connectors: bounded HTTP, text cleanup, dates found in text, travel detection.

export class HttpError extends Error {
  constructor(status, url) { super(`HTTP ${status} from ${new URL(url).host}`); this.status = status; }
}

export async function request(fetchImpl, url, { headers = {}, timeoutMs = 20000, maxBytes = 5_000_000 } = {}) {
  const res = await fetchImpl(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new HttpError(res.status, url);
  const text = await res.text();
  if (text.length > maxBytes) throw Error(`Response from ${new URL(url).host} is too large.`);
  return { text, headers: res.headers };
}

export async function getJson(fetchImpl, url, opts) {
  const { text, headers } = await request(fetchImpl, url, opts);
  return { json: JSON.parse(text), headers };
}

/** The rel="next" URL of a Link header, if any. */
export function nextLink(headers) {
  const link = headers?.get?.('link') || '';
  const m = /<([^>]+)>\s*;\s*rel="next"/.exec(link);
  return m ? m[1] : null;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export const decodeEntities = (s) => String(s || '')
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
  .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);

export const stripHtml = (s) => decodeEntities(String(s || '')
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<br\s*\/?>|<\/p>|<\/li>|<\/h\d>/gi, '\n')
  .replace(/<[^>]+>/g, ' '))
  .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const TIME = '(?:\\s*(?:at|,)?\\s*(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm)?)?';
const DATE_PATTERNS = [
  { re: new RegExp(`\\b(20\\d{2})-(\\d{2})-(\\d{2})(?:[T ](\\d{2}):(\\d{2}))?`, 'gi'), get: (m) => ({ y: +m[1], mo: +m[2], d: +m[3], h: m[4], mi: m[5] }) },
  { re: new RegExp(`\\b${MONTH}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(20\\d{2}))?${TIME}`, 'gi'), get: (m) => ({ mo: MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1, d: +m[2], y: m[3] && +m[3], h: m[4], mi: m[5], ap: m[6] }) },
  { re: new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH}\\.?(?:,?\\s+(20\\d{2}))?${TIME}`, 'gi'), get: (m) => ({ d: +m[1], mo: MONTHS.indexOf(m[2].slice(0, 3).toLowerCase()) + 1, y: m[3] && +m[3], h: m[4], mi: m[5], ap: m[6] }) },
];
const DEADLINE_WORDS = /\b(due|deadline|submit|submission|by|before|no later than|until|expires?|closes?|apply|register|rsvp|pay|renew)\b/i;

function toDate(p, now) {
  if (!p.mo || p.mo < 1 || p.mo > 12 || !p.d || p.d > 31) return null;
  // A bare number after a date is not a time ("May 3 10 points"); "5pm" and "17:00" are.
  let hour = null;
  if (p.h !== undefined && p.h !== null && p.h !== '' && (p.ap || p.mi)) {
    hour = p.ap ? (+p.h % 12) + (p.ap.toLowerCase() === 'pm' ? 12 : 0) : +p.h;
    if (hour > 23) hour = null;
  }
  const build = (y) => new Date(y, p.mo - 1, p.d, hour ?? 23, hour !== null ? +(p.mi || 0) : 59).getTime();
  if (p.y) return build(p.y);
  const year = new Date(now).getFullYear();
  const t = build(year);
  return t < now - 30 * 86400000 ? build(year + 1) : t; // a date without a year is the next one
}

/** Deadlines stated in text: [{title, due_at}], future (or at most a day past) only. */
export function extractDeadlines(text, { now = Date.now(), max = 10 } = {}) {
  const out = [];
  const sentences = String(text).split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter((s) => s.length > 6 && s.length < 600);
  for (const s of sentences) {
    if (!DEADLINE_WORDS.test(s)) continue;
    for (const { re, get } of DATE_PATTERNS) {
      re.lastIndex = 0;
      const m = re.exec(s);
      if (!m) continue;
      const due = toDate(get(m), now);
      if (due && due > now - 86400000 && due < now + 400 * 86400000) {
        if (!out.some((o) => o.due_at === due && o.title === s.slice(0, 200))) out.push({ title: s.slice(0, 200), due_at: due });
        break;
      }
    }
    if (out.length >= max) break;
  }
  return out;
}

const TRAVEL = /\b(flight|fly(?:ing)? to|airport|airlines?|boarding|depart(?:ure|s)?|terminal \w+|gate [a-z]?\d+|train to|rail|eurostar|amtrak|hotel|check-?in|itinerary|booking ref|confirmation (?:code|number)|trip to)\b/i;
const FLIGHT_NO = /\b(?!(?:AM|PM)\b)([A-Z]{2}|[A-Z]\d|\d[A-Z])\s?(\d{2,4})\b/;
/** 'flight', 'train', 'hotel' or null. */
export function travelKind(...texts) {
  const t = texts.filter(Boolean).join(' \n ');
  if (!TRAVEL.test(t) && !(FLIGHT_NO.test(t) && /\b(to|→|-|via)\b/i.test(t) && /\b[A-Z]{3}\b/.test(t))) return null;
  if (/\b(flight|fly|airport|airlines?|boarding|gate|terminal)\b/i.test(t) || FLIGHT_NO.test(t)) return 'flight';
  if (/\b(train|rail|eurostar|amtrak)\b/i.test(t)) return 'train';
  if (/\b(hotel|check-?in)\b/i.test(t)) return 'hotel';
  return 'trip';
}

export const fmtDate = (ms) => new Date(ms).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
