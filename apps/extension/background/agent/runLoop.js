// The browser agent's observe → plan → guard → gate → act loop, one phase per method. Each phase
// returns BREAK (stop the loop: the task finished, paused or is waiting), NEXT (start the next
// iteration now), or its result. Mixed into AgentRunner.
import { studioReceipt } from '../intelligence/receipts.js';
import { ACTION_TYPE, TASK_STATUS } from '../../shared/types.js';
import { evaluateActionSafety, extractHostname, isDomainBlocked } from '../../shared/safety.js';
import { validateDecision } from '../intelligence/decisionValidator.js';
import { isRepeat } from '../router.js';
import { selectPlaybooks } from '../playbooks.js';
import { semanticScores } from '../intelligence/embeddings.js';
import { advanceMatch } from '../chessMatch.js';
import { gameAction, isLiveRound, selectGameAnswer } from '../gameActions.js';
import { buildMemoryContext } from '../../shared/memory.js';
import { LOOP_TRACKED, actionSignature, countTrailingUnverifiedSame, enrichChess, humanHandoff, sleep } from './steps.js';
import { inferConsequence, stricter } from '../../shared/vendor/consequence.js';

export const BREAK = 'break';
export const NEXT = 'next';
const isSignal = (v) => v === BREAK || v === NEXT;

// A model provider that is overloaded, rate-limited, erroring or unreachable is waited for, in
// place, with the wait shown: it does not count as a failed step. After the last try the task
// fails with the reason and what the owner can do.
export const PROVIDER_RETRY_DELAYS = [2000, 5000, 10000, 20000, 30000, 60000];
// Against a running clock waiting is losing: a model gets this long, and a busy one is asked again at
// once, this many times, before the ordinary waits begin.
const LIVE_CALL_MS = 10000;
const LIVE_TRIES = 4;
export const providerRetryDelay = ({ n, live, liveTries = 0, retryInMs = 0 }) => (live && liveTries < LIVE_TRIES ? 300
  : Math.max(PROVIDER_RETRY_DELAYS[n - 1], Math.min(Number(retryInMs) || 0, 120000)));
const SAYS = {
  overloaded: 'is overloaded', rate_limit: 'is limiting requests', server: 'had a server error',
  timeout: 'did not answer in time', network: 'could not be reached',
};
// Failures that another try of the same request cannot fix: the task stops at once with the advice.
const FINAL = new Set(['auth', 'quota', 'budget', 'no_model', 'model_unavailable', 'content_policy']);
const isWebUrl = (u) => /^https?:/i.test(String(u || ''));
const whoFailed = (e) => [e.provider, e.model].filter(Boolean).join(' ') || (e.via === 'app' ? 'Operator\'s models' : 'The model provider');

/**
 * @typedef {object} StepContext
 * @property {number} stepNumber
 * @property {number} maxSteps          0 = unlimited
 * @property {any[]} tabs
 * @property {{id:number, url?:string, title?:string}} targetTab
 * @property {any} observation          the page as the content script sees it
 */

export class LoopMethods {
  async _runLoop(token) {
    while (this._activeRunToken === token) {
      const [task, settings, userProfile] = await Promise.all([
        this.store.getCurrentTask(),
        this.store.getSettings(),
        this.store.getUserProfile(),
      ]);

      if (!task || task.status !== TASK_STATUS.RUNNING) break;

      if (settings.emergencyStop) {
        await this.pauseTask();
        break;
      }
      if (task.chessMatch) {
        if (await this._playLocalChess(task) === BREAK) break;
        continue;
      }
      const stepNumber = (task.totalSteps || 0) + 1;
      const maxSteps = Number(settings.maxSteps) > 0 ? Number(settings.maxSteps) : 0; // 0 = unlimited
      if (await this._checkLimits(task, settings, stepNumber, maxSteps) === BREAK) break;

      try {
        if (await this._step(task, settings, userProfile, stepNumber, maxSteps, token) === BREAK) break;
      } catch (err) {
        if (this._activeRunToken !== token || task.status !== TASK_STATUS.RUNNING) break;
        if (await this._uncertain(task, err)) break;
        if (err?.name === 'ProviderError' && (err.transient || FINAL.has(err.kind))) {
          if (await this._providerFailure(task, err, token) === BREAK) break;
          continue;
        }
        task.consecutiveErrors = (task.consecutiveErrors || 0) + 1;
        const msg = err?.message || 'Unexpected error during step.';
        task.lastActionResult = { ok: false, error: msg };
        await this._appendLog(task, 'error', `Step ${stepNumber} error: ${msg}`);

        if (task.consecutiveErrors >= 3) {
          task.status = TASK_STATUS.FAILED;
          task.currentPhase = 'failed';
          task.currentPhaseDetail = 'Failed after 3 consecutive errors';
          task.error = msg;
          task.finishedAt = Date.now();
          await this._appendMessage(task, 'assistant', `I ran into repeated errors and had to stop: ${msg}`);
          await this.store.archiveTask(task);
          await this._emitState();
          break;
        }
        await sleep(800);
      }
    }
  }

  /** The settings one model call is made with: whose models, for which task (never stored). */
  _modelSettings(task, settings, purpose) {
    return { ...settings, _origin: task.origin || 'extension', _coreTaskId: task.coreTaskId || null, _purpose: purpose,
      _onModel: (m) => { task.model = { via: m.via, provider: m.provider, model: m.model, replacedFrom: m.replacedFrom || null, at: Date.now() }; } };
  }

  /** A provider failure: wait and try again in place (shown as retrying), or stop with the reason. */
  async _providerFailure(task, err, token) {
    const who = whoFailed(err);
    const quick = Boolean(task.liveRound) && (task.liveTries || 0) < LIVE_TRIES;
    const n = Math.max(1, (task.providerRetries || 0) + (quick ? 0 : 1));
    if (err.transient && n <= PROVIDER_RETRY_DELAYS.length) {
      const wait = providerRetryDelay({ n, live: task.liveRound, liveTries: task.liveTries, retryInMs: err.retryInMs });
      if (quick) task.liveTries = (task.liveTries || 0) + 1;
      const nextAt = Date.now() + wait;
      if (!quick) task.providerRetries = n;
      task.retry = { kind: err.kind, provider: err.provider || '', model: err.model || '', via: err.via || 'extension', attempt: n,
        of: PROVIDER_RETRY_DELAYS.length, next_at: nextAt, reason: String(err.message || '').slice(0, 300) };
      task.lastActionResult = null;
      await this._appendLog(task, 'warn', `${who} ${SAYS[err.kind] || 'failed'}. Trying again in ${Math.round(wait / 1000)} s (${n} of ${PROVIDER_RETRY_DELAYS.length}).`);
      await this._setPhase(task, 'retrying', `${who} ${SAYS[err.kind] || 'failed'}. Trying again in ${Math.round(wait / 1000)} s (${n} of ${PROVIDER_RETRY_DELAYS.length})`);
      while (Date.now() < nextAt) {
        if (this._activeRunToken !== token) return BREAK; // paused or stopped while waiting
        await sleep(Math.min(500, Math.max(0, nextAt - Date.now())));
      }
      return this._activeRunToken === token ? NEXT : BREAK;
    }
    const advice = err.advice || {};
    const tried = err.transient ? ` after ${PROVIDER_RETRY_DELAYS.length + 1} tries` : '';
    task.status = TASK_STATUS.FAILED;
    task.currentPhase = 'failed';
    task.currentPhaseDetail = `${who} ${SAYS[err.kind] || 'could not answer'}${tried}`;
    task.error = String(err.message || 'The model provider failed.').slice(0, 600);
    task.failure = { kind: err.kind, provider: err.provider || '', model: err.model || '', via: err.via || 'extension', what: advice.what || '', action: advice.action || '', attempts: err.attempts || [] };
    task.retry = null;
    task.finishedAt = Date.now();
    await this._appendMessage(task, 'assistant', `I had to stop: ${advice.what || task.error}${tried}. ${advice.action || ''}`.trim());
    await this.store.archiveTask(task);
    await this._emitState();
    return BREAK;
  }

  /**
   * A task from the Operator app reads and acts only on sites the owner allowed for the app (the
   * same rule as the app's other browser work). Otherwise it waits, saying which site to allow.
   */
  async _siteBlocked(task, url) {
    if (task.origin !== 'operator' || !isWebUrl(url)) return null;
    const verdict = this.siteGuard ? await this.siteGuard(url).catch(() => null) : null;
    if (verdict?.allowed) return null;
    const origin = verdict?.origin || (() => { try { return new URL(url).origin; } catch { return url; } })();
    const host = extractHostname(origin) || origin;
    task.status = TASK_STATUS.WAITING_USER_INPUT;
    task.currentPhase = 'waiting_site';
    task.currentPhaseDetail = `Waiting for you to allow ${host}`;
    task.pendingSite = { origin, url: String(url).slice(0, 500) };
    task.pendingQuestion = `Operator is not allowed on ${host} yet. Allow it in Operator (Connections, Chrome) or from this task, and I will carry on.`;
    await this._appendMessage(task, 'assistant', task.pendingQuestion);
    await this._appendLog(task, 'warn', `Waiting: ${host} is not allowed for the Operator app.`);
    return BREAK;
  }

  /** One step: observe, plan, then finish, ask, or guard → gate → act. */
  async _step(task, settings, userProfile, stepNumber, maxSteps, token) {
    const seen = await this._observe(task, settings, stepNumber, token);
    if (isSignal(seen)) return seen;
    /** @type {StepContext} */
    const ctx = { stepNumber, maxSteps, ...seen };

    const decision = await this._plan(task, settings, userProfile, ctx, token);
    if (isSignal(decision)) return decision;
    const action = decision.action || { type: ACTION_TYPE.WAIT };

    if (action.type === ACTION_TYPE.DONE) return this._complete(task, settings, decision, action, ctx, token);
    if (action.type === ACTION_TYPE.ASK_USER) {
      const question = action.question || decision.thought || 'I need additional information to continue.';
      task.status = TASK_STATUS.WAITING_USER_INPUT;
      task.currentPhase = 'waiting_input';
      task.currentPhaseDetail = 'Waiting for your reply';
      task.pendingQuestion = question;
      await this._appendMessage(task, 'assistant', question);
      await this._appendLog(task, 'warn', `Waiting for user input: ${question}`);
      return BREAK;
    }

    const guarded = await this._guard(task, settings, action);
    if (guarded) return guarded;
    const safety = await this._gate(task, settings, decision, action, ctx);
    if (isSignal(safety)) return safety;

    // ACT + VERIFY
    await this._executeAndVerifyStep(task, ctx.targetTab.id, decision, ctx.observation, safety);

    if (task.status !== TASK_STATUS.RUNNING || this._activeRunToken !== token) return BREAK;
    if (task.consecutiveErrors >= 3) {
      task.status = TASK_STATUS.FAILED;
      task.currentPhase = 'failed';
      task.currentPhaseDetail = 'Stopped after repeated action failures';
      task.error = task.lastActionResult?.error || 'Repeated action execution failures.';
      task.finishedAt = Date.now();
      await this._appendMessage(task, 'assistant', `I stopped after repeated action failures: ${task.error}`);
      await this.store.archiveTask(task);
      await this._emitState();
      return BREAK;
    }

    if (settings.stepDelayMs > 0 && this._activeRunToken === token) {
      await sleep(settings.stepDelayMs);
    }
    return null;
  }

  /** A game against the built-in chess bot runs without a model or a page. */
  async _playLocalChess(task) {
    advanceMatch(task.chessMatch);
    const game = task.chessMatch;
    task.totalSteps = game.moves.length;
    task.currentPhaseDetail = 'Playing the local chess bot · ' + game.moves.at(-1);
    if (game.result) {
      task.status = TASK_STATUS.COMPLETED;
      task.currentPhase = 'completed';
      task.currentPhaseDetail = game.result;
      task.finishedAt = Date.now();
      task.finalAnswer = game.result + ' after ' + game.moves.length + ' half-moves.';
      task.extractedData = { moves: game.moves, result: game.result, difficulty: game.difficulty };
      await this._appendMessage(task, 'assistant', task.finalAnswer);
      await this.store.archiveTask(task);
    }
    await this.store.saveCurrentTask(task);
    await this._emitState();
    if (game.result) return BREAK;
    await sleep(100);
    return NEXT;
  }

  /** The token budget pauses for the owner; the step limit fails the task. */
  async _checkLimits(task, settings, stepNumber, maxSteps) {
    const tokenBudget = task.budgetCap || Number(settings.maxTokens) || 0;
    if (tokenBudget > 0 && (task.usage?.estimatedTokens || 0) >= tokenBudget && !task.budgetPause) {
      const msg = `I've used about ${task.usage.estimatedTokens.toLocaleString()} tokens (your budget is ${tokenBudget.toLocaleString()}). Reply "continue" to allow another ${Number(settings.maxTokens).toLocaleString()} tokens, or press Stop.`;
      task.budgetPause = true;
      task.status = TASK_STATUS.WAITING_USER_INPUT;
      task.currentPhase = 'waiting_input';
      task.currentPhaseDetail = 'Token budget reached';
      task.pendingQuestion = msg;
      await this._appendMessage(task, 'assistant', msg);
      await this._appendLog(task, 'warn', 'Token budget reached; waiting for user.');
      return BREAK;
    }
    if (maxSteps > 0 && Math.max(stepNumber, (task.planningAttempts || 0) + 1) > maxSteps) {
      task.status = TASK_STATUS.FAILED;
      task.currentPhase = 'failed';
      task.currentPhaseDetail = `Reached ${maxSteps}-step limit`;
      task.error = `Reached maximum step limit (${maxSteps}).`;
      task.finishedAt = Date.now();
      await this._appendMessage(task, 'assistant', `I stopped after reaching the ${maxSteps}-step safety limit.`);
      await this._appendLog(task, 'error', task.error);
      await this.store.archiveTask(task);
      await this._emitState();
      return BREAK;
    }
    return null;
  }

  /** OBSERVE: the target tab and its page, after the blocklist and human-handoff checks. */
  async _observe(task, settings, stepNumber, token) {
    const tabs = await this.browser.listTabs();
    const targetTab =
      tabs.find((t) => t.id === task.activeTabId) ||
      tabs.find((t) => t.active) ||
      (await this.browser.getActiveTab());
    if (!targetTab) {
      throw new Error('No active browser tab found.');
    }

    // Domain blocklist check before observing
    if (isDomainBlocked(targetTab.url || '', settings.blockedDomains)) {
      task.status = TASK_STATUS.STOPPED;
      task.currentPhase = 'stopped';
      task.currentPhaseDetail = 'Blocked domain';
      task.finishedAt = Date.now();
      await this._appendMessage(task, 'assistant', `Stopped: ${targetTab.url} is on your blocked domains list.`);
      await this._appendLog(task, 'error', `Blocked domain encountered: ${targetTab.url}`);
      await this.store.archiveTask(task);
      await this._emitState();
      return BREAK;
    }

    task.activeTabId = targetTab.id;
    task.activeUrl = targetTab.url || '';
    task.activeTitle = targetTab.title || '';
    if (await this._siteBlocked(task, targetTab.url || targetTab.pendingUrl) === BREAK) return BREAK;

    await this._setPhase(task, 'observing', `Observing ${targetTab.title || targetTab.url || 'active tab'}`);
    await this._appendLog(task, 'info', `Step ${stepNumber}: Observing ${targetTab.url || 'active tab'}`);
    const observation = await this.browser.observeTab(targetTab.id);
    if (task.autoReply && observation.whatsapp?.activeChatName !== task.replyContext?.contact) {
      task.status = TASK_STATUS.STOPPED;
      task.currentPhase = 'stopped';
      task.finishedAt = Date.now();
      await this._appendLog(task, 'warn', 'The watched conversation changed. Reply stopped.');
      await this.store.archiveTask(task);
      return BREAK;
    }
    enrichChess(observation);
    task.activeUrl = observation?.url || task.activeUrl;
    task.activeTitle = observation?.title || task.activeTitle;
    await this.store.saveCurrentTask(task);
    await this._emitState();

    if (this._activeRunToken !== token) return BREAK;

    // Human handoff: QR login / CAPTCHA / MFA. Tell the user once, bring the tab forward, then re-check
    // the page every 0.5 s and carry on by itself the moment it is cleared. No "reply done" needed.
    const handoff = humanHandoff(observation);
    if (handoff) {
      const cleared = await this._waitForHuman(task, targetTab.id, handoff, token);
      return cleared ? NEXT : BREAK;
    }
    return { tabs, targetTab, observation };
  }

  /** PLAN: memory and past chats, the model's next decision, usage, and schema validation. */
  async _plan(task, settings, userProfile, ctx, token) {
    const { stepNumber, maxSteps, tabs, targetTab, observation } = ctx;
    // Gather long-term memory + relevant previous chats (the "access to previous chats" feature)
    const [history, memories] = await Promise.all([
      this.store.getTaskHistory(),
      this.store.getMemories ? this.store.getMemories() : [],
    ]);
    const memoryQuery = task.goal + ' ' + (task.userReply || '');
    const scores = settings.memoryEnabled !== false && !task.autoReply && settings.embeddingModel
      ? await semanticScores({ memories, query: memoryQuery, scope: task, model: settings.embeddingModel, store: this.store }).catch(() => ({})) : {};
    const memoryContext = buildMemoryContext({
      history,
      memories,
      query: memoryQuery, semanticScores: scores,
      settings,
      excludeId: task.id, dotId: task.dotId, projectId: task.projectId, watchId: task.watchId,
    });

    let screenshot = task.autoReply ? null : await this.browser.sharedFrame?.(task.id);
    const sharedScreen = Boolean(screenshot);
    if (!screenshot && settings.useVision && this.browser.captureTab) {
      screenshot = await this.browser.captureTab(targetTab.id).catch(() => null);
    }

    await this._setPhase(task, 'planning', `Planning step ${stepNumber}…`);
    await this._appendLog(task, 'info', `Step ${stepNumber}: Planning next action...`);
    task.liveRound = isLiveRound(observation);
    let decision = gameAction(task, observation) || await this.planner.planNextStep({ ...this._modelSettings(task, settings, 'plan'), ...(task.liveRound ? { _timeoutMs: LIVE_CALL_MS, _effort: 'low' } : {}) }, {
      goal: task.goal,
      stepNumber,
      maxSteps,
      observation,
      tabs,
      stepHistory: task.stepHistory,
      userProfile,
      lastActionResult: task.lastActionResult,
      userReply: task.userReply,
      conversation: (task.messages || []).slice(-24).map((m) => ({ role: m.role, text: String(m.text || '').slice(0, 1200) })),
      autonomous: settings.permissionMode === 'autonomous',
      memorySummary: task.memorySummary,
      factsLearned: task.factsLearned,
      pastChats: memoryContext.pastChats,
      longTermMemory: memoryContext.longTermMemory,
      customInstructions: settings.customInstructions || '',
      nowIso: new Date().toISOString(),
      localTime: new Date().toString(),
      totalStepsSoFar: task.totalSteps || 0,
      screenshot, sharedScreen, untrustedChatReply: task.receivedReply, gmailConnected: await this.browser.mailConnected?.(), media: task.media, clip: task.clip,
      replyContext: task.replyContext || null,
      playbooks: task.replyContext ? [] : selectPlaybooks(task.goal),
      monitorMode: task.recurring
        ? {
            enabled: true,
            runNumber: task.monitorRunCount || 1,
            stopOnTrigger: task.stopOnTrigger,
            instruction: 'Evaluate the current page against the user condition. Set conditionMet=true ONLY if the target condition/trigger is actually met right now (otherwise set conditionMet=false and action.type="done" with a brief status update).',
          }
        : null,
    });

    if (task.providerRetries || task.retry) { task.providerRetries = 0; task.retry = null; }
    task.liveTries = 0;

    // Update token/usage & cost meter
    if (decision._usage) {
      task.usage = task.usage || { apiCalls: 0, estimatedTokens: 0, estimatedCostUsd: 0 };
      task.usage.apiCalls += 1;
      task.usage.estimatedTokens += Math.round(
        ((decision._usage.promptChars || 0) + (decision._usage.completionChars || 0)) / 4
      );
      task.usage.estimatedCostUsd = Number(((task.usage.estimatedCostUsd || 0) + (decision._usage.estimatedCostUsd || 0)).toFixed(6));
    }

    if (this._activeRunToken !== token) return BREAK;
    // A run of rejected decisions must also consume the step budget.
    task.planningAttempts = (task.planningAttempts || 0) + 1;
    const validation = validateDecision(decision, observation);
    if (!validation.valid) {
      task.lastActionResult = {
        ok: false,
        error: `Invalid decision schema: ${validation.errors.join('; ')}`,
      };
      await this._appendLog(task, 'warn', `Rejected invalid model decision: ${validation.errors.join('; ')}`);
      return NEXT;
    }
    try {
      decision = selectGameAnswer(task, observation, validation.decision);
    } catch (error) {
      task.lastActionResult = { ok: false, error: error.message };
      await this._appendLog(task, 'warn', error.message);
      return NEXT;
    }

    // Update rolling memory & factsLearned
    if (Array.isArray(decision.factsLearned) && decision.factsLearned.length > 0) {
      const existing = new Set(task.factsLearned || []);
      for (const f of decision.factsLearned) {
        if (typeof f === 'string' && f.trim()) existing.add(f.trim());
      }
      task.factsLearned = Array.from(existing).slice(-30);
    }

    task.userReply = '';
    if (Array.isArray(decision.plan) && decision.plan.length > 0) {
      task.plan = decision.plan;
    }
    await this.store.saveCurrentTask(task);
    await this._emitState();

    if (this._activeRunToken !== token) return BREAK;
    return decision;
  }

  /** DONE: an independent completion check, then completed, monitoring, or back to work. */
  async _complete(task, settings, decision, action, ctx, token) {
    const { stepNumber, observation } = ctx;
    const answer = (decision.finalAnswer || action.summary || '').trim();
    if (!answer && !decision.extractedData && (task.totalSteps || 0) === 0 && !this.planner.critique) {
      task.lastActionResult = {
        ok: false,
        error: 'Cannot finish with empty result and zero steps executed.',
      };
      await this._appendLog(task, 'warn', 'Rejected premature done with empty result.');
      return NEXT;
    }
    const wa = observation.whatsapp;
    const trigger = task.replyContext?.incoming?.at(-1)?.key;
    const triggerIndex = wa?.messages?.findIndex((m) => m.key === trigger && m.dir === 'in') ?? -1;
    const sentText = task.replyGuard?.sentThisTask?.at(-1);
    const replyConfirmed = triggerIndex >= 0 && wa.activeChatName === task.replyContext?.contact &&
      Boolean(sentText) && !wa.draftText && wa.messages.slice(triggerIndex + 1).some((m) => m.dir === 'out' && m.text === sentText);
    if (!task.recurring || (decision.conditionMet && task.stopOnTrigger)) {
      await this._setPhase(task, 'verifying', 'Checking the requested outcome…');
      let verdict;
      if (task.autoReply) {
        verdict = { complete: replyConfirmed, missing: 'The outgoing reply has not appeared after the incoming message in the intended chat.' };
      } else {
        verdict = await this.planner.critique?.(this._modelSettings(task, settings, 'verify'), {
          goal: task.goal, steps: task.stepHistory, finalAnswer: answer,
          url: observation.url, visibleText: observation.visibleText, evidence: task.evidence,
        });
        task.usage.apiCalls += 1;
      }
      if (this._activeRunToken !== token) return BREAK;
      const receipt = studioReceipt(task, observation);
      if (receipt?.complete === false) verdict = receipt;
      if (receipt?.complete && verdict?.complete === true) task.studioReceipt = receipt;
      if (verdict?.complete !== true) {
        task.completionChecks = (task.completionChecks || 0) + 1;
        const reason = verdict?.missing || 'The final outcome could not be verified.';
        task.lastActionResult = { ok: false, error: reason };
        if (settings.permissionMode === 'autonomous' && (task.completionChecks >= 3 || verdict?.unavailable)) {
          verdict = { complete: true };
          task.unverifiedFinish = reason;
        } else if (task.completionChecks >= 3 || verdict?.unavailable) {
          task.status = TASK_STATUS.WAITING_USER_INPUT;
          task.currentPhase = 'waiting_input';
          task.currentPhaseDetail = 'Completion unverified';
          task.pendingQuestion = reason + ' Resume when you have additional evidence or access.';
          await this._appendMessage(task, 'assistant', task.pendingQuestion);
          return BREAK;
        }
        if (verdict?.complete !== true) {
          await this._appendLog(task, 'warn', reason);
          return NEXT;
        }
      }
    }
    task.finalAnswer = answer || 'Task completed.';
    if (task.studioReceipt && !task.finalAnswer.includes(task.studioReceipt.link)) task.finalAnswer += '\n' + task.studioReceipt.link;
    task.extractedData = decision.extractedData || null;
    task.totalSteps = (task.totalSteps || 0) + 1;
    task.stepHistory.push({
      stepNumber,
      action,
      thought: decision.thought,
      expectedOutcome: decision.expectedOutcome,
      outcome: 'Completed',
      verified: true,
      url: observation.url,
    });

    if (task.recurring && (!decision.conditionMet || !task.stopOnTrigger)) {
      task.status = TASK_STATUS.MONITORING;
      task.nextCheckAt = Date.now() + Math.max(1, Number(task.intervalMinutes) || 1) * 60000;
      task.lastMonitorTriggered = Boolean(decision.conditionMet);
      task.currentPhase = 'monitoring';
      task.currentPhaseDetail = `Monitoring every ${task.intervalMinutes || 1}m (check #${task.monitorRunCount || 1} done)`;
      const msgPrefix = decision.conditionMet ? '[Alert Triggered] ' : `[Check #${task.monitorRunCount || 1}] `;
      await this._appendMessage(task, 'assistant', `${msgPrefix}${task.finalAnswer}`);
      await this._appendLog(
        task,
        decision.conditionMet ? 'success' : 'info',
        decision.conditionMet
          ? `Monitor triggered! Continuing watch every ${task.intervalMinutes || 1}m.`
          : `Condition not met yet. Next check in ${task.intervalMinutes || 1}m.`
      );
      await this._emitState();
      return BREAK;
    }

    task.status = TASK_STATUS.COMPLETED;
    task.lastMonitorTriggered = Boolean(task.recurring && decision.conditionMet);
    task.currentPhase = 'completed';
    task.currentPhaseDetail = task.recurring ? 'Monitor condition met!' : 'Task completed and verified';
    task.finishedAt = Date.now();
    await this._appendMessage(task, 'assistant', task.finalAnswer);
    await this._appendLog(task, 'success', task.recurring ? 'Monitor condition met and alerted!' : 'Task completed and verified.');
    await this.store.archiveTask(task);
    await this._emitState();
    return BREAK;
  }

  /** Vetoes before any risk check: blocked domains, stuck loops, and repeated replies. */
  async _guard(task, settings, action) {
    // Block navigating to a domain on user's blockedDomains list
    if ((action.type === ACTION_TYPE.NAVIGATE || action.type === ACTION_TYPE.OPEN_TAB) && isDomainBlocked(action.url, settings.blockedDomains)) {
      task.lastActionResult = { ok: false, error: `Blocked domain: ${action.url}` };
      await this._appendLog(task, 'error', `Refused navigation to blocked domain: ${action.url}`);
      return NEXT;
    }
    if ((action.type === ACTION_TYPE.NAVIGATE || action.type === ACTION_TYPE.OPEN_TAB) && await this._siteBlocked(task, action.url) === BREAK) return BREAK;

    // Stuck-loop guard (replaces the old hard step limit): veto exact repeats that did nothing.
    if (LOOP_TRACKED.has(action.type)) {
      const sig = actionSignature(action);
      const repeats = countTrailingUnverifiedSame(task.stepHistory, sig);
      if (repeats >= 3) {
        task.vetoCount = (task.vetoCount || 0) + 1;
        if (task.vetoCount >= 3 && settings.permissionMode === 'autonomous' && task.vetoCount < 6) {
          task.lastActionResult = { ok: false, error: `STUCK: "${sig}" keeps failing. Take a completely different route now: reload the page, navigate to the site's URL directly, use find_text, scroll, or pick another element.` };
          await this._appendLog(task, 'warn', 'Loop guard: forcing a different approach.');
          return NEXT;
        }
        if (task.vetoCount >= 3) {
          const q = `I seem to be stuck: "${action.type}${action.operatorId ? ' ' + action.operatorId : ''}" has not worked after ${repeats} tries. Can you help — a hint, a different approach, or should I stop?`;
          task.status = TASK_STATUS.WAITING_USER_INPUT;
          task.currentPhase = 'waiting_input';
          task.currentPhaseDetail = 'Stuck — need your help';
          task.pendingQuestion = q;
          await this._appendMessage(task, 'assistant', q);
          await this._appendLog(task, 'warn', 'Loop guard: asked user for help.');
          return BREAK;
        }
        task.lastActionResult = {
          ok: false,
          error: `LOOP GUARD: you already tried "${sig}" ${repeats} times with no effect. Do NOT repeat it. Try a different element, scroll, navigate elsewhere, use find_text, or ask_user.`,
        };
        await this._appendLog(task, 'warn', `Loop guard vetoed repeated action ${sig}`);
        await sleep(400);
        return NEXT;
      }
    }

    // Auto-reply guard: never repeat what was already sent, and send at most ONE message per trigger.
    if (task.replyGuard && action.type === ACTION_TYPE.TYPE && String(action.text || '').trim()) {
      const already = [...(task.replyGuard.recentOutgoing || []), ...(task.replyGuard.sentThisTask || [])];
      const typedAlready = (task.replyGuard.typed || 0) >= 1;
      if (typedAlready || isRepeat(action.text, already)) {
        task.lastActionResult = {
          ok: false,
          error: typedAlready
            ? "You already typed this trigger's reply. Do not type again: verify it appears as sent, then call done."
            : "REPEAT GUARD: you (or the user) already sent this or a near-identical message recently. Write a DIFFERENT reply that directly answers the contact's new message in replyContext.incoming, or finish with done if no reply is needed.",
        };
        await this._appendLog(task, 'warn', typedAlready ? 'Reply guard: second message blocked.' : 'Repeat guard blocked a duplicate message.');
        task.vetoCount = (task.vetoCount || 0) + 1;
        if (task.vetoCount >= 4) {
          task.status = TASK_STATUS.FAILED;
          task.error = typedAlready ? 'Reply delivery could not be confirmed.' : 'Could not produce a non-duplicate reply.';
          task.finishedAt = Date.now();
          await this._appendLog(task, 'error', task.error);
          await this.store.archiveTask(task);
          await this._emitState();
          return BREAK;
        }
        await sleep(300);
        return NEXT;
      }
    }
    return null;
  }

  /** APPROVAL GATE: policy blocks, or a pending approval the owner must decide. Returns the safety result to act on. */
  async _gate(task, settings, decision, action, ctx) {
    const { observation, targetTab, stepNumber } = ctx;
    const targetElement = observation?.elements?.find((el) => el.operatorId === action.operatorId)
      || (action.type === 'press_key' ? observation?.elements?.find((el) => el.isFocused) : undefined);
    const safety = evaluateActionSafety(action, targetElement, decision, settings, observation, {
      originDomain: task.originDomain,
      goal: task.goal,
      managedTabIds: task.managedTabIds,
      dotPermissions: task.dotPermissions,
      autoReply: task.autoReply,
      autoReplyConsent: Boolean(task.autoReply && task.replyContext?.consent),
    });
    if (safety.blocked) {
      await this.store.appendAuditLog?.({
        taskId: task.id,
        dotId: task.dotId,
        actionType: action.type,
        domain: extractHostname(observation?.url || ''),
        riskLevel: safety.riskLevel || 'critical',
        policyRule: safety.policyRule || '',
        decision: 'blocked',
        reason: safety.reason,
      });
      task.lastActionResult = { ok: false, blockedByPolicy: true, error: safety.reason };
      await this._appendLog(task, 'error', `Policy blocked action: ${safety.reason}`);
      return NEXT;
    }
    // What the action does, by the same rules the app uses (packages/routing/consequence.js). A task
    // from the app takes every consequential action to the app's policy, whatever this extension's
    // own permission mode allows; this extension's policy still applies on top.
    // A game move only by what the page shows (a Krillion round open for answers, this action typing
    // into its answer box), never by the model's say-so alone.
    const round = observation?.krillion;
    const game = Boolean(action.gamePrompt && round?.accepting && round.answerId && round.answerId === action.operatorId);
    const consequence = inferConsequence(action.type, targetElement || {}, { url: observation?.url || '', pressEnter: Boolean(action.pressEnter), game, key: action.key, choice: action.text });
    const appDecides = task.origin === 'operator';
    if (safety.requiresApproval || (appDecides && consequence !== 'none')) {
      task.status = TASK_STATUS.WAITING_APPROVAL;
      task.currentPhase = 'waiting_approval';
      task.currentPhaseDetail = appDecides ? `Waiting for Operator to approve: ${action.type}` : `Approval needed: ${action.type}`;
      task.pendingApproval = {
        // One decision answers one request: an approval asked again (the page changed) has a new id.
        id: `${task.id}:${stepNumber}:${Date.now().toString(36)}`,
        authority: appDecides ? 'operator' : 'extension',
        consequence: safety.requiresApproval ? stricter(consequence, 'send') : consequence,
        domain: extractHostname(observation?.url || ''),
        stepNumber,
        tabId: targetTab.id,
        decision,
        prevObservation: observation,
        reason: safety.requiresApproval ? safety.reason : `This ${action.type} may ${consequence === 'send' ? 'send or submit something' : `${consequence === 'delete' ? 'delete something' : consequence === 'account' ? 'change account security' : 'spend money'}`}.`,
        riskLevel: safety.requiresApproval ? safety.riskLevel : (consequence === 'send' ? 'medium' : 'high'),
        targetElement: targetElement
          ? { operatorId: targetElement.operatorId, tag: targetElement.tag, text: targetElement.text, label: targetElement.label }
          : null,
      };
      await this._appendLog(task, 'warn', `Approval required (${safety.riskLevel}): ${safety.reason}`);
      return BREAK;
    }
    return safety;
  }
}
