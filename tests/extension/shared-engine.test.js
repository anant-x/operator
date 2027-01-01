// The extension's engine as the one browser engine (v18.1): whose models a step is planned with,
// how a provider failure is shown and retried in place (never left "in progress"), the sites a
// task from the Operator app may use, and who approves its consequential actions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setAppModels, usesAppModels, requestNextStep, ProviderError, TRANSIENT_KINDS } from '../../apps/extension/background/apiClient.js';
import { AgentRunner } from '../../apps/extension/background/agentLoop.js';
import { BREAK, NEXT, PROVIDER_RETRY_DELAYS } from '../../apps/extension/background/agent/runLoop.js';
import { TASK_STATUS, ACTION_TYPE } from '../../apps/extension/shared/types.js';

const payload = { goal: 'play krillion and beat high score', stepNumber: 2, observation: { url: 'https://krillion.io/', title: 'Krillion', elements: [], visibleText: 'Daily Dive' } };
const DECISION = JSON.stringify({ thought: 'start a round', action: { type: 'click', operatorId: 'op-1' } });
const geminiOk = (text) => async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status: 200, headers: { 'content-type': 'application/json' } });

test('whose models: tasks from the app always use the app\'s; a model picked in the extension stays the owner\'s', () => {
  setAppModels(null);
  assert.equal(usesAppModels({ _origin: 'operator' }), false, 'not connected: nothing to use');
  setAppModels(async () => ({ ok: true, text: '{}' }));
  try {
    assert.equal(usesAppModels({ _origin: 'operator', provider: 'backend' }), true);
    assert.equal(usesAppModels({}), true, 'no choice made here: the app\'s models');
    assert.equal(usesAppModels({ provider: 'gemini', apiModel: 'gemini-3.8-flash' }), true, 'the built-in default is not a choice');
    assert.equal(usesAppModels({ provider: 'gemini', apiModel: 'gemini-2.5-flash' }), true, 'nor is a former default');
    assert.equal(usesAppModels({ provider: 'gemini', apiModel: 'gemini-9-ultra-preview' }), false, 'a model picked here');
    assert.equal(usesAppModels({ provider: 'backend' }), false, 'an own backend');
    assert.equal(usesAppModels({ provider: 'custom' }), false, 'an own compatible server');
    assert.equal(usesAppModels({ modelSource: 'extension' }), false);
    assert.equal(usesAppModels({ modelSource: 'app', provider: 'backend' }), true);
  } finally { setAppModels(null); }
});

test('a step planned with the app\'s models says which model answered; the app is told the task and purpose', async () => {
  const asked = [];
  let seen = null;
  setAppModels(async (req) => { asked.push(req); return { ok: true, text: DECISION, provider: 'anthropic', model: 'a-model', attempts: [{ provider: 'gemini', ok: false, kind: 'overloaded' }, { provider: 'anthropic', ok: true }], replaced_from: 'gemini-3.8-flash' }; });
  try {
    const fetchImpl = async () => assert.fail('no provider is called from the extension');
    const d = await requestNextStep({ _origin: 'operator', _coreTaskId: 'task-9', _purpose: 'plan', _onModel: (m) => { seen = m; } }, payload, fetchImpl);
    assert.equal(d.action.type, 'click');
    assert.equal(asked[0].task_id, 'task-9');
    assert.equal(asked[0].purpose, 'plan');
    assert.equal(asked[0].route, 'reasoning');
    assert.deepEqual({ via: seen.via, provider: seen.provider, model: seen.model, replacedFrom: seen.replacedFrom }, { via: 'app', provider: 'anthropic', model: 'a-model', replacedFrom: 'gemini-3.8-flash' });
  } finally { setAppModels(null); }
});

test('the app\'s failure keeps its kind: an overload is transient, an exhausted budget is final', async () => {
  try {
    setAppModels(async () => ({ ok: false, error: { kind: 'overloaded', message: 'Gemini 3.8 Flash is overloaded', retry_in_ms: 9000, attempts: [{ provider: 'gemini', model: 'gemini-3.8-flash', ok: false, kind: 'overloaded' }] } }));
    const e = await requestNextStep({ _origin: 'operator' }, payload).catch((x) => x);
    assert.ok(e instanceof ProviderError);
    assert.equal(e.kind, 'overloaded');
    assert.equal(e.transient, true);
    assert.equal(e.retryInMs, 9000);
    assert.equal(e.provider, 'gemini');
    assert.equal(e.via, 'app');
    setAppModels(async () => ({ ok: false, error: { kind: 'budget', message: 'Daily spending limit reached', attempts: [] } }));
    const b = await requestNextStep({ _origin: 'operator' }, payload).catch((x) => x);
    assert.equal(b.kind, 'budget');
    assert.equal(b.transient, false);
    assert.ok(b.advice.what);
    assert.ok(TRANSIENT_KINDS.has('rate_limit') && !TRANSIENT_KINDS.has('auth'));
  } finally { setAppModels(null); }
});

test('the app unreachable: a task from the app waits for it; a task started here falls back to the extension\'s own key', async () => {
  setAppModels(async () => { throw Object.assign(new Error('Chrome bridge disconnected'), { code: 'disconnected' }); });
  try {
    const e = await requestNextStep({ _origin: 'operator', apiKey: 'unused-local-key-value-0000' }, payload, async () => assert.fail('a task from the app never uses the extension\'s key')).catch((x) => x);
    assert.equal(e.kind, 'network');
    assert.equal(e.transient, true);
    assert.match(e.message, /Operator's models could not be reached/);
    let via = null;
    const d = await requestNextStep({ provider: 'gemini', apiKey: 'unused-local-key-value-0000', _onModel: (m) => { via = m.via; } }, payload, geminiOk(DECISION));
    assert.equal(d.action.type, 'click');
    assert.equal(via, 'extension');
    // No key here and the app unreachable: a clear, retryable failure, not a crash.
    const none = await requestNextStep({ provider: 'gemini' }, payload).catch((x) => x);
    assert.equal(none.kind, 'network');
    // The app has no model at all, but the owner has a key here: a task started here still runs.
    setAppModels(async () => ({ ok: false, error: { kind: 'no_model', message: 'No provider is set up in Operator', attempts: [] } }));
    const own = await requestNextStep({ provider: 'gemini', apiKey: 'unused-local-key-value-0000' }, payload, geminiOk(DECISION));
    assert.equal(own.action.type, 'click');
    const app = await requestNextStep({ _origin: 'operator', provider: 'gemini', apiKey: 'unused-local-key-value-0000' }, payload, geminiOk(DECISION)).catch((x) => x);
    assert.equal(app.kind, 'no_model');
  } finally { setAppModels(null); }
});

test('the extension\'s own provider overloaded (the v18.0 failure): a typed, transient error', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ error: { message: 'The model is overloaded. Please try again later.', status: 'UNAVAILABLE' } }), { status: 503, headers: { 'content-type': 'application/json' } });
  const e = await requestNextStep({ provider: 'gemini', apiKey: 'unused-local-key-value-0000' }, payload, fetchImpl).catch((x) => x);
  assert.ok(e instanceof ProviderError, String(e));
  assert.equal(e.kind, 'overloaded');
  assert.equal(e.transient, true);
  assert.equal(e.provider, 'gemini');
  assert.equal(e.via, 'extension');
});

function runner(extra = {}) {
  const archived = [], audits = [], logs = [];
  let current = null;
  const store = {
    saveCurrentTask: async (t) => { current = t; }, getCurrentTask: async () => current, getFullState: async () => ({}),
    archiveTask: async (t) => archived.push(t), appendAuditLog: async (e) => audits.push(e),
  };
  const r = new AgentRunner({ store, browser: {}, planner: {}, ...extra });
  const append = r._appendLog.bind(r);
  r._appendLog = async (t, level, text) => { logs.push({ level, text }); return append(t, level, text); };
  return { r, store, archived, audits, logs, set: (t) => { current = t; } };
}
const task = (over = {}) => ({ id: 't1', goal: 'play krillion and beat high score', status: TASK_STATUS.RUNNING, stepHistory: [], messages: [], logs: [], usage: { apiCalls: 0, estimatedTokens: 0 }, ...over });
const overloaded = (over = {}) => new ProviderError('Gemini 3.8 Flash is overloaded (503)', { kind: 'overloaded', provider: 'gemini', model: 'gemini-3.8-flash', ...over });

test('an overloaded provider is retried in place: the task says Retrying with its countdown, and stopping ends the wait', async () => {
  const { r, logs } = runner();
  const t = task({ origin: 'operator' });
  r._activeRunToken = 'run-1';
  const started = Date.now();
  const waiting = r._providerFailure(t, overloaded(), 'run-1');
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(t.status, TASK_STATUS.RUNNING, 'not failed, not stuck: retrying');
  assert.equal(t.currentPhase, 'retrying');
  assert.match(t.currentPhaseDetail, /gemini.*is overloaded\. Trying again in 2 s \(1 of 6\)/i);
  assert.deepEqual({ kind: t.retry.kind, provider: t.retry.provider, attempt: t.retry.attempt, of: t.retry.of }, { kind: 'overloaded', provider: 'gemini', attempt: 1, of: PROVIDER_RETRY_DELAYS.length });
  assert.ok(t.retry.next_at >= started + PROVIDER_RETRY_DELAYS[0] - 5);
  assert.ok(logs.some((l) => l.level === 'warn' && /Trying again/.test(l.text)));
  r._activeRunToken = null; // the owner pressed Stop
  assert.equal(await waiting, BREAK);
  assert.ok(Date.now() - started < PROVIDER_RETRY_DELAYS[0], 'stopping does not wait out the countdown');

  // The provider's own Retry-After is honoured when longer than the schedule (bounded to 2 minutes).
  const t2 = task({ providerRetries: 2 });
  r._activeRunToken = 'run-2';
  const w2 = r._providerFailure(t2, overloaded({ retryInMs: 45000 }), 'run-2');
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(t2.retry.attempt, 3);
  assert.ok(t2.retry.next_at - Date.now() > 40000);
  r._activeRunToken = null;
  assert.equal(await w2, BREAK);

  // A short wait, completed: the step is tried again.
  const t3 = task();
  r._activeRunToken = 'run-3';
  const saved = PROVIDER_RETRY_DELAYS[0];
  PROVIDER_RETRY_DELAYS[0] = 30;
  try { assert.equal(await r._providerFailure(t3, overloaded(), 'run-3'), NEXT); } finally { PROVIDER_RETRY_DELAYS[0] = saved; }
});

test('after the last retry, or on a failure that will not pass by itself, the task fails with the reason and what to do', async () => {
  const { r, archived } = runner();
  const t = task({ providerRetries: PROVIDER_RETRY_DELAYS.length });
  r._activeRunToken = 'run-1';
  assert.equal(await r._providerFailure(t, overloaded({ attempts: [{ provider: 'gemini', ok: false }] }), 'run-1'), BREAK);
  assert.equal(t.status, TASK_STATUS.FAILED);
  assert.equal(t.currentPhase, 'failed');
  assert.match(t.currentPhaseDetail, /overloaded after 7 tries/);
  assert.equal(t.failure.kind, 'overloaded');
  assert.equal(t.failure.provider, 'gemini');
  assert.ok(t.failure.action, 'says what the owner can do');
  assert.equal(t.retry, null);
  assert.equal(archived.length, 1);
  assert.match(t.messages.at(-1).content || t.messages.at(-1).text || JSON.stringify(t.messages.at(-1)), /I had to stop/);

  const key = task();
  assert.equal(await r._providerFailure(key, new ProviderError('API key not valid (401)', { kind: 'auth', provider: 'gemini' }), 'run-1'), BREAK);
  assert.equal(key.status, TASK_STATUS.FAILED);
  assert.equal(key.failure.kind, 'auth');
  assert.doesNotMatch(key.currentPhaseDetail, /tries/, 'a final failure is not retried');
});

test('sites: a task from the app uses only sites the owner allowed for the app, and waits to be allowed', async () => {
  const allowed = new Set(['https://krillion.io']);
  const guard = async (url) => { const origin = new URL(url).origin; return { origin, allowed: allowed.has(origin) }; };
  const { r } = runner({ siteGuard: guard });
  assert.equal(await r._siteBlocked(task({ origin: 'operator' }), 'https://krillion.io/party'), null);
  assert.equal(await r._siteBlocked(task({ origin: 'extension' }), 'https://bank.example/'), null, 'the side panel\'s own tasks are unchanged');
  assert.equal(await r._siteBlocked(task({ origin: 'operator' }), 'about:blank'), null);
  const t = task({ origin: 'operator' });
  assert.equal(await r._siteBlocked(t, 'https://bank.example/transfer'), BREAK);
  assert.equal(t.status, TASK_STATUS.WAITING_USER_INPUT);
  assert.equal(t.currentPhase, 'waiting_site');
  assert.deepEqual(t.pendingSite, { origin: 'https://bank.example', url: 'https://bank.example/transfer' });
  assert.match(t.pendingQuestion, /not allowed on bank\.example/);
  // Navigating there is refused the same way, before the tab goes anywhere.
  const nav = task({ origin: 'operator' });
  assert.equal(await r._guard(nav, {}, { type: ACTION_TYPE.NAVIGATE, url: 'https://bank.example/' }), BREAK);
  assert.equal(nav.pendingSite.origin, 'https://bank.example');
  // With no answer from the bridge, nothing is allowed.
  const closed = runner();
  assert.equal(await closed.r._siteBlocked(task({ origin: 'operator' }), 'https://krillion.io/'), BREAK);
  const failing = runner({ siteGuard: async () => { throw new Error('bridge gone'); } });
  assert.equal(await failing.r._siteBlocked(task({ origin: 'operator' }), 'https://krillion.io/'), BREAK);

  // Allowed from either window: the waiting task carries on; another site's grant does not.
  const { r: r2, set } = runner({ siteGuard: guard });
  let kicked = 0;
  r2._kickoffLoop = () => { kicked++; };
  set(t);
  assert.equal(await r2.continueAfterSite('https://other.example'), false);
  assert.equal(await r2.continueAfterSite('https://bank.example'), true);
  assert.equal(t.status, TASK_STATUS.RUNNING);
  assert.equal(t.pendingSite, null);
  assert.equal(kicked, 1);
});

test('approvals: the app decides every consequential action of its tasks, by the shared rules; the side panel cannot approve them', async () => {
  const observation = { url: 'https://web.whatsapp.com/', elements: [{ operatorId: 'op-1', tag: 'div', role: 'textbox', label: 'Type a message' }, { operatorId: 'op-2', tag: 'a', text: 'Archived', href: '/archived' }], visibleText: 'Mira' };
  const ctx = { observation, targetTab: { id: 4 }, stepNumber: 3 };
  const send = { type: 'type', operatorId: 'op-1', text: 'See you at 7', pressEnter: true };
  const { r, set } = runner();
  const fromApp = task({ origin: 'operator', originDomain: 'web.whatsapp.com' });
  assert.equal(await r._gate(fromApp, { permissionMode: 'autonomous' }, { thought: 'reply' }, send, ctx), BREAK, 'whatever the extension\'s own mode');
  assert.equal(fromApp.status, TASK_STATUS.WAITING_APPROVAL);
  const pa = fromApp.pendingApproval;
  assert.equal(pa.authority, 'operator');
  assert.equal(pa.consequence, 'send');
  assert.equal(pa.domain, 'web.whatsapp.com');
  assert.match(pa.id, /^t1:3:/);
  assert.match(fromApp.currentPhaseDetail, /Waiting for Operator to approve/);
  // A harmless step of a task from the app goes ahead without asking.
  const nav = await r._gate(task({ origin: 'operator', originDomain: 'web.whatsapp.com' }), { permissionMode: 'ask' }, { thought: 'open archive' }, { type: 'click', operatorId: 'op-2' }, ctx);
  assert.equal(typeof nav, 'object');
  // A button no list knows is asked about, whatever the extension's own mode.
  const unknown = task({ origin: 'operator', originDomain: 'portal.example' });
  assert.equal(await r._gate(unknown, { permissionMode: 'autonomous' }, { thought: 'quit it' }, { type: 'click', operatorId: 'op-3' }, { ...ctx, observation: { url: 'https://portal.example/', elements: [{ operatorId: 'op-3', tag: 'button', text: 'Quit course' }] } }), BREAK);
  assert.equal(unknown.pendingApproval.authority, 'operator');
  // A game answer is not a message, but only when the page shows a round open for that box.
  const round = { url: 'https://krillion.io/', elements: [{ operatorId: 'op-7', tag: 'input', label: 'Your answer' }], krillion: { accepting: true, answerId: 'op-7', category: 'Name a fish' } };
  const answer = { type: 'type', operatorId: 'op-7', text: 'Salmon', pressEnter: true, gamePrompt: 'Name a fish' };
  assert.equal(typeof await r._gate(task({ origin: 'operator', originDomain: 'krillion.io' }), { permissionMode: 'ask' }, { thought: 'answer' }, answer, { observation: round, targetTab: { id: 5 }, stepNumber: 1 }), 'object');
  // The dive's own two buttons are moves of the game too. Anything else there is asked about, and so are they elsewhere.
  const press = async (text, { krillion = { mode: 'dive', accepting: false }, type = 'button', mode = 'ask' } = {}) => {
    const url = krillion ? 'https://krillion.io/' : 'https://portal.example/';
    const o = { url, elements: [{ operatorId: 'op-9', tag: 'button', type, text }], krillion };
    return await r._gate(task({ origin: 'operator', originDomain: new URL(url).hostname }), { permissionMode: mode }, { thought: 'play' }, { type: 'click', operatorId: 'op-9' }, { observation: o, targetTab: { id: 6 }, stepNumber: 1 }) === BREAK ? 'asks' : 'goes';
  };
  for (const mode of ['ask', 'autonomous']) assert.deepEqual([await press('▼ BEGIN DESCENT', { mode }), await press('DESCEND ↓', { mode })], ['goes', 'goes'], mode);
  assert.deepEqual([await press('Descend', { krillion: null }), await press('Descend', { type: 'submit' }), await press('Descend', { krillion: { mode: 'party' } }), await press('Join party'), await press('Delete my scores'), await press('Descend and share')],
    Array(6).fill('asks'));
  const claimed = task({ origin: 'operator', originDomain: 'web.whatsapp.com' });
  assert.equal(await r._gate(claimed, { permissionMode: 'autonomous' }, { thought: 'reply' }, { ...send, gamePrompt: 'Name a fish' }, ctx), BREAK, 'the model calling a message a game move changes nothing');
  assert.equal(claimed.pendingApproval.consequence, 'send');

  // The side panel cannot approve it; the app can (a fresh look at the page comes first).
  set(fromApp);
  let observed = 0;
  r.browser = { observeTab: async () => { observed++; return null; } };
  await r.approvePendingAction();
  assert.equal(fromApp.status, TASK_STATUS.WAITING_APPROVAL);
  assert.equal(observed, 0);
  await r.approvePendingAction({ authority: 'operator' }).catch(() => {});
  assert.equal(observed, 1, 'the app\'s approval proceeds to the stale-page check');
});

test('a finished task from the app stays findable by its core task id in the extension\'s history', async () => {
  const { StateStore } = await import('../../apps/extension/shared/storage.js');
  const m = new Map();
  const store = new StateStore({ get: async (k) => m.get(k), set: async (k, v) => void m.set(k, v), remove: async (k) => void m.delete(k) });
  await store.archiveTask({ id: 'x1', goal: 'play krillion and beat high score', status: TASK_STATUS.COMPLETED, origin: 'operator', coreTaskId: 'task-1', model: { via: 'app', provider: 'gemini', model: 'gemini-3.8-flash' },
    totalSteps: 2, stepHistory: [{ stepNumber: 1, action: { type: 'navigate' }, verified: true }, { stepNumber: 2, action: { type: 'done' }, verified: true }], messages: [] });
  await store.archiveTask({ id: 'x2', goal: 'check my email', status: TASK_STATUS.FAILED, failure: { kind: 'auth' }, stepHistory: [], messages: [] });
  const [own, fromApp] = await store.getTaskHistory();
  assert.equal(fromApp.coreTaskId, 'task-1');
  assert.equal(fromApp.origin, 'operator');
  assert.equal(fromApp.model.via, 'app');
  assert.deepEqual(fromApp.activity.map((a) => a.type), ['navigate', 'done']);
  assert.equal(own.origin, 'extension');
  assert.equal(own.coreTaskId, null);
  assert.equal(own.failure.kind, 'auth');
});

test('a task from the app closes the tabs it opened when it ends; the owner\'s tab, keep_tabs and side-panel tasks keep theirs', async () => {
  const { AgentPool } = await import('../../apps/extension/background/agentPool.js');
  const { StateStore } = await import('../../apps/extension/shared/storage.js');
  const mem = new Map();
  const store = new StateStore({ get: async (k) => mem.get(k), set: async (k, v) => void mem.set(k, v), remove: async (k) => void mem.delete(k) });
  const closed = [];
  let next = 100;
  const browser = {
    openTab: async (url) => ({ id: ++next, url }),
    getTab: async (id) => (closed.includes(id) ? null : { id }),
    closeTabById: async (id) => { closed.push(id); },
    groupTab: async () => {},
  };
  const finished = [];
  const pool = new AgentPool({ store, browser, planner: {}, onTaskFinished: (t) => finished.push(t.id) });
  const agentWith = async (id, ownerTab) => {
    const agent = pool._createAgent(id, null, ownerTab ? [ownerTab] : []);
    await agent.scopedBrowser.openTab('https://docs.acme.io/');
    return agent;
  };

  // Ends: the tab it opened closes; the owner's tab (7) stays; the app still hears about the end.
  const app = await agentWith('agent_app', 7);
  await app.runner.onTaskFinished({ id: 't-app', origin: 'operator', status: TASK_STATUS.COMPLETED });
  assert.deepEqual(closed, [101]);
  assert.deepEqual([...app.tabIds], [7], 'the owner\'s tab is never closed');
  assert.deepEqual(finished, ['t-app']);
  assert.deepEqual((await store.getAgentIndex()).find((e) => e.id === 'agent_app').opened, []);

  // Failed and stopped runs close theirs too.
  const failed = await agentWith('agent_failed');
  await failed.runner.onTaskFinished({ id: 't-f', origin: 'operator', status: TASK_STATUS.FAILED });
  assert.deepEqual(closed, [101, 102]);

  // keep_tabs, a task started in the side panel, and a task still monitoring keep their tabs.
  const kept = await agentWith('agent_kept');
  await kept.runner.onTaskFinished({ id: 't-k', origin: 'operator', keepTabs: true, status: TASK_STATUS.COMPLETED });
  const panel = await agentWith('agent_panel');
  await panel.runner.onTaskFinished({ id: 't-p', origin: 'extension', status: TASK_STATUS.COMPLETED });
  const watching = await agentWith('agent_watch');
  await watching.runner.onTaskFinished({ id: 't-w', origin: 'operator', status: TASK_STATUS.MONITORING });
  assert.deepEqual(closed, [101, 102], 'nothing else closed');

  // After a service-worker restart the pool still knows which tabs an agent opened.
  const index = await store.getAgentIndex();
  assert.deepEqual(index.find((e) => e.id === 'agent_kept').opened, [103]);
  await store.saveAgentTask('agent_kept', { id: 't-k2', origin: 'operator', status: TASK_STATUS.COMPLETED });
  const again = new AgentPool({ store, browser, planner: {} });
  await again.recover();
  assert.deepEqual([...again.agents.get('agent_kept').openedTabIds], [103]);

  // keep_tabs reaches the task only for tasks from the app.
  const runner = new AgentRunner({ store, browser: { getActiveTab: async () => null }, planner: {} });
  const keepFor = async (options) => {
    runner.startLoop = async () => {}; runner._runLoop = async () => {};
    const t = await runner.startTask('look up the release date', { backgroundOnly: true, ...options }).catch(() => null);
    return t?.keepTabs;
  };
  assert.equal(await keepFor({ origin: 'operator', coreTaskId: 'task-9', keepTabs: true }), true);
  assert.equal(await keepFor({ keepTabs: true }), false);
});
