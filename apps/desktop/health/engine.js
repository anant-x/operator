// The health engine: checks every part of Operator from real state, repairs what is safe to
// repair without asking, and explains the rest.
//
// Recovery ladder. Each issue names the repairs that can fix it, in order (for a crashed agent
// host: restart the agents, then restart the background service). Automatic repairs are bounded:
// at most `budget.attempts` per repair per hour, spaced out (2, 4, 8 minutes), and every attempt,
// automatic or the owner's, is journaled in ~/.operator/health/recoveries.jsonl with what it did
// and whether a fresh check afterwards found the issue gone. When the automatic budget is spent,
// the next rung is one the owner confirms, or an explanation of what the owner can do.
//
// Never automatic: anything consequential (restarting the background service while tasks run,
// archiving or quitting another copy, leaving safe mode), anything that opens a window or lets
// a new browser pair, and anything in a copy of Operator that is not the installed one.
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { journalRecovery } from '../../../packages/daemon-client/index.js';
import * as C from './checks.js';

/** Every repair the ladder knows. `bulk`: part of Repair All. */
export const REPAIRS = Object.freeze({
  'core.start': { component: 'core', label: 'Start Operator\'s background service', automatic: true, consequential: false, bulk: true },
  'core.restart': { component: 'core', label: 'Restart the background service (running tasks continue from their last checkpoint)', automatic: false, consequential: true, bulk: false },
  'core.leave_safe_mode': { component: 'core', label: 'Leave safe mode', automatic: false, consequential: true, bulk: false },
  'agents.reload': { component: 'agents', label: 'Restart the agents (running tasks continue from their last checkpoint)', automatic: true, consequential: false, bulk: true },
  'chrome.repair': { component: 'chrome', label: 'Rewrite Chrome\'s connection files for the installed Operator', automatic: true, consequential: false, bulk: true },
  'chrome.repair_pair': { component: 'chrome', label: 'Repair Chrome Connection (Chrome may pair again for 10 minutes)', automatic: false, consequential: false, bulk: true },
  'chrome.connect': { component: 'chrome', label: 'Connect Chrome', automatic: false, consequential: false, bulk: false },
  'install.record': { component: 'installation', label: 'Record the current installation', automatic: true, consequential: false, bulk: true },
  'install.launch_agent': { component: 'installation', label: 'Point Open at login at the installed copy', automatic: true, consequential: false, bulk: true },
  'install.open_canonical': { component: 'installation', label: 'Switch to the installed Operator', automatic: false, consequential: false, bulk: false },
  'install.reveal': { component: 'installation', label: 'Show in Finder', automatic: false, consequential: false, bulk: false },
  'install.install_self': { component: 'installation', label: 'Install this copy in Applications (the older copy is archived)', automatic: false, consequential: true, bulk: false },
  'install.archive': { component: 'installation', label: 'Archive the other copy', automatic: false, consequential: true, bulk: false },
  'install.quit_instance': { component: 'installation', label: 'Quit the other copy', automatic: false, consequential: true, bulk: false },
  'providers.discover': { component: 'providers', label: 'Read the providers\' model lists', automatic: true, consequential: false, bulk: true },
  'config.migrate': { component: 'config', label: 'Move model settings into the shared settings', automatic: true, consequential: false, bulk: true },
  'updates.check': { component: 'updates', label: 'Check for updates', automatic: false, consequential: false, bulk: true },
  'updates.retry': { component: 'updates', label: 'Retry Update', automatic: false, consequential: false, bulk: false },
  'updates.repair': { component: 'updates', label: 'Repair Updater (clears the updater\'s own leftovers, unblocks a release blocked by a temporary failure, then checks again)', automatic: false, consequential: false, bulk: true },
  'permissions.open': { component: 'permissions', label: 'Open System Settings', automatic: false, consequential: false, bulk: false },
});

// Repairs run in this order, and a component waits for those it depends on.
const ORDER = ['installation', 'core', 'agents', 'config', 'chrome', 'providers', 'tasks', 'updates', 'storage', 'permissions'];
const NEEDS_CORE = new Set(['agents', 'config', 'tasks']);
const TIMEOUT = { chrome: 20000, providers: 15000, installation: 20000, core: 12000 };

const withTimeout = (p, ms, what) => Promise.race([Promise.resolve().then(p), new Promise((_, rej) => setTimeout(() => rej(Error(`${what} did not answer within ${Math.round(ms / 1000)} s`)), ms).unref?.())]);

export async function readJournal({ env = process.env, limit = 200 } = {}) {
  const dir = join(env.OPERATOR_HOME || join(env.HOME || homedir(), '.operator'), 'health');
  const lines = [];
  for (const f of ['recoveries.jsonl.1', 'recoveries.jsonl']) {
    try { lines.push(...(await readFile(join(dir, f), 'utf8')).split('\n')); } catch { /* none yet */ }
  }
  const out = [];
  for (const l of lines) { if (!l.trim()) continue; try { out.push(JSON.parse(l)); } catch { /* a torn last line */ } }
  return out.slice(-limit);
}

export class HealthEngine extends EventEmitter {
  /**
   * @param {object} o
   * @param {Record<string, Function>} o.sources  install, core, tasks, chrome({deep}), providers, config, updates, disk, permissions, agentLog
   * @param {Record<string, Function>} o.actions  repair id → async (issue, {source}) → {detail?}
   * @param {() => boolean} [o.mayRepair]  false in a copy that is not the installed Operator
   */
  constructor({ env = process.env, sources = {}, actions = {}, mayRepair = () => true, now = Date.now, log = () => {},
    budget = { attempts: 3, windowMs: 3600000, spacingMs: 120000 }, journal = (e) => journalRecovery(e, { env }), history = () => readJournal({ env, limit: 500 }) } = {}) {
    super();
    Object.assign(this, { env, sources, actions, mayRepair, now, log, budget, journal, history });
    this.last = null;
    this.timer = null;
    this.lastTick = 0;
    this.lastDeep = 0;
    this.notified = new Map();
    this.chain = Promise.resolve();
    this.stopped = false;
  }

  /** One at a time: checks, automatic repairs and the owner's repairs never overlap. */
  #exclusive(fn) { const p = this.chain.then(fn, fn); this.chain = p.catch(() => {}); return p; }

  async #fact(name, ...args) {
    const fn = this.sources[name];
    if (!fn) return undefined;
    try { return await withTimeout(() => fn(...args), TIMEOUT[name] || 10000, name); }
    catch (e) { return { error: String(e.message || e).slice(0, 300) }; }
  }

  /** Runs the checks of `only` (all by default). */
  async #check({ deep = false, only = null } = {}) {
    const want = (c) => !only || only.includes(c);
    const needCore = ['core', 'agents', 'config', 'tasks'].some(want);
    const core = needCore ? await this.#fact('core') : undefined;
    const results = {};
    const tasks = {
      installation: async () => C.checkInstallation(await this.#fact('install', { deep })),
      core: async () => (core?.error && core.available === undefined ? { status: 'unknown', summary: core.error, issues: [] } : C.checkCore(core)),
      agents: async () => {
        const failed = core?.available && (core.health?.processes || []).find((p) => p.name === 'agent-host')?.status === 'failed';
        const logTail = failed ? (await this.#fact('agentLog')) || [] : [];
        return C.checkAgents(core, { now: this.now(), logTail: Array.isArray(logTail) ? logTail : [] });
      },
      tasks: async () => C.checkTasks(core?.available ? await this.#fact('tasks') : null, { now: this.now() }),
      chrome: async () => C.checkChrome(await this.#fact('chrome', { deep })),
      providers: async () => C.checkProviders(await this.#fact('providers'), { now: this.now() }),
      config: async () => C.checkConfig(core?.available ? await this.#fact('config') : null),
      updates: async () => C.checkUpdates(await this.#fact('updates')),
      storage: async () => C.checkStorage(await this.#fact('disk', { deep })),
      permissions: async () => C.checkPermissions(await this.#fact('permissions', { deep })),
    };
    await Promise.all(Object.entries(tasks).filter(([c]) => want(c) && (this.sources[sourceOf(c)] || c === 'agents')).map(async ([c, f]) => {
      try { results[c] = await f(); } catch (e) { results[c] = { status: 'unknown', summary: `Check failed: ${e.message}`, issues: [] }; }
    }));
    return { results, core };
  }

  /** The next repair for an issue, given the journal (automatic rungs drop out when their budget is spent). */
  #next(issue, history, now) {
    const ladder = (issue.ladder || []).filter((id) => REPAIRS[id] && this.actions[id]);
    for (const id of ladder) {
      const r = REPAIRS[id];
      if (!r.automatic) return { id, ...r, auto: false };
      const b = this.#budget(id, history, now);
      if (b.left > 0) return { id, ...r, auto: true, budget: b };
      // spent: fall through to the next rung
    }
    const spent = ladder.find((id) => REPAIRS[id].automatic);
    return spent ? { id: spent, ...REPAIRS[spent], auto: false, exhausted: true, budget: this.#budget(spent, history, now) } : null;
  }

  #budget(id, history, now) {
    const recent = history.filter((e) => e.step === id && e.source === 'auto' && e.at > now - this.budget.windowMs);
    const used = recent.length;
    const last = recent.reduce((m, e) => Math.max(m, e.at), 0);
    const spacing = used ? this.budget.spacingMs * 2 ** (used - 1) : 0;
    return { used, left: Math.max(0, this.budget.attempts - used), next_at: last ? last + spacing : now };
  }

  #compose({ results, run, started, deep, history }) {
    const now = this.now();
    const issues = [];
    const components = [];
    for (const id of C.COMPONENTS) {
      const r = results[id];
      if (!r) continue;
      for (const i of r.issues) {
        const repair = this.#next(i, history, now);
        const past = history.filter((e) => e.failure?.kind === i.code).slice(-3).map((e) => ({ at: e.at, step: e.step, source: e.source, ok: e.ok, detail: e.detail }));
        const automatic = Boolean(repair?.auto) && this.mayRepair() && (!NEEDS_CORE.has(id) || results.core?.status !== 'failed');
        issues.push({ ...i, diagnostic_id: `${i.code}#${run}`, automatic, repair: repair ? { id: repair.id, label: repair.label, automatic: repair.auto, consequential: repair.consequential, exhausted: Boolean(repair.exhausted), budget: repair.budget } : null, history: past });
      }
      components.push({ id, label: C.COMPONENT_LABELS[id], status: r.status, summary: r.summary, issues: r.issues.map((i) => i.code) });
    }
    const rank = { error: 0, warning: 1, info: 2 };
    issues.sort((a, b) => rank[a.severity] - rank[b.severity] || ORDER.indexOf(a.component) - ORDER.indexOf(b.component));
    const overall = issues.some((i) => i.severity === 'error') ? 'failed' : issues.some((i) => i.severity === 'warning') ? 'degraded' : 'ok';
    return { run, checked_at: now, duration_ms: now - started, deep, overall, components, issues };
  }

  /** A full report. `deep` also starts the Chrome launcher once, the way Chrome does. */
  report({ deep = false } = {}) { return this.#exclusive(() => this.#report({ deep })); }

  async #report({ deep = false, only = null } = {}) {
    const started = this.now();
    const run = `h${started.toString(36)}`;
    const { results } = await this.#check({ deep, only });
    const history = await this.history().catch(() => []);
    const rep = this.#compose({ results, run, started, deep, history });
    if (!only) this.#publish(rep);
    return rep;
  }

  #publish(rep) {
    const sig = (r) => r && `${r.overall}|${r.issues.map((i) => i.code).join(',')}`;
    const changed = sig(rep) !== sig(this.last);
    this.last = rep;
    if (changed) this.emit('report', rep);
    for (const code of [...this.notified.keys()]) if (!rep.issues.some((i) => i.code === code)) this.notified.delete(code);
  }

  async #run(issue, id, { source, options = {} }) {
    const t0 = this.now();
    let ok = false, detail = '', error = null;
    try {
      const r = await this.actions[id](issue, { source, ...options });
      detail = typeof r === 'string' ? r : r?.detail || '';
    } catch (e) { error = String(e.message || e).slice(0, 300); }
    // Verified by a fresh check of the component, not by the repair's own word.
    const { results } = await this.#check({ deep: issue.component === 'chrome', only: [issue.component, ...(NEEDS_CORE.has(issue.component) ? ['core'] : [])] });
    const still = results[issue.component]?.issues.find((i) => i.code === issue.code);
    ok = !error && !still;
    const entry = { component: issue.component, failure: { kind: issue.code }, step: id, action: REPAIRS[id].label, source, ok, run: issue.diagnostic_id?.split('#')[1] || null,
      detail: (error || (still ? `still: ${still.what}${detail ? ` (repair said: ${detail})` : ''}` : detail || 'resolved')).slice(0, 400), duration_ms: this.now() - t0 };
    await this.journal(entry);
    this.emit('repair', entry);
    this.log(`Health: ${source === 'auto' ? 'automatic ' : ''}${id} for ${issue.code}: ${ok ? 'fixed' : `not fixed (${entry.detail})`}`);
    return { ...entry, error, remaining: still || null };
  }

  /** Automatic repairs for the current issues, within budget. Returns what was attempted. */
  heal(report = this.last) { return this.#exclusive(() => this.#heal(report)); }

  async #heal(report) {
    if (!report || this.stopped || !this.mayRepair()) return [];
    const now = this.now();
    const attempted = [];
    const done = new Set();
    for (const issue of report.issues) {
      const r = issue.repair;
      if (this.stopped) break; // the app is quitting: nothing new starts
      if (!issue.automatic || !r?.automatic || done.has(issue.component)) continue;
      if (r.budget && r.budget.next_at > now) continue; // spaced out
      if (NEEDS_CORE.has(issue.component) && attempted.some((a) => a.component === 'core' && !a.ok)) continue;
      done.add(issue.component);
      const res = await this.#run(issue, r.id, { source: 'auto' });
      attempted.push(res);
      if (!res.ok && (r.budget?.left ?? 1) <= 1) this.#notifyOnce(issue, res);
    }
    return attempted;
  }

  #notifyOnce(issue, res) {
    if (this.notified.has(issue.code)) return;
    this.notified.set(issue.code, this.now());
    this.emit('notify', { code: issue.code, diagnostic_id: issue.diagnostic_id, title: issue.what, body: issue.owner_action || `Automatic repair did not work (${res.detail}). Open the Health Center.` });
  }

  /**
   * The owner's repair of one issue (by code), with the repair the issue names or `repairId`.
   * Consequential repairs need `confirm: true` (the interface asks in a dialog naming the effect).
   */
  repair(code, { repairId = null, confirm = false, options = {} } = {}) {
    return this.#exclusive(async () => {
      const rep = await this.#report({});
      const issue = rep.issues.find((i) => i.code === code);
      if (!issue) return { ok: true, detail: 'Already resolved.', report: rep };
      const id = repairId || issue.repair?.id;
      if (!id || !REPAIRS[id] || !this.actions[id] || !(issue.ladder || []).includes(id)) throw Object.assign(Error('There is no repair for this issue; follow the steps shown with it.'), { code: 'no_repair' });
      if (REPAIRS[id].consequential && confirm !== true) throw Object.assign(Error(`${REPAIRS[id].label}: confirm to continue.`), { code: 'confirm_required' });
      if (['core', 'agents', 'installation'].includes(REPAIRS[id].component) && !this.mayRepair() && !['install.open_canonical', 'install.reveal'].includes(id)) {
        throw Object.assign(Error('This copy is not the installed Operator; repair from the installed copy.'), { code: 'not_owner' });
      }
      const res = await this.#run(issue, id, { source: 'owner', options });
      return { ...res, report: await this.#report({}) };
    });
  }

  /**
   * Repair All: every repair that is safe without a decision (automatic ones even when their
   * automatic budget is spent, since the owner asked), in dependency order, then a fresh report.
   * Consequential repairs are listed as decisions instead. Returns {before, after, actions, decisions}.
   */
  repairAll({ chromeWaitMs = 15000 } = {}) {
    return this.#exclusive(async () => {
      const before = await this.#report({ deep: true });
      const actions = [];
      const decisions = [];
      const tried = new Set();
      const byOrder = [...before.issues].sort((a, b) => ORDER.indexOf(a.component) - ORDER.indexOf(b.component));
      for (const issue of byOrder) {
        const ladder = (issue.ladder || []).filter((id) => REPAIRS[id] && this.actions[id]);
        const id = ladder.find((x) => REPAIRS[x].bulk);
        if (!id) { if (ladder.length) decisions.push({ code: issue.code, diagnostic_id: issue.diagnostic_id, what: issue.what, repair: { id: ladder[0], ...REPAIRS[ladder[0]] } }); continue; }
        if (tried.has(id) || (!this.mayRepair() && ['core', 'agents', 'installation'].includes(REPAIRS[id].component))) continue;
        // A repair earlier in the order may have fixed this one already.
        const fresh = (await this.#check({ only: [issue.component, ...(NEEDS_CORE.has(issue.component) ? ['core'] : [])] })).results[issue.component];
        if (!fresh?.issues.some((i) => i.code === issue.code)) { actions.push({ code: issue.code, step: id, ok: true, detail: 'resolved by an earlier repair', skipped: true }); continue; }
        tried.add(id);
        const res = await this.#run(issue, id, { source: 'owner', options: id === 'chrome.repair_pair' ? { waitMs: chromeWaitMs } : {} });
        actions.push({ code: issue.code, diagnostic_id: issue.diagnostic_id, step: id, label: REPAIRS[id].label, ok: res.ok, detail: res.detail });
      }
      const after = await this.#report({ deep: true });
      return { before: summary(before), after: summary(after), actions, decisions, report: after };
    });
  }

  /** The supervisor: a light check every interval, a deep one every `deepEveryMs`, healing in between. */
  start({ intervalMs = 60000, deepEveryMs = 10 * 60000, firstDelayMs = 15000 } = {}) {
    this.stop();
    this.stopped = false;
    this.intervalMs = intervalMs;
    this.deepEveryMs = deepEveryMs;
    const loop = async () => {
      const now = this.now();
      // A gap much longer than the interval means the Mac slept: check everything right away.
      const slept = this.lastTick && now - this.lastTick > intervalMs * 3;
      if (slept) this.log(`Health: resumed after ${Math.round((now - this.lastTick) / 60000)} min (sleep); checking everything.`);
      this.lastTick = now;
      const deep = slept || now - this.lastDeep >= deepEveryMs;
      try {
        const rep = await this.report({ deep });
        if (deep) this.lastDeep = now;
        const fixed = await this.heal(rep);
        if (fixed.length) await this.report({ deep: false });
      } catch (e) { this.log('Health check failed: ' + e.message); }
      if (this.timer !== null) { this.timer = setTimeout(loop, intervalMs); this.timer.unref?.(); }
    };
    this.timer = setTimeout(loop, firstDelayMs);
    this.timer.unref?.();
    return this;
  }

  /** Something changed (the core disconnected, the Mac woke): check soon instead of at the next tick. */
  poke(delayMs = 5000) {
    if (this.timer === null || this.poked) return;
    this.poked = setTimeout(async () => {
      this.poked = null;
      try { const rep = await this.report({ deep: false }); await this.heal(rep); } catch (e) { this.log('Health check failed: ' + e.message); }
    }, delayMs);
    this.poked.unref?.();
  }

  /** Stops the supervisor; an automatic repair already running finishes, and no other starts. */
  stop() { this.stopped = true; clearTimeout(this.timer); clearTimeout(this.poked); this.timer = null; this.poked = null; }
}

function sourceOf(component) {
  return { installation: 'install', storage: 'disk', core: 'core', agents: 'core', tasks: 'tasks', config: 'config', chrome: 'chrome', providers: 'providers', updates: 'updates', permissions: 'permissions' }[component];
}

function summary(rep) {
  return { overall: rep.overall, checked_at: rep.checked_at, issues: rep.issues.map((i) => ({ code: i.code, severity: i.severity, what: i.what })) };
}
