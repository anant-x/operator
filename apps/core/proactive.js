// Proactive engine: keeps the daemon's inbox current from the configured connectors, publishes
// connector.* events (which owner-defined automations turn into tasks, automatically or as
// suggestions), suggests next steps for close deadlines, sends desktop notifications for what
// needs the owner, and writes a daily briefing. Runs inside the agent host, so it works with the
// browser panel closed.
//
// Configuration: ~/.operator/connectors.json (no secrets; tokens come from the environment or
// the OS credential store):
//   { "github": {"enabled": true}, "canvas": {"baseUrl": "https://canvas.example.edu"},
//     "calendars": [{"name": "Personal", "url": "https://…/basic.ics"}],
//     "feeds": [{"name": "Internships", "url": "https://…/rss", "keywords": ["intern"]}],
//     "documents": {"paths": ["~/Documents/Inbox"]},
//     "briefing": {"hour": 8, "model": true},
//     "notifications": {"enabled": true, "quietHours": [22, 7], "dueSoonMinutes": 60},
//     "sync": {"url": "https://sync.example.com"} }   (device token: OPERATOR_SYNC_TOKEN or "sync")
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { calendarConnector, canvasConnector, documentsConnector, feedConnector, githubConnector } from './connectors/sources.js';
import { fmtDate } from './connectors/common.js';
import { systemNotifier } from './notify.js';

const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const SEEN_LIMIT = 4000;
const hash = (v) => createHash('sha1').update(JSON.stringify(v)).digest('hex').slice(0, 16);
const localDate = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const expandHome = (p, home) => String(p || '').replace(/^~(?=$|\/)/, home);

export async function loadProactiveConfig({ home = homedir(), env = process.env } = {}) {
  const file = join(env.OPERATOR_HOME || join(home, '.operator'), 'connectors.json');
  try { return JSON.parse(await readFile(file, 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw Error(`connectors.json is not valid JSON: ${e.message}`);
  }
}

/** Connectors that can run with this configuration and the available tokens; the rest become notes. */
export async function buildConnectors(config = {}, { resolveKey, home = homedir(), redact } = {}) {
  const connectors = [], notes = [];
  const attempt = (name, make) => { try { connectors.push(make()); } catch (e) { notes.push(`${name}: ${e.message}`); } };
  if (config.github?.enabled !== false) {
    const token = await resolveKey('github').catch(() => null);
    if (token) attempt('GitHub', () => githubConnector({ token, ...config.github }));
    else if (config.github) notes.push('GitHub: no token (set GITHUB_TOKEN or store one in the credential store as "github").');
  }
  if (config.canvas?.baseUrl) {
    const token = await resolveKey('canvas').catch(() => null);
    if (token) attempt('Canvas', () => canvasConnector({ token, ...config.canvas }));
    else notes.push('Canvas: no token (set CANVAS_TOKEN or store one as "canvas"). The extension still forwards Canvas assignments it syncs.');
  }
  if (config.calendars?.length) attempt('Calendar', () => calendarConnector({ calendars: config.calendars.map((c) => ({ ...c, path: c.path && expandHome(c.path, home) })) }));
  if (config.feeds?.length) attempt('Feeds', () => feedConnector({ feeds: config.feeds }));
  if (config.documents?.paths?.length) attempt('Documents', () => documentsConnector({ paths: config.documents.paths.map((p) => expandHome(p, home)), redact }));
  return { connectors, notes };
}

export class ProactiveEngine {
  /**
   * @param {object} o
   * @param {any} o.client                 daemon connection (agent role)
   * @param {any[]} [o.connectors]
   * @param {Function|null} [o.notify]     ({title, body, urgent}) => Promise<boolean>; null disables desktop notifications
   * @param {any} [o.router]               provider router, for a written briefing (optional)
   * @param {object} [o.config]            the connectors.json content (briefing, notifications)
   */
  constructor({ client, connectors = [], jobs = [], notify, router = null, config = {}, fetch: fetchImpl = globalThis.fetch, now = Date.now,
    tickMs = MIN, log = () => {} }) {
    this.client = client; this.connectors = connectors; this.jobs = jobs; this.router = router; this.config = config;
    this.fetch = fetchImpl; this.now = now; this.tickMs = tickMs; this.log = log;
    this.notify = notify === undefined ? systemNotifier() : notify;
    const n = config.notifications || {};
    this.notifyEnabled = n.enabled !== false && Boolean(this.notify);
    this.quietHours = Array.isArray(n.quietHours) && n.quietHours.length === 2 ? n.quietHours.map(Number) : null;
    this.dueSoonMs = (Number(n.dueSoonMinutes) || 60) * MIN;
    this.briefingHour = Number.isFinite(Number(config.briefing?.hour)) ? Number(config.briefing.hour) : 8;
    this.briefingModel = config.briefing?.model !== false;
    this.state = new Map(); // connector name -> {seen, nextAt, failures, status}
    this.notified = {};
    this.sent = []; // timestamps, for rate limiting
    this.timer = null; this.sub = null; this.running = null; this.stopped = false;
  }

  async start() {
    for (const c of this.connectors) {
      const saved = (await this.client.call('kv.get', { key: `proactive:seen:${c.name}` }).catch(() => null))?.value;
      this.state.set(c.name, { seen: saved && typeof saved === 'object' ? saved : {}, nextAt: 0, failures: 0, status: { state: 'starting' } });
    }
    for (const j of this.jobs) this.state.set(j.name, { nextAt: 0, failures: 0, status: { state: 'starting' } });
    this.notified = (await this.client.call('kv.get', { key: 'proactive:notified' }).catch(() => null))?.value || {};
    this.sub = await this.client.subscribe({ types: ['approval.requested', 'screen.signal', 'task.failed', 'item.created', 'briefing.requested', 'problem.failed', 'problem.recurred'] }, (e) => {
      this.onEvent(e).catch((err) => this.log('Notification failed: ' + err.message));
    }).catch(() => null);
    const loop = async () => {
      if (this.stopped) return;
      this.running = this.tick().catch((e) => this.log('Proactive tick failed: ' + e.message));
      await this.running;
      if (!this.stopped) this.timer = setTimeout(loop, this.tickMs);
    };
    loop();
    return this;
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.sub?.close().catch(() => {});
    await this.running;
  }

  async tick() {
    if (this.paused) return; // the owner's global stop
    const now = this.now();
    for (const c of this.connectors) {
      const st = this.state.get(c.name);
      if (now >= st.nextAt) await this.poll(c, st, now);
    }
    for (const j of this.jobs) {
      const st = this.state.get(j.name);
      if (now >= st.nextAt) {
        try {
          const result = await j.run();
          st.failures = 0; st.nextAt = now + j.intervalMs;
          st.status = { state: 'ok', at: now, next_at: st.nextAt, result };
        } catch (e) { this.failed(j, st, now, e); }
      }
    }
    await this.suggestNextSteps(now);
    await this.dueSoon(now);
    await this.maybeBriefing(now);
    await this.saveStatus(now);
  }

  /** Polls one connector and stores what changed. */
  async poll(c, st, now) {
    let result;
    try {
      result = await c.poll({ fetch: this.fetch, now, has: (ext) => Boolean(st.seen[ext]) });
    } catch (e) { this.failed(c, st, now, e); return; }
    st.failures = 0;
    st.nextAt = now + c.intervalMs;
    const present = new Set();
    let created = 0, updated = 0, resolved = 0;
    for (const it of result.items || []) {
      if (!it?.external_id || present.has(it.external_id)) continue;
      present.add(it.external_id);
      const prev = st.seen[it.external_id];
      const body = { kind: it.kind, title: it.title, due_at: it.due_at ?? undefined, importance: it.importance, detail: it.detail ?? undefined, data: it.data ?? undefined, status: it.status };
      const h = hash(body);
      if (prev && prev.h === h && !prev.gone) { prev.at = now; continue; }
      const r = await this.client.call('item.upsert', { ...body, source: c.source, external_id: it.external_id, ...(prev?.gone && !it.status ? { status: 'open' } : {}) });
      st.seen[it.external_id] = { h, id: r.item.id, t: it.transient ? 1 : 0, at: now };
      if (r.created) {
        created++;
        if (it.event) {
          await this.client.call('event.publish', { type: it.event, data: { item_id: r.item.id, kind: it.kind, title: it.title, source: c.source, external_id: it.external_id,
            due_at: it.due_at ?? null, url: it.data?.url ?? null, importance: it.importance ?? 0.5 } }).catch(() => {});
        }
      } else updated++;
    }
    // Things that left the source were dealt with there (unless the poll was incomplete).
    if (!result.partial) {
      for (const [ext, s] of Object.entries(st.seen)) {
        if (s.t && !s.gone && !present.has(ext)) {
          await this.client.call('item.update', { id: s.id, status: 'done' }).catch(() => {});
          s.gone = 1; resolved++;
        }
      }
    }
    const keys = Object.keys(st.seen);
    if (keys.length > SEEN_LIMIT) for (const k of keys.sort((a, b) => (st.seen[a].at || 0) - (st.seen[b].at || 0)).slice(0, keys.length - SEEN_LIMIT)) delete st.seen[k];
    if (created || updated || resolved || !st.saved) {
      await this.client.call('kv.set', { key: `proactive:seen:${c.name}`, value: st.seen }).catch(() => {});
      st.saved = true;
    }
    st.status = { state: result.partial ? 'partial' : 'ok', at: now, next_at: st.nextAt, items: present.size, created, updated, resolved };
  }

  /** Backs off after a failure: exponentially, or for hours when the credentials were rejected. */
  failed(c, st, now, e) {
    st.failures++;
    const auth = e.status === 401 || e.status === 403;
    st.nextAt = now + (auth ? 6 * HOUR : Math.min(6 * HOUR, c.intervalMs * 2 ** Math.min(st.failures, 6)));
    st.status = { state: auth ? 'auth' : 'error', error: auth ? 'The token was rejected.' : String(e.message).slice(0, 200), at: now, next_at: st.nextAt };
    this.log(`${c.name} failed: ${st.status.error}`);
  }

  /**
   * Close deadlines, follow-ups and opportunities that have no prepared task get a suggestion
   * with one, so "Do it" in the Today tab (or an automation) can start the work.
   */
  async suggestNextSteps(now, max = 3) {
    const open = await this.client.call('item.list', { kinds: ['deadline', 'followup', 'opportunity', 'commitment'], due_before: now + 3 * DAY, limit: 50 }).catch(() => []);
    const st = this.state.get('__suggestions') || { seen: (await this.client.call('kv.get', { key: 'proactive:suggested' }).catch(() => null))?.value || {} };
    this.state.set('__suggestions', st);
    // Items a connector already prepared a task for (a Canvas plan, a check-in) need no second one.
    const covered = new Set((await this.client.call('item.list', { kinds: ['suggestion'], status: ['open', 'accepted', 'snoozed'], limit: 500 }).catch(() => []))
      .map((s) => s.data?.for).filter(Boolean));
    let made = 0;
    for (const it of open) {
      if (made >= max) break;
      if (it.data?.task || !it.due_at || it.due_at < now || st.seen[it.id] || covered.has(it.id) || covered.has(it.external_id)) continue;
      if (it.source === 'proactive' || (it.kind === 'commitment' && it.source === 'agent')) continue;
      const what = it.kind === 'opportunity' ? `Prepare an application checklist for "${it.title}"${it.data?.url ? ` (${it.data.url})` : ''}: requirements, documents to gather and the steps to apply`
        : it.kind === 'followup' ? `Draft a reply or next step for "${it.title}" and save it as DRAFT.md; do not send anything`
          : `Help the owner finish "${it.title}": work out what is needed and write NEXT_STEPS.md with a short plan`;
      const r = await this.client.call('item.upsert', { kind: 'suggestion', source: 'proactive', external_id: `next:${it.id}`, title: `Prepare: ${it.title.slice(0, 150)}`,
        due_at: Math.max(now, it.due_at - 12 * HOUR), importance: Math.min(1, (it.importance ?? 0.5) + 0.1),
        data: { for: it.id, task: { kind: 'research', goal: `${what}. It is due ${new Date(it.due_at).toISOString()}. Add commitments for anything the owner must do.`,
          input: { context: `Item from ${it.source}: ${it.title}${it.detail ? '\n' + String(it.detail).slice(0, 1500) : ''}` } } } }).catch(() => null);
      st.seen[it.id] = now;
      if (r?.created) {
        made++;
        await this.client.call('event.publish', { type: 'connector.suggestion', data: { item_id: r.item.id, kind: 'suggestion', for: it.id, title: r.item.title, source: 'proactive' } }).catch(() => {});
      }
    }
    if (made) {
      for (const [k, t] of Object.entries(st.seen)) if (t < now - 30 * DAY) delete st.seen[k];
      await this.client.call('kv.set', { key: 'proactive:suggested', value: st.seen }).catch(() => {});
    }
  }

  // --------------------------------------------------------------------------- notifications

  quiet(now) {
    if (!this.quietHours) return false;
    const h = new Date(now).getHours(), [from, to] = this.quietHours;
    return from > to ? h >= from || h < to : h >= from && h < to;
  }

  /** Sends one notification per key, respecting quiet hours and a rate limit. Returns whether it was shown. */
  async send(key, { title, body, urgent = false }) {
    const now = this.now();
    if (this.notified[key]) return false;
    this.notified[key] = now;
    for (const [k, t] of Object.entries(this.notified)) if (t < now - 14 * DAY) delete this.notified[k];
    await this.client.call('kv.set', { key: 'proactive:notified', value: this.notified }).catch(() => {});
    this.sent = this.sent.filter((t) => t > now - 10 * MIN);
    const suppressed = !this.notifyEnabled ? 'disabled' : !urgent && this.quiet(now) ? 'quiet_hours' : this.sent.length >= 8 && !urgent ? 'rate_limited' : null;
    let shown = false;
    if (!suppressed) { this.sent.push(now); shown = await this.notify({ title, body, urgent }).catch(() => false); }
    await this.client.call('event.publish', { type: 'notification.sent', data: { key, title, body: String(body || '').slice(0, 300), urgent, shown, suppressed } }).catch(() => {});
    return shown;
  }

  async onEvent(e) {
    const d = e.data || {};
    if (e.type === 'briefing.requested') {
      if (this.now() - (this.lastRequested || 0) < MIN) return;
      this.lastRequested = this.now();
      await this.writeBriefing(this.now());
    } else if (e.type === 'approval.requested') {
      await this.send(`approval:${d.id}`, { title: d.category === 'question' ? 'Operator has a question' : 'Operator needs your approval', body: d.summary || '', urgent: false });
    } else if (e.type === 'screen.signal' && ['security_prompt', 'reminder', 'build_failed'].includes(d.kind)) {
      const label = { security_prompt: 'A security prompt is on screen', reminder: 'Reminder on screen', build_failed: 'A build failed' }[d.kind];
      await this.send(`signal:${d.kind}:${hash(d.text || d.app || '')}`, { title: label, body: [d.app, d.text].filter(Boolean).join(': ').slice(0, 300), urgent: d.kind === 'security_prompt' });
    } else if (e.type === 'task.failed' && e.task_id) {
      const t = await this.client.call('task.get', { id: e.task_id }).catch(() => null);
      if (t?.source?.startsWith('automation:') || t?.source?.startsWith('item:') || !t?.parent_id) {
        await this.send(`failed:${e.task_id}`, { title: 'An Operator task failed', body: `${t?.goal?.slice(0, 160) || e.task_id}: ${String(d.error || '').slice(0, 160)}` });
      }
    } else if (e.type === 'problem.failed') {
      await this.send(`problem-failed:${d.id}:${d.attempts}`, { title: 'Operator could not solve a problem', body: `${String(d.title || '').slice(0, 200)} (${d.attempts} attempt${d.attempts === 1 ? '' : 's'})` });
    } else if (e.type === 'problem.recurred' && d.within_monitoring) {
      await this.send(`problem-recurred:${d.id}:${d.occurrences}`, { title: 'A solved problem came back', body: String(d.title || '').slice(0, 240) });
    } else if (e.type === 'item.created' && d.kind === 'suggestion' && (d.importance ?? 0) >= 0.8) {
      await this.send(`suggest:${d.id}`, { title: 'Operator suggests', body: d.title || '' });
    }
  }

  async dueSoon(now) {
    const items = await this.client.call('item.list', { due_before: now + this.dueSoonMs, limit: 100 }).catch(() => []);
    for (const it of items) {
      if (!it.due_at || it.due_at < now || ['suggestion', 'document', 'opportunity'].includes(it.kind)) continue;
      const mins = Math.max(1, Math.round((it.due_at - now) / MIN));
      const starts = it.kind === 'event' || it.kind === 'travel';
      await this.send(`due:${it.id}:${it.due_at}`, {
        title: starts ? `Starts in ${mins} min` : `Due in ${mins} min`,
        body: `${it.title}${it.data?.location ? ' · ' + it.data.location : ''}`,
        urgent: it.kind === 'travel',
      });
    }
  }

  // -------------------------------------------------------------------------------- briefing

  async maybeBriefing(now, { force = false } = {}) {
    const today = localDate(now);
    if (!force && new Date(now).getHours() < this.briefingHour) return null;
    const last = (await this.client.call('kv.get', { key: 'briefing:latest' }).catch(() => null))?.value;
    if (!force && last?.date === today) return null;
    return this.writeBriefing(now);
  }

  async writeBriefing(now = this.now()) {
    const b = await this.client.call('briefing', { now });
    let text = rulesBriefing(b, now), by = 'rules';
    if (this.briefingModel && this.router && Object.keys(this.router.providers || {}).length) {
      try {
        const r = await this.router.chat({ route: 'fast', maxTokens: 700, sensitivity: 'personal', persist: false,
          system: 'You write a short morning briefing for one person from structured data about their day. Plain text, at most 12 lines: first what is overdue or due today, then what needs their decision, then the most useful suggestion. No greetings beyond one short line. Do not invent anything that is not in the data.',
          messages: [{ role: 'user', content: `Now: ${new Date(now).toString()}\n\n${JSON.stringify(compact(b)).slice(0, 12000)}` }] });
        const written = String(r.text || '').trim();
        if (written) { text = written; by = `${r.provider}/${r.model}`; }
      } catch (e) { this.log('Briefing summary fell back to rules: ' + e.message); }
    }
    const value = { date: localDate(now), generated_at: now, text, by, counts: b.counts };
    await this.client.call('kv.set', { key: 'briefing:latest', value });
    await this.client.call('event.publish', { type: 'briefing.daily', data: { date: value.date, counts: b.counts, by } }).catch(() => {});
    const c = b.counts;
    await this.send(`briefing:${value.date}`, { title: 'Your Operator briefing', body: `${c.overdue} overdue · ${c.due_today} due today · ${c.approvals} waiting for you` });
    return value;
  }

  async saveStatus(now) {
    const connectors = Object.fromEntries([...this.connectors, ...this.jobs].map((c) => [c.name, this.state.get(c.name)?.status || {}]));
    await this.client.call('kv.set', { key: 'proactive:status', value: { at: now, connectors } }).catch(() => {});
  }
}

const pickItem = (i) => ({ title: i.title, kind: i.kind, source: i.source, due: i.due_at ? new Date(i.due_at).toISOString() : null, importance: i.importance });
function compact(b) {
  return {
    overdue: b.overdue.slice(0, 10).map(pickItem), due_today: b.due_today.slice(0, 10).map(pickItem), due_this_week: b.due_this_week.slice(0, 10).map(pickItem),
    suggestions: b.suggestions.slice(0, 5).map(pickItem), approvals: b.needs_you.approvals.slice(0, 5).map((a) => ({ summary: a.summary, category: a.category })),
    waiting_tasks: b.needs_you.waiting_tasks.slice(0, 5).map((t) => ({ goal: t.goal.slice(0, 120), waiting: t.waiting_reason })),
    running: b.running.length, completed_last_24h: b.completed_last_24h.length, failed_last_24h: b.failed_last_24h.slice(0, 5).map((t) => ({ goal: t.goal.slice(0, 120), error: String(t.error || '').slice(0, 120) })),
  };
}

/** A briefing written without a model, from the same data. */
export function rulesBriefing(b, now = Date.now()) {
  const c = b.counts;
  const line = (i) => `  • ${i.title}${i.due_at ? ` (${fmtDate(i.due_at)})` : ''}`;
  const out = [`${new Date(now).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })}: ${c.overdue} overdue, ${c.due_today} due today, ${b.due_this_week.length} later this week, ${c.approvals} waiting for you.`];
  if (b.overdue.length) out.push('Overdue:', ...b.overdue.slice(0, 5).map(line));
  if (b.due_today.length) out.push('Today:', ...b.due_today.slice(0, 6).map(line));
  if (b.needs_you.approvals.length) out.push('Needs your decision:', ...b.needs_you.approvals.slice(0, 4).map((a) => `  • ${a.summary}`));
  if (b.due_this_week.length) out.push('This week:', ...b.due_this_week.slice(0, 5).map(line));
  if (b.suggestions.length) out.push('Suggested:', ...b.suggestions.slice(0, 3).map((i) => `  • ${i.title}`));
  out.push(`Agents: ${b.running.length} running, ${c.completed} finished in the last day${c.failed ? `, ${c.failed} failed` : ''}${c.unverified_completions ? `, ${c.unverified_completions} unverified` : ''}.`);
  return out.join('\n');
}
