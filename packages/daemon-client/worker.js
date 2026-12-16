// Worker runtime: leases tasks from operatord and runs them concurrently up to `capacity`.
//
// Each task handler receives a TaskContext that keeps its lease alive, aborts it when the task
// is cancelled, holds resource locks (renewed automatically, re-taken after a block), journals
// consequential actions, asks the daemon's authorization policy before acting, and delegates
// subtasks to other agents.
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { taskRecovery } from './recovery.js';
import { memoryPressure } from './pressure.js';
import { hostname } from 'node:os';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Wall-clock time keeps running while the Mac sleeps; the process's monotonic clock does not.
const SYSTEM_CLOCK = { wall: () => Date.now(), mono: () => performance.now() };

export class TaskCancelled extends Error {
  constructor(reason = 'Cancelled.') { super(reason); this.name = 'TaskCancelled'; this.cancelled = true; }
}
export class NotAuthorized extends Error {
  constructor(message, decision) { super(message); this.name = 'NotAuthorized'; this.decision = decision; }
}
export class ReconcileRequired extends Error {
  constructor(action) {
    super(`Action ${action.id} (${action.kind}) may already have happened. Check whether it took effect and reconcile it before trying again.`);
    this.name = 'ReconcileRequired'; this.action = action;
  }
}
/** Thrown by a handler for a failure worth retrying later (network, rate limit). */
export class Retryable extends Error {
  constructor(message, retryInMs) { super(message); this.name = 'Retryable'; this.retryable = true; this.retryInMs = retryInMs; }
}

export class TaskContext {
  constructor(worker, task) {
    this.worker = worker;
    this.client = worker.client;
    this.task = task;
    this.id = task.id;
    this.controller = new AbortController();
    this.signal = this.controller.signal;
    this.locks = new Map();       // resource -> {token, ttlMs, opts}
    this.blocked = false;
    this.lost = false;            // lease taken away (expired and re-leased elsewhere)
    this.checkpoint = task.checkpoint ?? null;
    this.clock = worker.clock || SYSTEM_CLOCK;
    this.started = { wall: this.clock.wall(), mono: this.clock.mono() };
  }

  /** How long the computer slept (or the process was suspended) while this attempt ran. */
  sleptMs() {
    const wall = this.clock.wall() - this.started.wall;
    const mono = this.clock.mono() - this.started.mono;
    return Math.max(0, Math.round(wall - mono));
  }

  get holder() { return `${this.worker.id}/${this.id}`; }
  get cancelled() { return this.signal.aborted; }
  throwIfCancelled() { if (this.signal.aborted) throw new TaskCancelled(this.signal.reason?.message || 'Cancelled.'); }

  async heartbeat(extra = {}) {
    try {
      const r = await this.client.call('task.heartbeat', { id: this.id, worker_id: this.worker.id, lease_ms: this.worker.leaseMs, ...extra }, { retry: true });
      if (r.cancel_requested) this.controller.abort(new TaskCancelled('Cancelled by the owner.'));
      return r;
    } catch (e) {
      if (e.code === 'conflict') { this.lost = true; this.controller.abort(new TaskCancelled('Lease lost.')); }
      throw e;
    }
  }

  /** Durable progress: survives a crash; the next worker receives it as task.checkpoint. */
  async save(checkpoint, progress) {
    this.checkpoint = checkpoint;
    return this.heartbeat({ checkpoint, ...(progress ? { progress } : {}) });
  }
  progress(progress) { return this.heartbeat({ progress }).catch(() => {}); }

  /**
   * Takes one resource (or the first free of several) and keeps it renewed until released.
   * On a remote device, resource names are namespaced on the wire (its own screen is not the
   * owner's), and handed back to the caller without the prefix.
   */
  async lock(resources, { ttlMs = 30000, waitMs = 600000, priority = this.task.priority || 0 } = {}) {
    const list = Array.isArray(resources) ? resources : [resources];
    const ns = this.client.namespace || '';
    for (;;) {
      this.throwIfCancelled();
      const r = await this.client.call('lock.acquire', {
        resources: list.map((x) => ns + x), holder: this.holder, task_id: this.id, ttl_ms: ttlMs, wait_ms: Math.min(waitMs, 20000), priority,
      });
      if (r.acquired) {
        const local = ns && r.resource.startsWith(ns) ? r.resource.slice(ns.length) : r.resource;
        this.locks.set(local, { token: r.token, ttlMs, wire: r.resource, opts: { resources: list, priority } });
        return { resource: local, token: r.token, release: () => this.unlock(local) };
      }
      waitMs -= 20000;
      if (waitMs <= 0) throw new Error(`Timed out waiting for ${list.join(' or ')}.`);
    }
  }

  async unlock(resource) {
    const l = this.locks.get(resource);
    if (!l) return;
    this.locks.delete(resource);
    await this.client.call('lock.release', { resource: l.wire ?? resource, holder: this.holder, token: l.token }).catch(() => {});
  }

  async renewLocks() {
    if (this.blocked) return;
    for (const [resource, l] of this.locks) {
      try { await this.client.call('lock.renew', { resource: l.wire ?? resource, holder: this.holder, token: l.token, ttl_ms: l.ttlMs }); }
      catch (e) {
        // Lost the lock (expired while this process was stalled): no further input may be sent.
        this.locks.delete(resource);
        this.controller.abort(new TaskCancelled(`Lost the ${resource} lock.`));
      }
    }
  }

  /**
   * Waits for the owner or another task. The daemon frees this task's locks meanwhile so other
   * agents keep working; they are taken again (with fresh tokens) before this returns.
   */
  async whileBlocked(reason, fn) {
    const held = [...this.locks.entries()];
    this.blocked = true;
    this.locks.clear();
    await this.client.call('task.block', { id: this.id, worker_id: this.worker.id, reason }, { retry: true });
    this.worker.freed?.();
    try { return await fn(); }
    finally {
      await this.client.call('task.unblock', { id: this.id, worker_id: this.worker.id }, { retry: true }).catch(() => {});
      this.blocked = false;
      for (const [resource, l] of held) {
        if (this.cancelled) break;
        await this.lock(l.opts.resources.includes(resource) ? resource : l.opts.resources, { ttlMs: l.ttlMs, priority: l.opts.priority + 10 });
      }
    }
  }

  /**
   * Asks the daemon's standing policy. `allow` returns at once; `ask` blocks this task (freeing
   * its locks) until the owner decides; `deny` and a refusal throw NotAuthorized. The decision is
   * made by the daemon, not by the model: nothing a model says can change it.
   */
  async authorize(req) {
    const decision = await this.client.call('authz.check', { task_id: this.id, kind: this.task.kind, goal: this.task.goal, ...req });
    if (decision.decision === 'allow') return { approved: true, decision };
    if (decision.decision === 'deny') throw new NotAuthorized(`${decision.reason} (${req.category}: ${req.summary})`, decision);
    if (!decision.approval_id) throw new NotAuthorized('Needs the owner\'s approval.', decision);
    const approval = await this.whileBlocked(`Waiting for your approval: ${req.summary}`.slice(0, 480), async () => {
      for (;;) {
        this.throwIfCancelled();
        const a = await this.client.call('approval.wait', { id: decision.approval_id, wait_ms: 25000 }, { retry: true });
        if (a.status !== 'pending') return a;
      }
    });
    if (approval.status !== 'approved') throw new NotAuthorized(`The owner ${approval.status === 'expired' ? 'did not answer in time' : 'declined'}: ${req.summary}`, approval);
    return { approved: true, decision, approval };
  }

  /**
   * Runs a consequential action under the journal. `key` identifies the real-world effect (the
   * same email to the same person): a repeat after success returns the recorded result without
   * acting; a repeat while the earlier outcome is unknown throws ReconcileRequired.
   * Errors flagged `uncertain` (a timeout after sending, a dropped connection) leave the action
   * uncertain instead of failed, so it cannot be blindly retried.
   */
  async act(kind, intent, fn, { key, consequential = true, verify } = {}) {
    this.throwIfCancelled();
    const begun = await this.client.call('journal.begin', {
      kind, intent, task_id: this.id, worker_id: this.worker.id, consequential,
      ...(key ? { idempotency_key: `${key}` } : {}),
    }, { retry: true });
    const action = begun.action;
    if (begun.duplicate) return { duplicate: true, action, result: action.result };
    if (begun.reconcile) throw new ReconcileRequired(action);
    let result;
    try { result = await fn(action); }
    catch (e) {
      const status = e?.uncertain ? 'uncertain' : 'failed';
      await this.client.call('journal.update', { id: action.id, status, error: String(e?.message || e).slice(0, 2000) }, { retry: true }).catch(() => {});
      throw e;
    }
    await this.client.call('journal.update', { id: action.id, status: 'succeeded', result: result ?? null }, { retry: true });
    if (verify) {
      let verdict;
      try { verdict = await verify(result, action); } catch (e) { verdict = { verified: false, evidence: 'verification failed: ' + e.message }; }
      const v = typeof verdict === 'boolean' ? { verified: verdict } : verdict;
      await this.client.call('journal.verify', { id: action.id, verified: Boolean(v.verified), evidence: v.evidence ?? null, by: this.worker.name }, { retry: true });
      if (!v.verified) throw new Error(`${kind} did not take effect: ${v.evidence || 'not verified'}`);
    }
    return { duplicate: false, action, result };
  }

  /** Actions of this task whose outcome is unknown (left by a crashed attempt). */
  async uncertainActions() {
    return this.client.call('journal.list', { task_id: this.id, status: 'uncertain' });
  }

  reconcile(actionId, outcome, evidence) {
    return this.client.call('journal.reconcile', { id: actionId, outcome, evidence }, { retry: true });
  }

  /** The journal's record of an earlier action with exactly this idempotency key, or null. */
  async prior(key) {
    const list = await this.client.call('journal.list', { key_prefix: `${key}`, limit: 20 }, { retry: true });
    return list.find((a) => a.idempotency_key === `${key}`) || null;
  }

  /** Records that an action settled as happened was then confirmed in the system it changed. */
  confirm(actionId, evidence) {
    return this.client.call('journal.verify', { id: actionId, verified: true, evidence: evidence ?? null, by: this.worker.name }, { retry: true });
  }

  /** Creates subtasks (a dependency graph) owned by this task. */
  async delegate(tasks) {
    const nodes = tasks.map((t, i) => ({ ref: t.ref || `t${i}`, ...t }));
    return this.client.call('task.create_graph', { parent_id: this.id, tasks: nodes });
  }

  /** Waits for tasks to finish, blocked so other agents (including the subtasks) can run. */
  async wait(ids, { timeoutMs = 3600000 } = {}) {
    const end = Date.now() + timeoutMs;
    return this.whileBlocked(`Waiting for ${ids.length} subtask(s)`, async () => {
      for (;;) {
        this.throwIfCancelled();
        const r = await this.client.call('task.wait', { ids, wait_ms: Math.min(20000, Math.max(0, end - Date.now())) }, { retry: true });
        if (r.done || Date.now() >= end) return r;
      }
    });
  }

  message(toTaskId, data) {
    return this.client.call('task.message', { to_task_id: toTaskId, from_task_id: this.id, data });
  }

  /** Messages other agents sent to this task. */
  async onMessage(handler) {
    return this.client.subscribe({ types: ['task.message'], task_id: this.id, since: 0 }, (e) => handler(e.data?.data, e));
  }

  async releaseAll() {
    for (const resource of [...this.locks.keys()]) await this.unlock(resource);
  }
}

export class Worker {
  /**
   * @param {import('./index.js').DaemonClient} client
   * @param {{name:string, kinds:string[], capabilities?:string[], capacity?:number, leaseMs?:number,
   *          handler:(ctx:TaskContext)=>Promise<any>, id?:string, meta?:object,
   *          clock?:{wall:()=>number, mono:()=>number}, pressure?:(()=>Promise<{level:string}>)|null,
   *          pressureMs?:number, retryDelay?:((r:object)=>number)|null}} o
   *   pressure: the memory-pressure reader (pressure.js); null, or OPERATOR_MEMORY_GUARD=off, turns
   *   the guard off. retryDelay overrides the first wait before a retry (tests).
   */
  constructor(client, { name, kinds, capabilities = [], capacity = 1, leaseMs = 15000, handler, id, meta = {}, clock = null, pressure = process.env.OPERATOR_MEMORY_GUARD === 'off' ? null : memoryPressure, pressureMs = 10000, retryDelay = null }) {
    if (!handler) throw Error('A worker needs a handler.');
    this.client = client;
    this.name = name;
    // A remote device's worker ids carry its device id (the daemon requires it).
    const ns = client.namespace || '';
    const base = id || `${name}-${hostname().split('.')[0]}-${process.pid}-${randomBytes(3).toString('hex')}`;
    this.id = ns && !base.startsWith(ns) ? ns + base : base;
    Object.assign(this, { kinds, capabilities, capacity, leaseMs, handler, meta, clock, pressure, pressureMs, retryDelay });
    this.running = new Map();
    this.stopping = false;
    this.stats = { completed: 0, failed: 0, cancelled: 0, released: 0, retried: 0 };
    this.memory = { level: 'unknown', at: -Infinity, detail: '' };
  }

  async register() {
    await this.client.call('worker.register', {
      id: this.id, name: this.name, kinds: this.kinds, capabilities: this.capabilities, capacity: this.capacity,
      pid: process.pid, meta: this.meta,
    }, { retry: true });
  }

  /** Leases and runs tasks until stop(). */
  async start() {
    await this.register();
    this.onReconnect = () => this.register().catch(() => {});
    this.client.on('connected', this.onReconnect);
    this.beat = setInterval(() => {
      this.client.call('worker.heartbeat', { id: this.id, load: this.running.size }).catch(() => {});
      for (const ctx of this.running.values()) {
        ctx.heartbeat().catch(() => {});
        ctx.renewLocks().catch(() => {});
      }
    }, Math.min(5000, Math.floor(this.leaseMs / 3)));
    // The owner's global stop: running tasks are handed back with their checkpoints at once (not
    // cancelled), and the daemon leases nothing more until the owner resumes.
    this.control = await this.client.subscribe({ types: ['control.'] }, (e) => {
      if ((e.type || e.kind) !== 'control.halted') return;
      for (const ctx of this.running.values()) ctx.controller.abort(Object.assign(new TaskCancelled('Operator was stopped.'), { halted: true }));
    }).catch(() => null);
    this.loop = this.#leaseLoop();
    return this;
  }

  async #leaseLoop() {
    while (!this.stopping && !this.client.closed) {
      // A task blocked on the owner or on subtasks does not use a slot (its locks are freed too),
      // so blocked work never starves the rest. A hard ceiling keeps memory bounded.
      const active = [...this.running.values()].filter((c) => !c.blocked).length;
      // Under memory pressure new work waits: one task at a time when macOS warns, none when it is
      // critical (running tasks continue). The Mac's own apps come first.
      const level = await this.#memoryLevel();
      const limit = level === 'critical' ? 0 : level === 'warn' ? Math.min(1, this.capacity) : this.capacity;
      const free = Math.min(limit - active, this.capacity * 4 - this.running.size);
      if (free <= 0) { await this.#slotFree(level === 'critical' ? this.pressureMs : 1000); continue; }
      let tasks;
      try {
        tasks = await this.client.call('task.lease', {
          worker_id: this.id, kinds: this.kinds, capabilities: this.capabilities, max: free, lease_ms: this.leaseMs, wait_ms: 15000,
        });
      } catch (e) {
        if (this.stopping || this.client.closed) break;
        await sleep(e.code === 'disconnected' ? 200 : 1000);
        continue;
      }
      if (this.stopping) {
        // Leased while shutting down (the request was parked before stop()): hand it straight back.
        await Promise.all(tasks.map((task) => this.client.call('task.release', { id: task.id, worker_id: this.id, reason: 'worker stopping' }, { retry: true }).catch(() => {})));
        break;
      }
      for (const task of tasks) this.#run(task);
    }
  }

  #slotFree(ms = 1000) {
    return new Promise((r) => { this.freed = r; setTimeout(r, ms).unref?.(); });
  }

  async #memoryLevel() {
    if (!this.pressure) return 'normal';
    const now = (this.clock || SYSTEM_CLOCK).mono();
    if (now - this.memory.at < this.pressureMs) return this.memory.level;
    const r = await Promise.resolve(this.pressure()).catch((e) => ({ level: 'unknown', detail: e.message }));
    const was = this.memory.level;
    this.memory = { level: r?.level || 'unknown', detail: r?.detail || '', at: now };
    if (was !== this.memory.level && (this.memory.level === 'warn' || this.memory.level === 'critical' || was === 'warn' || was === 'critical')) {
      // Visible in Health and the activity log; not a reserved namespace, so any worker may say it.
      this.client.call('event.publish', { type: 'resources.pressure', data: { level: this.memory.level, was, worker: this.name, detail: this.memory.detail } }).catch(() => {});
    }
    return this.memory.level;
  }

  async #run(task) {
    const ctx = new TaskContext(this, task);
    this.running.set(task.id, ctx);
    let outcome;
    try {
      const result = await this.handler(ctx);
      if (ctx.lost) outcome = 'lost';
      else {
        const body = result && typeof result === 'object' && 'result' in result ? result : { result };
        await this.client.call('task.complete', { id: task.id, worker_id: this.id, result: body.result ?? null, verified: body.verified }, { retry: true });
        outcome = 'completed';
      }
    } catch (e) {
      try {
        if (ctx.lost) outcome = 'lost';
        else if (ctx.signal.reason?.halted) {
          await this.client.call('task.release', { id: task.id, worker_id: this.id, reason: 'Operator was stopped' }, { retry: true });
          outcome = 'released';
        } else if (this.stopping && ctx.signal.reason?.stopping) {
          // Shutting down: hand the task back to the queue rather than cancelling it.
          await this.client.call('task.release', { id: task.id, worker_id: this.id, reason: 'worker stopping' }, { retry: true });
          outcome = 'released';
        } else if (ctx.cancelled || e?.cancelled) {
          await this.client.call('task.cancelled', { id: task.id, worker_id: this.id, reason: String(ctx.signal.reason?.message || e.message || 'Cancelled.') }, { retry: true });
          outcome = 'cancelled';
        } else {
          // Transient failures (network, sleep, outages) are retried without using an attempt;
          // those the owner must fix are final and say what to do (recovery.js).
          const r = taskRecovery(e, { sleptMs: ctx.sleptMs() });
          const wait = this.retryDelay ? this.retryDelay(r) : r.retryInMs;
          const t = await this.client.call('task.fail', {
            id: task.id, worker_id: this.id, error: String(e?.message || e).slice(0, 4000),
            retryable: r.retryable, transient: r.transient, kind: r.kind, ...(wait ? { retry_in_ms: wait } : {}),
          }, { retry: true });
          outcome = t?.status === 'queued' ? 'retried' : 'failed';
        }
      } catch { outcome = 'lost'; }
    } finally {
      await ctx.releaseAll().catch(() => {});
      this.running.delete(task.id);
      if (outcome && this.stats[outcome] !== undefined) this.stats[outcome]++;
      this.freed?.();
    }
  }

  /** Stops leasing; running tasks finish (or are cancelled after `graceMs`). */
  async stop({ graceMs = 10000 } = {}) {
    this.stopping = true;
    this.freed?.();
    this.client.off('connected', this.onReconnect);
    this.control?.close().catch(() => {});
    const end = Date.now() + graceMs;
    while (this.running.size && Date.now() < end) await sleep(50);
    for (const ctx of this.running.values()) ctx.controller.abort(Object.assign(new TaskCancelled('Worker stopping.'), { stopping: true }));
    while (this.running.size && Date.now() < end + 3000) await sleep(50);
    clearInterval(this.beat);
    // Goodbye also ends a lease request still parked in the daemon, so the loop exits now rather
    // than taking one more task after stop() has returned.
    // Not while disconnected: the daemon notices on its own, and stop() must not wait on a reconnect.
    if (this.client.connected) await this.client.call('worker.goodbye', { id: this.id }, { timeoutMs: 3000 }).catch(() => {});
    if (this.loop) await Promise.race([this.loop, sleep(3000)]);
  }
}
