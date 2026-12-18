// The browser agent (extension side): AgentRunner drives one task through observe → plan →
// guard → approve → act → verify, with pause, approvals, monitoring and the task queue.
import { TASK_STATUS } from '../shared/types.js';
import { extractHostname } from '../shared/safety.js';
import { analyzeIntent } from './intelligence/intentAnalyzer.js';
import { wantsLocalChess, newMatch } from './chessMatch.js';
import { createId, detectRecurringIntent } from './agent/steps.js';
import { ControlMethods } from './agent/control.js';
import { ExecuteMethods } from './agent/execute.js';
import { LoopMethods } from './agent/runLoop.js';

// The step helpers live in ./agent/steps.js; they are re-exported here for existing importers.
export { enrichChess, actionSignature, countTrailingUnverifiedSame, compactHistory, humanHandoff, detectRecurringIntent, verifyActionOutcome } from './agent/steps.js';

/**
 * The browser agent. State and messages live here; task control (./agent/control.js), the
 * observe-plan-act loop (./agent/runLoop.js) and acting/verifying (./agent/execute.js) are
 * mixed into this class, so its interface is unchanged.
 */
export class AgentRunner {
  constructor({ store, browser, planner, onStateChange, watcher, onTaskFinished, siteGuard = null }) {
    this.onTaskFinished = onTaskFinished || null;
    /** For tasks started in the Operator app: may the app's agents use this page? (the bridge's site list) */
    this.siteGuard = siteGuard;
    this.store = store;
    this.browser = browser;
    this.planner = planner;
    this.watcher = watcher || null;
    this.onStateChange = onStateChange || (() => {});
    this._loopPromise = null;
    this._activeRunToken = null;
  }

  async _emitState() {
    const state = await this.store.getFullState();
    this.onStateChange(state);
    return state;
  }

  async _setPhase(task, phase, detail) {
    task.currentPhase = phase;
    task.currentPhaseDetail = detail;
    await this.store.saveCurrentTask(task);
    await this._emitState();
  }

  async _appendLog(task, level, message, meta = {}) {
    task.logs = task.logs || [];
    task.logs.push({
      id: createId('log'),
      timestamp: Date.now(),
      level,
      message,
      ...meta,
    });
    if (task.logs.length > 200) {
      task.logs = task.logs.slice(-200);
    }
    await this.store.saveCurrentTask(task);
    await this._emitState();
  }

  async _appendMessage(task, role, text) {
    task.messages = task.messages || [];
    task.messages.push({
      id: createId('msg'),
      role,
      text,
      timestamp: Date.now(),
    });
    await this.store.saveCurrentTask(task);
    await this._emitState();
  }

  async startTask(goal, options = {}) {
    const trimmed = String(goal || '').trim();
    if (!trimmed) throw new Error('Task goal cannot be empty.');

    this._activeRunToken = null;

    const match = wantsLocalChess(trimmed) && !options.recurring ? newMatch(trimmed) : null;
    const activeTab = match ? null : await this.browser.getActiveTab();
    const monitorCfg = detectRecurringIntent(trimmed, options);
    const prior = options.priorTask || (options.continueFromId ? await this.store.getChat(options.continueFromId) : null);
    const task = {
      id: options.remoteTaskId || createId('task'),
      goal: trimmed,
      // Started in the Operator app (through the bridge) or here. A task from the app uses the app's
      // models, only sites the owner allowed for the app, and the app's approvals.
      origin: options.origin === 'operator' ? 'operator' : 'extension',
      coreTaskId: options.origin === 'operator' && /^[\w-]{1,80}$/.test(String(options.coreTaskId || '')) ? String(options.coreTaskId) : null,
      route: options.route || null,
      // An app task closes the tabs it opened when it ends, unless the app asked to keep them.
      keepTabs: options.origin === 'operator' && Boolean(options.keepTabs),
      providerRetries: 0,
      retry: null,
      model: null,
      backgroundOnly:Boolean(options.backgroundOnly),
      media: options.media || null,
      chessMatch: match,
      intent: analyzeIntent(trimmed),
      dotId: options.dotId || null,
      dotPermissions: options.dotPermissions || null,
      dotRunId: options.runId || null,
      watchId: options.watchId || null,
      projectId: options.projectId || null,
      nodeId: options.nodeId || null,
      autoReply: Boolean(options.autoReply),
      replyContext: options.replyContext || null,
      replyGuard: options.replyContext
        ? {
            recentOutgoing: (options.replyContext.thread || []).filter((m) => m.dir === 'out').slice(-12).map((m) => m.text),
            typed: 0,
          }
        : null,
      evidence: [],
      status: TASK_STATUS.RUNNING,
      recurring: monitorCfg.recurring,
      intervalMinutes: monitorCfg.intervalMinutes,
      stopOnTrigger: monitorCfg.stopOnTrigger,
      monitorRunCount: 1,
      lastMonitorTriggered: false,
      currentPhase: 'observing',
      currentPhaseDetail: 'Initializing task…',
      originDomain: extractHostname(activeTab?.url || ''),
      managedTabIds: [],
      activeTabId: activeTab?.id ?? null,
      activeUrl: activeTab?.url || '',
      activeTitle: activeTab?.title || '',
      startedAt: Date.now(),
      finishedAt: null,
      plan: [],
      stepHistory: [],
      totalSteps: 0,
      vetoCount: 0,
      budgetCap: 0,
      continuedFrom: prior ? prior.id : null,
      memorySummary: prior ? String(prior.memorySummary || '') : '',
      factsLearned: prior ? [...(prior.factsLearned || [])] : [],
      usage: { apiCalls: 0, estimatedTokens: 0, estimatedCostUsd: 0 },
      logs: [
        {
          id: createId('log'),
          timestamp: Date.now(),
          level: 'info',
          message: `Started task: "${trimmed}"`,
        },
      ],
      messages: [
        ...(prior ? (prior.messages || []) : []),
        {
          id: createId('msg'),
          role: 'user',
          text: String(options.displayText || trimmed),
          timestamp: Date.now(),
        },
      ],
      title: prior ? (prior.title || String(prior.goal || '').split('\n')[0]) : trimmed.split('\n')[0].slice(0, 160),
      inFlightStep: null,
      challengeAttempts: 0,
      pendingApproval: null,
      pendingQuestion: null,
      lastActionResult: null,
      userReply: '',
      extractedData: null,
      finalAnswer: '',
      error: '',
      consecutiveErrors: 0,
    };

    await this.store.saveCurrentTask(task);
    await this._emitState();
    this._kickoffLoop();
    return task;
  }

}

for (const mixin of [ControlMethods, LoopMethods, ExecuteMethods]) {
  for (const name of Object.getOwnPropertyNames(mixin.prototype)) {
    if (name !== 'constructor') Object.defineProperty(AgentRunner.prototype, name, Object.getOwnPropertyDescriptor(mixin.prototype, name));
  }
}
