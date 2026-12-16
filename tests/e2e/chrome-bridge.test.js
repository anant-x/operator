// The whole Chrome path with a real browser: Chromium runs the extension copy that Connect Chrome
// writes (with Operator's fixed key), Chrome itself starts the real native host from the host
// manifest Connect Chrome writes, and the host joins a private operatord. Everything below goes
// through operatord the way the app (owner) and the agents (agent role) call it.
//
// The sites are local test pages that keep a signed-in session in a cookie, so the test shows the
// agents working in the browser's own session without logging in again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright-core';
import { startDaemon, skipWithoutDaemon, until } from '../helpers/daemon.js';
import { ChromeConnector } from '../../apps/chrome/install.js';
import { EXTENSION_ID } from '../../apps/chrome/identity.js';

const PDF = randomBytes(300 * 1024);
const sha = (b) => createHash('sha256').update(b).digest('hex');

export function testSite() {
  const submitted = [];
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const signedIn = /(?:^|;\s*)sid=student-session/.test(req.headers.cookie || '');
    const html = (body, extra = {}) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...extra }); res.end(`<!doctype html><html><head><title>${body.title}</title></head><body>${body.html}</body></html>`); };
    if (u.pathname === '/login') return html({ title: 'Signed in', html: '<h1>Welcome back, Student</h1>' }, { 'Set-Cookie': 'sid=student-session; Path=/; HttpOnly; SameSite=Lax' });
    if (u.pathname === '/courses') {
      if (!signedIn) return html({ title: 'Log in', html: '<h1>Please log in</h1><form><label>Password <input type="password" name="pw"></label><button>Log in</button></form>' });
      return html({ title: 'Courses', html: `<h1>My courses</h1><ul><li>Assignment 1: Essay on rivers (due Friday)</li><li>Assignment 2: Lab report</li></ul>
        <form id="f"><label for="ans">Answer</label> <input id="ans" name="answer" type="text"> <button id="go" type="submit">Submit answer</button></form><p id="out"></p>
        <a href="/files/report.pdf">Course report</a>
        <script>document.getElementById('f').addEventListener('submit', async (e) => { e.preventDefault();
          const v = document.getElementById('ans').value; const r = await fetch('/submit', { method: 'POST', body: v }); document.getElementById('out').textContent = await r.text(); });</script>` });
    }
    if (u.pathname === '/submit' && req.method === 'POST') {
      let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => { submitted.push({ body, signedIn }); res.end(signedIn ? `Submitted: ${body}` : 'Not signed in'); });
      return;
    }
    if (u.pathname === '/files/report.pdf') {
      if (!signedIn) { res.writeHead(403); return res.end('sign in first'); }
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': PDF.length, 'Content-Disposition': 'attachment; filename="report.pdf"' });
      return res.end(PDF);
    }
    if (u.pathname.startsWith('/page/')) return html({ title: `Page ${u.pathname.slice(6)}`, html: `<h1>Page ${u.pathname.slice(6)}</h1><button onclick="this.textContent='Done ${u.pathname.slice(6)}'">Go</button>` });
    res.writeHead(404); res.end();
  });
  return { server, submitted };
}

/** Starts Chromium the way a person's Chrome runs: its own profile folder, the unpacked extension. */
export async function startChromium({ udd, extDir, downloads }) {
  mkdirSync(join(udd, 'Default'), { recursive: true });
  writeFileSync(join(udd, 'Default', 'Preferences'), JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false }, profile: { exit_type: 'Normal' } }));
  const bin = process.env.OPERATOR_CHROMIUM || chromium.executablePath();
  const args = ['--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-gpu', `--user-data-dir=${udd}`,
    `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, '--remote-debugging-port=0', 'about:blank'];
  if (process.getuid?.() === 0) args.unshift('--no-sandbox');
  const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
  return { child, get stderr() { return err; }, async stop() { if (child.exitCode === null) { const gone = new Promise((r) => child.once('exit', r)); child.kill('SIGTERM'); await Promise.race([gone, new Promise((r) => setTimeout(r, 5000))]); if (child.exitCode === null) child.kill('SIGKILL'); } } };
}

test('the app and the agents use the owner\'s Chrome through the native bridge', { timeout: 180000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const root = mkdtempSync(join(tmpdir(), 'chrome-e2e-'));
  const d = await startDaemon();
  const { server, submitted } = testSite();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const site = `http://127.0.0.1:${port}`, other = `http://localhost:${port}`;
  const udd = join(root, 'chrome-profile'), downloads = join(root, 'Downloads');
  mkdirSync(downloads, { recursive: true });
  const env = { ...process.env, HOME: root, OPERATOR_HOME: join(root, '.operator'), OPERATOR_DAEMON_DIR: d.dir,
    OPERATOR_CHROME_NM_DIRS: join(udd, 'NativeMessagingHosts'), OPERATOR_CHROME_EXTENSION_DIR: join(root, 'Operator', 'Chrome Extension') };
  let browser;
  t.after(async () => { await browser?.stop(); await d.stop(); server.closeAllConnections(); server.close(); rmSync(root, { recursive: true, force: true }); });

  // Connect Chrome, as the app's button does it.
  const owner = await d.client('owner', 'app');
  const connector = new ChromeConnector({ env, platform: 'linux', home: root, version: '17.1.0', node: process.execPath, owner: () => owner });
  const before = await connector.connect({ open: false });
  assert.equal(before.connected, false);
  assert.ok(before.pairing_until > Date.now());

  browser = await startChromium({ udd, extDir: env.OPERATOR_CHROME_EXTENSION_DIR, downloads });
  const ep = await until(async () => (await owner.call('endpoint.list')).find((e) => e.name === 'chrome'), { timeoutMs: 30000, message: `Chrome to connect (${browser.stderr.slice(-400)})` })
    .catch((e) => { const log = join(env.OPERATOR_HOME, 'logs', 'chrome-host.log'); throw Error(`${e.message}\nhost log: ${existsSync(log) ? readFileSync(log, 'utf8') : 'none'}`); });
  assert.equal(ep.info.extension_id, EXTENSION_ID, 'Chrome gave the extension the ID its key fixes');
  assert.equal(ep.info.version, '17.1.0');
  const status = await connector.status();
  assert.equal(status.connected, true);
  assert.equal(status.paired.length, 1);

  const agent = await d.client('agent', 'agent-host');
  const call = (who, method, params = {}, effect) => who.callEndpoint('chrome', method, params, { effect: effect || (/^(status|sites\.list|sites\.revoke|tabs\.list|page\.(context|observe|read|wait|screenshot)|downloads\.(get|wait|list))$/.test(method) ? 'read' : 'act'), timeoutMs: 60000 });

  // The owner signs in once (here: a page that sets the session cookie) and allows the site.
  await call(owner, 'tabs.open', { url: `${site}/login` });
  await assert.rejects(call(agent, 'sites.grant', { origin: site }), (e) => e.code === 'forbidden', 'only the owner allows sites');
  await call(owner, 'sites.grant', { origin: site });
  assert.ok((await call(agent, 'sites.list')).sites[site]);

  // An agent works in a background tab, in the browser's own signed-in session.
  const opened = (await call(agent, 'tabs.open', { url: `${site}/courses` })).tab;
  assert.equal(opened.active, false, 'agents work in background tabs');
  const seen = (await call(agent, 'page.observe', { tab: opened.id })).observation;
  assert.equal(seen.title, 'Courses');
  assert.match(seen.text, /Assignment 1: Essay on rivers/);
  assert.equal(seen.login_required, false);

  // Verified actions: typing shows in the field; the click's effect shows on the page.
  const field = seen.elements.find((e) => e.label === 'Answer' || e.name === 'answer');
  const typed = await call(agent, 'page.act', { tab: opened.id, action: { type: 'type', operatorId: field.id, text: 'Rivers carve valleys.' } });
  assert.equal(typed.verified, true, JSON.stringify(typed.evidence));
  assert.equal(typed.evidence.value, 'Rivers carve valleys.');
  const button = typed.observation.elements.find((e) => /Submit answer/.test(e.text || ''));
  const clicked = await call(agent, 'page.act', { tab: opened.id, action: { type: 'click', operatorId: button.id }, expect: { text: 'Submitted: Rivers carve valleys.' }, settle_ms: 600 });
  assert.equal(clicked.verified, true, JSON.stringify(clicked.evidence));
  assert.deepEqual(submitted, [{ body: 'Rivers carve valleys.', signedIn: true }]);
  const wrong = await call(agent, 'page.act', { tab: opened.id, action: { type: 'scroll', direction: 'down' }, expect: { text: 'Grade: A+' } });
  assert.equal(wrong.verified, false, 'an expectation the page does not show is not verified');

  // What the bridge refuses.
  await assert.rejects(call(agent, 'tabs.open', { url: `${other}/courses` }), (e) => e.code === 'not_authorized');
  const foreign = (await call(owner, 'tabs.open', { url: `${other}/page/x` })).tab;
  await assert.rejects(call(agent, 'page.observe', { tab: foreign.id }), (e) => e.code === 'not_authorized');
  await assert.rejects(call(agent, 'tabs.close', { tab: foreign.id }), (e) => e.code === 'forbidden', 'agents close only their own tabs');
  await assert.rejects(call(agent, 'page.act', { tab: opened.id, action: { type: 'click', operatorId: button.id } }, 'read'), (e) => e.code === 'forbidden', 'a read may not act');
  const listed = (await call(agent, 'tabs.list')).tabs;
  const f = listed.find((x) => x.id === foreign.id);
  assert.equal(f.allowed, false);
  assert.equal(f.url, undefined, 'an agent does not see the address of a tab it may not use');
  assert.ok(listed.find((x) => x.id === opened.id).url.endsWith('/courses'));
  const out = await call(owner, 'tabs.open', { url: `${site}/courses` });
  const pw = (await call(agent, 'page.observe', { tab: out.tab.id })).observation; // signed in: no password field here
  assert.equal(pw.login_required, false);

  // Concurrent workers: several background tabs at once.
  const many = await Promise.all([1, 2, 3, 4].map(async (n) => {
    const tab = (await call(agent, 'tabs.open', { url: `${site}/page/${n}` })).tab;
    const o = (await call(agent, 'page.observe', { tab: tab.id })).observation;
    const go = o.elements.find((e) => e.text === 'Go');
    const r = await call(agent, 'page.act', { tab: tab.id, action: { type: 'click', operatorId: go.id }, expect: { text: `Done ${n}` } });
    await call(agent, 'tabs.close', { tab: tab.id });
    return r.verified;
  }));
  assert.deepEqual(many, [true, true, true, true]);

  // Downloads in the signed-in session, checked on disk.
  const dl = await call(agent, 'downloads.start', { url: `${site}/files/report.pdf`, filename: 'report.pdf' });
  const done = (await call(agent, 'downloads.wait', { id: dl.id, timeout_ms: 30000 })).download;
  assert.equal(done.state, 'complete');
  assert.equal(done.total, PDF.length);
  assert.ok(done.filename.startsWith(downloads), done.filename);
  assert.equal(sha(readFileSync(done.filename)), sha(PDF));
  assert.ok((await call(agent, 'downloads.list')).downloads.some((x) => x.id === dl.id));

  // The owner's stop, from the app.
  await owner.call('control.halt', { reason: 'e2e' });
  await assert.rejects(call(agent, 'page.act', { tab: opened.id, action: { type: 'click', operatorId: button.id } }), (e) => e.code === 'halted');
  assert.equal((await call(agent, 'page.observe', { tab: opened.id })).observation.title, 'Courses', 'reading still works while stopped');
  await owner.call('control.resume', {});

  // Automatic reconnection: the host dies, then the core restarts.
  const pid = (await owner.call('endpoint.list')).find((e) => e.name === 'chrome').info.host_pid;
  process.kill(pid, 'SIGKILL');
  const back = await until(async () => (await owner.call('endpoint.list')).find((e) => e.name === 'chrome' && e.info.host_pid !== pid), { timeoutMs: 30000, message: 'a new host after the old one died' });
  assert.equal(back.info.instance, ep.info.instance, 'the same paired install, proven by its secret');
  await d.kill();
  await d.restart();
  const owner2 = await d.client('owner', 'app-again');
  await until(async () => (await owner2.call('endpoint.list').catch(() => [])).some((e) => e.name === 'chrome'), { timeoutMs: 30000, message: 'the bridge back after the core restarted' });
  assert.equal((await owner2.callEndpoint('chrome', 'page.observe', { tab: opened.id }, { effect: 'read' })).observation.title, 'Courses');

  // Disconnect Chrome in the app: the host manifest goes and the pairing is forgotten.
  const c2 = new ChromeConnector({ env, platform: 'linux', home: root, version: '17.1.0', owner: () => owner2 });
  await c2.disconnect();
  assert.equal((await c2.status()).installed, false);
  assert.deepEqual((await c2.status()).paired, []);
});
