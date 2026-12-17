// Drives the real workspace UI in Chromium against the real desktop host (apps/desktop/shell.js)
// and a private operatord. The page's window.__TAURI__ is replaced by a bridge that speaks the
// host's stdio protocol, exactly as the native shell does: rpc requests become JSON lines on the
// host's stdin, and the host's @operator lines become operator:// events in the page.
import { createServer } from 'node:http';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync, createReadStream, existsSync, statSync } from 'node:fs';
import { join, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runShell } from '../../apps/desktop/shell.js';
import { daemonBinary } from '../helpers/daemon.js';
import { stopDaemon, daemonPaths, connect } from '../../packages/daemon-client/index.js';

const ROOT = fileURLToPath(new URL('../../apps/workspace/', import.meta.url));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };

function serve() {
  const server = createServer((req, res) => {
    const path = resolve(ROOT, '.' + decodeURIComponent(new URL(req.url, 'http://x').pathname));
    if (!path.startsWith(ROOT.replace(/\/$/, '') + sep) && path !== ROOT || !existsSync(path) || statSync(path).isDirectory()) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'application/octet-stream', 'cache-control': 'no-store' });
    createReadStream(path).pipe(res);
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

export async function startHarness({ env: extraEnv = {}, keys = {}, prepare = null } = {}) {
  const bin = daemonBinary();
  if (!bin) throw Error('operatord is not built');
  const home = mkdtempSync('/tmp/opvis-');
  const env = {
    ...process.env, HOME: home, OPERATOR_HOME: join(home, '.operator'), OPERATOR_DAEMON_DIR: join(home, 'daemon'), OPERATOR_DAEMON_BIN: bin,
    OPERATOR_PROACTIVE: '0', OPERATOR_INTELLIGENCE: '0', OPERATOR_MONITOR_SECONDS: '0', OPERATOR_APP_BUNDLE: '', OPERATOR_APP_PID: String(process.pid), ...extraEnv,
  };
  for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'DEEPSEEK_API_KEY', 'XAI_API_KEY', 'MISTRAL_API_KEY', 'OPENROUTER_API_KEY', 'PERPLEXITY_API_KEY']) delete env[k];
  // Keys a screen needs (tests build fake ones at run time); the owner's own keys never reach the harness.
  Object.assign(env, keys);
  // Files the owner would already have (for example ~/.operator/providers.json), before the app starts.
  if (prepare) await prepare(env);
  const stdin = new PassThrough();
  const pending = new Map();
  const pages = new Set();
  const lines = [];
  let id = 0, ready = null;
  const readyP = new Promise((r) => { ready = r; });
  const emit = (name, payload) => { for (const p of pages) p.evaluate(([n, x]) => window.__opEmit?.(n, x), [name, payload]).catch(() => {}); };
  const write = (l) => {
    lines.push(l);
    if (!l.startsWith('@operator ')) return;
    const msg = JSON.parse(l.slice(10));
    if (msg.type === 'rpc') { const w = pending.get(msg.id); pending.delete(msg.id); w?.(msg); return; }
    if (msg.type === 'ready') { ready(msg); emit('operator://ready', msg); return; }
    if (msg.type === 'event') emit('operator://event', msg);
    else if (msg.type === 'update') emit('operator://update', msg);
    else if (msg.type === 'shell' && msg.action === 'tray') emit('operator://tray', msg);
    else if (msg.type === 'shell' && msg.action === 'settings') emit('operator://settings', msg.settings);
  };
  const logs = [];
  const done = runShell({ env, stdin, write, log: (m) => logs.push(m), chromium: false });
  const call = (method, params = {}) => new Promise((res, rej) => {
    const n = ++id;
    pending.set(n, (m) => (m.ok ? res(m.result) : rej(Error(m.error))));
    stdin.write(JSON.stringify({ id: n, method, params }) + '\n');
  });
  let readyTimer;
  const r = await Promise.race([readyP, new Promise((_, rej) => { readyTimer = setTimeout(() => rej(Error('host not ready:\n' + logs.join('\n'))), 60000); })]).finally(() => clearTimeout(readyTimer));
  if (!r.core) throw Error('core not running:\n' + logs.join('\n'));
  const owner = await connect({ role: 'owner', env, reconnect: false, client: { name: 'visual-test' } });
  const server = await serve();
  const url = `http://127.0.0.1:${server.address().port}/`;

  // What the native shell's commands do, for the parts a page can reach.
  let halted = false;
  async function native(cmd, args = {}) {
    switch (cmd) {
      case 'rpc': return call(args.method, args.params || {});
      case 'shell_info': return { shortcuts: {}, halted, update: {}, platform: 'linux', host: true, log: join(home, '.operator/logs/app.log') };
      case 'autostart': return false;
      case 'global_stop': {
        if (args.stop) { halted = true; await call('control.halt', { reason: args.reason || 'Stopped by you.' }); emit('operator://halted', { halted: true, reason: args.reason }); }
        else { await call('control.resume'); halted = false; emit('operator://halted', { halted: false }); }
        return null;
      }
      case 'command_window': case 'open_window': case 'open_settings_pane': return null;
      default: throw Error(`unknown command ${cmd}`);
    }
  }

  async function attach(page) {
    await page.exposeBinding('__opInvoke', async (_src, cmd, args) => {
      try { return { ok: true, value: await native(cmd, args) }; } catch (e) { return { ok: false, error: e.message }; }
    });
    await page.addInitScript(() => {
      const handlers = new Map();
      window.__opEmit = (name, payload) => { for (const fn of handlers.get(name) || []) fn({ payload }); };
      window.__TAURI__ = {
        core: { invoke: async (cmd, args) => { const r = await window.__opInvoke(cmd, args); if (!r.ok) throw r.error; return r.value; } },
        event: { listen: async (name, fn) => { if (!handlers.has(name)) handlers.set(name, new Set()); handlers.get(name).add(fn); return () => handlers.get(name).delete(fn); } },
      };
    });
    pages.add(page);
    page.on('close', () => pages.delete(page));
  }

  async function stop() {
    for (const p of pages) await p.close().catch(() => {});
    server.close();
    owner.close?.();
    stdin.end();
    await Promise.race([done, new Promise((r) => setTimeout(r, 15000).unref())]);
    await stopDaemon({ env, paths: daemonPaths(env) }).catch(() => {});
    rmSync(home, { recursive: true, force: true });
  }

  return { url, call, owner, attach, stop, logs, lines, env, home };
}
