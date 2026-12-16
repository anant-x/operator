// The complete path from the Operator app to the owner's Chrome, with nothing stubbed but the
// model's answers:
//   workspace UI (the real pages, clicked in a browser)
//     -> desktop host (apps/desktop/shell.js, over the native app's stdio protocol)
//     -> operatord (private) -> agent host (its browser worker, a Chrome agent)
//     -> operatord's "chrome" endpoint -> the native-messaging host Chrome starts
//     -> Operator's extension -> background tabs of a real Chromium, signed in as the owner.
// The model is a local OpenAI-compatible server (the same provider setting as Ollama) that answers
// from a script; the completion check goes through the same router and accepts the claim only if
// the agent's tool log shows the page content.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright-core';
import { skipWithoutDaemon, until } from '../helpers/daemon.js';
import { testSite, startChromium } from '../helpers/chrome.js';
import { startHarness } from '../visual/harness.mjs';

/** A local model server: the agent's turns and the verifier's answer, from a script. */
function scriptedModel(site) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const r = JSON.parse(body || '{}');
      requests.push(r);
      const msgs = r.messages || [];
      const system = msgs.find((m) => m.role === 'system')?.content || '';
      const text = (m) => (typeof m.content === 'string' ? m.content : (m.content || []).map((p) => p.text || '').join('\n'));
      const reply = (message) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ model: 'scripted', choices: [{ message, finish_reason: 'stop' }], usage: { prompt_tokens: 200, completion_tokens: 40 } })); };
      const tool = (name, input) => reply({ role: 'assistant', content: null, tool_calls: [{ id: `call_${requests.length}`, type: 'function', function: { name, arguments: JSON.stringify(input) } }] });
      if (/independent verifier/.test(system)) {
        const log = text(msgs.at(-1)).split('TOOL LOG')[1] || '';
        const ok = /chrome_read/.test(log) && /Assignment 1: Essay on rivers/.test(log);
        return reply({ role: 'assistant', content: JSON.stringify({ verified: ok, reason: ok ? 'The tool log shows the course page text.' : 'No page text in the tool log.' }) });
      }
      if (!(r.tools || []).some((t) => t.function?.name === 'chrome_open')) return reply({ role: 'assistant', content: 'Nothing to do.' });
      const results = msgs.filter((m) => m.role === 'tool');
      const last = results.at(-1)?.content || '';
      if (/Not accepted/.test(last)) return reply({ role: 'assistant', content: 'Blocked: the check did not accept the result.' });
      if (results.length === 0) return tool('chrome_tabs', {});
      if (results.length === 1) return tool('chrome_open', { url: `${site}/courses` });
      if (results.length === 2) return tool('chrome_read', { tab: Number(/Opened tab (\d+)/.exec(last)?.[1]) });
      const items = last.split('\n').filter((l) => /^Assignment \d/.test(l.trim()));
      return tool('task_complete', { summary: `Your assignments: ${items.join('; ')}`, evidence: last.slice(0, 1500) });
    });
  });
  return { server, requests };
}

test('Connect Chrome from the app, then a command runs in the owner\'s signed-in Chrome', { timeout: 300000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const root = mkdtempSync(join(tmpdir(), 'app-chrome-'));
  const { server: siteServer } = testSite();
  await new Promise((r) => siteServer.listen(0, '127.0.0.1', r));
  const site = `http://127.0.0.1:${siteServer.address().port}`;
  const model = scriptedModel(site);
  await new Promise((r) => model.server.listen(0, '127.0.0.1', r));
  const udd = join(root, 'chrome-profile'), downloads = join(root, 'Downloads');
  mkdirSync(downloads, { recursive: true });
  const extDir = join(root, 'Operator', 'Chrome Extension');

  const h = await startHarness({ env: {
    OPERATOR_CHROME_NM_DIRS: join(udd, 'NativeMessagingHosts'), OPERATOR_CHROME_EXTENSION_DIR: extDir, OPERATOR_CHROME_NO_OPEN: '1',
    OPERATOR_LOCAL_MODEL_URL: `http://127.0.0.1:${model.server.address().port}/v1`, OPERATOR_LOCAL_MODEL: 'scripted',
  }, prepare: (env) => {
    // Local models do not check completions by default; this owner chose to let theirs do it.
    mkdirSync(env.OPERATOR_HOME, { recursive: true });
    writeFileSync(join(env.OPERATOR_HOME, 'providers.json'), JSON.stringify({ routes: { verify: [['local', 'scripted']] } }));
  } });
  const ui = await chromium.launch(process.env.OPERATOR_CHROMIUM ? { executablePath: process.env.OPERATOR_CHROMIUM } : {});
  let owners = null;
  t.after(async () => {
    await owners?.stop();
    await ui.close().catch(() => {});
    await h.stop();
    siteServer.closeAllConnections(); siteServer.close(); model.server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const hostLog = () => { const f = join(h.env.OPERATOR_HOME, 'logs', 'chrome-host.log'); return existsSync(f) ? readFileSync(f, 'utf8').slice(-2000) : 'no host log'; };

  // 1. The owner opens Connections and clicks Connect Chrome.
  const page = await ui.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: process.env.OPERATOR_SCREENSHOTS ? 2 : 1 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await h.attach(page);
  await page.goto(h.url + 'index.html#connections');
  const card = page.locator('#chrome');
  await card.getByRole('button', { name: 'Connect Chrome' }).click();
  await card.getByText('Waiting for Chrome').waitFor({ timeout: 20000 });
  if (process.env.OPERATOR_SCREENSHOTS) await card.screenshot({ path: join(process.env.OPERATOR_SCREENSHOTS, 'connect-chrome-waiting.png') });
  assert.equal(await card.locator('ol.steps li').count(), 3, 'the card says how to load the extension');
  const pending = await h.call('chrome.status');
  assert.equal(pending.installed, true);
  assert.ok(pending.pairing_until > Date.now());
  assert.ok(existsSync(join(extDir, 'manifest.json')), 'the extension copy is in place');

  // 2. The owner's Chrome, already signed in to the course site, loads the extension. It pairs in
  //    the window the click opened, and the card turns to Connected by itself.
  owners = await startChromium({ udd, extDir, downloads, url: `${site}/login` });
  await card.getByText('Connected', { exact: true }).waitFor({ timeout: 45000 }).catch((e) => { throw Error(`${e.message}\n${owners.stderr.slice(-400)}\n${hostLog()}`); });
  await page.locator('#state').getByText('Chrome connected').waitFor({ timeout: 10000 });
  const status = await h.call('chrome.status');
  assert.equal(status.connected, true);
  assert.equal(status.paired.length, 1);
  assert.equal(status.endpoint.info.version, status.extension_version);

  // 3. The owner allows the course site from the app.
  await card.getByRole('textbox', { name: 'Site to allow' }).fill(site);
  await card.getByRole('button', { name: 'Allow site' }).click();
  const siteHost = new URL(site).host;
  await card.locator('.row .title', { hasText: siteHost }).waitFor({ timeout: 15000 });
  assert.ok((await h.call('chrome.sites'))[site], 'Chrome stored the grant');
  if (process.env.OPERATOR_SCREENSHOTS) await card.screenshot({ path: join(process.env.OPERATOR_SCREENSHOTS, 'connect-chrome-connected.png') });

  // 4. A command typed in the app's command bar becomes a browser task, which runs in a background
  //    tab of that Chrome, in its signed-in session, and is verified.
  await page.goto(h.url + 'index.html#command');
  const box = page.getByRole('textbox', { name: 'Command' });
  await box.fill(`Open ${site}/courses and tell me my assignments`);
  await page.locator('[role="radiogroup"] .chip.gilt', { hasText: 'Browser' }).waitFor({ timeout: 10000 });
  assert.equal(await page.getByRole('combobox', { name: 'Browser profile' }).inputValue(), '', 'the default is the owner\'s Chrome');
  await page.getByRole('button', { name: 'Run' }).click();
  const task = await until(async () => (await h.owner.call('task.list', { limit: 20 })).find((x) => x.kind === 'browser' && x.source === 'command'), { timeoutMs: 15000, message: 'the command\'s task' });
  const done = await until(async () => { const x = await h.owner.call('task.get', { id: task.id }); return ['completed', 'failed', 'cancelled'].includes(x.status) ? x : null; }, { timeoutMs: 120000, message: 'the browser task to finish' })
    .catch(async (e) => { throw Error(`${e.message}: ${JSON.stringify(await h.owner.call('task.get', { id: task.id }))}\n${hostLog()}`); });
  assert.equal(done.status, 'completed', `${done.error}\n${model.requests.slice(-2).map((r) => JSON.stringify(r.messages.slice(-1))).join('\n---\n')}`);
  assert.equal(done.verified, true, 'the completion was verified');
  assert.match(done.result.summary, /Assignment 1: Essay on rivers/);
  assert.match(done.result.summary, /Assignment 2: Lab report/);
  const agentTurns = model.requests.filter((r) => (r.tools || []).some((x) => x.function?.name === 'chrome_open'));
  assert.ok(agentTurns.length >= 4);
  assert.match(agentTurns[0].messages[0].content, /owner's own Google Chrome/);
  const tabsSeen = agentTurns[1].messages.find((m) => m.role === 'tool').content;
  assert.match(tabsSeen, /Signed in/, 'the agent saw the owner\'s own tab');
  assert.match(tabsSeen, /\[on screen\]/);
  const opened = agentTurns[2].messages.filter((m) => m.role === 'tool').at(-1).content;
  assert.doesNotMatch(opened, /SIGNED OUT/, 'no new login: the browser\'s own session applied');
  assert.ok(model.requests.some((r) => /independent verifier/.test(r.messages[0]?.content || '')), 'the completion was checked');

  // The agent worked in the background and cleaned up: the owner's tab is still on screen and the
  // agent's tab is closed.
  const tabs = await h.call('chrome.tabs');
  assert.ok(tabs.some((x) => x.active && /\/login$/.test(x.url)), JSON.stringify(tabs));
  assert.ok(!tabs.some((x) => /\/courses$/.test(x.url)), 'the agent closed the tab it opened');
  const journal = await h.owner.call('journal.list', { task_id: task.id });
  assert.ok(journal.some((j) => j.kind === 'chrome.open' && j.status === 'succeeded'), `the tab it opened is in the journal: ${JSON.stringify(journal.map((j) => [j.kind, j.status]))}`);

  // 5. The owner's stop: no site can be allowed and Chrome refuses actions until they resume.
  await h.call('control.halt', { reason: 'test stop' });
  await assert.rejects(h.call('chrome.allowSite', { origin: 'https://web.whatsapp.com' }), /stopped/i);
  await assert.rejects(h.owner.callEndpoint('chrome', 'tabs.open', { url: `${site}/page/1` }, { effect: 'act' }), (e) => e.code === 'halted');
  assert.ok(Array.isArray(await h.call('chrome.tabs')), 'reads still work while stopped');
  await h.call('control.resume');

  // 6. Disconnect from the app: the live connection ends at once and the card says so.
  await page.goto(h.url + 'index.html#connections');
  await card.getByRole('button', { name: 'Disconnect' }).click();
  await page.getByRole('button', { name: 'Disconnect' }).last().click();
  await card.getByText('Not connected', { exact: true }).waitFor({ timeout: 20000 });
  await page.locator('#state').getByText('Connect Chrome').waitFor({ timeout: 10000 });
  await until(async () => !(await h.owner.call('endpoint.list')).some((e) => e.name === 'chrome'), { timeoutMs: 15000, message: 'the Chrome endpoint to go away' });
  const after = await h.call('chrome.status');
  assert.equal(after.installed, false);
  assert.equal(after.paired.length, 0);
  assert.deepEqual(errors, [], 'no page errors in the workspace');
});
