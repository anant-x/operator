// The complete path from the Operator app to the owner's Chrome, with nothing stubbed but the
// model's answers:
//   workspace UI (the real pages, clicked in a browser)
//     -> desktop host (apps/desktop/shell.js, over the native app's stdio protocol)
//     -> operatord (private) -> agent host (its browser worker)
//     -> operatord's "chrome" endpoint -> the native-messaging host Chrome starts
//     -> Operator's extension, whose engine runs the task (v18.1: one browser engine for the app
//        and the side panel) in a background tab of a real Chromium, signed in as the owner.
// Every step the engine plans is planned with the app's models: a local OpenAI-compatible server
// (the same provider setting as Ollama) that answers from a script, reached through the app's
// router. The engine's completion check goes through the same router and accepts the answer only
// if the page text shows it.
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

const ASSIGNMENTS = /Assignment \d+: [^\n]*?(?=\s*Assignment \d+:|\n|$)/g;

/** A local model server: the engine's steps and its completion check, from a script. */
function scriptedModel(site) {
  const requests = [];
  const log = []; // { purpose, action?, url?, page?, complete? }
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const r = JSON.parse(body || '{}');
      requests.push(r);
      const msgs = r.messages || [];
      const text = (m) => (typeof m?.content === 'string' ? m.content : (m?.content || []).map((p) => p.text || '').join('\n'));
      const system = text(msgs.find((m) => m.role === 'system'));
      const user = text(msgs.find((m) => m.role === 'user'));
      const json = (s) => { try { return JSON.parse(s.slice(s.indexOf('{'))); } catch { return {}; } };
      const reply = (content) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ model: 'scripted', choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 200, completion_tokens: 40 } })); };
      if (/strict completion checker/.test(system)) {
        const ok = /Assignment 1: Essay on rivers/.test(String(json(user).pageTextNow || ''));
        log.push({ purpose: 'verify', complete: ok });
        return reply(JSON.stringify({ complete: ok, missing: ok ? '' : 'the course page is not open' }));
      }
      if (!user.includes('trustedUserGoal')) return reply('{}');
      const w = json(user).untrustedWebpageData || {};
      let action, finalAnswer = '';
      if (!String(w.url || '').startsWith(`${site}/courses`)) action = { type: 'navigate', url: `${site}/courses` };
      else {
        const items = String(w.visibleText || '').match(ASSIGNMENTS) || [];
        action = { type: 'done' };
        finalAnswer = `Your assignments: ${items.map((x) => x.trim()).join('; ')}`;
      }
      log.push({ purpose: 'plan', action: action.type, url: w.url || '', page: String(w.visibleText || '').slice(0, 400) });
      return reply(JSON.stringify({ thought: `next: ${action.type}`, action, finalAnswer }));
    });
  });
  return { server, requests, log };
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
  await card.getByText('Connected', { exact: true }).waitFor({ timeout: 45000 }).catch((e) => { throw Error(`${e.message}\n${owners.stderr}\n${hostLog()}`); });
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
  assert.equal(done.status, 'completed', `${done.error}\n${JSON.stringify(model.log.slice(-4))}`);
  assert.equal(done.verified, true, 'the completion was verified');
  assert.match(done.result.summary, /Assignment 1: Essay on rivers/);
  assert.match(done.result.summary, /Assignment 2: Lab report/);
  assert.equal(done.result.engine, 'chrome-extension', 'the extension\'s engine ran it');
  assert.equal(done.result.model.via, 'app', 'with the app\'s models');
  assert.equal(done.result.model.provider, 'local');
  const plans = model.log.filter((x) => x.purpose === 'plan');
  assert.deepEqual(plans.map((x) => x.action), ['navigate', 'done']);
  assert.ok(plans[1].url.startsWith(`${site}/courses`));
  assert.doesNotMatch(plans[1].page, /Please log in/, 'no new login: the browser\'s own session applied');
  assert.ok(model.log.some((x) => x.purpose === 'verify' && x.complete), 'the completion was checked by the app\'s models');
  assert.ok(model.requests.every((r) => !(r.tools || []).some((x) => x.function?.name === 'chrome_open')), 'the app\'s own Chrome agent was not used');

  // The engine worked in the background and cleaned up: the owner's tab is still on screen and the
  // tab it opened is closed.
  const tabs = await until(async () => { const all = await h.call('chrome.tabs'); return all.some((x) => /\/courses$/.test(x.url)) ? null : all; }, { timeoutMs: 10000, message: 'the engine\'s tab to close' });
  assert.ok(tabs.some((x) => x.active && /\/login$/.test(x.url)), JSON.stringify(tabs));
  // Read-only steps are kept in the extension's task history, not the daemon's journal; the task
  // itself is the app's, with the extension's run recorded on it.
  assert.equal(done.result.tab?.host, new URL(site).hostname, 'the app shows which tab the engine controlled');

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
