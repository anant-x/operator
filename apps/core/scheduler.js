// Scheduled automations. A schedule belongs to an automation rule whose trigger is the event
// `schedule.fired` with data {automation_id}; when the schedule is due, the agent host publishes
// that event and operatord's automation engine creates the task (or files the suggestion) inside
// the same transaction. Schedules live in the daemon's key-value store under "schedules", so they
// need no schema change and survive restarts. A missed run (Operator was off) fires once on start.
//
// Schedule forms:
//   {once: 1767225600000}                         one time, at that moment
//   {every_minutes: 30}                           repeatedly
//   {daily: "09:00", days: [1,2,3,4,5]}           at a time of day (local), optionally on weekdays (0 = Sunday)
//   {cron: "0 9 * * 1-5"}                         minute hour day-of-month month day-of-week

export function normalizeSchedule(s = {}) {
  if (s && Number.isFinite(Number(s.once))) {
    const at = Number(s.once);
    if (at < Date.now() - 60000) throw Error('That time has already passed.');
    return { once: at };
  }
  if (s && Number.isFinite(Number(s.every_minutes))) {
    const m = Math.round(Number(s.every_minutes));
    if (m < 5 || m > 60 * 24 * 31) throw Error('Repeat between every 5 minutes and every 31 days.');
    return { every_minutes: m };
  }
  if (s && typeof s.daily === 'string') {
    const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(s.daily);
    if (!m) throw Error('Give the time as HH:MM.');
    const days = Array.isArray(s.days) ? [...new Set(s.days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort() : [];
    return { daily: `${m[1].padStart(2, '0')}:${m[2]}`, ...(days.length && days.length < 7 ? { days } : {}) };
  }
  if (s && typeof s.cron === 'string') {
    parseCron(s.cron);
    return { cron: s.cron.trim() };
  }
  throw Error('Choose when it should run.');
}

const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DAY_RE = '(?:sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)(?:day|s|sday|nesday|rsday|urday)?s?';
const TIME_RE = '(?:at\\s+)?(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm)?|(?:at\\s+)?(noon|midnight)';
const dayIndex = (w) => DAY_NAMES.findIndex((d) => d.startsWith(w.toLowerCase().slice(0, 3)));

function clock(h, m, ap, word) {
  if (word) return word.toLowerCase() === 'noon' ? '12:00' : '00:00';
  let hour = Number(h);
  const min = m ? Number(m) : 0;
  if (ap) { if (hour < 1 || hour > 12) return null; hour = (hour % 12) + (ap.toLowerCase() === 'pm' ? 12 : 0); }
  if (hour > 23 || min > 59) return null;
  return `${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

/**
 * Reads the schedule out of a sentence such as "every weekday at 9am summarize my inbox" and
 * returns {schedule, goal, phrase}: the normalized schedule, the rest of the sentence as the
 * task's goal, and the words that set the schedule. Throws when it finds no schedule.
 * Times are local to this computer.
 */
export function parseScheduleText(text, now = Date.now()) {
  const src = String(text || '').trim().replace(/\s+/g, ' ');
  if (!src) throw Error('Describe what to do and when.');
  const T = `(?:\\s*,?\\s*(?:${TIME_RE}))`;
  const rules = [
    // every 15 minutes / every 2 hours / every 3 days / hourly
    [new RegExp(`\\bevery\\s+(\\d+)\\s*(minutes?|mins?|hours?|hrs?|days?)\\b`, 'i'), (m) => {
      const n = Number(m[1]), u = m[2].toLowerCase();
      return { every_minutes: u.startsWith('m') ? n : u.startsWith('h') ? n * 60 : n * 1440 };
    }],
    [/\b(?:every hour|hourly)\b/i, () => ({ every_minutes: 60 })],
    [/\bevery (?:half an hour|30 min(?:ute)?s?)\b/i, () => ({ every_minutes: 30 })],
    // every weekday at 9 / weekdays at 9am / every weekend at 10
    [new RegExp(`\\b(?:every\\s+)?(weekdays?|weekends?)${T}`, 'i'), (m) => {
      const t = clock(m[2], m[3], m[4], m[5]);
      return t && { daily: t, days: m[1].toLowerCase().startsWith('weekday') ? [1, 2, 3, 4, 5] : [0, 6] };
    }],
    // every monday and thursday at 18:00 / on fridays at 5pm
    [new RegExp(`\\b(?:every|on)\\s+(${DAY_RE}(?:\\s*(?:,|and|&)\\s*${DAY_RE})*)${T}`, 'i'), (m) => {
      const t = clock(m[2], m[3], m[4], m[5]);
      const days = m[1].split(/\s*(?:,|and|&)\s*/i).map(dayIndex).filter((d) => d >= 0);
      return t && days.length && { daily: t, days };
    }],
    // every day at 7:30 / daily at 9pm
    [new RegExp(`\\b(?:every\\s*day|daily|each day)${T}`, 'i'), (m) => { const t = clock(m[1], m[2], m[3], m[4]); return t && { daily: t }; }],
    [/\b(?:every|each) (morning|evening|night)\b/i, (m) => ({ daily: { morning: '08:00', evening: '18:00', night: '21:00' }[m[1].toLowerCase()] })],
    // tomorrow at 5pm / today at 17:30 / at 5pm tomorrow
    [new RegExp(`\\b(today|tonight|tomorrow)${T}|\\b(?:at\\s+)(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm)?\\s+(today|tonight|tomorrow)\\b`, 'i'), (m) => {
      const word = (m[1] || m[10]).toLowerCase();
      const t = m[1] ? clock(m[2], m[3], m[4], m[5]) : clock(m[7], m[8], m[9]);
      if (!t) return null;
      const d = new Date(now);
      if (word === 'tomorrow') d.setDate(d.getDate() + 1);
      const [hh, mm] = t.split(':').map(Number);
      d.setHours(hh, mm, 0, 0);
      return { once: d.getTime() };
    }],
    // on 2026-12-20 at 9:00
    [new RegExp(`\\bon\\s+(\\d{4})-(\\d{2})-(\\d{2})${T}`, 'i'), (m) => {
      const t = clock(m[4], m[5], m[6], m[7]);
      if (!t) return null;
      const [hh, mm] = t.split(':').map(Number);
      return { once: new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), hh, mm).getTime() };
    }],
    // in 20 minutes / in 2 hours
    [/\bin\s+(\d+)\s*(minutes?|mins?|hours?|hrs?)\b/i, (m) => ({ once: now + Number(m[1]) * (m[2].toLowerCase().startsWith('m') ? 60000 : 3600000) })],
  ];
  for (const [re, make] of rules) {
    const m = re.exec(src);
    if (!m) continue;
    const spec = make(m);
    if (!spec) continue;
    const schedule = normalizeSchedule(spec);
    const goal = (src.slice(0, m.index) + ' ' + src.slice(m.index + m[0].length))
      .replace(/\s+/g, ' ').replace(/^[\s,.:;-]+|[\s,.:;-]+$/g, '').replace(/^(?:to|and|then)\s+/i, '').trim();
    if (!goal) throw Error('Say what Operator should do as well as when.');
    return { schedule, goal: goal[0].toUpperCase() + goal.slice(1), phrase: m[0].trim() };
  }
  throw Error('Say when, for example "every weekday at 9am", "every 2 hours" or "tomorrow at 5pm".');
}

function field(text, lo, hi) {
  const out = new Set();
  for (const part of text.split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part.trim());
    if (!m) throw Error(`Invalid schedule field "${part}".`);
    const step = m[4] ? Number(m[4]) : 1;
    const a = m[1] === '*' ? lo : Number(m[2]);
    const b = m[1] === '*' ? hi : m[3] !== undefined ? Number(m[3]) : m[4] ? hi : a;
    if (a < lo || b > hi || a > b || step < 1) throw Error(`Schedule field "${part}" is out of range.`);
    for (let v = a; v <= b; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr) {
  const f = String(expr).trim().split(/\s+/);
  if (f.length !== 5) throw Error('A cron schedule has five fields: minute hour day month weekday.');
  return { minute: field(f[0], 0, 59), hour: field(f[1], 0, 23), dom: field(f[2], 1, 31), month: field(f[3], 1, 12), dow: field(f[4].replace(/7/g, '0'), 0, 6), domStar: f[2] === '*', dowStar: f[4] === '*' };
}

function cronMatches(c, d) {
  if (!c.minute.has(d.getMinutes()) || !c.hour.has(d.getHours()) || !c.month.has(d.getMonth() + 1)) return false;
  const dom = c.dom.has(d.getDate()), dow = c.dow.has(d.getDay());
  return c.domStar || c.dowStar ? dom && dow : dom || dow;
}

/** The first due time strictly after `after` (ms), or null when it never runs again. */
export function nextRun(spec, after) {
  if (spec.once) return spec.once > after ? spec.once : null;
  if (spec.every_minutes) return after + spec.every_minutes * 60000;
  const start = new Date(after);
  start.setSeconds(0, 0);
  const c = spec.cron ? parseCron(spec.cron) : null;
  const [hh, mm] = spec.daily ? spec.daily.split(':').map(Number) : [0, 0];
  // Minute steps for cron (bounded to a year); day steps for daily.
  if (spec.daily) {
    for (let i = 0; i < 370; i++) {
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i, hh, mm, 0, 0);
      if (d.getTime() <= after) continue;
      if (spec.days && !spec.days.includes(d.getDay())) continue;
      return d.getTime();
    }
    return null;
  }
  const d = new Date(start.getTime() + 60000);
  for (let i = 0; i < 366 * 24 * 60; i++, d.setTime(d.getTime() + 60000)) if (cronMatches(c, d)) return d.getTime();
  return null;
}

export class Scheduler {
  constructor({ client, now = Date.now, tickMs = 20000, log = () => {} }) {
    Object.assign(this, { client, now, tickMs, log });
    this.paused = false;
    this.timer = null;
    this.stopped = false;
  }

  async start() {
    const loop = async () => {
      if (this.stopped) return;
      await this.tick().catch((e) => this.log('scheduler: ' + e.message));
      if (!this.stopped) { this.timer = setTimeout(loop, this.tickMs); this.timer.unref?.(); }
    };
    loop();
    return this;
  }

  stop() { this.stopped = true; clearTimeout(this.timer); }

  /** Fires every schedule that is due. Returns the automation ids fired. */
  async tick() {
    if (this.paused) return []; // the owner's global stop
    const schedules = (await this.client.call('kv.get', { key: 'schedules' }))?.value || {};
    const state = (await this.client.call('kv.get', { key: 'schedules:state' }))?.value || {};
    const now = this.now();
    const fired = [];
    let changed = false;
    for (const [id, raw] of Object.entries(schedules)) {
      // The stored value is re-checked: whoever wrote it, an invalid or too-frequent schedule never fires.
      let spec;
      try { spec = raw?.once ? { once: Number(raw.once) } : normalizeSchedule(raw); } catch { continue; }
      const st = state[id] || {};
      // A new schedule starts counting now (an every-N schedule does not fire at once).
      if (st.next === undefined) { st.next = spec.once ?? nextRun(spec, now); state[id] = st; changed = true; }
      if (st.next === null || st.next > now) continue;
      await this.client.call('event.publish', { type: 'schedule.fired', data: { automation_id: id, due: st.next, late_ms: now - st.next } });
      fired.push(id);
      st.last = now;
      st.next = spec.once ? null : nextRun(spec, now);
      state[id] = st;
      changed = true;
    }
    for (const id of Object.keys(state)) if (!schedules[id]) { delete state[id]; changed = true; }
    if (changed) await this.client.call('kv.set', { key: 'schedules:state', value: state });
    return fired;
  }
}
