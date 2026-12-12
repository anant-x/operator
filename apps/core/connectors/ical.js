// iCalendar (RFC 5545) reading: VEVENTs with time zones, all-day dates, common recurrence rules,
// exceptions and moved occurrences, expanded into concrete instances inside a time window.

const fmts = new Map();
function formatter(tz) {
  if (!fmts.has(tz)) {
    fmts.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  }
  return fmts.get(tz);
}

/** Milliseconds the zone's wall clock is ahead of UTC at instant `utc`. */
export function zoneOffset(utc, tz) {
  const p = Object.fromEntries(formatter(tz).formatToParts(new Date(utc)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - Math.floor(utc / 1000) * 1000;
}

function validZone(tz) {
  if (!tz) return null;
  if (/^(utc|gmt|z)$/i.test(tz)) return 'UTC';
  try { formatter(tz); return tz; } catch { return undefined; } // unknown names (e.g. Windows zones) fall back to local time
}

/** Wall-clock time in `tz` (IANA name, 'UTC', or null for the machine's zone) to epoch ms. */
export function wallToUtc({ y, m, d, h = 0, mi = 0, s = 0 }, tz) {
  if (tz === 'UTC') return Date.UTC(y, m - 1, d, h, mi, s);
  if (!tz) return new Date(y, m - 1, d, h, mi, s).getTime();
  const guess = Date.UTC(y, m - 1, d, h, mi, s);
  const first = guess - zoneOffset(guess, tz);
  return guess - zoneOffset(first, tz);
}

const unescapeText = (v) => v.replace(/\\([\\;,nN])/g, (_, c) => (c === 'n' || c === 'N' ? '\n' : c));

/** Splits a content line into name, parameters and value, honouring quoted parameter values. */
function parseLine(line) {
  let i = 0, quoted = false;
  for (; i < line.length; i++) {
    const c = line[i];
    if (c === '"') quoted = !quoted;
    else if (c === ':' && !quoted) break;
  }
  const head = line.slice(0, i), value = line.slice(i + 1);
  const segs = head.match(/("[^"]*"|[^;])+/g) || [head];
  const params = {};
  for (const seg of segs.slice(1)) {
    const eq = seg.indexOf('=');
    if (eq > 0) params[seg.slice(0, eq).toUpperCase()] = seg.slice(eq + 1).replace(/^"|"$/g, '');
  }
  return { name: segs[0].toUpperCase(), params, value };
}

/** A DATE or DATE-TIME value: {wall, tz, allDay}. */
function parseDate(value, params = {}) {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(String(value).trim());
  if (!m) return null;
  const wall = { y: +m[1], m: +m[2], d: +m[3], h: +(m[4] || 0), mi: +(m[5] || 0), s: +(m[6] || 0) };
  const allDay = params.VALUE === 'DATE' || !m[4];
  const tz = m[7] ? 'UTC' : allDay ? null : validZone(params.TZID) ?? null;
  return { wall, tz, allDay };
}

const toMs = (dt) => (dt ? wallToUtc(dt.wall, dt.tz) : null);

function parseDuration(v) {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(String(v || '').trim());
  if (!m) return null;
  const ms = ((+(m[2] || 0) * 7 + +(m[3] || 0)) * 86400 + +(m[4] || 0) * 3600 + +(m[5] || 0) * 60 + +(m[6] || 0)) * 1000;
  return m[1] === '-' ? -ms : ms;
}

/** Raw VEVENT property maps from calendar text. */
export function parseEvents(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '').split('\n');
  const events = [];
  let cur = null, depth = 0;
  for (const raw of lines) {
    if (!raw) continue;
    const line = parseLine(raw);
    if (line.name === 'BEGIN') {
      if (line.value.toUpperCase() === 'VEVENT' && !cur) { cur = { props: {}, exdates: [] }; depth = 0; } else if (cur) depth++;
      continue;
    }
    if (line.name === 'END') {
      if (cur && line.value.toUpperCase() === 'VEVENT' && depth === 0) { events.push(cur); cur = null; } else if (cur) depth--;
      continue;
    }
    if (!cur || depth > 0) continue; // skip VALARM and other nested components
    if (line.name === 'EXDATE') {
      for (const v of line.value.split(',')) { const d = parseDate(v, line.params); if (d) cur.exdates.push(toMs(d)); }
    } else if (!(line.name in cur.props)) cur.props[line.name] = line;
  }
  return events.map((e) => {
    const p = (k) => e.props[k];
    const start = p('DTSTART') ? parseDate(p('DTSTART').value, p('DTSTART').params) : null;
    if (!start) return null;
    const end = p('DTEND') ? parseDate(p('DTEND').value, p('DTEND').params) : null;
    const startMs = toMs(start);
    const duration = end ? toMs(end) - startMs : parseDuration(p('DURATION')?.value) ?? (start.allDay ? 86400000 : 0);
    const rid = p('RECURRENCE-ID') ? toMs(parseDate(p('RECURRENCE-ID').value, p('RECURRENCE-ID').params)) : null;
    return {
      uid: p('UID')?.value || `${startMs}:${p('SUMMARY')?.value || ''}`,
      summary: unescapeText(p('SUMMARY')?.value || '(no title)').trim(),
      location: p('LOCATION') ? unescapeText(p('LOCATION').value).trim() : '',
      description: p('DESCRIPTION') ? unescapeText(p('DESCRIPTION').value).trim() : '',
      url: p('URL')?.value || '',
      status: (p('STATUS')?.value || '').toUpperCase(),
      start, startMs, duration: Math.max(0, duration), rrule: p('RRULE')?.value || null, exdates: e.exdates, recurrenceId: rid,
    };
  }).filter(Boolean);
}

const DAYS = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
const addDays = (w, n) => { const t = new Date(Date.UTC(w.y, w.m - 1, w.d + n)); return { ...w, y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() }; };
const weekday = (w) => new Date(Date.UTC(w.y, w.m - 1, w.d)).getUTCDay();

/** Start times (ms) of a recurring event from its start until `until`, at most `cap`. */
export function occurrences(ev, until, cap = 2000) {
  if (!ev.rrule) return [ev.startMs];
  const r = Object.fromEntries(ev.rrule.split(';').map((kv) => kv.split('=')).map(([k, v]) => [String(k).toUpperCase(), v]));
  const freq = r.FREQ, interval = Math.max(1, +r.INTERVAL || 1), count = r.COUNT ? +r.COUNT : Infinity;
  const untilDate = r.UNTIL ? parseDate(r.UNTIL, {}) : null;
  // A date-only UNTIL includes that whole day.
  const ruleEnd = untilDate ? toMs(untilDate) + (untilDate.allDay ? 86399999 : 0) : Infinity;
  const stop = Math.min(until, ruleEnd);
  const out = [];
  const emit = (w) => {
    const t = wallToUtc(w, ev.start.tz);
    if (t < ev.startMs) return true;
    if (t > stop || out.length >= count) return false;
    out.push(t);
    return out.length < cap;
  };
  const byDay = (r.BYDAY || '').split(',').map((d) => /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(d.trim())).filter(Boolean);
  const base = ev.start.wall;
  for (let i = 0; i < 5000; i++) {
    if (freq === 'DAILY') { if (!emit(addDays(base, i * interval))) break; }
    else if (freq === 'WEEKLY') {
      const weekStart = addDays(base, -((weekday(base) + 6) % 7) + i * 7 * interval); // Monday of the week
      const days = byDay.length ? byDay.map((m) => (DAYS[m[2]] + 6) % 7).sort((a, b) => a - b) : [(weekday(base) + 6) % 7];
      let go = true;
      for (const off of days) { if (!(go = emit(addDays(weekStart, off)))) break; }
      if (!go) break;
    } else if (freq === 'MONTHLY' || freq === 'YEARLY') {
      if (byDay.some((m) => m[1])) { if (i === 0) emit(base); break; } // ordinal weekdays ("2nd Tuesday"): first instance only
      const months = freq === 'MONTHLY' ? i * interval : i * interval * 12;
      const y = base.y + Math.floor((base.m - 1 + months) / 12), m = ((base.m - 1 + months) % 12) + 1;
      const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
      if (base.d > last) continue; // e.g. the 31st in a 30-day month is skipped, as RFC 5545 says
      if (!emit({ ...base, y, m })) break;
    } else { emit(base); break; } // unsupported rule: keep the first instance
  }
  return out;
}

/**
 * Concrete instances in [from, to]: {uid, key, summary, location, description, url, start, end, allDay}.
 * Cancelled events, excluded dates and occurrences that were moved are handled.
 */
export function expand(text, { from, to }) {
  const events = parseEvents(text);
  const moved = new Set(events.filter((e) => e.recurrenceId).map((e) => `${e.uid}@${e.recurrenceId}`));
  const out = [];
  for (const ev of events) {
    if (ev.status === 'CANCELLED') continue;
    const starts = ev.recurrenceId ? [ev.startMs] : occurrences(ev, to);
    for (const s of starts) {
      if (!ev.recurrenceId && (ev.exdates.includes(s) || moved.has(`${ev.uid}@${s}`))) continue;
      const end = s + ev.duration;
      if (end < from || s > to) continue;
      out.push({ uid: ev.uid, key: `${ev.uid}@${ev.recurrenceId ?? s}`, summary: ev.summary, location: ev.location, description: ev.description,
        url: ev.url, start: s, end, allDay: ev.start.allDay });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}
