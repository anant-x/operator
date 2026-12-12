// Google Calendar and Gmail actions. Calendar changes are limited to events the owner organizes
// and to times that are free; each is verified by reading the event back and listing what else is
// at that time. Replies go only to people already in the thread; each is verified in the Sent
// folder (and the engine later looks for a bounce and for the answer).
import { createHash } from 'node:crypto';
import { ApiError, requestJson } from './http.js';

const S = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const TIME = { type: 'string', maxLength: 40, pattern: '^\\d{4}-\\d{2}-\\d{2}T' };
const ID = { type: 'string', maxLength: 300, pattern: '^[\\w@.:-]+$' };
const short = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 24);
const ms = (t) => Date.parse(t?.dateTime || t?.date || t);
const b64url = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s) => Buffer.from(String(s || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
/** RFC 2047 for a header with non-ASCII text. */
const encodeHeader = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);
const addressOf = (h) => (String(h || '').match(/<([^>]+)>/)?.[1] || String(h || '').trim()).toLowerCase();
const domainOf = (addr) => addressOf(addr).split('@')[1] || '';

export class Google {
  constructor({ credentials, fetch: fetchImpl, calendarApi = 'https://www.googleapis.com/calendar/v3', gmailApi = 'https://gmail.googleapis.com/gmail/v1', calendars = ['primary'] }) {
    Object.assign(this, { credentials, fetch: fetchImpl, calendarApi: calendarApi.replace(/\/+$/, ''), gmailApi: gmailApi.replace(/\/+$/, ''), calendars });
    this.email = null;
  }

  async req(base, method, path, body) {
    const token = await this.credentials.google();
    try {
      return (await requestJson(this.fetch, `${base}${path}`, { method, body, label: base.includes('gmail') ? 'Gmail' : 'Google Calendar', headers: { authorization: `Bearer ${token}` } })).json;
    } catch (e) {
      if (e.status === 401) this.credentials.forget('google');
      throw e;
    }
  }
  cal(method, path, body) { return this.req(this.calendarApi, method, path, body); }
  mail(method, path, body) { return this.req(this.gmailApi, method, path, body); }

  // ---------------------------------------------------------------------------- calendar

  event(calendar, id) { return this.cal('GET', `/calendars/${encodeURIComponent(calendar)}/events/${encodeURIComponent(id)}`); }

  async events(calendar, from, to, extra = '') {
    const q = `timeMin=${encodeURIComponent(new Date(from).toISOString())}&timeMax=${encodeURIComponent(new Date(to).toISOString())}&singleEvents=true&orderBy=startTime&maxResults=250${extra}`;
    const r = await this.cal('GET', `/calendars/${encodeURIComponent(calendar)}/events?${q}`);
    return (r.items || []).filter((e) => e.status !== 'cancelled');
  }

  /** Events that would make someone busy: not cancelled, not transparent, not declined by the owner. */
  static blocking(e) {
    if (e.status === 'cancelled' || e.transparency === 'transparent') return false;
    const me = (e.attendees || []).find((a) => a.self);
    return !(me && me.responseStatus === 'declined');
  }

  /** except: an event id, or a predicate on the event, to leave out (the event being moved or re-created). */
  async busy(from, to, { except = null, calendars = this.calendars } = {}) {
    const skip = typeof except === 'function' ? except : (e) => e.id === except;
    const out = [];
    for (const c of calendars) {
      for (const e of await this.events(c, from, to)) {
        if (skip(e) || !Google.blocking(e)) continue;
        const s = ms(e.start), en = ms(e.end);
        if (s < to && en > from) out.push({ id: e.id, calendar: c, summary: e.summary || '(busy)', start: s, end: en });
      }
    }
    return out.sort((a, b) => a.start - b.start);
  }

  /** Free slots of `minutes` between from and to, inside the day's working hours (local time). */
  async freeSlots({ from, to, minutes, dayStart = 8, dayEnd = 21, max = 8, except = null, calendars }) {
    const busy = await this.busy(from, to, { except, calendars });
    const slots = [];
    const step = 15 * 60000, len = minutes * 60000;
    for (let t = Math.ceil(from / step) * step; t + len <= to && slots.length < max; t += step) {
      const d = new Date(t), h = d.getHours() + d.getMinutes() / 60, endH = h + minutes / 60;
      if (h < dayStart || endH > dayEnd || new Date(t + len).getDate() !== d.getDate()) continue;
      if (busy.some((b) => b.start < t + len && b.end > t)) continue;
      slots.push({ start: new Date(t).toISOString(), end: new Date(t + len).toISOString() });
      t += len - step; // next slot after this one
    }
    return slots;
  }

  // ------------------------------------------------------------------------------- gmail

  async me() {
    if (!this.email) this.email = (await this.mail('GET', '/users/me/profile')).emailAddress?.toLowerCase();
    return this.email;
  }

  static header(m, name) { return (m.payload?.headers || []).find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || ''; }

  static text(payload) {
    if (!payload) return '';
    if (payload.mimeType === 'text/plain' && payload.body?.data) return unb64url(payload.body.data);
    for (const p of payload.parts || []) { const t = Google.text(p); if (t) return t; }
    if (payload.mimeType === 'text/html' && payload.body?.data) return unb64url(payload.body.data).replace(/<[^>]+>/g, ' ');
    return '';
  }

  async thread(id) {
    const t = await this.mail('GET', `/users/me/threads/${encodeURIComponent(id)}?format=full`);
    const me = await this.me();
    return { id: t.id, messages: (t.messages || []).map((m) => ({
      id: m.id, thread_id: m.threadId, labels: m.labelIds || [], from: Google.header(m, 'From'), to: Google.header(m, 'To'), cc: Google.header(m, 'Cc'),
      reply_to: Google.header(m, 'Reply-To'), subject: Google.header(m, 'Subject'), message_id: Google.header(m, 'Message-ID'), references: Google.header(m, 'References'),
      date: Number(m.internalDate) || null, mine: addressOf(Google.header(m, 'From')) === me || (m.labelIds || []).includes('SENT'),
      snippet: m.snippet || '', text: Google.text(m.payload).slice(0, 6000),
    })) };
  }

  async search(q, max = 20) {
    const r = await this.mail('GET', `/users/me/messages?q=${encodeURIComponent(q)}&maxResults=${Math.min(100, max)}`);
    const out = [];
    for (const m of (r.messages || []).slice(0, max)) {
      const full = await this.mail('GET', `/users/me/messages/${m.id}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Message-ID`);
      out.push({ id: full.id, thread_id: full.threadId, labels: full.labelIds || [], from: Google.header(full, 'From'), to: Google.header(full, 'To'),
        subject: Google.header(full, 'Subject'), message_id: Google.header(full, 'Message-ID'), date: Number(full.internalDate) || null, snippet: full.snippet || '' });
    }
    return out;
  }

  /** Sends an RFC 2822 message; Gmail sets From to the signed-in account. */
  async send({ to, cc = '', subject, body, inReplyTo = '', references = '', threadId = null, key }) {
    const lines = [`To: ${to}`, ...(cc ? [`Cc: ${cc}`] : []), `Subject: ${encodeHeader(subject)}`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: 8bit', ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`, `References: ${[references, inReplyTo].filter(Boolean).join(' ')}`] : []),
      `X-Operator-Key: ${key}`, '', body];
    const r = await this.mail('POST', '/users/me/messages/send', { raw: b64url(lines.join('\r\n')), ...(threadId ? { threadId } : {}) });
    return { id: r.id, thread_id: r.threadId };
  }

  /** Verifies a sent message from Gmail's own record: it exists, it is in Sent, it is in the right thread. */
  async verifySent(id, { threadId = null } = {}) {
    const m = await this.mail('GET', `/users/me/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=Message-ID&metadataHeaders=To`);
    const labels = m.labelIds || [];
    const ok = labels.includes('SENT') && (!threadId || m.threadId === threadId);
    return { ok, detail: ok ? `in Sent (${Google.header(m, 'Message-ID') || id})` : `Gmail shows ${labels.join(', ') || 'no labels'}${threadId && m.threadId !== threadId ? ' in another thread' : ''}`,
      evidence: { message_id: m.id, rfc822_id: Google.header(m, 'Message-ID'), thread_id: m.threadId, to: Google.header(m, 'To'), labels, sent_at: Number(m.internalDate) || null } };
  }
}

const calendarOf = (g, i) => i.calendar || g.calendars[0] || 'primary';

export function googleActions() {
  return [
    { name: 'calendar.events', connector: 'google', read: true, input: S({ from: TIME, to: TIME, calendar: { type: 'string', maxLength: 200 } }, ['from', 'to']),
      description: 'Events between two times (ISO 8601) on the owner\'s calendar.',
      run: async (g, i) => (await g.events(calendarOf(g, i), Date.parse(i.from), Date.parse(i.to))).map((e) => ({ id: e.id, summary: e.summary, start: e.start, end: e.end,
        organizer_is_owner: Boolean(e.organizer?.self), attendees: (e.attendees || []).length, location: e.location || null })) },
    { name: 'calendar.free_slots', connector: 'google', read: true,
      input: S({ from: TIME, to: TIME, minutes: { type: 'integer', minimum: 5, maximum: 720 }, day_start_hour: { type: 'integer', minimum: 0, maximum: 23 }, day_end_hour: { type: 'integer', minimum: 1, maximum: 24 } }, ['from', 'to', 'minutes']),
      description: 'Free times of a given length across the owner\'s calendars, within waking hours.',
      run: (g, i) => g.freeSlots({ from: Date.parse(i.from), to: Date.parse(i.to), minutes: i.minutes, dayStart: i.day_start_hour ?? 8, dayEnd: i.day_end_hour ?? 21 }) },
    {
      name: 'calendar.move_event', connector: 'google',
      input: S({ calendar: { type: 'string', maxLength: 200 }, event_id: ID, start: TIME, end: TIME, notify_attendees: { type: 'boolean' } }, ['event_id', 'start', 'end']),
      description: 'Moves an event the owner organizes to a free time. Verified by reading the event back and checking nothing else is at the new time.',
      async authorize(g, i) {
        const cal = calendarOf(g, i);
        const e = await g.event(cal, i.event_id);
        const others = (e.attendees || []).filter((a) => !a.self && !a.resource);
        if (!e.organizer?.self && others.length) throw new ApiError(`"${e.summary}" is organized by ${e.organizer?.email || 'someone else'}: ask them to move it instead of changing it.`);
        const s = Date.parse(i.start), en = Date.parse(i.end);
        if (!(en > s)) throw new ApiError('the new end must be after the new start');
        const clash = await g.busy(s, en, { except: e.id });
        if (clash.length) throw new ApiError(`the new time overlaps "${clash[0].summary}"`);
        return { category: 'calendar.change', domain: 'calendar.google.com',
          summary: `Move "${e.summary || 'event'}" from ${new Date(ms(e.start)).toISOString()} to ${new Date(s).toISOString()}${others.length ? `, telling ${others.length} attendee(s)` : ''}` };
      },
      key: (i) => ({ event: i.event_id, start: i.start, end: i.end }),
      async run(g, i) {
        const cal = calendarOf(g, i);
        const send = i.notify_attendees === false ? 'none' : 'all';
        const e = await g.cal('PATCH', `/calendars/${encodeURIComponent(cal)}/events/${encodeURIComponent(i.event_id)}?sendUpdates=${send}`,
          { start: { dateTime: new Date(Date.parse(i.start)).toISOString() }, end: { dateTime: new Date(Date.parse(i.end)).toISOString() } });
        return { event_id: e.id, calendar: cal, start: e.start, end: e.end, updated: e.updated };
      },
      async verify(g, i) {
        const e = await g.event(calendarOf(g, i), i.event_id);
        const at = ms(e.start) === Date.parse(i.start) && ms(e.end) === Date.parse(i.end) && e.status !== 'cancelled';
        const clash = at ? await g.busy(Date.parse(i.start), Date.parse(i.end), { except: e.id }) : [];
        return { ok: at && !clash.length, detail: !at ? `the event is at ${e.start?.dateTime || e.start?.date}` : clash.length ? `it now overlaps "${clash[0].summary}"` : `"${e.summary}" is at ${i.start} with nothing else then`,
          evidence: { event_id: e.id, start: e.start, end: e.end, updated: e.updated } };
      },
      async reconcile(g, i) {
        const e = await g.event(calendarOf(g, i), i.event_id);
        return ms(e.start) === Date.parse(i.start) ? { outcome: 'happened', result: { event_id: e.id, start: e.start, end: e.end }, evidence: e.updated } : { outcome: 'not_happened', evidence: `still at ${e.start?.dateTime}` };
      },
    },
    {
      name: 'calendar.create_event', connector: 'google',
      input: S({ calendar: { type: 'string', maxLength: 200 }, summary: { type: 'string', maxLength: 300 }, start: TIME, end: TIME, description: { type: 'string', maxLength: 4000 } }, ['summary', 'start', 'end']),
      description: 'Adds an event (a study session, a reminder block) to the owner\'s calendar at a free time. Verified by reading it back.',
      async authorize(g, i) {
        const s = Date.parse(i.start), en = Date.parse(i.end);
        if (!(en > s)) throw new ApiError('the end must be after the start');
        // Its own event from an interrupted attempt is not a clash: the journal settles that one.
        const marker = short({ summary: i.summary, start: i.start, end: i.end, cal: calendarOf(g, i) });
        const clash = await g.busy(s, en, { except: (e) => e.extendedProperties?.private?.operator === marker });
        if (clash.length) throw new ApiError(`that time overlaps "${clash[0].summary}"`);
        return { category: 'calendar.change', domain: 'calendar.google.com', summary: `Add "${i.summary}" to the calendar at ${new Date(s).toISOString()}` };
      },
      key: (i) => ({ summary: i.summary, start: i.start, end: i.end }),
      async run(g, i) {
        const cal = calendarOf(g, i);
        const marker = short({ summary: i.summary, start: i.start, end: i.end, cal });
        const e = await g.cal('POST', `/calendars/${encodeURIComponent(cal)}/events`, { summary: i.summary, description: i.description ? `${i.description}\n\n(Added by Operator)` : 'Added by Operator',
          start: { dateTime: new Date(Date.parse(i.start)).toISOString() }, end: { dateTime: new Date(Date.parse(i.end)).toISOString() },
          extendedProperties: { private: { operator: marker } } });
        return { event_id: e.id, calendar: cal, marker, html_link: e.htmlLink || null };
      },
      async verify(g, i, r) {
        const e = await g.event(r.calendar, r.event_id);
        const ok = e.status !== 'cancelled' && ms(e.start) === Date.parse(i.start) && ms(e.end) === Date.parse(i.end);
        return { ok, detail: ok ? `"${e.summary}" is on the calendar at ${i.start}` : 'the event is not where it was put', evidence: { event_id: e.id, start: e.start, end: e.end } };
      },
      async reconcile(g, i) {
        const cal = calendarOf(g, i);
        const marker = short({ summary: i.summary, start: i.start, end: i.end, cal });
        const found = await g.events(cal, Date.parse(i.start) - 60000, Date.parse(i.end) + 60000, `&privateExtendedProperty=${encodeURIComponent(`operator=${marker}`)}`);
        return found[0] ? { outcome: 'happened', result: { event_id: found[0].id, calendar: cal, marker } } : { outcome: 'not_happened' };
      },
    },
    { name: 'gmail.thread', connector: 'google', read: true, input: S({ thread_id: ID }),
      description: 'A Gmail conversation: every message with sender, recipients, date and text.', run: (g, i) => g.thread(i.thread_id) },
    { name: 'gmail.search', connector: 'google', read: true, input: S({ q: { type: 'string', maxLength: 500 }, max: { type: 'integer', minimum: 1, maximum: 50 } }, ['q']),
      description: 'Searches Gmail with Gmail\'s query syntax (from:, to:, subject:, newer_than:2d, in:sent ...).', run: (g, i) => g.search(i.q, i.max || 20) },
    {
      name: 'gmail.send_reply', connector: 'google',
      input: S({ thread_id: ID, body: { type: 'string', maxLength: 20000 }, to: { type: 'string', maxLength: 300 } }, ['thread_id', 'body']),
      description: 'Replies in a Gmail conversation, to its last sender (or another person already in it). Verified in the Sent folder; the engine then watches for a bounce and for the answer.',
      async authorize(g, i) {
        const t = await g.thread(i.thread_id);
        const last = [...t.messages].reverse().find((m) => !m.mine);
        if (!last) throw new ApiError('nobody but the owner has written in this conversation');
        const people = new Set(t.messages.flatMap((m) => [m.from, m.reply_to, ...m.to.split(','), ...m.cc.split(',')]).map(addressOf).filter((a) => a.includes('@')));
        const to = i.to ? addressOf(i.to) : addressOf(last.reply_to || last.from);
        if (!people.has(to)) throw new ApiError(`${to} is not in this conversation: replies go only to people already in it`);
        return { category: 'send', domain: domainOf(to), summary: `Reply to ${to} about "${last.subject}": ${i.body.replace(/\s+/g, ' ').slice(0, 200)}` };
      },
      key: (i) => ({ thread: i.thread_id, body: i.body, to: i.to || null }),
      async run(g, i) {
        const t = await g.thread(i.thread_id);
        const last = [...t.messages].reverse().find((m) => !m.mine);
        const subject = /^re:/i.test(last.subject) ? last.subject : `Re: ${last.subject}`;
        const sent = await g.send({ to: i.to || last.reply_to || last.from, subject, body: i.body, inReplyTo: last.message_id, references: last.references, threadId: t.id, key: short(i) });
        return { ...sent, to: addressOf(i.to || last.reply_to || last.from), replied_to: last.id, sent_after: last.date };
      },
      verify: (g, i, r) => g.verifySent(r.id, { threadId: i.thread_id }),
      async reconcile(g, i) {
        const t = await g.thread(i.thread_id);
        const want = i.body.replace(/\s+/g, ' ').trim().slice(0, 60);
        const m = t.messages.find((x) => x.mine && x.text.replace(/\s+/g, ' ').includes(want));
        return m ? { outcome: 'happened', result: { id: m.id, thread_id: t.id, to: addressOf(m.to) }, evidence: m.message_id } : { outcome: 'not_happened', evidence: 'no such reply in the conversation' };
      },
    },
    {
      name: 'gmail.send', connector: 'google',
      input: S({ to: { type: 'string', maxLength: 300, pattern: '^[^\\s<>,;]+@[^\\s<>,;]+$' }, subject: { type: 'string', maxLength: 300 }, body: { type: 'string', maxLength: 20000 } }),
      description: 'Sends a new email (a refund request to a merchant, a follow-up). Verified in the Sent folder.',
      authorize: (g, i) => ({ category: 'send', domain: domainOf(i.to), summary: `Email ${i.to}: "${i.subject}": ${i.body.replace(/\s+/g, ' ').slice(0, 200)}` }),
      key: (i) => ({ to: i.to, subject: i.subject, body: i.body }),
      async run(g, i) { return { ...(await g.send({ to: i.to, subject: i.subject, body: i.body, key: short(i) })), to: i.to.toLowerCase() }; },
      verify: (g, i, r) => g.verifySent(r.id),
      async reconcile(g, i) {
        const hits = await g.search(`in:sent to:${i.to} subject:"${i.subject.replace(/"/g, '')}" newer_than:3d`, 5);
        return hits[0] ? { outcome: 'happened', result: { id: hits[0].id, thread_id: hits[0].thread_id, to: i.to.toLowerCase() } } : { outcome: 'not_happened' };
      },
    },
  ];
}

export const _test = { addressOf, domainOf, b64url, unb64url };
