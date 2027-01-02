// @ts-check
import { TASK_STATUS } from '../shared/types.js';
import { AgentRunner } from './agentLoop.js';
import { nextTo } from '../shared/vendor/target.js';

const OCCUPYING = new Set([
  TASK_STATUS.RUNNING,
  TASK_STATUS.PAUSED,
  TASK_STATUS.WAITING_APPROVAL,
  TASK_STATUS.WAITING_USER_INPUT,
]);
const TERMINAL = new Set([TASK_STATUS.COMPLETED, TASK_STATUS.FAILED, TASK_STATUS.STOPPED]);
const MAX_FINISHED_KEPT = 12;
export const HARD_MAX_AGENTS = 10;

function uid(p) {
  return `${p}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * A StateStore view for ONE agent: "current task" lives in this agent's own record, so many
 * AgentRunner instances can work at the same time without overwriting each other.
 * Everything else (settings, memory, history, audit log...) is shared with the base store.
 */
export class ScopedStore {
  constructor(base, agentId, initialTask = null) {
    this.base = base;
    this.agentId = agentId;
    this.task = initialTask;
    this._writing = null;
    this._dirty = false;
    return new Proxy(this, {
      get(target, prop, receiver) {
        if (prop in target) return Reflect.get(target, prop, receiver);
        const v = target.base[prop];
        return typeof v === 'function' ? v.bind(target.base) : v;
      },
    });
  }

  async getCurrentTask() {
    return this.task;
  }

  async saveCurrentTask(task) {
    this.task = task;
    await this._persist();
    return task;
  }

  /** Coalesced write-through so a burst of saves never queues dozens of storage writes. */
  async _persist() {
    if (this._writing) {
      this._dirty = true;
      return this._writing;
    }
    this._writing = (async () => {
      do {
        this._dirty = false;
        try {
          await this.base.saveAgentTask(this.agentId, this.task);
        } catch {
          /* quota or shutdown: next save retries */
        }
      } while (this._dirty);
    })().finally(() => {
      this._writing = null;
    });
    return this._writing;
  }

  // The pool owns the queue; a runner must never start "the next" task by itself or wipe the shared queue.
  async enqueue() {
    return null;
  }
  async dequeue() {
    return null;
  }
  async clearQueue() {}

  async getFullState() {
    return { currentTask: this.task, settings: await this.base.getSettings(), agentId: this.agentId };
  }
}

/** Browser adapter limited to the tabs one agent owns. Agent tabs open in the background. */
export class ScopedBrowser {
  constructor(base, agent) {
    this.base = base;
    this.agent = agent; // { tabIds:Set<number>, label }
  }

  async _alive(id) {
    return this.base.getTab ? this.base.getTab(id) : null;
  }

  async _ownedTabs() {
    const out = [];
    for (const id of [...this.agent.tabIds]) {
      const tab = await this._alive(id);
      if (tab) out.push(tab);
      else this.agent.tabIds.delete(id);
    }
    return out;
  }

  async _ensureTab() {
    const tab = await this.base.openTab('about:blank', { active: false });
    this.agent.tabIds.add(tab.id);
    this.agent.openedTabIds?.add(tab.id);
    this.agent.onTabOpened?.();
    await this.base.groupTab?.(tab.id, this.agent);
    return tab;
  }

  async getActiveTab() {
    const owned = await this._ownedTabs();
    return owned.find(t => t.id === this.agent.focusTabId) || owned[0] || (await this._ensureTab());
  }

  async listTabs() {
    const owned = await this._ownedTabs();
    if (owned.length) return owned.map((t, i) => ({ ...t, active: this.agent.focusTabId ? t.id === this.agent.focusTabId : i === 0 }));
    return [await this._ensureTab()];
  }

  async userSelected(id) {
    const tab=await this.base.getTab?.(id);
    return !tab || tab.active;
  }
  async observeTab(id) {
    // Observing a task must never change the tab or window the user selected.
    return this.base.observeTab(id);
  }
  focusTab(id) { return this.agent.tabIds.has(id) ? this.base.focusTab?.(id) : false; }
  notify(title, message) { return this.base.notify?.(title, message); }
  reloadTab(id) { return this.base.reloadTab ? this.base.reloadTab(id) : this.base.navigateTab(id, null); }
  mailConnected() { return this.base.mailConnected?.(); }
  searchMail(goal, query) { return this.base.searchMail(goal, query); }
  readMail(goal, id) { return this.base.readMail(goal, id); }
  sharedFrame(taskId) { return this.base.sharedFrame?.(taskId); }
  makeClip(task, action) { return this.base.makeClip(task, action); }
  attachClip(id, task) { return this.base.attachClip(id, task); }
  captureTab(id) {
    return this.base.captureTab(id);
  }
  executeInTab(id, a, guard) {
    return this.base.executeInTab(id, a, guard);
  }
  navigateTab(id, url) {
    return this.base.navigateTab(id, url);
  }
  goBackTab(id) {
    return this.base.goBackTab(id);
  }

  async openTab(url) {
    const tab = await this.base.openTab(url, { active: false });
    this.agent.tabIds.add(tab.id);
    this.agent.openedTabIds?.add(tab.id);
    this.agent.onTabOpened?.();
    this.agent.focusTabId = tab.id;
    await this.base.groupTab?.(tab.id, this.agent);
    return tab;
  }

  async switchTab(tabId) {
    if (!this.agent.tabIds.has(tabId)) return { ok: false, error: `Tab ${tabId} is not one of this agent's tabs.` };
    this.agent.focusTabId = tabId;
    return { ok: true, message: `Switched to tab ${tabId}` };
  }

  async closeTab(tabId) {
    if (!this.agent.tabIds.has(tabId)) return { ok: false, error: `Tab ${tabId} is not one of this agent's tabs.` };
    await this.base.closeTabById(tabId);
    this.agent.tabIds.delete(tabId);
    this.agent.openedTabIds?.delete(tabId);
    const rest = await this._ownedTabs();
    const next = rest[0] || (await this._ensureTab());
    this.agent.focusTabId = next.id;
    return { ok: true, message: `Closed tab ${tabId}`, newActiveTabId: next.id };
  }
}

const WORK_FAMILIES = [
  /\b(chess|krillion|puffer party|games?)\b/i,
  /\b(inbox|e-?mails?|gmail|mails?|otp)\b/i,
  /\b(whatsapp|auto-reply)\b/i,
  /\b(clip|youtube|video|shorts?)\b/i,
  /\b(survey|questionnaire|forms?)\b/i,
];
function splitOrdinaryJobs(text) {
  const clauses = text.split(/(?:,?\s+and\s+|,\s*)(?=(?:play|check|search|open|read|fill|make|create|monitor|watch)\b)/i);
  if (clauses.length < 2 || /\b(then|before|after|the result|based on|using (?:it|that)|from (?:it|that))\b/i.test(text)) return [text];
  const families = clauses.map(clause => WORK_FAMILIES.findIndex(re => re.test(clause)));
  return families.every(n => n >= 0) && new Set(families).size === clauses.length ? clauses : [text];
}

/** Strict splitter for ordinary chat: only clearly INDEPENDENT jobs (lines, ';', numbered lists, "also", "meanwhile"). */
export function splitIndependent(text = '') {
  const raw = String(text || '').trim();
  const lines = raw.split(/\n+/).map((l) => l.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, '').trim()).filter(Boolean);
  if (/^(?:then|next|after(?:ward| that)?|use (?:it|that|the result)|(?:send|mail|email|forward|upload|publish) (?:it|that|them|the (?:result|clip|answer|output)))\b/im.test(lines.slice(1).join('\n')) ||
      /;\s*(?:then|next|after that|(?:send|email|upload|publish|forward) (?:it|that|them))\b/i.test(raw)) return [raw];
  let parts = lines.length > 1 ? lines : [raw];
  parts = parts.flatMap((p) => p.split(/\s*;\s*|\s+(?:and also|and in parallel|at the same time|meanwhile|while you(?:'re| are) at it|in the meantime)\s+/i)).map((p) => p.trim()).filter((p) => p.length > 3);
  return parts.length ? parts.flatMap(splitOrdinaryJobs) : [raw];
}

/** Splits "do A, B and C" style requests into separate agent goals (newlines/semicolons win over commas). */
export function splitInstruction(instruction = '') {
  const raw = String(instruction || '').trim();
  if (!raw) return [];
  const byLine = raw.split(/[\n;]+/).map((s) => s.trim()).filter(Boolean);
  let parts = byLine;
  if (byLine.length === 1) {
    parts = raw
      .split(
        /,\s*(?:and\s+)?(?=(?:read|play|research|analy[sz]e|prepare|check|manage|draft|find|open|do|search|compare|summari[sz]e|write|book|buy|monitor|watch|reply|send|collect|download|track)\b)|\s+and\s+(?=(?:read|play|research|analy[sz]e|prepare|check|manage|draft|find|open|do|search|compare|summari[sz]e|write|book|buy|monitor|watch|reply|send|collect|download|track)\b)/i
      )
      .map((s) => s.trim().replace(/^and\s+/i, ''))
      .filter((s) => s.length > 2);
  }
  return parts.length ? parts : [raw];
}

/**
 * Real concurrent agent pool: every agent is an independent AgentRunner with its own task record,
 * its own browser tab(s), its own approvals and controls. Extra requests wait in a shared queue.
 */
export class AgentPool {
  constructor({ store, browser, planner, watcher = null, onAgentState = () => {}, onChange = () => {}, getMaxAgents, onTaskFinished = null, siteGuard = null }) {
    this.onTaskFinished = onTaskFinished;
    this.siteGuard = siteGuard;
    this.store = store;
    this.browser = browser;
    this.planner = planner;
    this.watcher = watcher;
    this.onAgentState = onAgentState;
    this.onChange = onChange;
    this.getMaxAgents = getMaxAgents || (async () => 6);
    /** @type {Map<string, any>} */
    this.agents = new Map();
    this.focusId = null;
    this._launchLock = Promise.resolve();
    this._pumping = false;
    this._ready = null;
  }

  // ---------- lifecycle ----------
  _createAgent(id, initialTask = null, tabIds = [], openedTabIds = []) {
    // openedTabIds: the tabs this agent opened itself (never a tab the owner was using).
    const agent = { id, tabIds: new Set(tabIds), openedTabIds: new Set(openedTabIds), focusTabId: null, createdAt: Date.now(), color: null };
    // Saved at once, so the pool still knows which tabs are the agent's own after a restart.
    agent.onTabOpened = () => { this._persistIndex().catch(() => {}); };
    agent.store = new ScopedStore(this.store, id, initialTask);
    agent.scopedBrowser = new ScopedBrowser(this.browser, agent);
    agent.runner = new AgentRunner({
      store: agent.store,
      browser: agent.scopedBrowser,
      planner: this.planner,
      watcher: this.watcher,
      siteGuard: this.siteGuard,
      onTaskFinished: async (t) => {
        await this._closeAppTaskTabs(agent, t).catch(() => {});
        return this.onTaskFinished?.(t);
      },
      onStateChange: (state) => this._onRunnerState(agent, state),
    });
    this.agents.set(id, agent);
    return agent;
  }

  _onRunnerState(agent, state) {
    const task = state?.currentTask;
    if (task) {
      agent.lastStatus = task.status;
      agent.lastUpdate = Date.now();
    }
    try {
      this.onAgentState(agent, state);
    } catch {
      /* never let a UI hook break an agent */
    }
    if (task && TERMINAL.has(task.status)) {
      this._afterTerminal(agent).catch(() => {});
    }
    this.onChange();
  }

  /**
   * A task from the Operator app closes the background tabs it opened when it ends (completed,
   * failed or stopped), as the app's own agent always did, unless it asked to keep them
   * (keep_tabs). A tab the owner was already using is never closed, and tasks started in the
   * side panel keep their tabs as before.
   */
  async _closeAppTaskTabs(agent, task) {
    if (task?.origin !== 'operator' || task.keepTabs || !TERMINAL.has(task.status)) return;
    const own = [...agent.openedTabIds].filter((id) => agent.tabIds.has(id));
    if (!own.length) return;
    for (const id of own) {
      await Promise.resolve(this.browser.closeTabById?.(id)).catch(() => {});
      agent.tabIds.delete(id);
      agent.openedTabIds.delete(id);
    }
    if (own.includes(agent.focusTabId)) agent.focusTabId = null;
    await this._persistIndex();
  }

  async _afterTerminal(agent) {
    if (agent._terminalHandled === agent.store.task?.id + agent.store.task?.status) return;
    agent._terminalHandled = agent.store.task?.id + agent.store.task?.status;
    await this._persistIndex();
    await this._trimFinished();
    this.pump().catch(() => {});
  }

  async _persistIndex() {
    const idx = [...this.agents.values()].map((a) => ({ id: a.id, tabIds: [...a.tabIds], opened: [...a.openedTabIds], createdAt: a.createdAt }));
    await this.store.saveAgentIndex(idx);
  }

  async _trimFinished() {
    const done = [...this.agents.values()]
      .filter((a) => TERMINAL.has(a.store.task?.status))
      .sort((a, b) => (b.store.task?.finishedAt || 0) - (a.store.task?.finishedAt || 0));
    for (const a of done.slice(MAX_FINISHED_KEPT)) await this.dismiss(a.id);
  }

  /** Re-attach to agents that were running when the service worker was suspended. */
  async recover() {
    if (this._ready) return this._ready;
    this._ready = (async () => {
      const idx = await this.store.getAgentIndex();
      for (const entry of idx) {
        const task = await this.store.getAgentTask(entry.id);
        if (!task) continue;
        const agent = this._createAgent(entry.id, task, entry.tabIds || [], entry.opened || []);
        agent.createdAt = entry.createdAt || agent.createdAt;
        for (const id of task.managedTabIds || []) agent.tabIds.add(id);
        if (task.activeTabId) agent.tabIds.add(task.activeTabId);
        agent.focusTabId = task.activeTabId;
        if (task.status === TASK_STATUS.RUNNING) agent.runner.resumeTask().catch(() => {});
      }
      if (!this.focusId) this.focusId = [...this.agents.keys()].pop() || null;
      this.pump().catch(() => {});
      this.onChange();
    })();
    return this._ready;
  }

  // ---------- starting work ----------
  occupied() {
    return [...this.agents.values()].filter((a) => OCCUPYING.has(a.store.task?.status)).length;
  }

  async _limit() {
    const n = Number(await this.getMaxAgents());
    return Math.max(1, Math.min(HARD_MAX_AGENTS, Number.isFinite(n) && n > 0 ? n : 6));
  }

  /** Is this user tab already being driven by an agent? */
  tabClaimed(tabId) {
    return [...this.agents.values()].some((a) => a.tabIds.has(tabId) && OCCUPYING.has(a.store.task?.status));
  }

  /**
   * Start now when a slot is free, otherwise queue.
   * options.useActiveTab: work in the tab the user is looking at (only if no other agent owns it).
   */
  async start(goal, options = {}) {
    await this.recover();
    const g = String(goal || '').trim();
    if (!g) throw new Error('Task goal cannot be empty.');
    return this._serializeLaunch(() => this._startOrQueue(g, options));
  }

  _serializeLaunch(fn) {
    const run = this._launchLock.then(fn);
    this._launchLock = run.catch(() => {});
    return run;
  }

  async _startOrQueue(g, options) {
    if ((await this.store.getSettings?.())?.emergencyStop)throw Error('Operator is paused. Unlock before starting.');
    if (this.occupied() >= (await this._limit()) || (options.tabId && this.tabClaimed(options.tabId))) {
      const item = await this.store.enqueue(g, options);
      this.onChange();
      return { queued: true, queueId: item?.id, goal: g };
    }
    return this._launch(g, options);
  }

  async _launch(goal, options = {}) {
    const id = uid('agent');
    const agent = this._createAgent(id);
    let tabId = options.backgroundOnly ? null : options.tabId || null;
    if (!options.backgroundOnly && !tabId && options.useActiveTab) {
      const t = await this.browser.getActiveTab();
      if (t && !this.tabClaimed(t.id) && /^https?:/i.test(t.url || '')) tabId = t.id;
    }
    if (options.reuseTabId && (await this.browser.getTab?.(options.reuseTabId))) tabId = options.reuseTabId;
    if (tabId) { agent.tabIds.add(tabId); agent.focusTabId = tabId; } // user-supplied tab: never regroup or move it
    this.focusId = id;
    this.blank = false;
    await this._persistIndex();
    try {
      const task = await agent.runner.startTask(goal, { ...options, tabId: undefined });
      return { queued: false, agentId: id, task };
    } catch (err) {
      this.agents.delete(id);
      await this._persistIndex();
      throw err;
    }
  }

  /** An already-handled request (e.g. live watch started) shown as a finished card. */
  async recordRouted(goal, answer, extra = {}) {
    const id = uid('agent');
    const agent = this._createAgent(id);
    agent.tabIds.clear();
    this.focusId = id;
    const task = await agent.runner.recordRouted(goal, answer, extra);
    await this._persistIndex();
    return { queued: false, agentId: id, task };
  }

  /** Is an agent (or queued item) already working for this watch? */
  /** Reply agents must be quick: one stuck on an approval/pause/loop must not block every later message. */
  async reapStale(maxMs = 4 * 60 * 1000) {
    const now = Date.now();
    for (const a of this.agents.values()) {
      const t = a.store.task;
      if (t?.autoReply && OCCUPYING.has(t.status) && now - (t.startedAt || now) > maxMs) {
        await a.runner.stopTask().catch(() => {});
      }
    }
  }

  async watchBusy(watchId) {
    await this.reapStale();
    const running = [...this.agents.values()].some((a) => a.store.task?.watchId === watchId && OCCUPYING.has(a.store.task?.status));
    if (running) return true;
    return (await this.store.getQueue()).some((q) => q.options?.watchId === watchId);
  }

  async startMany(goals, options = {}) {
    const out = [];
    for (const g of goals) out.push(await this.start(g, options));
    return out;
  }

  async pump() {
    return this._serializeLaunch(() => this._drain());
  }

  async _drain() {
    if (this._pumping) return;
    this._pumping = true;
    try {
      while (this.occupied() < (await this._limit())) {
        if((await this.store.getSettings?.())?.emergencyStop)break;
        const next = await this.store.dequeue(q => !q.options?.tabId || !this.tabClaimed(q.options.tabId));
        if (!next) break;
        try { await this._launch(next.goal, next.options || {}); }
        catch (error) {
          await this.store.enqueue(next.goal, next.options || {});
          break;
        }
      }
    } finally {
      this._pumping = false;
    }
  }

  /**
   * One chat box, one conversation. A message goes to the conversation on screen:
   * live task → added to it; finished task → continued with its full history in the same tab; nothing → new task.
   */
  async chat(text, options = {}) {
    await this.recover();
    const msg = String(text || '').trim();
    if (!msg) throw new Error('Message cannot be empty.');
    const current = this.blank || options.fresh ? null : this.get(this.focusId);
    const task = current?.store.task;
    if (task && (OCCUPYING.has(task.status) || task.status === TASK_STATUS.MONITORING) && !task.autoReply) {
      const updated = await current.runner.addUserMessage(msg);
      this.onChange();
      return { queued: false, agentId: current.id, task: updated, continued: true };
    }
    if (task && TERMINAL.has(task.status) && !task.autoReply) {
      const result = await this.start(`Follow-up to our earlier chat ("${String(task.goal).split('\n')[0].slice(0, 200)}"): ${msg}`, {
        ...options,
        priorTask: task,
        displayText: msg,
        reuseTabId: task.activeTabId || undefined,
        backgroundOnly: task.backgroundOnly ?? options.backgroundOnly,
        noSplit: true,
      });
      if (!result.queued) await this.dismiss(current.id);
      return { ...result, continued: true };
    }
    return this.start(msg, options);
  }

  newChat() {
    this.blank = true;
    this.onChange();
  }

  // ---------- per-agent controls (id optional → focused agent) ----------
  get(id) {
    return this.agents.get(id || this.focusId) || null;
  }

  focus(id) {
    if (this.agents.has(id)) {
      this.focusId = id;
      this.blank = false;
      this.onChange();
    }
  }

  async pause(id) {
    return this.get(id)?.runner.pauseTask();
  }
  async resume(id) {
    return this.get(id)?.runner.resumeTask();
  }
  async stop(id) {
    const r = await this.get(id)?.runner.stopTask();
    this.pump().catch(() => {});
    return r;
  }
  async approve(id, opts) {
    return this.get(id)?.runner.approvePendingAction(opts);
  }
  async reject(id, reason, opts) {
    return this.get(id)?.runner.rejectPendingAction(reason, opts);
  }

  /** The agent running a task the Operator app started (its daemon task id), if any. */
  byCoreTask(coreTaskId) {
    if (!coreTaskId) return null;
    const mine = [...this.agents.values()].filter((a) => a.store.task?.coreTaskId === coreTaskId)
      .sort((a, b) => (b.store.task?.startedAt || 0) - (a.store.task?.startedAt || 0));
    return mine.find((a) => !TERMINAL.has(a.store.task?.status)) || mine[0] || null;
  }

  /** The owner allowed a site for the app: carry on with the app's tasks that were waiting for it. */
  async siteAllowed(origin) {
    let n = 0;
    for (const a of this.agents.values()) if (await a.runner.continueAfterSite?.(origin).catch(() => false)) n += 1;
    return n;
  }
  async reply(id, text) {
    return this.get(id)?.runner.submitUserReply(text);
  }
  monitoringAgents() {
    return [...this.agents.values()].map((a) => a.store.task).filter((t) => t?.status === TASK_STATUS.MONITORING);
  }

  /** Service-worker keepalive: restart the loop of any agent that says RUNNING but has no live loop (never interrupts a live one). */
  ensureLoops() {
    this.reapStale().catch(() => {});
    for (const a of this.agents.values()) {
      if (a.store.task?.status === TASK_STATUS.RUNNING && !a.runner._loopPromise) a.runner.resumeTask().catch(() => {});
    }
  }

  async runMonitorTicks() {
    for (const a of this.agents.values()) {
      if (a.store.task?.status === TASK_STATUS.MONITORING && (a.store.task.nextCheckAt || 0) <= Date.now() + 500) await a.runner.runMonitorTick().catch(() => {});
    }
  }

  async retry(id) {
    const a = this.get(id);
    const t = a?.store.task;
    if (!t) return null;
    return this.start(t.goal, { recurring:t.recurring, intervalMinutes:t.intervalMinutes, stopOnTrigger:t.stopOnTrigger,
      backgroundOnly:t.backgroundOnly, dotPermissions:t.dotPermissions, autoReply:t.autoReply, watchId:t.watchId, replyContext:t.replyContext, media:t.media,
      tabId:t.autoReply ? t.activeTabId : undefined });
  }

  async stopAll() {
    await this.store.clearQueue();
    await Promise.all([...this.agents.values()].filter((a) => OCCUPYING.has(a.store.task?.status) || a.store.task?.status === TASK_STATUS.MONITORING).map((a) => a.runner.stopTask().catch(() => {})));
    this.onChange();
  }

  /** Remove a finished agent from the dashboard (its chat stays in history). */
  async dismiss(id) {
    const a = this.agents.get(id);
    if (!a) return;
    if (OCCUPYING.has(a.store.task?.status)) return;
    this.agents.delete(id);
    if (this.focusId === id) this.focusId = [...this.agents.keys()].pop() || null;
    await this.store.removeAgentTask(id).catch(() => {});
    await this._persistIndex();
    this.onChange();
  }

  async dismissFinished() {
    for (const a of [...this.agents.values()]) if (TERMINAL.has(a.store.task?.status)) await this.dismiss(a.id);
  }

  // ---------- views ----------
  /** Task of the focused agent (what the Chat tab shows) — falls back to the most recently active. */
  focusedTask() {
    if (this.blank) return null;
    const f = this.get(this.focusId);
    if (f?.store.task) return f.store.task;
    const all = [...this.agents.values()].map((a) => a.store.task).filter(Boolean);
    return all.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))[0] || null;
  }

  list() {
    return [...this.agents.values()]
      .map((a) => {
        const t = a.store.task;
        if (!t) return null;
        return {
          id: a.id,
          taskId: t.id,
          goal: t.goal,
          status: t.status,
          phase: t.currentPhase,
          detail: t.currentPhaseDetail,
          steps: t.totalSteps || 0,
          url: t.activeUrl || '',
          title: t.activeTitle || '',
          tabIds: [...a.tabIds],
          startedAt: t.startedAt,
          finishedAt: t.finishedAt,
          focused: a.id === this.focusId,
          pendingApproval: t.pendingApproval ? { reason: t.pendingApproval.reason, action: t.pendingApproval.action || null, authority: t.pendingApproval.authority || 'extension',
            target: t.pendingApproval.targetElement ? `"${t.pendingApproval.targetElement.label || t.pendingApproval.targetElement.text || 'an element with no label'}"${nextTo(t.pendingApproval.targetElement)}` : '' } : null,
          pendingQuestion: t.pendingQuestion || null,
          finalAnswer: t.finalAnswer ? String(t.finalAnswer).slice(0, 600) : '',
          error: t.error || '',
          tokens: t.usage?.estimatedTokens || 0,
          dotId: t.dotId || null,
          origin: t.origin || 'extension',
          coreTaskId: t.coreTaskId || null,
          retry: t.retry || null,
          model: t.model || null,
          pendingSite: t.pendingSite || null,
          lastLog: (t.logs || []).slice(-1)[0]?.message || '',
        };
      })
      .filter(Boolean)
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  }

  async snapshot() {
    const items = this.list();
    return {
      maxWorkers: await this._limit(),
      active: items.filter((i) => OCCUPYING.has(i.status)).length,
      needsAttention: items.filter((i) => i.status === TASK_STATUS.WAITING_APPROVAL || i.status === TASK_STATUS.WAITING_USER_INPUT).length,
      failed: items.filter((i) => i.status === TASK_STATUS.FAILED).length,
      focusId: this.focusId,
      agents: items,
    };
  }
}
