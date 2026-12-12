// Shared helpers for the intelligence layer: time, fingerprints, templates, the context modules
// read the world through, and the verification checks every solution is held to.
import { createHash } from 'node:crypto';
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
export const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
export const hash = (v) => createHash('sha1').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex').slice(0, 16);
export const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
export const fmtWhen = (ms) => (ms ? new Date(ms).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'no date');

/** A stable fingerprint: the module and the parts that identify the situation, not its wording. */
export function fingerprint(module, ...parts) {
  const key = parts.map((p) => String(p ?? '').toLowerCase().trim()).join(':');
  return `${module}:${key.length > 120 ? hash(key) : key}`;
}

/** {{title}}, {{due}}, {{evidence.url}} … filled from a problem; unknown fields become empty. */
export function render(template, problem) {
  const fields = { ...problem, due: problem.due_at ? iso(problem.due_at) : 'no fixed date', due_human: fmtWhen(problem.due_at) };
  return String(template ?? '').replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, path) => {
    const v = path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), fields);
    return v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  });
}

/** Steps with their goals rendered for one problem. */
export const renderSteps = (steps, problem) => steps.map((s) => ({ ...s, goal: render(s.goal, problem), ...(s.input ? { input: JSON.parse(render(JSON.stringify(s.input), problem)) } : {}) }));

/** The reverse, for learning: the problem's own words in concrete steps become placeholders. */
export function generalize(text, problem) {
  let out = String(text);
  for (const [k, v] of [['title', problem.title], ['due', problem.due_at ? iso(problem.due_at) : null], ['detail', problem.detail]]) {
    if (v && String(v).length >= 6) out = out.split(String(v)).join(`{{${k}}}`);
  }
  return out;
}

/** Where the tool agent keeps a task's files (see toolAgent.js). */
const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'your', 'my', 'keep', 'never', 'what', 'matters', 'answer', 'miss', 'deadline', 'commitment', 'healthy', 'computer', 'operator', 'inbox']);

/** How much a text is about the owner's goals and interests: 0..1. */
export function relevance(text, keywords) {
  if (!keywords?.size) return 0;
  const words = new Set(String(text).toLowerCase().split(/[^a-z0-9+#]+/).filter((w) => w.length >= 3));
  let hits = 0;
  for (const w of words) if (keywords.has(w)) hits++;
  return Math.min(1, hits / 3);
}

export const workspaceOf = (home, taskId) => join(home || homedir(), '.operator', 'workspaces', String(taskId).replace(/[^\w-]/g, ''));

/**
 * What modules read the owner's world through. Daemon reads are cached for one engine tick,
 * so twelve modules looking at the same items cost one query.
 */
export class Context {
  constructor({ client, router = null, config = {}, home = homedir(), now = Date.now, fs = null, log = () => {} }) {
    Object.assign(this, { client, router, config, home, nowFn: now, log, fs });
    this.cache = new Map();
  }
  get now() { return this.nowFn(); }
  reset() { this.cache.clear(); }
  async cached(key, fn) {
    if (!this.cache.has(key)) this.cache.set(key, fn().catch((e) => { this.cache.delete(key); throw e; }));
    return this.cache.get(key);
  }
  call(method, params = {}) { return this.client.call(method, params); }
  items(q = {}) { return this.cached('items:' + JSON.stringify(q), () => this.call('item.list', { limit: 500, ...q })); }
  tasks(q = {}) { return this.cached('tasks:' + JSON.stringify(q), () => this.call('task.list', { limit: 500, ...q })); }
  entities(q = {}) { return this.cached('world:' + JSON.stringify(q), () => this.call('world.search', { limit: 100, ...q })); }
  objectives() { return this.cached('objectives', () => this.call('objective.list', { status: ['active'] })); }
  problems(q = {}) { return this.cached('problems:' + JSON.stringify(q), () => this.call('problem.list', { limit: 500, ...q })); }
  moduleConfig(name) { return this.config[name] || {}; }
  /** Writes a report Operator made itself (not an agent) next to the owner's other Operator files. */
  async report(problem, text) {
    const dir = join(this.home, '.operator', 'reports');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, `${String(problem.id).replace(/[^\w-]/g, '')}.md`);
    await writeFile(path, text, { mode: 0o600 });
    return path;
  }
  /**
   * Records a saving that showed up in the owner's data (a refund, a subscription that stopped),
   * once per key however often the detector sees it.
   */
  async saving(key, { module, money = 0, minutes = 0, data = {} }) {
    const seen = (await this.call('kv.get', { key: 'intel:savings' }).catch(() => null))?.value || {};
    if (seen[key]) return false;
    seen[key] = this.now;
    await this.call('kv.set', { key: 'intel:savings', value: seen });
    await this.call('outcome.record', { kind: 'saving', module, money_saved: money, minutes_saved: minutes, data: { key, ...data } });
    return true;
  }
  /**
   * The owner as the world model knows them: goals, skills, interests, courses and preferences,
   * as text for agents and as keywords for relevance scoring.
   */
  profile() {
    return this.cached('profile', async () => {
      const types = ['goal', 'skill', 'interest', 'course', 'organization', 'preference', 'circumstance'];
      const [entities, objectives] = await Promise.all([this.entities({ types, limit: 80 }).catch(() => []), this.objectives().catch(() => [])]);
      const lines = [];
      for (const o of objectives) lines.push(`Objective (${o.area}, priority ${o.priority}): ${o.title}`);
      for (const e of entities) lines.push(`${e.type}: ${e.name}${e.summary ? ' — ' + clip(e.summary, 160) : ''}`);
      const extra = (this.config.profile?.keywords || []).map(String);
      const words = new Set([...entities.flatMap((e) => [e.name, ...(e.attrs?.keywords || [])]), ...objectives.map((o) => o.title), ...extra]
        .flatMap((t) => String(t).toLowerCase().split(/[^a-z0-9+#]+/)).filter((w) => w.length >= 3 && !STOP.has(w)));
      return { text: lines.join('\n') || '(the owner has not described their goals yet)', keywords: words, entities, objectives };
    });
  }
  /** The objective of an area with the highest priority (problems found for it serve it). */
  async objectiveFor(area) {
    const list = await this.objectives().catch(() => []);
    return list.find((o) => o.area === area || (o.generators || []).some((g) => g.module === area)) || null;
  }
}

// ---------------------------------------------------------------------------- verification

/**
 * Checks a solution must pass before a problem counts as resolved. Each returns
 * {ok, check, detail}. The agents' own claims are never enough: tasks must be completed and
 * independently verified, and the change must be visible in the world.
 */
export const CHECKS = {
  /** Every task of the solution completed, and none was rejected by the independent checker. */
  async tasks(ctx, { tasks }) {
    const bad = tasks.filter((t) => t.status !== 'completed' || t.verified === false);
    return { ok: tasks.length > 0 && !bad.length, check: 'tasks', detail: bad.length ? `${bad.length} of ${tasks.length} tasks did not complete verified: ${bad.map((t) => `${t.status}${t.verified === false ? ' (unverified)' : ''}`).join(', ')}` : `${tasks.length} completed` };
  },
  /** A file the step was asked to produce exists in its workspace and is not trivially short. */
  async file(ctx, { tasks, plan }, spec) {
    const task = tasks.find((t) => t.id === plan.task_refs?.[spec.ref]) || tasks[0];
    if (!task) return { ok: false, check: 'file', detail: 'no task' };
    const dir = workspaceOf(ctx.home, task.id);
    const re = new RegExp(spec.pattern, 'i');
    try {
      for (const name of await readdir(dir)) {
        if (!re.test(name)) continue;
        const s = await stat(join(dir, name));
        if (s.size >= (spec.minBytes ?? 80)) return { ok: true, check: 'file', detail: `${name} (${s.size} bytes)` };
      }
    } catch { /* no workspace */ }
    return { ok: false, check: 'file', detail: `no ${spec.pattern} in the workspace of ${task.id}` };
  },
  /** The situation the detector saw is gone when it looks again. */
  async gone(ctx, { problem, module }) {
    ctx.reset();
    const again = await module.detect(ctx).catch((e) => { throw Error(`could not re-check: ${e.message}`); });
    const still = again.some((c) => c.fingerprint === problem.fingerprint);
    return { ok: !still, check: 'gone', detail: still ? 'the detector still sees it' : 'no longer detected' };
  },
  /** The item behind the problem was dealt with at its source. */
  async item_done(ctx, { problem }) {
    if (!problem.item_id) return { ok: false, check: 'item_done', detail: 'no item' };
    const list = await ctx.call('item.list', { status: ['done', 'accepted'], limit: 500 });
    const ok = list.some((i) => i.id === problem.item_id);
    return { ok, check: 'item_done', detail: ok ? 'done at the source' : 'still open' };
  },
  /** An action Operator ran itself reported success (and was journaled as succeeded). */
  async local(ctx, { plan }) {
    const r = plan.local_result;
    return { ok: r?.ok === true, check: 'local', detail: r ? clip(r.detail || (r.ok ? 'done' : 'failed'), 300) : 'did not run' };
  },
  /** The report the action wrote exists and has content. */
  async report(ctx, { plan }, spec) {
    const path = plan.local_result?.path;
    if (!path) return { ok: false, check: 'report', detail: 'no report written' };
    const s = await stat(path).catch(() => null);
    const ok = Boolean(s && s.size >= (spec.minBytes ?? 200));
    return { ok, check: 'report', detail: ok ? `${path} (${s.size} bytes)` : `${path} is missing or too short` };
  },
  /** The agent recorded at least `min` commitments (milestones, follow-ups) for the owner. */
  async commitments(ctx, { tasks }, spec) {
    const items = await ctx.call('item.list', { status: ['open', 'done'], limit: 500 });
    const ids = new Set(tasks.map((t) => t.id));
    const n = items.filter((i) => ids.has(i.task_id) || ids.has(String(i.source).replace(/^task:/, ''))).length;
    return { ok: n >= (spec.min ?? 1), check: 'commitments', detail: `${n} commitments recorded` };
  },
};

export async function runChecks(ctx, specs, args) {
  const results = [];
  for (const spec of specs) {
    const fn = CHECKS[spec.type];
    if (!fn) { results.push({ ok: false, check: spec.type, detail: 'unknown check' }); continue; }
    try { results.push(await fn(ctx, args, spec)); } catch (e) { results.push({ ok: false, check: spec.type, detail: e.message }); }
  }
  return { ok: results.length > 0 && results.every((r) => r.ok), results };
}
