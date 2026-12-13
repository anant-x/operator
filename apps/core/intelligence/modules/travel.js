// Travel management: trips from the calendar and travel emails, what each needs before it
// starts (a prepared checklist, somewhere to stay for multi-day trips), and documents in the
// world model that expire too close to a trip.
//
// Missing accommodation is resolved by a booking confirmation, never by a shortlist. Where the
// owner allows bookings and sets a nightly limit (intelligence.travel.allowBooking, maxNightly,
// currency), Operator researches and then books in the owner's signed-in browser, within the
// limit for the trip's nights; it is a purchase, so the owner approves each booking, and no
// standing rule can cover one whose merchant is not yet known. The confirmation must then arrive
// (in the owner's mail or in imported items) before the trip starts.
import { clip, DAY, fingerprint, fmtWhen, HOUR } from '../common.js';

const STAY = /\b(hotel|hostel|airbnb|booking\.com|accommodation|reservation at|check-in at|lodging|inn|resort)\b/i;
const BOOKED = /\b(booking|booked|reservation|reserved|confirmation|confirmed|itinerary)\b/i;
const GENERIC = new Set(['trip', 'travel', 'flight', 'train', 'conference', 'weekend', 'visit', 'vacation', 'holiday', 'meeting', 'business', 'return', 'from', 'with']);
/** Where a trip goes, as words a booking for it would mention ("Conference in Lisbon" → lisbon). */
const placeWords = (t) => [...new Set(`${t.title} ${t.data?.location || ''}`.toLowerCase().split(/[^a-zà-ÿ]+/).filter((w) => w.length >= 4 && !GENERIC.has(w)))];

/**
 * Evidence that somewhere to stay is booked for the trip: a booking confirmation that mentions
 * where the trip goes, imported since Operator started on it or found in the owner's mail.
 * Pending until the trip starts; a trip that starts without one was not resolved.
 */
export async function stayConfirmation(ctx, { problem, plan = {} }) {
  const ev = problem.evidence || {};
  const since = (plan.started_at || ctx.now) - HOUR;
  const items = await ctx.items({ status: ['open', 'accepted', 'snoozed', 'done'] });
  const trip = items.find((i) => i.id === ev.item);
  const places = trip ? placeWords(trip) : String(ev.location || '').toLowerCase().split(/[^a-zà-ÿ]+/).filter((w) => w.length >= 4 && !GENERIC.has(w));
  const about = (text) => STAY.test(text) && BOOKED.test(text) && (!places.length || places.some((w) => text.toLowerCase().includes(w)));
  const item = items.find((i) => i.id !== ev.item && i.kind !== 'travel' && (i.created_at || 0) >= since && about(`${i.title} ${i.detail || ''} ${i.data?.location || ''}`));
  if (item) return { ok: true, detail: `booked: ${clip(item.title, 160)}` };
  if (ctx.actions?.usable('gmail.search')) {
    const days = Math.max(1, Math.ceil((ctx.now - since) / DAY));
    const q = `newer_than:${days}d (booking OR reservation OR confirmation)${places.length ? ` (${places.map((w) => `"${w}"`).join(' OR ')})` : ''}`;
    const hits = (await ctx.actions.run('gmail.search', { q, max: 10 }, {}).catch(() => ({ result: [] }))).result || [];
    const m = hits.find((h) => (h.date || 0) >= since && about(`${h.subject || ''} ${h.snippet || ''} ${h.from || ''}`));
    if (m) return { ok: true, detail: `booking confirmed by ${clip(m.from, 80)}: ${clip(m.subject, 120)}` };
  }
  if (ctx.now >= (ev.start || Infinity)) return { ok: false, detail: 'the trip started without a booking confirmation' };
  return { ok: false, detail: 'no booking confirmation yet', pending: true };
}

export default {
  name: 'travel', area: 'travel', intervalMs: 60 * 60000, monitorMs: 14 * DAY,

  async detect(ctx) {
    const now = ctx.now;
    const objective = await ctx.objectiveFor('travel');
    const items = await ctx.items({ status: ['open', 'accepted', 'snoozed', 'done'] });
    const trips = items.filter((i) => i.kind === 'travel' && i.status !== 'done' && i.due_at > now && i.due_at < now + 21 * DAY);
    const docs = await ctx.entities({ types: ['document'], limit: 100 });
    const out = [];
    for (const t of trips) {
      const end = Number(t.data?.end) || t.due_at;
      if (t.due_at - now < 7 * DAY) {
        out.push({ fingerprint: fingerprint('travel', 'prepare', t.id), kind: t.due_at - now < 2 * DAY ? 'risk' : 'problem', title: `Get ready for ${clip(t.title, 150)}`,
          detail: `Starts ${fmtWhen(t.due_at)}${t.data?.location ? ' from ' + t.data.location : ''}.`, importance: 0.7, due_at: t.due_at - 12 * HOUR, item_id: t.id,
          objective_id: objective?.id, evidence: { item: t.id, start: t.due_at, end, location: t.data?.location || null, travel: t.data?.travel || null } });
      }
      // Several days away with nothing that looks like a place to stay in that window.
      if (end - t.due_at >= DAY) {
        // A booking in the trip's window counts only if it mentions where the trip goes (when the
        // trip says): a hotel in Porto does not house a trip to Lisbon the same week.
        const places = placeWords(t);
        const stay = items.some((i) => {
          const text = `${i.title} ${i.detail || ''} ${i.data?.location || ''}`;
          return i.id !== t.id && i.kind !== 'travel' && STAY.test(text) && (i.due_at || 0) >= t.due_at - 2 * DAY && (i.due_at || 0) <= end
            && (!places.length || places.some((w) => text.toLowerCase().includes(w)));
        });
        if (!stay) {
          out.push({ fingerprint: fingerprint('travel', 'stay', t.id), kind: 'risk', title: `No accommodation found for ${clip(t.title, 150)}`,
            detail: `${fmtWhen(t.due_at)} to ${fmtWhen(end)}${t.data?.location ? ', ' + t.data.location : ''}.`, importance: 0.65, due_at: t.due_at - 3 * DAY, item_id: t.id,
            objective_id: objective?.id, evidence: { item: t.id, start: t.due_at, end, location: t.data?.location || null } });
        }
      }
      // Passports and visas the owner recorded, expiring within six months of the trip.
      for (const d of docs) {
        const exp = Date.parse(d.attrs?.expires || '');
        if (!/passport|visa|id card|licen[cs]e/i.test(d.name) || !exp || exp > t.due_at + 183 * DAY) continue;
        out.push({ fingerprint: fingerprint('travel', 'document', d.id, t.id), kind: 'risk', title: `${d.name} expires ${new Date(exp).toDateString()}, close to ${clip(t.title, 80)}`,
          detail: 'Many countries need six months of validity at entry.', importance: 0.85, due_at: t.due_at - 14 * DAY, entity_ids: [d.id], item_id: t.id,
          objective_id: objective?.id, evidence: { document: d.name, expires: d.attrs.expires, trip: t.title, start: t.due_at } });
      }
    }
    return out;
  },

  checks: { confirmation: stayConfirmation },

  async plan(pb, ctx) {
    const what = pb.fingerprint.split(':')[1];
    const cfg = ctx?.moduleConfig('travel') || {};
    if (what === 'stay') {
      const ev = pb.evidence || {};
      const nights = Math.max(1, Math.round(((ev.end || 0) - (ev.start || 0)) / DAY));
      const currency = String(cfg.currency || 'USD').toUpperCase();
      const cap = Number(cfg.maxNightly) > 0 ? Math.round(cfg.maxNightly * nights * 100) / 100 : 0;
      const until = Math.max(6, ((ev.start || ctx?.now || 0) - (ctx?.now || 0)) / HOUR);
      const book = cfg.allowBooking && cap ? [{
        id: 'book_stay', title: `Book somewhere to stay, ${nights} night${nights > 1 ? 's' : ''} for at most ${currency} ${cap}`, category: 'purchase',
        confidence: 0.6, risk: 0.35, value_minutes: 60, spend: { amount: cap, currency }, sequential: true,
        steps: [{ ref: 'stay', kind: 'research', goal: `Find three good places to stay for "{{title}}" ({{detail}}), near where the owner will be, for ${nights} night(s), each at most ${currency} ${cap} in total including taxes and fees, preferring free cancellation. Write STAY.md ending with exactly one recommendation and the page to book it on.` },
          { ref: 'book', kind: 'browser', goal: `In the owner's signed-in browser, book the place STAY.md recommends for the trip's dates. The total must not exceed ${currency} ${cap}; choose free cancellation where offered. Stop without booking if the price at checkout is higher, if it asks for card details that are not already saved, or for a password. Finish with the confirmation number the site shows.` }],
        verify: [{ type: 'tasks' }],
        resolves: [{ type: 'confirmation' }], settle_hours: until,
        skill: { id: 'travel.book_stay', name: 'Book accommodation for a trip', prerequisites: ['the owner\'s approval and nightly limit', 'a signed-in browser with a saved payment method'] } }] : [];
      return [...book, { id: 'find_stay', title: 'Shortlist places to stay (no booking)', category: 'prepare', confidence: 0.7, risk: 0.05, value_minutes: 40,
        steps: [{ ref: 'stay', kind: 'research', goal: 'Find three good places to stay for "{{title}}" ({{detail}}), near where the owner will be, with prices and cancellation terms. Write STAY.md with a recommendation and add a commitment to book by a sensible date. Do not book or pay for anything.' }],
        verify: [{ type: 'tasks' }, { type: 'file', ref: 'stay', pattern: '^STAY\\.md$' }],
        // A shortlist prepares the decision; the booking confirmation resolves the problem.
        resolves: [{ type: 'confirmation' }], prepared_days: Math.max(1, Math.ceil(until / 24)),
        skill: { id: 'travel.find_stay', name: 'Shortlist accommodation for a trip' } }];
    }
    if (what === 'document') {
      return [{ id: 'renew_document', title: 'Find out how and how fast to renew the document', category: 'prepare', confidence: 0.75, risk: 0.05, value_minutes: 30,
        steps: [{ ref: 'renew', kind: 'research', goal: '{{title}}. Find the official renewal process, processing times (including expedited options) and the entry rules of the destination. Write RENEWAL.md and add a commitment to start the renewal in time.' }],
        verify: [{ type: 'tasks' }, { type: 'file', ref: 'renew', pattern: '^RENEWAL\\.md$' }, { type: 'commitments', min: 1 }],
        skill: { id: 'travel.renew_document', name: 'Renew a travel document in time' } }];
    }
    return [{ id: 'trip_checklist', title: 'Prepare a trip checklist: documents, getting there, weather, packing', category: 'prepare', confidence: 0.8, risk: 0.05, value_minutes: 25,
      steps: [{ ref: 'trip', kind: 'research', goal: 'Prepare the owner for "{{title}}" ({{detail}}): documents and bookings to have at hand, when to leave and how to get to the departure point, the weather at the destination, and a packing list. Write TRIP.md and add a commitment for leaving on time.' }],
      verify: [{ type: 'tasks' }, { type: 'file', ref: 'trip', pattern: '^TRIP\\.md$' }],
      skill: { id: 'travel.trip_checklist', name: 'Get ready for a trip' } }];
  },
};
