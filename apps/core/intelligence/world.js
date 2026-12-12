// Keeps the personal world model current from what the connectors bring in: the owner, their
// courses (Canvas), the people they correspond with (Gmail), their projects (GitHub), their
// trips (calendar and booking mail) and the profile they wrote in connectors.json. Only entities
// whose facts changed are written, so mention counts reflect real activity, and nothing the owner
// confirmed is overwritten (the daemon enforces that).
import { clip, DAY, hash } from './common.js';

const STATE_KEY = 'intel:world';
const MAX_WRITES = 120;

const courseOf = (it) => it.data?.course || (it.source === 'canvas' ? /^([^:]{2,80}):/.exec(it.title)?.[1] : null);
const repoOf = (it) => it.source === 'github' ? /^(?:checks|review|assigned):([^#]+)#/.exec(it.external_id || '')?.[1] || null : null;

/** The entity writes the current items imply, keyed by type:name. */
export function deriveEntities(items, { profile = {}, now = Date.now() } = {}) {
  const out = new Map();
  const put = (spec) => out.set(`${spec.type}:${(spec.key || spec.name).toLowerCase()}`, spec);
  const me = { type: 'person', key: 'me', name: profile.name || 'Me', importance: 1, summary: 'The owner',
    attrs: Object.fromEntries(Object.entries({ university: profile.university, program: profile.program, year: profile.year, location: profile.location, timezone: profile.timezone })
      .filter(([, v]) => v != null && v !== '')) };
  put(me);
  for (const g of profile.goals || []) put({ type: 'goal', name: clip(g, 200), importance: 0.8, relations: [{ predicate: 'has_goal', direction: 'in', to: { type: 'person', key: 'me', name: me.name } }] });
  for (const s of profile.skills || []) put({ type: 'skill', name: clip(s, 100), importance: 0.5, relations: [{ predicate: 'has_skill', direction: 'in', to: { type: 'person', key: 'me', name: me.name } }] });
  for (const s of profile.interests || []) put({ type: 'interest', name: clip(s, 100), importance: 0.5, relations: [{ predicate: 'interested_in', direction: 'in', to: { type: 'person', key: 'me', name: me.name } }] });
  if (profile.university) put({ type: 'organization', name: clip(profile.university, 200), importance: 0.8, attrs: { kind: 'university' }, relations: [{ predicate: 'studies_at', direction: 'in', to: { type: 'person', key: 'me', name: me.name } }] });

  const courses = new Map(), people = new Map(), repos = new Map();
  for (const it of items) {
    const course = courseOf(it);
    if (course) {
      const c = courses.get(course) || { open: 0, next: null, done: 0, missing: 0 };
      if (it.kind === 'deadline') {
        if (it.status === 'open' && it.due_at && it.due_at > now) { c.open++; c.next = Math.min(c.next ?? Infinity, it.due_at); }
        if (it.status === 'done') c.done++;
        if (it.data?.missing) c.missing++;
      }
      courses.set(course, c);
    }
    if (it.kind === 'followup' && it.data?.from) {
      const p = people.get(it.data.from) || { threads: 0, open: 0, last: 0 };
      p.threads++; if (it.status === 'open') p.open++; p.last = Math.max(p.last, it.created_at || 0);
      people.set(it.data.from, p);
    }
    const repo = repoOf(it);
    if (repo) {
      const r = repos.get(repo) || { failing: 0, reviews: 0, assigned: 0 };
      if (it.status === 'open') { if (it.external_id.startsWith('checks:')) r.failing++; else if (it.external_id.startsWith('review:')) r.reviews++; else r.assigned++; }
      repos.set(repo, r);
    }
    if (it.kind === 'travel' && it.status !== 'dismissed' && it.due_at && it.due_at > now - DAY) {
      const end = it.data?.end || it.due_at;
      put({ type: 'trip', key: `trip:${it.source}:${it.external_id || it.id}`, name: clip(it.title, 200), importance: 0.7,
        attrs: { start: it.due_at, end, location: it.data?.location || null, mode: it.data?.travel || null, item_id: it.id },
        relations: [{ predicate: 'travels', direction: 'in', to: { type: 'person', key: 'me', name: me.name } }] });
    }
  }
  for (const [name, c] of courses) {
    put({ type: 'course', name: clip(name, 200), importance: Math.min(0.95, 0.6 + 0.05 * c.open + 0.1 * c.missing),
      attrs: { open_deadlines: c.open, next_deadline: c.next === Infinity ? null : c.next, completed: c.done, missing: c.missing },
      relations: [{ predicate: 'takes', direction: 'in', to: { type: 'person', key: 'me', name: me.name } }] });
  }
  for (const [name, p] of people) {
    put({ type: 'person', name: clip(name, 200), importance: Math.min(0.85, 0.35 + 0.05 * p.threads),
      attrs: { threads: p.threads, awaiting_reply: p.open, last_contact: p.last || null },
      relations: [{ predicate: 'corresponds_with', direction: 'in', to: { type: 'person', key: 'me', name: me.name } }] });
  }
  for (const [name, r] of repos) {
    put({ type: 'project', key: `github:${name.toLowerCase()}`, name, importance: Math.min(0.9, 0.5 + 0.1 * (r.failing + r.assigned)),
      attrs: { repo: name, failing_checks: r.failing, reviews_requested: r.reviews, assigned: r.assigned },
      relations: [{ predicate: 'works_on', direction: 'in', to: { type: 'person', key: 'me', name: me.name } }] });
  }
  return out;
}

/** Writes what changed since the last sync. Returns how many entities were written. */
export async function syncWorld(ctx) {
  const items = await ctx.items({ status: ['open', 'accepted', 'done'], limit: 500 });
  const wanted = deriveEntities(items, { profile: ctx.config.profile || {}, now: ctx.now });
  const saved = (await ctx.call('kv.get', { key: STATE_KEY }).catch(() => null))?.value || {};
  const next = {};
  let written = 0;
  for (const [key, spec] of wanted) {
    const h = hash(spec);
    next[key] = h;
    if (saved[key] === h) continue;
    if (written >= MAX_WRITES) { delete next[key]; continue; } // the rest on the next pass
    try {
      await ctx.call('world.upsert', { ...spec, source: 'intelligence' });
      written++;
    } catch (e) {
      delete next[key];
      ctx.log(`World model: could not record ${key}: ${e.message}`);
    }
  }
  await ctx.call('kv.set', { key: STATE_KEY, value: next });
  return written;
}
