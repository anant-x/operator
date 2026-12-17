// v18 fault injection with a real Chromium: the extension reloads (as it does when Operator
// updates it) and Chrome itself is quit and opened again. After each, the result is checked in the
// browser: the same pairing (no second Connect Chrome), the sites the owner allowed, the signed-in
// session, and agents working again. Nothing here opens the pairing window a second time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { skipWithoutDaemon, until } from '../helpers/daemon.js';
import { connectedChrome } from '../helpers/chrome.js';
import { ChromeConnector } from '../../apps/chrome/install.js';
import { Worker } from '../../packages/daemon-client/worker.js';
import { runChromeTask } from '../../apps/core/chromeAgent.js';

test('Chrome reconnects by itself after the extension reloads and after Chrome restarts, with its pairing, sites and session, and a browser task waiting for it finishes', { timeout: 240000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const c = await connectedChrome({ version: '17.1.0' });
  t.after(() => c.stop());
  await c.connect();
  const first = await c.launch();
  const { owner, site } = c;
  const agent = await c.d.client('agent', 'agent-host');
  const call = (who, method, params = {}, effect = 'act') => who.callEndpoint('chrome', method, params, { effect, timeoutMs: 60000 });
  const chrome = () => owner.call('endpoint.list').then((l) => l.find((e) => e.name === 'chrome')).catch(() => null);

  await call(owner, 'tabs.open', { url: `${site}/login` });
  await call(owner, 'sites.grant', { origin: site });
  const tab = (await call(agent, 'tabs.open', { url: `${site}/courses` })).tab;
  await call(agent, 'page.wait', { tab: tab.id, until: 'load' }, 'read').catch(() => {});
  assert.equal((await call(agent, 'page.observe', { tab: tab.id }, 'read')).observation.title, 'Courses');

  // 1. The extension reloads: Operator 18 wrote a newer copy (the app-launch refresh, no pairing
  // window), and the next host connection tells the extension, which reloads itself from disk.
  const updated = new ChromeConnector({ env: c.env, platform: 'linux', home: c.root, version: '18.0.0', node: process.execPath, owner: () => owner });
  assert.equal((await updated.refresh()).extension_updated, true);
  process.kill(first.info.host_pid, 'SIGKILL');
  const reloaded = await until(async () => { const e = await chrome(); return e?.info?.version === '18.0.0' && e; }, { timeoutMs: 60000, message: 'the extension back as 18.0.0' })
    .catch(async (e) => { throw Error(`${e.message}\n${await c.diagnose()}`); });
  assert.equal(reloaded.info.instance, first.info.instance, 'the same pairing: the reload kept its secret');
  assert.ok((await call(agent, 'sites.list', {}, 'read')).sites[site], 'allowed sites survive the reload');
  assert.equal((await call(agent, 'page.observe', { tab: tab.id }, 'read')).observation.title, 'Courses', 'the agent\'s tab is still there');

  // 2. The owner quits Chrome. Agents get a clear refusal, not a hang.
  await c.browser.quit();
  await until(async () => !(await chrome()), { timeoutMs: 30000, message: 'the bridge gone with Chrome' });
  const refused = await call(agent, 'tabs.list', {}, 'read').then(() => null, (e) => e);
  assert.ok(refused, 'no answer from a closed Chrome');
  assert.match(String(refused.code || refused.message), /unavailable|not_found|no endpoint|not connected|offline/i, String(refused.code) + ' ' + refused.message);

  // A browser task arrives while Chrome is closed (the agents' own worker and Chrome code). It
  // waits for Chrome without using its one attempt.
  const worker = await new Worker(agent, { name: 'chrome-agents', kinds: ['browser'], retryDelay: () => 1000, pressure: null,
    handler: (ctx) => runChromeTask(ctx, { home: c.root, memory: false }) }).start();
  t.after(() => worker.stop({ graceMs: 500 }));
  const { id: waiting } = await owner.call('task.create', { kind: 'browser', goal: 'read my courses', max_attempts: 1, input: { steps: [
    { tool: 'chrome_open', input: { url: `${site}/courses` } },
    { tool: 'chrome_wait', input: { text: 'My courses', timeout_seconds: 20 } },
    { tool: 'chrome_read', input: {} },
  ] } });
  await until(async () => (await owner.call('event.list', { types: ['task.retry_scheduled'], task_id: waiting })).length > 0, { timeoutMs: 20000, message: 'the task waiting for Chrome' });
  const why = (await owner.call('event.list', { types: ['task.retry_scheduled'], task_id: waiting }))[0].data.kind;
  assert.equal(why, 'chrome_disconnected');

  // 3. Chrome opens again (same profile): it reconnects with no Connect Chrome, the session and the
  // allowed sites are still there, and agents work in it.
  const back = await c.launch();
  assert.equal(back.info.instance, first.info.instance, 'still the same pairing');
  assert.equal(back.info.version, '18.0.0');
  assert.ok((await call(agent, 'sites.list', {}, 'read')).sites[site], 'allowed sites survive a Chrome restart');
  const again = (await call(agent, 'tabs.open', { url: `${site}/courses` })).tab;
  const seen = await until(async () => { const o = (await call(agent, 'page.observe', { tab: again.id }, 'read')).observation; return o.title !== 'about:blank' && o.title && o; }, { timeoutMs: 20000, message: 'page loaded' });
  assert.equal(seen.title, 'Courses', 'still signed in: the browser\'s own session survived the restart');
  // The waiting task ran once Chrome was back, in the signed-in session, on its first attempt.
  const done = await until(async () => { const x = await owner.call('task.get', { id: waiting }); return ['completed', 'failed'].includes(x.status) && x; }, { timeoutMs: 60000, message: 'the waiting task to finish' });
  assert.equal(done.status, 'completed', done.error);
  assert.match(done.result.steps[2].output, /Courses[\s\S]*Assignment 1: Essay on rivers/);
  // The open tried while Chrome was closed never reached it (failed, not uncertain); one open happened.
  const opens = (await owner.call('journal.list', { task_id: waiting })).filter((a) => a.kind === 'chrome.open');
  assert.equal(opens.filter((a) => a.status === 'succeeded').length, 1, 'the tab was opened once');
  assert.ok(opens.every((a) => ['succeeded', 'failed'].includes(a.status)), JSON.stringify(opens.map((a) => a.status)));
  assert.equal(done.attempts, 1, 'waiting for Chrome used no attempt');
  const status = await c.connector.status();
  assert.equal(status.paired.length, 1, 'no second pairing');
});
