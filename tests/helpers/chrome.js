// Shared by the Chrome end-to-end tests: local test sites with a signed-in session, a real
// Chromium started the way a person's Chrome runs, and Connect Chrome against a private operatord.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright-core';
import { startDaemon, until } from './daemon.js';
import { ChromeConnector } from '../../apps/chrome/install.js';
import { EXTENSION_ID } from '../../apps/chrome/identity.js';

export const PDF = randomBytes(300 * 1024);
export const sha = (b) => createHash('sha256').update(b).digest('hex');

export function testSite() {
  const submitted = [];
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const signedIn = /(?:^|;\s*)sid=student-session/.test(req.headers.cookie || '');
    const html = (body, extra = {}) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...extra }); res.end(`<!doctype html><html><head><title>${body.title}</title></head><body>${body.html}</body></html>`); };
    if (u.pathname === '/login') return html({ title: 'Signed in', html: '<h1>Welcome back, Student</h1>' }, { 'Set-Cookie': 'sid=student-session; Path=/; Max-Age=86400; HttpOnly; SameSite=Lax' });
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
    if (u.pathname.startsWith('/page/')) return html({ title: `Page ${u.pathname.slice(6)}`, html: `<h1>Page ${u.pathname.slice(6)}</h1><button onclick="this.textContent='Done ${u.pathname.slice(6)}'">Show more</button>` });
    res.writeHead(404); res.end();
  });
  return { server, submitted };
}

/** Starts Chromium the way a person's Chrome runs: its own profile folder, the unpacked extension. */
export async function startChromium({ udd, extDir, downloads, url = 'about:blank', headless = true, extraArgs = [] }) {
  mkdirSync(join(udd, 'Default'), { recursive: true });
  // Developer mode is on, as in the owner's Chrome (loading the unpacked extension needs it); with it
  // off, Chrome turns the unpacked extension off at its next reload (DISABLE_UNSUPPORTED_DEVELOPER_EXTENSION).
  // The value written here holds on Linux only: Chrome seals this preference (protection.macs) and on
  // macOS and Windows resets a value written from outside, so it is also switched on below, in
  // chrome://extensions, as the owner did.
  const prefsFile = join(udd, 'Default', 'Preferences');
  if (!existsSync(prefsFile)) writeFileSync(prefsFile, JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false }, profile: { exit_type: 'Normal' }, extensions: { ui: { developer_mode: true } } }));
  rmSync(join(udd, 'DevToolsActivePort'), { force: true }); // the previous launch's port, if any
  const bin = process.env.OPERATOR_CHROMIUM || chromium.executablePath();
  const args = [...(headless ? ['--headless=new'] : []), ...extraArgs, '--no-first-run', '--no-default-browser-check', '--disable-gpu', `--user-data-dir=${udd}`,
    `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, '--remote-debugging-port=0', url];
  // As Playwright's own launch does: Linux CI runners (Ubuntu 24.04) block the user namespaces
  // Chromium's sandbox needs, and Playwright's Chromium has no setuid helper, so it would abort.
  if (process.platform === 'linux' || process.getuid?.() === 0) args.unshift('--no-sandbox');
  // On a Mac the cookie key lives in the owner's keychain: a test browser must neither wait for it nor ask.
  if (process.platform === 'darwin') args.unshift('--use-mock-keychain');
  // Google Chrome itself (unlike Chromium) ignores --load-extension; it loads one over the DevTools pipe.
  const branded = /Google Chrome$/.test(bin);
  if (branded) args.splice(0, args.length, '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', ...args.filter((x) => !/^--(load-extension|disable-extensions-except)=/.test(x)));
  const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe', ...(branded ? ['pipe', 'pipe'] : [])] });
  let err = '', fatal = '';
  let all = '';
  child.stderr.on('data', (d) => {
    all = (all + d).slice(-200000);
    err = (err + d).slice(-4000);
    const f = String(d).split('\n').find((l) => /FATAL|No usable sandbox/.test(l));
    if (f && !fatal) fatal = f.slice(0, 400);
  });
  // The first fatal line, if any, then the end of the output (a crash ends in a register dump).
  // Quits as a person does (Chrome's own clean shutdown, which saves cookies and session), over the
  // DevTools port this launch opened; falls back to stop().
  const quit = async () => {
    if (child.exitCode !== null) return;
    const gone = new Promise((r) => child.once('exit', r));
    try {
      const [port, path] = readFileSync(join(udd, 'DevToolsActivePort'), 'utf8').split('\n');
      const ws = new WebSocket(`ws://127.0.0.1:${port.trim()}${path.trim()}`);
      await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
      ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
      await Promise.race([gone, new Promise((r) => setTimeout(r, 10000))]);
    } catch { /* no DevTools port: fall back below */ }
    if (child.exitCode === null) await api.stop();
  };
  const api = { child, quit, developerMode: null,
    /** Chromium's output without its routine network and component-update noise (the end of it). */
    get output() { return all.split('\n').filter((l) => l.trim() && !/gcm|registration_request|component_updater|SODA|on_device_model|optimization_guide|DEPRECATED_ENDPOINT|PHONE_REGISTRATION/i.test(l)).join('\n').slice(-5000); },
    get stderr() { return [fatal, child.exitCode !== null ? `(exited ${child.exitCode ?? child.signalCode})` : '', err.slice(-300)].filter(Boolean).join(' | '); }, async stop() { if (child.exitCode === null) { const gone = new Promise((r) => child.once('exit', r)); child.kill('SIGTERM'); await Promise.race([gone, new Promise((r) => setTimeout(r, 5000))]); if (child.exitCode === null) child.kill('SIGKILL'); } } };
  try {
    api.developerMode = await turnOnDeveloperMode(udd, () => child.exitCode !== null);
    if (!api.developerMode.before) console.log(`# Chrome reported Developer mode off at launch (${process.platform}); switched it on in chrome://extensions: ${JSON.stringify(api.developerMode)}`);
    if (branded) await loadUnpacked(child, extDir);
  } catch (e) { api.developerMode = { error: e.message }; } // the caller's wait for the bridge reports it, with diagnose()
  return api;
}

/** Loads the unpacked extension into Google Chrome over its DevTools pipe. */
function loadUnpacked(child, path) {
  const [, , , input, output] = child.stdio;
  return new Promise((res, rej) => {
    const timer = setTimeout(() => rej(Error('Chrome did not load the extension')), 20000);
    let text = '';
    output.on('data', (d) => {
      text += d;
      for (let i; (i = text.indexOf('\0')) >= 0; text = text.slice(i + 1)) {
        const m = JSON.parse(text.slice(0, i));
        if (m.id !== 1) continue;
        clearTimeout(timer);
        if (m.error) rej(Error(m.error.message)); else res(m.result.id);
      }
    });
    input.on('error', () => {}); // Chrome closed
    input.write(JSON.stringify({ id: 1, method: 'Extensions.loadUnpacked', params: { path } }) + '\0');
  });
}

/** One DevTools session over the port Chrome opened for this launch; commands answered by id. */
export async function devtools(udd, gone, timeoutMs = 30000) {
  const file = join(udd, 'DevToolsActivePort'), end = Date.now() + timeoutMs;
  let text = '';
  while (!(text = existsSync(file) ? readFileSync(file, 'utf8') : '').includes('\n')) {
    if (gone() || Date.now() > end) throw Error(`Chrome opened no DevTools port${gone() ? ' (it exited)' : ''}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  const [port, path] = text.split('\n');
  const ws = new WebSocket(`ws://127.0.0.1:${port.trim()}${path.trim()}`);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(Error('DevTools refused the connection')); });
  let id = 0;
  const waiting = new Map();
  const listeners = [];
  ws.onmessage = (m) => {
    const x = JSON.parse(m.data), w = waiting.get(x.id);
    if (x.method) for (const f of listeners) f(x);
    if (w) { waiting.delete(x.id); if (x.error) w.rej(Error(x.error.message)); else w.res(x.result); }
  };
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const n = ++id; waiting.set(n, { res, rej });
    ws.send(JSON.stringify({ id: n, method, params, ...(sessionId && { sessionId }) }));
  });
  return { send, on: (f) => listeners.push(f), close: () => ws.close() };
}

/**
 * Developer mode on through Chrome's own switch in chrome://extensions (what the owner clicks), so
 * Chrome records it under its seal on every platform. Resolves to what Chrome reported before and after.
 */
async function turnOnDeveloperMode(udd, gone) {
  const cdp = await devtools(udd, gone);
  try {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'chrome://extensions', background: true });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const run = async (expression) => {
      const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (exceptionDetails) throw Error(exceptionDetails.exception?.description || exceptionDetails.text);
      return result.value;
    };
    // The page starts as about:blank; wait for chrome://extensions and its API (navigation can end an evaluation).
    const end = Date.now() + 20000;
    while (!(await run('!!globalThis.chrome?.developerPrivate').catch(() => false))) {
      if (gone() || Date.now() > end) throw Error('chrome://extensions did not open');
      await new Promise((r) => setTimeout(r, 100));
    }
    const state = await run(`(async () => {
      const dp = chrome.developerPrivate;
      const now = () => new Promise((r) => dp.getProfileConfiguration((c) => r(c.inDeveloperMode)));
      const before = await now();
      if (!before) await new Promise((r) => dp.updateProfileConfiguration({ inDeveloperMode: true }, r));
      return { before, after: await now() };
    })()`);
    await cdp.send('Target.closeTarget', { targetId });
    if (!state.after) throw Error(`Developer mode stayed off: ${JSON.stringify(state)}`);
    return state;
  } finally { cdp.close(); }
}


/**
 * Connect Chrome end to end: a private operatord, the test site, Connect Chrome (extension copy,
 * host manifest, pairing window) and Chromium with that extension. Resolves once the bridge is
 * registered with operatord. Call stop() when done.
 */
export async function connectedChrome({ version = '17.1.0' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'chrome-e2e-'));
  const d = await startDaemon();
  const { server, submitted } = testSite();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const udd = join(root, 'chrome-profile'), downloads = join(root, 'Downloads');
  mkdirSync(downloads, { recursive: true });
  const env = { ...process.env, HOME: root, OPERATOR_HOME: join(root, '.operator'), OPERATOR_DAEMON_DIR: d.dir,
    OPERATOR_CHROME_NM_DIRS: join(udd, 'NativeMessagingHosts'), OPERATOR_CHROME_EXTENSION_DIR: join(root, 'Operator', 'Chrome Extension') };
  const owner = await d.client('owner', 'app');
  const connector = new ChromeConnector({ env, platform: 'linux', home: root, version, node: process.execPath, owner: () => owner });
  let browser = null;
  const api = {
    root, d, env, owner, connector, server, submitted, udd, downloads,
    site: `http://127.0.0.1:${port}`, other: `http://localhost:${port}`,
    get browser() { return browser; },
    async connect() { return connector.connect({ open: false }); },
    async launch({ url = undefined } = {}) {
      browser = await startChromium({ udd, extDir: env.OPERATOR_CHROME_EXTENSION_DIR, downloads, url });
      return until(async () => (await owner.call('endpoint.list').catch(() => [])).find((e) => e.name === 'chrome'), { timeoutMs: 30000, message: 'Chrome to connect' })
        .catch(async (e) => { throw Error(`${e.message}\n${await api.diagnose()}`); });
    },
    /** What a failed wait needs to be understood: the bridge as operatord sees it, the copy on disk, Chromium's output and the host's log. */
    async diagnose() {
      const log = join(env.OPERATOR_HOME, 'logs', 'chrome-host.log');
      const endpoints = await owner.call('endpoint.list').catch((e) => `endpoint.list failed: ${e.message}`);
      let onDisk = null;
      try { onDisk = JSON.parse(readFileSync(join(env.OPERATOR_CHROME_EXTENSION_DIR, 'manifest.json'), 'utf8')).version; } catch (e) { onDisk = `unreadable: ${e.message}`; }
      // Chrome's own record of its extensions (state, disable reasons, path, location) and what runs.
      const prefs = [];
      for (const f of ['Preferences', 'Secure Preferences']) {
        try {
          const settings = JSON.parse(readFileSync(join(udd, 'Default', f), 'utf8'))?.extensions?.settings || {};
          for (const [id, x] of Object.entries(settings)) {
            if (id === EXTENSION_ID || [4, 8].includes(x?.location)) { // 4: unpacked, 8: command line
              prefs.push(`${f}: ${id} ${JSON.stringify({ state: x.state, disable_reasons: x.disable_reasons, location: x.location, path: x.path, creation_flags: x.creation_flags, version: x.manifest?.version })}`);
            }
          }
        } catch (e) { prefs.push(`${f}: ${e.code || e.message}`); }
      }
      let targets = 'no DevTools port';
      try {
        const port = readFileSync(join(udd, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim();
        targets = JSON.stringify((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).map((x) => `${x.type} ${x.url}`));
      } catch (e) { targets = `unavailable: ${e.message}`; }
      return [`endpoints: ${JSON.stringify(endpoints)}`, `extension on disk: ${onDisk}`, `chrome's extension records: ${prefs.join(' | ') || 'none'}`, `chrome targets: ${targets}`, `developer mode at launch: ${JSON.stringify(browser?.developerMode)}`,
        `chromium: ${browser ? browser.output || '(no output)' : 'not started'}`,
        `host log: ${existsSync(log) ? readFileSync(log, 'utf8').slice(-6000) : 'none'}`].join('\n');
    },
    async stop() { await browser?.stop(); await d.stop(); server.closeAllConnections(); server.close(); rmSync(root, { recursive: true, force: true }); },
  };
  return api;
}
