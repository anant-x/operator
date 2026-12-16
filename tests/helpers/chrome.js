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

export const PDF = randomBytes(300 * 1024);
export const sha = (b) => createHash('sha256').update(b).digest('hex');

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
export async function startChromium({ udd, extDir, downloads, url = 'about:blank' }) {
  mkdirSync(join(udd, 'Default'), { recursive: true });
  writeFileSync(join(udd, 'Default', 'Preferences'), JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false }, profile: { exit_type: 'Normal' } }));
  const bin = process.env.OPERATOR_CHROMIUM || chromium.executablePath();
  const args = ['--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-gpu', `--user-data-dir=${udd}`,
    `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, '--remote-debugging-port=0', url];
  // As Playwright's own launch does: Linux CI runners (Ubuntu 24.04) block the user namespaces
  // Chromium's sandbox needs, and Playwright's Chromium has no setuid helper, so it would abort.
  if (process.platform === 'linux' || process.getuid?.() === 0) args.unshift('--no-sandbox');
  const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '', fatal = '';
  child.stderr.on('data', (d) => {
    err = (err + d).slice(-4000);
    const f = String(d).split('\n').find((l) => /FATAL|No usable sandbox/.test(l));
    if (f && !fatal) fatal = f.slice(0, 400);
  });
  // The first fatal line, if any, then the end of the output (a crash ends in a register dump).
  return { child, get stderr() { return [fatal, child.exitCode !== null ? `(exited ${child.exitCode ?? child.signalCode})` : '', err.slice(-300)].filter(Boolean).join(' | '); }, async stop() { if (child.exitCode === null) { const gone = new Promise((r) => child.once('exit', r)); child.kill('SIGTERM'); await Promise.race([gone, new Promise((r) => setTimeout(r, 5000))]); if (child.exitCode === null) child.kill('SIGKILL'); } } };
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
    async launch() {
      browser = await startChromium({ udd, extDir: env.OPERATOR_CHROME_EXTENSION_DIR, downloads });
      return until(async () => (await owner.call('endpoint.list').catch(() => [])).find((e) => e.name === 'chrome'), { timeoutMs: 30000, message: 'Chrome to connect' })
        .catch((e) => { const log = join(env.OPERATOR_HOME, 'logs', 'chrome-host.log'); throw Error(`${e.message} (${browser.stderr})\nhost log: ${existsSync(log) ? readFileSync(log, 'utf8') : 'none'}`); });
    },
    async stop() { await browser?.stop(); await d.stop(); server.closeAllConnections(); server.close(); rmSync(root, { recursive: true, force: true }); },
  };
  return api;
}
