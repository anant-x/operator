// Travel management: trips from the calendar and travel emails, what each needs before it
// starts (a prepared checklist, somewhere to stay for multi-day trips), and documents in the
// world model that expire too close to a trip.
import { clip, DAY, fingerprint, fmtWhen, HOUR } from '../common.js';

const STAY = /\b(hotel|hostel|airbnb|booking\.com|accommodation|reservation at|check-in at|lodging|inn|resort)\b/i;
const GENERIC = new Set(['trip', 'travel', 'flight', 'train', 'conference', 'weekend', 'visit', 'vacation', 'holiday', 'meeting', 'business', 'return', 'from', 'with']);
/** Where a trip goes, as words a booking for it would mention ("Conference in Lisbon" → lisbon). */
const placeWords = (t) => [...new Set(`${t.title} ${t.data?.location || ''}`.toLowerCase().split(/[^a-zà-ÿ]+/).filter((w) => w.length >= 4 && !GENERIC.has(w)))];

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

  async plan(pb) {
    const what = pb.fingerprint.split(':')[1];
    if (what === 'stay') {
      return [{ id: 'find_stay', title: 'Shortlist places to stay (no booking)', category: 'prepare', confidence: 0.7, risk: 0.05, value_minutes: 40,
        steps: [{ ref: 'stay', kind: 'research', goal: 'Find three good places to stay for "{{title}}" ({{detail}}), near where the owner will be, with prices and cancellation terms. Write STAY.md with a recommendation and add a commitment to book by a sensible date. Do not book or pay for anything.' }],
        verify: [{ type: 'tasks' }, { type: 'file', ref: 'stay', pattern: '^STAY\\.md$' }],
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
