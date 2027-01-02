// @ts-check
import { MSG_TYPE, TASK_STATUS } from '../shared/types.js';
import { defaultStore } from '../shared/storage.js';
import { checkBackendHealth, requestNextStep, classifyIntent, critiqueCompletion, applyCoreModels, setRetiredModels, onModelRetired, setAppModels } from './apiClient.js';
import { looksLikeChatReply, extractContact, hasLiveHint } from './router.js';
import { ProjectManager } from './projects.js';
import { runMigrationIfNeeded } from './migration.js';
import { AgentPool, splitInstruction, splitIndependent } from './agentPool.js';
import { TaskNotifier } from './notifier.js';
import { WatchManager } from './watcher.js';
import { DotManager } from './dots/dotManager.js';
import { PolyUCanvasClient, normalizeCanvasUrl } from './canvas/canvasClient.js';
import { parseDocument } from '../shared/files/documentParser.js';
import { parseDomainList } from '../shared/policy/policyEngine.js';
import { searchChats } from '../shared/memory.js';
import { connectMail, disconnectMail, readMail, searchMail } from './connectors/gmail.js';
import { frameSnapshot, pickFrames } from '../shared/frames.js';
import { makeClip, attachClip } from './media.js';
import { suggestions } from './intelligence/briefing.js';
import { DeviceWorker } from './sync/deviceWorker.js';
import { SyncManager } from './sync/syncManager.js';
import { NativeBridge } from './nativeBridge.js';
import { wakeTab } from '../shared/frozenTab.js';
import { nextTo } from '../shared/vendor/target.js';

chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});

// The bridge to the Operator app (native messaging), so the app and its agents work in this Chrome.
const bridge = new NativeBridge().start();
bridge.onChange((state) => chrome.runtime.sendMessage({ type: 'OPERATOR_BRIDGE_STATE', state }).catch(() => {}));
// One model configuration: while the app is connected, its shared settings choose the models;
// retired models (learned from provider errors) are remembered across restarts.
const RETIRED_KEY = 'operator_retired_models';
bridge.onConfig = (cfg) => applyCoreModels(cfg);
// One model router: while the app is connected and offers its models, the engine plans with them
// (the app's keys, fallback order, breakers and limits); standalone it uses this extension's key.
let modelsAsked = null;
const MODEL_CALL_MS = 185000;
function syncAppModels() {
  if (bridge.state !== 'connected' || bridge.core !== 'connected') { modelsAsked = null; setAppModels(null); return; }
  const key = `${bridge.core}:${bridge.hostProtocol ?? ''}`;
  if (modelsAsked === key) return;
  modelsAsked = key;
  bridge.request('model.status', {}, 10000).then((st) => {
    if (modelsAsked !== key) return;
    setAppModels(st?.available ? (req) => bridge.request('model.complete', req, MODEL_CALL_MS) : null);
  }).catch(() => { if (modelsAsked === key) { modelsAsked = null; setAppModels(null); } }); // an older app: this extension's key
}
bridge.onChange(syncAppModels);
chrome.storage.local.get(RETIRED_KEY).then((v) => setRetiredModels(v[RETIRED_KEY])).catch(() => {});
onModelRetired(({ provider, model, replacement, retired }) => {
  chrome.storage.local.set({ [RETIRED_KEY]: retired }).catch(() => {});
  console.info(`[Operator] ${provider} retired ${model}; using ${replacement}`);
});

const KEEPALIVE_ALARM = 'operator_keepalive';
const MONITOR_ALARM = 'operator_monitor';
const WATCH_ALARM = 'operator_watch_poll';
const DOTS_ALARM = 'operator_dots_poll';

let pool; // created below (needs the browser adapter + watcher)

/** Full state for the UI: shared data + the focused agent as `currentTask` + the live agent board. */
async function buildState() {
  const state = await defaultStore.getFullState();
  state.currentTask = pool?.blank ? null : pool?.focusedTask() || state.currentTask;
  try {
    state.projects = projects.list();
  } catch {
    state.projects = []; // before the manager is constructed
  }
  state.suggestions = suggestions({ projects: state.projects, assignments: state.canvasData?.assignments,
    dismissed: await defaultStore.backend.get('operator_dismissed_suggestions') || [] });
  state.parallelState = pool ? await pool.snapshot() : { maxWorkers: 6, active: 0, failed: 0, needsAttention: 0, agents: [] };
  return state;
}

let _emitTimer = null;
let _emitPending = false;
/** Coalesce bursts (6 agents emit constantly) into at most ~4 UI updates per second. */
function scheduleEmit() {
  if (_emitTimer) {
    _emitPending = true;
    return;
  }
  _emitTimer = setTimeout(async () => {
    _emitTimer = null;
    const again = _emitPending;
    _emitPending = false;
    broadcastState(await buildState());
    if (again) scheduleEmit();
  }, 250);
}

async function emitFull() {
  const state = await buildState();
  broadcastState(state);
  return state;
}

function broadcastState(state) {
  chrome.runtime.sendMessage({ type: MSG_TYPE.STATE_UPDATED, state }).catch(() => {
    // Side panel may be closed
  });
}

function updateOnPageBadge(task, agent) {
  if (!task) return;
  const active = task.status === TASK_STATUS.RUNNING;
  const label = task.currentPhaseDetail || 'Operator active';
  for (const tabId of agent ? [...agent.tabIds] : [task.activeTabId]) {
    if (!tabId) continue;
    chrome.tabs
      .sendMessage(tabId, { type: MSG_TYPE.CS_SET_ACTIVE_BADGE, active, label: label.slice(0, 42) })
      .catch(() => {});
  }
}

async function waitForTabComplete(tabId, timeoutMs = 10000) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || tab.status === 'complete') return;

  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }, timeoutMs);

    function listener(updatedId, changeInfo) {
      if (updatedId === tabId && changeInfo.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

// Only the top frame runs the agent's content script; pin every message to it so an injected
// child frame can never answer in its place.
const TOP_FRAME = { frameId: 0 };

/** Text and controls inside embedded iframes, read-only. Empty when there are none or they cannot be read. */
async function readFrames(tabId) {
  try {
    const results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: frameSnapshot });
    return pickFrames(results);
  } catch {
    return [];
  }
}

async function ensureContentScripts(tabId) {
  await wakeTab(chrome, tabId);
  try {
    const ping = await chrome.tabs.sendMessage(tabId, { type: MSG_TYPE.CS_PING }, TOP_FRAME);
    if (ping?.ok) return;
  } catch {
    // Content script not yet injected
  }

  await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    files: ['content/domObserver.js', 'content/actionExecutor.js', 'content/chatAdapters.js', 'content/contentScript.js','media/upload.js'],
  });
}

async function sendTabMessageWithRetry(tabId, payload) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await ensureContentScripts(tabId);
      return await chrome.tabs.sendMessage(tabId, payload, TOP_FRAME);
    } catch (err) {
      if (attempt === 1 || payload.type === MSG_TYPE.CS_EXECUTE) throw err;
      await waitForTabComplete(tabId, 5000);
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}


// ---- Trusted (real) mouse input through chrome.debugger — optional permission, needed by many game boards ----
const debuggerTabs = new Set();
async function hasDebugger() {
  try {
    return Boolean(chrome.debugger) && (await chrome.permissions.contains({ permissions: ['debugger'] }));
  } catch {
    return false;
  }
}
async function dbgSend(tabId, method, params) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params, (res) => (chrome.runtime.lastError ? reject(new Error(chrome.runtime.lastError.message)) : resolve(res)));
  });
}
async function dbgAttach(tabId) {
  if (debuggerTabs.has(tabId)) return;
  await new Promise((resolve, reject) => chrome.debugger.attach({ tabId }, '1.3', () => (chrome.runtime.lastError && !/already attached/i.test(chrome.runtime.lastError.message) ? reject(new Error(chrome.runtime.lastError.message)) : resolve())));
  debuggerTabs.add(tabId);
}
async function trustedClick(tabId, x, y) {
  await dbgAttach(tabId);
  await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}
chrome.tabs.onRemoved.addListener((id) => debuggerTabs.delete(id));
chrome.debugger?.onDetach?.addListener((src) => debuggerTabs.delete(src.tabId));

async function trustedChessMove(tabId, action) {
  if (!(await hasDebugger())) return null;
  const pts = await sendTabMessageWithRetry(tabId, { type: MSG_TYPE.CS_EXECUTE, action: { type: 'chess_points', from: action.from, to: action.to } });
  if (!pts?.ok) return pts;
  const [a, b] = pts.points;
  await trustedClick(tabId, a.x, a.y);
  await new Promise((r) => setTimeout(r, 250));
  await trustedClick(tabId, b.x, b.y);
  return { ok: true, message: `Moved ${action.from}→${action.to} (trusted mouse input)` };
}

const chromeBrowserAdapter = {
  async getActiveTab() {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tab || null;
  },

  async listTabs() {
    return chrome.tabs.query({ currentWindow: true });
  },

  async getTab(tabId) {
    return chrome.tabs.get(tabId).catch(() => null);
  },

  /** Put an agent's tab into a coloured, named tab group so parallel agents are easy to tell apart. */
  async groupTab(tabId, agent) {
    try {
      if (!chrome.tabs.group || !chrome.tabGroups) return;
      const settings = await defaultStore.getSettings();
      if (settings.agentTabGroups === false) return;
      if (agent.groupId) {
        await chrome.tabs.group({ tabIds: [tabId], groupId: agent.groupId });
        return;
      }
      const groupId = await chrome.tabs.group({ tabIds: [tabId] });
      agent.groupId = groupId;
      const colors = ['blue', 'green', 'purple', 'orange', 'pink', 'cyan', 'yellow', 'red'];
      agent.color = colors[Math.abs([...agent.id].reduce((h, c) => h + c.charCodeAt(0), 0)) % colors.length];
      await chrome.tabGroups.update(groupId, { title: `Operator ${agent.id.slice(-3)}`, color: agent.color, collapsed: false });
    } catch {
      /* grouping is cosmetic */
    }
  },

  /** Bring a tab to the front (used when the human must look at it, e.g. a login QR code). */
  async focusTab(tabId) {
    const tab = await chrome.tabs.update(tabId, { active: true }).catch(() => null);
    if (tab?.windowId) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    return Boolean(tab);
  },

  notify(title, message) { pushNotification(title, message); },

  async reloadTab(tabId) {
    await chrome.tabs.reload(tabId).catch(() => {});
    await waitForTabComplete(tabId);
    return { ok: true, message: 'Reloaded the page.' };
  },

  async closeTabById(tabId) {
    await chrome.tabs.remove(tabId).catch(() => {});
  },

  async observeTab(tabId) {
    await waitForTabComplete(tabId);
    const tab = await chrome.tabs.get(tabId);
    if (!tab.url || /^(chrome|edge|about|chrome-extension):/i.test(tab.url)) {
      return {
        url: tab.url || '',
        title: tab.title || 'Browser Internal Page',
        scrollY: 0,
        scrollHeight: 0,
        viewportHeight: 0,
        hasMoreAbove: false,
        hasMoreBelow: false,
        hasModal: false,
        securityChallenge: { detected: false, type: '' },
        headings: [],
        visibleText: 'This is a browser internal page. Use navigate or open_tab to visit a website (https://...).',
        tables: [],
        pagination: { hasPagination: false, controls: [] },
        elements: [],
        timestamp: Date.now(),
      };
    }

    const response = await sendTabMessageWithRetry(tabId, { type: MSG_TYPE.CS_OBSERVE });
    if (!response?.ok) {
      throw new Error(response?.error || 'Failed to observe tab.');
    }
    const observation = response.observation;
    if (observation?.iframeCount > 0) {
      const frames = await readFrames(tabId);
      if (frames.length) observation.frames = frames;
    }
    return observation;
  },

  /** Screenshot of the visible viewport (only possible for the foreground tab). Used when Vision is enabled. */
  async sharedFrame(taskId) {
    return (await chrome.runtime.sendMessage({ type: 'OPERATOR_SCREEN_FRAME', taskId }).catch(() => null))?.frame || null;
  },
  mailConnected: async () => Boolean((await chrome.storage.local.get('operator_mail_connected')).operator_mail_connected),
  searchMail, readMail, makeClip,
  attachClip(tabId, task) { return attachClip(tabId, task, (id, msg) => chrome.tabs.sendMessage(id, msg, TOP_FRAME)); },

  async captureTab(tabId) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || !tab.active || !/^https?:/i.test(tab.url || '')) return null;
    const frame = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 65 }).catch(() => null);
    const current = await chrome.tabs.get(tabId).catch(() => null);
    return current?.active && current.url === tab.url ? frame : null;
  },

  async executeInTab(tabId, action, replyTarget) {
    if (action?.type === 'chess_move') {
      const trusted = await trustedChessMove(tabId, action).catch(() => null);
      if (trusted) return trusted;
    }
    const response = await sendTabMessageWithRetry(tabId, {
      type: MSG_TYPE.CS_EXECUTE,
      action, replyTarget,
    });
    return response || { ok: false, error: 'No response from content script.' };
  },

  async navigateTab(tabId, url) {
    if (!url) return { ok: false, error: 'Missing URL for navigation.' };
    const normalized = /^https?:\/\//i.test(url) ? url : `https://${url}`;
    await chrome.tabs.update(tabId, { url: normalized });
    await waitForTabComplete(tabId);
    return { ok: true, message: `Navigated to ${normalized}` };
  },

  async goBackTab(tabId) {
    await chrome.tabs.goBack(tabId);
    await waitForTabComplete(tabId);
    return { ok: true, message: 'Navigated back.' };
  },

  async openTab(url, opts = {}) {
    const normalized =
      !url || url === 'about:blank' ? 'about:blank' : /^https?:\/\//i.test(url) ? url : `https://${url}`;
    const tab = await chrome.tabs.create({ url: normalized, active: opts.active === true });
    if (normalized !== 'about:blank') {
      await waitForTabComplete(tab.id);
    }
    return tab;
  },

  async closeTab(tabId) {
    if (!tabId) return { ok: false, error: 'Missing tabId.' };
    await chrome.tabs.remove(tabId);
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return { ok: true, message: `Closed tab ${tabId}`, newActiveTabId: active?.id ?? null };
  },
};

function pushNotification(title, message) {
  chrome.notifications?.create?.(`operator_watch_${Date.now()}`, {
    type: 'basic',
    iconUrl: chrome.runtime?.getURL?.('icons/icon128.png') || 'icons/icon128.png',
    title,
    message,
    priority: 2,
  });
}

const notifier = new TaskNotifier({ iconUrl: chrome.runtime?.getURL?.('icons/icon128.png') || 'icons/icon128.png' });

const watcher = new WatchManager({
  store: defaultStore,
  sendToTab: (tabId, msg) => sendTabMessageWithRetry(tabId, msg),
  listTabs: () => chrome.tabs.query({}),
  reloadTab: (tabId) => chrome.tabs.reload(tabId),
  notify: pushNotification,
  startFollowUp: (w, goal) => pool.start(goal, { recurring: false, noRoute: true, watchId: w.id, tabId: w.tabId }),
  startReplyTask: ({ watch, contact, incoming, thread }) =>
    pool.start(`Reply on my behalf to ${contact} in the open chat (live auto-reply "${watch.label}").`, {
      recurring: false,
      noRoute: true,
      watchId: watch.id,
      tabId: watch.tabId,
      autoReply: true,
      replyContext: {
        contact,
        incoming,
        thread,
        instructions: watch.replyInstructions || '',
        // Per-chat consent: only the chat the user asked about, only while the watch they created is on.
        consent: Boolean(watch.consent) && String(contact).toLowerCase() === String(watch.contactFilter).toLowerCase(),
      },
    }),
  isFollowUpActive: async (watchId) => pool.watchBusy(watchId),
  onChange: async () => scheduleEmit(),
});

const dotManager = new DotManager({
  store: defaultStore,
  notify: pushNotification,
  isDotActive: async id => {
    await pool.recover();
    return pool.list().some(a => a.dotId === id && !['completed','failed','stopped'].includes(a.status)) ||
      (await defaultStore.getQueue()).some(q => q.options?.dotId === id);
  },
  startDotTask: (dot, goal) =>
    pool.start(goal, { recurring: false, backgroundOnly:true, dotId: dot.id, runId: dot.runId, dotPermissions: dot.permissions || 'read_only' }),
  onChange: async () => scheduleEmit(),
});

/** Alarms follow the whole pool, not one task: keepalive while anything runs, monitor ticks while anything waits. */
let syncingAlarms = Promise.resolve();
function syncAlarms() {
  syncingAlarms = syncingAlarms.catch(() => {}).then(async () => {
    const running = pool.list().some(i => i.status === TASK_STATUS.RUNNING);
    const keepalive = await chrome.alarms.get(KEEPALIVE_ALARM);
    if (running && !keepalive) await chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
    if (!running && keepalive) await chrome.alarms.clear(KEEPALIVE_ALARM);
    const monitors = pool.monitoringAgents();
    const alarm = await chrome.alarms.get(MONITOR_ALARM);
    if (monitors.length) {
      const when = Math.max(Date.now() + 100, Math.min(...monitors.map(t => t.nextCheckAt || Date.now())));
      if (!alarm || alarm.scheduledTime > when + 500) await chrome.alarms.create(MONITOR_ALARM, { when });
    } else if (alarm) await chrome.alarms.clear(MONITOR_ALARM);
  });
}

const sync = new SyncManager({ storage: chrome.storage.local });
const syncSoon = () => { sync.flush().catch(() => {}); };

pool = new AgentPool({
  store: defaultStore,
  browser: chromeBrowserAdapter,
  watcher,
  planner: { planNextStep: requestNextStep, critique: critiqueCompletion },
  // Tasks from the app use only sites the owner allowed for the app (the bridge's list).
  siteGuard: (url) => bridge.allows(url),
  onTaskFinished: async task => {
    if (task.dotId) await dotManager.recordDotTerminalState(task.dotId, task.status, task.error || task.finalAnswer, { title: task.goal }, task.dotRunId);
    await watcher.onTaskFinished(task);
  },
  getMaxAgents: async () => (await defaultStore.getSettings()).maxParallelAgents,
  onChange: () => scheduleEmit(),
  onAgentState: (agent, state) => {
    const ct = state?.currentTask;
    updateOnPageBadge(ct, agent);
    notifier.maybeNotify(state);
    projects.onTaskState(ct).catch(() => {});
    sync.enqueueTask(ct).then((q) => q && syncSoon()).catch(() => {});
    syncAlarms();
  },
});


// ---- Tasks started in the Operator app run here, on the same engine as the side panel ----
const agentView = (a) => {
  const t = a?.store?.task;
  if (!t) return null;
  const pa = t.pendingApproval;
  return {
    task_id: t.coreTaskId, agent: a.id, status: t.status, phase: t.currentPhase || '', detail: t.currentPhaseDetail || '',
    steps: t.totalSteps || t.stepCount || 0, tab: t.activeTabId != null ? { id: t.activeTabId, url: t.activeUrl || '', title: t.activeTitle || '' } : null,
    retry: t.retry || null, model: t.model || null,
    pending_approval: pa ? { id: pa.id || `${t.id}:${pa.stepNumber}`, step: pa.stepNumber, authority: pa.authority || 'extension', consequence: pa.consequence || 'send', domain: pa.domain || '',
      reason: String(pa.reason || '').slice(0, 300), action: { type: pa.decision?.action?.type || '', target: String(pa.targetElement?.text || pa.targetElement?.label || '').slice(0, 120), near: nextTo(pa.targetElement), text: String(pa.decision?.action?.text || '').slice(0, 300), url: String(pa.decision?.action?.url || '').slice(0, 500) } } : null,
    last_approval: t.lastApproval || null,
    pending_question: t.pendingQuestion || null, pending_site: t.pendingSite || null,
    final_answer: String(t.finalAnswer || '').slice(0, 4000), extracted: t.extractedData ?? null, error: t.error || '', failure: t.failure || null,
    started_at: t.startedAt || null, finished_at: t.finishedAt || null, last_log: (t.logs || []).at(-1)?.message || '',
  };
};
const queuedView = (id, q) => ({ task_id: id, status: 'queued', phase: 'queued', detail: 'Waiting for a free agent in Chrome', queue_id: q?.id || null });
async function queuedFor(id) { return (await defaultStore.getQueue()).find((q) => q.options?.coreTaskId === id) || null; }
async function appAgent(id) {
  await pool.recover();
  const a = pool.byCoreTask(id);
  if (!a) throw Object.assign(new Error('No task from Operator with that id is running in Chrome.'), { code: 'not_found' });
  return a;
}
bridge.agents = {
  async start(goal, o) {
    await pool.recover();
    // Starting twice (a retried call, a restarted worker) re-attaches to the same run; a new
    // attempt after a failed or stopped one continues that conversation in a new run.
    const prev = pool.byCoreTask(o.coreTaskId);
    if (prev && !['failed', 'stopped'].includes(prev.store.task?.status)) return agentView(prev);
    const waiting = await queuedFor(o.coreTaskId);
    if (waiting) return queuedView(o.coreTaskId, waiting);
    const from = prev?.store.task?.id || o.continueFromId || null;
    const r = await pool.start(goal, { origin: 'operator', coreTaskId: o.coreTaskId, route: o.route, keepTabs: Boolean(o.keepTabs),
      ...(o.tabId ? { tabId: o.tabId } : { backgroundOnly: true }), ...(from ? { continueFromId: from } : {}) });
    return r.queued ? queuedView(o.coreTaskId, { id: r.queueId }) : agentView(pool.get(r.agentId));
  },
  async get(id) {
    await pool.recover();
    const a = pool.byCoreTask(id);
    if (a) return agentView(a);
    const q = await queuedFor(id);
    if (q) return queuedView(id, q);
    const done = (await defaultStore.getTaskHistory()).find((t) => t.coreTaskId === id);
    if (done) return agentView({ id: null, store: { task: done } });
    return { task_id: id, status: 'unknown' };
  },
  async list() { await pool.recover(); return [...pool.agents.values()].filter((a) => a.store.task?.origin === 'operator').map(agentView); },
  async approve(id, { approval } = {}) {
    const a = await appAgent(id);
    // A decision answers one request: one made for an earlier request never approves a newer one.
    if (approval !== agentView(a).pending_approval?.id) return agentView(a);
    await a.runner.approvePendingAction({ authority: 'operator' });
    return agentView(a);
  },
  async reject(id, reason, { approval } = {}) {
    const a = await appAgent(id);
    if (approval && approval !== agentView(a).pending_approval?.id) return agentView(a);
    await a.runner.rejectPendingAction(reason);
    return agentView(a);
  },
  async cancel(id) {
    await pool.recover();
    const a = pool.byCoreTask(id);
    if (a) { await pool.stop(a.id); return agentView(a); }
    const q = await queuedFor(id);
    if (q) await defaultStore.removeQueued(q.id);
    return { task_id: id, status: 'stopped' };
  },
};
bridge.onSiteAllowed = (origin) => { pool.siteAllowed(origin).catch(() => {}); };

/** Decides from the user's own words whether a request should run in LIVE mode automatically. */
const holdKey='operator_emergency_v10';
const held=async()=>Boolean((await chrome.storage.local.get(holdKey))[holdKey]);
async function setHold(on){
  await chrome.storage.local.set({[holdKey]:on});
}
chrome.storage.onChanged.addListener((changes,area)=>{
  if(area==='local'&&changes[holdKey])applyHold(Boolean(changes[holdKey].newValue)).catch(console.error);
});
async function applyHold(on){
  if(on){
    await Promise.all([...pool.agents.values()].map(a=>a.runner.pauseTask('Paused by emergency control')));
    await Promise.allSettled((await defaultStore.getWatches()).filter(w=>w.enabled).map(w=>watcher.disarm(w)));
  }else{
    await projects.init();
    await watcher.armAll();
    await pool.pump();
    syncAlarms();
  }
  scheduleEmit();
}
chrome.commands?.onCommand.addListener(command=>{if(command==='pause-operator')setHold(true).catch(console.error);});

async function routeGoal(goal, options = {}) {
  if (options.backgroundOnly || options.noRoute || options.recurring !== undefined) return null;
  let tab = await chromeBrowserAdapter.getActiveTab();
  if (/\bwhatsapp\b/i.test(goal) && looksLikeChatReply(goal, '') && !tab?.url?.startsWith('https://web.whatsapp.com/')) {
    const candidates = await chrome.tabs.query({ url: 'https://web.whatsapp.com/*' });
    const requested = extractContact(goal).toLowerCase();
    for (const candidate of candidates) {
      const probe = await sendTabMessageWithRetry(candidate.id, { type: MSG_TYPE.CS_CHAT_PROBE }).catch(() => null);
      if (probe?.contact && (!requested || probe.contact.toLowerCase() === requested)) { tab = candidate; break; }
    }
  }
  if (!tab?.id || !/^https?:/i.test(tab.url || '')) return null;
  if (looksLikeChatReply(goal, tab.url)) {
    const probe = await sendTabMessageWithRetry(tab.id, { type: MSG_TYPE.CS_CHAT_PROBE }).catch(() => null);
    if (probe?.supported) {
      const contactFilter = extractContact(goal) || probe.contact;
      if (!contactFilter) throw new Error('Open the intended WhatsApp conversation to enable replies.');
      await watcher.addWatch({
        tabId: tab.id,
        label: `Auto-reply${contactFilter ? `: ${contactFilter}` : probe.contact ? `: ${probe.contact}` : ''}`,
        mode: 'chat',
        consent: true,
        consentAt: Date.now(),
        contactFilter,
        replyInstructions: goal,
        intervalSec: 2,
        stopAfterTrigger: false,
      });
      const who = contactFilter || probe.contact || 'the open chat';
      const answer = `Reply monitoring is ON for ${who}. I will prepare responses to new messages and ask before sending. I never reply to old messages, and I won't answer anything about money, codes/passwords or "are you a bot?" — I'll alert you instead. Keep this tab open. Pause or remove it any time in the Live tab.${contactFilter ? ` (Only the chat with "${contactFilter}" is handled — open it if it isn't.)` : ''}`;
      return { routed: 'chat_reply', answer, extra: { routed: 'chat_reply', detail: 'Live auto-reply started' } };
    }
  }
  if (hasLiveHint(goal)) {
    const settings = await defaultStore.getSettings();
    const cls = await classifyIntent(settings, { goal, url: tab.url, title: tab.title || '' });
    if (cls.mode === 'live_watch' && cls.watch) {
      const w = await watcher.addWatch({ ...cls.watch, tabId: tab.id, label: goal.slice(0, 60), stopAfterTrigger: true });
      const what = w.mode === 'text' ? `the text “${w.pattern}” to appear` : 'any change';
      const answer = `Live mode ON — watching this tab for ${what}, checking continuously (about every ${w.intervalSec}s${w.autoReload ? ', reloading the page' : ''}). You'll get a notification the instant it happens${w.onTriggerGoal ? `, and then I'll: ${w.onTriggerGoal}` : ''}. Keep this tab open.`;
      return { routed: 'live_watch', answer, extra: { routed: 'live_watch', detail: 'Live watch started', apiCalls: 1 } };
    }
  }
  return null;
}

const deviceWorker = new DeviceWorker(sync, pool, defaultStore);
const projects = new ProjectManager({ store: defaultStore, pool, notify: pushNotification, onChange: () => scheduleEmit() });

async function recoverInterruptedTask() {
  if(await held())return;
  await pool.recover();
  pool.ensureLoops();
  await projects.init().catch(() => {});
}

chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});

chrome.notifications?.onClicked?.addListener(async () => {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab?.windowId) {
    chrome.windows?.update?.(tab.windowId, { focused: true }).catch(() => {});
    chrome.sidePanel?.open?.({ windowId: tab.windowId }).catch(() => {});
  }
});

runMigrationIfNeeded().catch(() => {}).finally(() => recoverInterruptedTask());
chrome.runtime.onStartup?.addListener(recoverInterruptedTask);

// ---- Live watches: re-arm after navigation, browser restart and service-worker wake-ups ----
held().then(on=>{if(!on)return watcher.armAll();}).catch(()=>{});
chrome.alarms.create(WATCH_ALARM, { periodInMinutes: 0.5 });
chrome.alarms.create(DOTS_ALARM, { periodInMinutes: 5 });
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if(await held())return;
  if (changeInfo.status === 'complete') watcher.onTabComplete(tabId, tab).catch(() => {});
});

// ---- Right-click menu + keyboard shortcut ----
chrome.runtime.onInstalled?.addListener(() => {
  chrome.contextMenus?.removeAll?.(() => {
    chrome.contextMenus.create({ id: 'operator-selection', title: 'Ask Operator about "%s"', contexts: ['selection'] });
    chrome.contextMenus.create({ id: 'operator-page', title: 'Run Operator on this page…', contexts: ['page'] });
    chrome.contextMenus.create({ id: 'operator-watch', title: 'Watch this page for changes (Operator)', contexts: ['page'] });
  });
});
chrome.contextMenus?.onClicked?.addListener(async (info, tab) => {
  if (tab?.windowId) chrome.sidePanel?.open?.({ windowId: tab.windowId }).catch(() => {});
  if (info.menuItemId === 'operator-selection' && info.selectionText) {
    await pool.start(`Regarding this selected text from ${tab?.url || 'the current page'}:\n"${info.selectionText.slice(0, 1500)}"\n\nExplain it, and if it suggests something to look up or do on the page, do it.`, { recurring: false, useActiveTab: true });
  } else if (info.menuItemId === 'operator-watch' && tab?.id) {
    await watcher.addWatch({ tabId: tab.id, label: tab.title || 'Page watch', mode: 'change', intervalSec: 15, stopAfterTrigger: false });
  }
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if(await held())return;
  if (alarm.name === KEEPALIVE_ALARM) {
    await recoverInterruptedTask();
  } else if (alarm.name === MONITOR_ALARM) {
    await pool.runMonitorTicks();
    syncAlarms();
  } else if (alarm.name === DOTS_ALARM) {
    await dotManager.pollSchedules();
  } else if (alarm.name === WATCH_ALARM) {
    syncSoon();
    await deviceWorker.poll().catch(() => {});
    await Promise.allSettled([...pool.agents.values()].filter(a => a.store.task?.waitingChat).map(a => a.runner.checkChatReply()));
    await watcher.pollReloads();
    await watcher.armAll(); // cheap safety net if a content script was lost
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender?.id && chrome.runtime?.id && sender.id !== chrome.runtime.id) return false;
  if (!message || !message.type || ['OPERATOR_RENDER_CLIP','OPERATOR_SCREEN_FRAME'].includes(message.type)) return false;
  const fromWebTab = sender.tab && !String(sender.url || '').startsWith(chrome.runtime.getURL(''));
  if (fromWebTab && ![MSG_TYPE.WATCH_TRIGGERED, MSG_TYPE.STOP_TASK].includes(message.type)) return false;
  if (message.type === MSG_TYPE.STATE_UPDATED) return false; // our own broadcast

  (async () => {
    if(message.type==='OPERATOR_HOLD'){
      await setHold(message.on!==false);
      sendResponse({ok:true});return;
    }
    if([MSG_TYPE.RESUME_PARALLEL_TASK,'OPERATOR_CREATE_PROJECT',MSG_TYPE.START_TASK,MSG_TYPE.QUEUE_TASK,MSG_TYPE.APPROVE_ACTION,MSG_TYPE.RESUME_TASK,MSG_TYPE.RUN_PARALLEL,MSG_TYPE.WATCH_TRIGGERED,MSG_TYPE.CONTINUE_CHAT,MSG_TYPE.RETRY_TASK,MSG_TYPE.USER_REPLY,'OPERATOR_CHAT'].includes(message.type) && await held()){
      sendResponse({ok:false,error:'Operator is paused. Unlock it first.'});return;
    }
    switch (message.type) {
      case 'OPERATOR_CONNECT_MAIL':
        await connectMail();
        sendResponse({ ok: true }); break;
      case 'OPERATOR_DISCONNECT_MAIL':
        await disconnectMail();
        sendResponse({ ok: true }); break;
      case 'OPERATOR_MAIL_DIGEST': {
        // Recent inbox messages for the Today tab, which hands them to Operator's core as follow-ups.
        // searchMail masks codes and withholds sensitive messages' contents.
        try {
          const { operator_mail_connected: on } = await chrome.storage.local.get('operator_mail_connected');
          if (!on) { sendResponse({ ok: false, error: 'Gmail is not connected.' }); break; }
          const messages = await searchMail('Check my inbox for emails that need a reply', 'in:inbox newer_than:3d -category:promotions -category:social', { limit: 25 });
          sendResponse({ ok: true, messages });
        } catch (e) { sendResponse({ ok: false, error: e.message }); }
        break;
      }
      case 'OPERATOR_HAS_DEBUGGER':
        sendResponse({ ok: true, granted: await hasDebugger() });
        break;
      case MSG_TYPE.GET_STATE:
        await pool.recover();
        sendResponse({ ok: true, state: await buildState() });
        break;
      case MSG_TYPE.RUN_PARALLEL: {
        const goals = splitInstruction(message.instruction || '');
        const results = await pool.startMany(goals, { recurring: false, backgroundOnly:true });
        sendResponse({ ok: true, started: results.filter((r) => !r.queued).length, queued: results.filter((r) => r.queued).length, state: await emitFull() });
        break;
      }
      case MSG_TYPE.PAUSE_PARALLEL_TASK:
        await pool.pause(message.id);
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.RESUME_PARALLEL_TASK:
        await pool.resume(message.id);
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.CANCEL_PARALLEL_TASK:
        await pool.stop(message.id);
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.RETRY_PARALLEL_TASK:
        await pool.retry(message.id);
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.BOOST_PARALLEL_TASK:
        await defaultStore.reorderQueue(message.id);
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.STOP_ALL_PARALLEL:
        await pool.stopAll();
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case 'OPERATOR_CLOUD_CONFIGURE':
        await sync.configure({ url: message.url, token: message.token, acceptJobs: message.acceptJobs, verify: true });
        sendResponse({ ok: true, enabled: await sync.enabled() });
        break;
      case 'OPERATOR_CLOUD_FLUSH':
        sendResponse({ ok: true, ...(await sync.flush()) });
        break;
      case 'OPERATOR_FOLLOW_UP': {
        const card = (await buildState()).suggestions.find(x => x.id === message.id);
        if (!card) throw new Error('This follow-up is no longer current.');
        if (!message.dismiss) await pool.start(card.goal, { backgroundOnly:true, dotPermissions: 'read_only', recurring: false });
        await defaultStore._withLock('suggestions', async () => {
          const ids = await defaultStore.backend.get('operator_dismissed_suggestions') || [];
          await defaultStore.backend.set('operator_dismissed_suggestions', [...new Set([...ids,card.id])].slice(-256));
        });
        sendResponse({ ok: true, state: await emitFull() }); break;
      }
      case 'OPERATOR_CREATE_PROJECT': {
        await projects.init();
        const id = message.spec ? await projects.create(message.spec,Boolean(message.draftOnly)) : await projects.createResearch(message.topic);
        sendResponse({ ok: true, projectId: id, state: await emitFull() });
        break;
      }
      case 'OPERATOR_CANCEL_PROJECT':
        await projects.cancel(message.id);
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case 'OPERATOR_DISMISS_PROJECT':
        await projects.dismiss(message.id);
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.FOCUS_AGENT:
        pool.focus(message.agentId);
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.DISMISS_AGENT:
        if (message.agentId) await pool.dismiss(message.agentId);
        else await pool.dismissFinished();
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.REMOVE_QUEUED:
        await defaultStore.removeQueued(message.id);
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.START_TASK: {
        const opts = { useActiveTab: true, ...(message.options || {}) };
        const parts = !opts.noSplit && !opts.continueFromId ? splitIndependent(message.goal) : [message.goal];
        const results = [];
        for (const goal of parts) {
          const routed = await routeGoal(goal, opts);
          results.push(routed
            ? { routed: routed.routed, ...(await pool.recordRouted(goal, routed.answer, routed.extra)) }
            : await pool.start(goal, { ...opts, useActiveTab: opts.useActiveTab && results.length === 0 }));
        }
        const r = { ...results[0], split: results.length, queued: results.some(x => x.queued) };
        sendResponse({ ok: true, ...r, state: await emitFull() });
        break;
      }
      case 'OPERATOR_CHAT': {
        const opts = { useActiveTab: true, ...(message.options || {}) };
        const current = !message.fresh && !pool.blank ? pool.get(pool.focusId)?.store.task : null;
        const followUp = current && !current.autoReply;
        const parts = !followUp && !opts.noSplit ? splitIndependent(message.text) : [message.text];
        if (parts.length > 1) {
          pool.blank = false;
          const results = [];
          for (const goal of parts) results.push(await pool.start(goal, { ...opts, useActiveTab: opts.useActiveTab && results.length === 0 }));
          sendResponse({ ok: true, ...results[0], split: results.length, state: await emitFull() });
          break;
        }
        if (!followUp) {
          const routed = opts.noRoute || opts.media ? null : await routeGoal(message.text, opts);
          if (routed) {
            sendResponse({ ok: true, routed: routed.routed, ...(await pool.recordRouted(message.text, routed.answer, routed.extra)), state: await emitFull() });
            break;
          }
        }
        const r = await pool.chat(message.text, { ...opts, fresh: Boolean(message.fresh) });
        sendResponse({ ok: true, ...r, state: await emitFull() });
        break;
      }
      case 'OPERATOR_NEW_CHAT':
        pool.newChat();
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.QUEUE_TASK: {
        await defaultStore.enqueue(message.goal, message.options || {});
        pool.pump().catch(() => {});
        sendResponse({ ok: true, state: await emitFull() });
        break;
      }
      case MSG_TYPE.CLEAR_QUEUE:
        await defaultStore.clearQueue();
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.CONTINUE_CHAT:
        sendResponse({ ok: true, ...(await pool.start(message.goal, { useActiveTab: true, ...(message.options || {}), continueFromId: message.chatId })) });
        break;
      case MSG_TYPE.GET_CHAT:
        sendResponse({ ok: true, chat: await defaultStore.getChat(message.chatId) });
        break;
      case MSG_TYPE.DELETE_CHAT:
        await defaultStore.deleteChat(message.chatId);
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.SEARCH_CHATS: {
        const hits = searchChats(await defaultStore.getTaskHistory(), message.query || '', 20);
        sendResponse({ ok: true, ids: hits.map((h) => h.id) });
        break;
      }
      case MSG_TYPE.ADD_MEMORY:
        await defaultStore.addMemory(message.text, 'user', { type: message.memoryType, courseId: message.courseId });
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.UPDATE_MEMORY:
        await defaultStore.updateMemory(message.id, message.patch || {});
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.ADD_DOT:
        sendResponse({ ok: true, dot: await dotManager.addDot(message.dot || {}), state: await emitFull() });
        break;
      case MSG_TYPE.UPDATE_DOT:
        sendResponse({ ok: true, dot: await dotManager.updateDot(message.id, message.patch || {}), state: await emitFull() });
        break;
      case MSG_TYPE.DELETE_DOT:
        await dotManager.deleteDot(message.id);
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.TOGGLE_DOT:
        await dotManager.toggleDot(message.id, message.enabled);
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.RUN_DOT:
        sendResponse({ ok: true, result: await dotManager.runDot(message.id), state: await emitFull() });
        break;
      case MSG_TYPE.COMPLETE_ONBOARDING: {
        const cur = await defaultStore.getSettings();
        await defaultStore.saveSettings({ ...cur, onboardingCompleted: true });
        sendResponse({ ok: true, state: await emitFull() });
        break;
      }
      case MSG_TYPE.CLEAR_AUDIT_LOG:
        await defaultStore.clearAuditLog();
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.SET_PERMISSION_MODE: {
        const cur = await defaultStore.getSettings();
        await defaultStore.saveSettings({ ...cur, permissionMode: message.mode });
        sendResponse({ ok: true, state: await emitFull() });
        break;
      }
      case MSG_TYPE.ADD_TRUSTED_DOMAIN: {
        const cur = await defaultStore.getSettings();
        const list = parseDomainList(cur.allowedDomains);
        const domain = String(message.domain || '').trim().toLowerCase();
        if (domain && !list.includes(domain)) list.push(domain);
        await defaultStore.saveSettings({ ...cur, allowedDomains: list.join(', ') });
        sendResponse({ ok: true, state: await emitFull() });
        break;
      }
      case MSG_TYPE.REVOKE_TRUSTED_DOMAIN: {
        const cur = await defaultStore.getSettings();
        const domain = String(message.domain || '').trim().toLowerCase();
        const list = parseDomainList(cur.allowedDomains).filter((d) => d !== domain);
        await defaultStore.saveSettings({ ...cur, allowedDomains: list.join(', ') });
        sendResponse({ ok: true, state: await emitFull() });
        break;
      }
      case MSG_TYPE.SYNC_CANVAS: {
        const prev = await defaultStore.getCanvasData();
        const { canvasBaseUrl } = await defaultStore.getSettings();
        const client = new PolyUCanvasClient({ baseUrl: normalizeCanvasUrl(canvasBaseUrl) });
        const synced = await client.syncAll(prev.assignmentStatuses || {});
        const prevIds = new Set((prev.assignments || []).map((a) => a.id));
        const newOnes = synced.assignments.filter((a) => !prevIds.has(a.id));
        if (newOnes.length > 0) {
          pushNotification('Canvas Update', `${newOnes.length} new assignment(s) posted: ${newOnes[0].title}`);
        }
        await defaultStore.saveCanvasData(synced);
        sendResponse({ ok: true, canvasData: synced, state: await emitFull() });
        break;
      }
      case MSG_TYPE.UPDATE_ASSIGNMENT_STATUS:
        await defaultStore.updateAssignmentStatus(message.assignmentId, message.status);
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.PARSE_FILE: {
        const bytes = new Uint8Array(message.bytes || []);
        const parsed = await parseDocument(message.filename || 'file.txt', bytes);
        sendResponse({ ok: true, parsed });
        break;
      }
      case MSG_TYPE.TEST_CONNECTION: {
        const settings = message.settings ? { ...(await defaultStore.getSettings()), ...message.settings } : await defaultStore.getSettings();
        const health = await checkBackendHealth(settings);
        sendResponse({ ok: true, health });
        break;
      }
      case MSG_TYPE.DELETE_MEMORY:
        await defaultStore.deleteMemory(message.id);
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.CLEAR_MEMORY:
        await defaultStore.clearMemories();
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.ADD_WATCH: {
        const w = await watcher.addWatch(message.watch || {});
        sendResponse({ ok: true, watch: w, state: await emitFull() });
        break;
      }
      case MSG_TYPE.REMOVE_WATCH:
        await watcher.remove(message.id);
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.TOGGLE_WATCH:
        await watcher.toggle(message.id, message.enabled);
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.WATCH_TRIGGERED:
        sendResponse(await watcher.handleMessage(message, sender.tab?.id));
        break;
      case MSG_TYPE.SAVE_PROMPT:
        await defaultStore.addPrompt(message.name, message.goal);
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.DELETE_PROMPT:
        await defaultStore.deletePrompt(message.id);
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.EXPORT_DATA:
        sendResponse({ ok: true, data: await defaultStore.exportAll() });
        break;
      case MSG_TYPE.IMPORT_DATA:
        await defaultStore.importAll(message.data);
        sendResponse({ ok: true, state: await emitFull() });
        break;
      case MSG_TYPE.PAUSE_TASK:
        sendResponse({ ok: true, task: await pool.pause(message.agentId) });
        break;
      case MSG_TYPE.RESUME_TASK:
        sendResponse({ ok: true, task: await pool.resume(message.agentId) });
        break;
      case MSG_TYPE.STOP_TASK:
        if (fromWebTab) {
          const agent = pool.list().find(a => a.tabIds.includes(sender.tab.id) && a.status === 'running');
          if (agent) await pool.stop(agent.id);
          sendResponse({ ok: Boolean(agent) });
        } else sendResponse({ ok: true, task: await pool.stop(message.agentId) });
        break;
      case MSG_TYPE.RETRY_TASK:
        sendResponse({ ok: true, task: await pool.retry(message.agentId) });
        break;
      case MSG_TYPE.APPROVE_ACTION:
        if (message.taskId && pool.get(message.agentId)?.store.task?.id !== message.taskId) throw Error('Task changed. Review again.');
        sendResponse({ ok: true, task: await pool.approve(message.agentId) });
        break;
      case MSG_TYPE.REJECT_ACTION:
        if (message.taskId && pool.get(message.agentId)?.store.task?.id !== message.taskId) throw Error('Task changed. Review again.');
        sendResponse({ ok: true, task: await pool.reject(message.agentId, message.reason) });
        break;
      case MSG_TYPE.USER_REPLY:
        sendResponse({ ok: true, task: await pool.reply(message.agentId, message.text) });
        break;
      case MSG_TYPE.CLEAR_HISTORY:
        await defaultStore.clearTaskHistory();
        {
          const clearedState = await buildState();
          broadcastState(clearedState);
          sendResponse({ ok: true, state: clearedState });
        }
        break;
      case MSG_TYPE.SAVE_PROFILE:
        await defaultStore.saveUserProfile(message.profile);
        {
          const profileState = await buildState();
          broadcastState(profileState);
          sendResponse({ ok: true, state: profileState });
        }
        break;
      case MSG_TYPE.SAVE_SETTINGS:
        await defaultStore.saveSettings({...message.settings,emergencyStop:false});
        {
          const settingsState = await buildState();
          broadcastState(settingsState);
          sendResponse({ ok: true, state: settingsState });
        }
        break;
      case MSG_TYPE.TEST_NOTIFICATION: {
        chrome.notifications?.create?.(`operator_test_${Date.now()}`, {
          type: 'basic',
          iconUrl: chrome.runtime?.getURL?.('icons/icon128.png') || 'icons/icon128.png',
          title: 'Operator Notifications Active',
          message: 'You will be alerted for approvals, CAPTCHAs, completions, and errors.',
          priority: 1,
        });
        sendResponse({ ok: true });
        break;
      }
      case MSG_TYPE.CHECK_BACKEND: {
        const settings = await defaultStore.getSettings();
        const health = await checkBackendHealth(settings);
        sendResponse({ ok: true, health });
        break;
      }
      case 'OPERATOR_BRIDGE_STATUS':
        sendResponse({ ok: true, bridge: bridge.snapshot(), sites: await bridge.sites() }); break;
      case 'OPERATOR_BRIDGE_RECONNECT':
        bridge.delay = 1000;
        if (!bridge.port) bridge.connect();
        sendResponse({ ok: true, bridge: bridge.snapshot() }); break;
      case 'OPERATOR_BRIDGE_SITE': {
        // From this extension's own pages: the owner, in Chrome, allowing or removing a site.
        const r = message.action === 'grant' ? await bridge.grant(message.url, { subdomains: message.subdomains, by: 'owner' }) : await bridge.revoke(message.url);
        sendResponse({ ok: true, ...r }); break;
      }
      case 'OPERATOR_BRIDGE_REQUEST':
        try { sendResponse({ ok: true, result: await bridge.request(String(message.method), message.params || {}) }); }
        catch (e) { sendResponse({ ok: false, error: e.message, code: e.code }); }
        break;
      default:
        sendResponse({ ok: false, error: `Unknown message type: ${message.type}` });
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: err?.message || 'Service worker error' });
  });

  return true;
});
