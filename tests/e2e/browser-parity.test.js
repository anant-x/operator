// One browser engine for both interfaces (v18.1), end to end. The same command is submitted
// through the desktop command center (the daemon queue, the agent host's browser worker) and
// through the Chrome extension's side panel. Both must run on the extension's engine in the same
// real Chromium, plan with the same models (the app's router, through the "models" endpoint),
// take the same actions on the same signed-in site and reach the same verified outcome; each
// interface keeps its own guarantees: a task from the app uses only sites allowed for the app and
// has every consequential action authorized and journaled by the daemon, and the side panel
// cannot approve it. The production failure of v18.0 is replayed on the way: the model provider
// is overloaded on the first step, and the task shows Retrying with its countdown (not a stale
// "In progress") and then finishes.
//
// The model is scripted (deterministic) but the daemon, the policy and approvals, the journal,
// the worker, the router, the native host, the extension, its engine and the browser are real.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { skipWithoutDaemon, until } from '../helpers/daemon.js';
import { connectedChrome } from '../helpers/chrome.js';
import { provider } from '../helpers/scripted.js';
import { Router, textOf } from '../../packages/providers/index.js';
import { browserWorker } from '../../apps/core/workers.js';
import { modelHandler, MODELS_ENDPOINT } from '../../apps/core/modelEndpoint.js';
import { submit } from '../../apps/desktop/shell/command.js';
import { taskStatus } from '../../apps/workspace/js/taskStatus.js';
import { EXTENSION_ID } from '../../apps/chrome/identity.js';

const { chromium } = createRequire(import.meta.url)(process.env.OPERATOR_PLAYWRIGHT || 'playwright-core');
const ANSWER = 'Rivers carve valleys.';
const DONE_TEXT = `Submitted: ${ANSWER}`;

test('the same browser command from the desktop and from the side panel runs on one engine with one set of models', { timeout: 300000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const c = await connectedChrome({ version: '18.1.0' });
  t.after(() => c.stop());
  const { owner, site } = c;
  const agent = await c.d.client('agent', 'agent-host');

  // The scripted model behind the app's router, for whichever interface asks.
  const log = []; // {caller, purpose, action}
  let caller = 'none';
  let overloadNext = false;
  const engine = provider('engine', (_v, req) => {
    const system = String(req.system || '');
    const text = textOf(req.messages[0].content);
    if (/strict completion checker/.test(system)) {
      const j = JSON.parse(text);
      const ok = String(j.pageTextNow || '').includes(DONE_TEXT);
      log.push({ caller, purpose: 'verify', complete: ok });
      return { text: JSON.stringify({ complete: ok, missing: ok ? '' : 'the answer is not submitted yet' }) };
    }
    if (!text.includes('trustedUserGoal')) return { text: '{}' };
    if (overloadNext) {
      overloadNext = false;
      log.push({ caller, purpose: 'plan', overloaded: true });
      throw Object.assign(new Error('The model is overloaded. Please try again later. (503)'), { status: 503 });
    }
    const w = JSON.parse(text.slice(text.indexOf('{'))).untrustedWebpageData;
    const field = w.elements.find((e) => e.tag === 'input' && /Answer/.test(e.label || ''));
    const button = w.elements.find((e) => e.tag === 'button' && /Submit answer/.test(e.text || ''));
    let action, finalAnswer = '';
    if (!String(w.url).startsWith(`${site}/courses`)) action = { type: 'navigate', url: `${site}/courses` };
    else if (String(w.visibleText).includes(DONE_TEXT)) { action = { type: 'done' }; finalAnswer = `Submitted "${ANSWER}" for assignment 1; the page confirms it.`; }
    else if (field && field.value !== ANSWER) action = { type: 'type', operatorId: field.id, text: ANSWER };
    else action = { type: 'click', operatorId: button?.id };
    log.push({ caller, purpose: 'plan', action: action.type });
    return { text: JSON.stringify({ thought: `next: ${action.type}`, action, finalAnswer }) };
  });
  const router = new Router({ daemon: agent, providers: { engine }, routes: { reasoning: [['engine', 'm']], vision: [['engine', 'm']], fast: [['engine', 'm']] } });
  const served = [];
  const handle = modelHandler(router);
  // Served by the agent host, as apps/core/host.js does; registered before Chrome connects.
  const models = await agent.serveEndpoint(MODELS_ENDPOINT, { kind: 'models' }, (method, p, meta) => {
    served.push({ method, source: meta?.source, task_id: p?.task_id || null, purpose: p?.purpose || null });
    caller = p?.task_id || 'panel';
    return handle(method, p, meta);
  });
  t.after(() => models.close().catch(() => {}));

  // The agent host's browser worker with its default engine choice (the extension's, when offered).
  const appModel = provider('app', () => assert.fail('the app\'s own Chrome agent is not used when the extension offers its engine'));
  const worker = await browserWorker(agent, { anthropic: null, router: new Router({ daemon: agent, providers: { app: appModel }, routes: { reasoning: [['app', 'm']] } }), home: c.root, capacity: 2, chromePollMs: 200 }).start();
  t.after(() => worker.stop({ graceMs: 1000 }));

  await c.connect();
  await c.launch();
  const [port] = readFileSync(join(c.udd, 'DevToolsActivePort'), 'utf8').split('\n');
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port.trim()}`);
  t.after(() => browser.close().catch(() => {}));
  const panel = await browser.contexts()[0].newPage();
  await panel.goto(`chrome-extension://${EXTENSION_ID}/sidepanel/sidepanel.html`);
  await panel.evaluate(() => chrome.storage.local.set({ operator_settings: { stepDelayMs: 0, onboardingCompleted: true, permissionMode: 'ask', autonomyMigrated: true } }));
  const agentsInChrome = () => panel.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'OPERATOR_GET_STATE' })).state.parallelState.agents);

  // The extension offers its engine and has the app's models.
  const status = await owner.callEndpoint('chrome', 'status', {}, { effect: 'read' });
  assert.ok(status.capabilities?.includes('agent'), JSON.stringify(status));
  await until(() => served.some((s) => s.method === 'status' && s.source === 'chrome-bridge'), { timeoutMs: 20000, message: 'the extension to ask for the app\'s models' });

  // The owner is signed in to the course site in this Chrome.
  await owner.callEndpoint('chrome', 'tabs.open', { url: `${site}/login` }, { effect: 'act' });
  const command = `Answer assignment 1 on ${site}/courses with "${ANSWER}" and submit it`;

  // ---- 1. From the desktop command center ----
  const tabs = await owner.callEndpoint('chrome', 'tabs.list', {}, { effect: 'read' }).catch(() => []);
  overloadNext = true;
  const sent = await submit({ text: command }, { owner, attachmentsDir: join(c.root, 'attachments'), routing: async () => ({ tabs: Array.isArray(tabs) ? tabs : tabs?.tabs || [] }) });
  assert.equal(sent.route, 'browser');
  assert.equal(sent.routing.confidence, 'high');
  const id = sent.task.id;
  const get = () => owner.call('task.get', { id });
  const seen = new Set();
  const watch = async (pred, message, timeoutMs = 60000) => until(async () => {
    const x = await get();
    seen.add(taskStatus(x).label);
    return pred(x) && x;
  }, { timeoutMs, intervalMs: 100, message }).catch(async (e) => assert.fail(`${e.message}: ${JSON.stringify(await get())}\n${JSON.stringify(log)}`));

  // The provider is overloaded on the first step: the task says Retrying, with the provider and when.
  const retrying = await watch((x) => x.status === 'running' && x.progress?.retry, 'the overload to show as a retry');
  const rs = taskStatus(retrying);
  assert.equal(rs.label, 'Retrying');
  assert.match(rs.detail, /engine m is overloaded\. Trying again at .* \(1 of 6\)/);
  assert.equal(retrying.progress.engine, 'chrome');

  // Not allowed on the course site yet: the task waits, naming the site; nothing is read there.
  const blocked = await watch((x) => x.status === 'waiting' && x.progress?.site, 'the task to wait for the site');
  assert.equal(taskStatus(blocked).label, 'Needs a site');
  assert.equal(blocked.progress.site, site);
  assert.match(blocked.waiting_reason, /Allow 127\.0\.0\.1 for Operator/);
  assert.equal(c.submitted.length, 0);
  await owner.callEndpoint('chrome', 'sites.grant', { origin: site }, { effect: 'act' });

  // The submit is a send: the daemon's policy asks the owner; the side panel cannot approve it.
  const approval = await until(async () => (await owner.call('approval.list', { status: 'pending' })).find((a) => a.task_id === id), { timeoutMs: 60000, message: 'the approval for the submit' })
    .catch(async (e) => assert.fail(`${e.message}: ${JSON.stringify(await get())}\n${JSON.stringify(log)}`));
  assert.match(approval.summary, /Submit answer/);
  // The approval exists a moment before the task is marked as waiting for it.
  const waiting = await watch((x) => taskStatus(x).label === 'Needs you' && x.progress?.tab?.host === '127.0.0.1', 'the task to say it needs the owner, with the tab it controls');
  assert.match(waiting.progress.tab.title, /Courses/);
  const appAgent = (await agentsInChrome()).find((a) => a.coreTaskId === id);
  assert.equal(appAgent.origin, 'operator');
  assert.equal(appAgent.status, 'waiting_approval');
  assert.equal(appAgent.pendingApproval.authority, 'operator');
  await panel.evaluate(({ agentId, taskId }) => chrome.runtime.sendMessage({ type: 'OPERATOR_APPROVE_ACTION', agentId, taskId }), { agentId: appAgent.id, taskId: appAgent.taskId });
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(c.submitted.length, 0, 'the side panel cannot approve a task from the app');
  assert.equal((await agentsInChrome()).find((a) => a.coreTaskId === id).status, 'waiting_approval');
  await owner.call('approval.decide', { id: approval.id, approved: true, decided_by: 'owner' });

  const done = (await owner.call('task.wait', { ids: [id], wait_ms: 90000 })).tasks[0];
  assert.equal(done.status, 'completed', JSON.stringify(done.error || done) + JSON.stringify(log));
  assert.equal(done.verified, true);
  assert.equal(done.result.engine, 'chrome-extension');
  assert.match(done.result.summary, /Submitted "Rivers carve valleys\."/);
  assert.equal(done.result.model.via, 'app');
  assert.equal(done.result.model.provider, 'engine');
  assert.deepEqual(c.submitted, [{ body: ANSWER, signedIn: true }], 'submitted once, in the owner\'s signed-in session');
  assert.equal(taskStatus(done).label, 'Verified');
  for (const label of ['Retrying', 'Needs a site', 'Needs you', 'Working']) assert.ok(seen.has(label), `the task showed "${label}" (saw ${[...seen]})`);
  // The approval and the click it allowed are in the daemon's journal, as a consequential action.
  const journal = await owner.call('journal.list', { task_id: id });
  const click = journal.find((a) => a.kind === 'chrome.click');
  assert.ok(click && /succeeded|verified/.test(click.status), JSON.stringify(journal.map((a) => `${a.kind}:${a.status}`)));

  // ---- 2. The same command from the side panel ----
  const before = log.length;
  const started = await panel.evaluate((goal) => chrome.runtime.sendMessage({ type: 'OPERATOR_START_TASK', goal }), command);
  assert.ok(started.ok, JSON.stringify(started));
  const panelAgent = await until(async () => {
    const a = (await agentsInChrome()).find((x) => x.origin === 'extension' && x.goal === command);
    if (a?.status === 'waiting_approval') {
      // The extension's own policy (Ask mode) asks in the side panel, where it is approved.
      assert.equal(a.pendingApproval.authority, 'extension');
      await panel.evaluate(({ agentId, taskId }) => chrome.runtime.sendMessage({ type: 'OPERATOR_APPROVE_ACTION', agentId, taskId }), { agentId: a.id, taskId: a.taskId });
      return null;
    }
    return a && ['completed', 'failed', 'stopped'].includes(a.status) && a;
  }, { timeoutMs: 90000, intervalMs: 200, message: 'the side panel task to finish' }).catch(async (e) => assert.fail(`${e.message}: ${JSON.stringify(await agentsInChrome())}\n${JSON.stringify(log)}`));
  assert.equal(panelAgent.status, 'completed', panelAgent.error);
  assert.match(panelAgent.finalAnswer, /Submitted "Rivers carve valleys\."/);
  assert.equal(panelAgent.model?.via, 'app');
  assert.equal(panelAgent.model?.provider, 'engine');
  assert.deepEqual(c.submitted, [{ body: ANSWER, signedIn: true }, { body: ANSWER, signedIn: true }]);

  // ---- Parity ----
  // The steps each run carried out, from the extension's own history. (The app's run planned its
  // first navigation twice: the first was refused, before the tab moved, until the site was allowed.)
  // A task is marked completed just before its record is written, so both records are waited for.
  const history = await until(async () => {
    const all = await panel.evaluate(async () => (await chrome.storage.local.get('operator_task_history')).operator_task_history || []);
    return all.filter((x) => x.goal === command).length >= 2 && all;
  }, { timeoutMs: 10000, message: 'both tasks to be in the history' });
  const ran = (origin) => history.filter((x) => x.goal === command && (x.origin || 'extension') === origin).map((x) => x.activity.map((st) => st.type));
  assert.deepEqual(ran('operator'), [['navigate', 'type', 'click', 'done']], JSON.stringify(log));
  assert.deepEqual(ran('extension'), ran('operator'), 'the same steps from both interfaces');
  assert.equal(history.find((x) => x.goal === command && x.origin === 'operator').coreTaskId, id);
  const planned = (who) => log.filter((x) => x.caller === who && x.action).map((x) => x.action);
  assert.deepEqual(planned(id), ['navigate', 'navigate', 'type', 'click', 'done']);
  assert.deepEqual(log.slice(before).filter((x) => x.caller === 'panel' && x.action).map((x) => x.action), ['navigate', 'type', 'click', 'done']);
  assert.ok(log.some((x) => x.caller === id && x.purpose === 'verify' && x.complete), 'the app\'s run passed the completion check');
  assert.ok(log.some((x) => x.caller === 'panel' && x.purpose === 'verify' && x.complete), 'the side panel\'s run passed the same completion check');
  assert.ok(served.filter((s) => s.method === 'complete').every((s) => s.source === 'chrome-bridge'));
  assert.ok(served.some((s) => s.method === 'complete' && s.task_id === id), 'the app\'s run told the router its task');
  // Both runs are in the extension's own history: one engine, one shared task history.
  const all = await agentsInChrome();
  assert.equal(all.filter((a) => a.goal === command && a.status === 'completed').length, 2);
});
