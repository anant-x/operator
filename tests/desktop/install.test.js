// The installation manager inside the desktop host: a copy in Downloads while Operator is
// installed in Applications uses the core without taking it over and says so; the installed copy
// records itself, and an extra copy is archived only with the owner's confirmation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runShell } from '../../apps/desktop/shell.js';
import { daemonBinary, skipWithoutDaemon, until } from '../helpers/daemon.js';
import { stopDaemon, daemonPaths } from '../../packages/daemon-client/index.js';

function fakeApp(dir, version, build) {
  const p = join(dir, 'Operator.app');
  for (const sub of ['Contents/MacOS', 'Contents/Helpers', 'Contents/Resources/apps/desktop/update', 'Contents/Resources/apps/core', 'Contents/Resources/apps/extension']) mkdirSync(join(p, sub), { recursive: true });
  writeFileSync(join(p, 'Contents/Info.plist'), `<plist><dict><key>CFBundleIdentifier</key><string>dev.anant-x.operator</string><key>CFBundleShortVersionString</key><string>${version}</string><key>CFBundleVersion</key><string>${build}</string></dict></plist>`);
  for (const f of ['Contents/MacOS/Operator', 'Contents/Helpers/node', 'Contents/Helpers/operatord']) { copyFileSync(existsSync('/bin/true') ? '/bin/true' : '/usr/bin/true', join(p, f)); chmodSync(join(p, f), 0o755); }
  for (const f of ['Contents/Resources/update.json', 'Contents/Resources/package.json', 'Contents/Resources/apps/desktop/start.js', 'Contents/Resources/apps/desktop/update/install.sh', 'Contents/Resources/apps/core/host.js', 'Contents/Resources/apps/extension/manifest.json']) writeFileSync(join(p, f), '{}');
  return p;
}

function harness(env) {
  const stdin = new PassThrough();
  const lines = [];
  const waiters = new Map();
  let id = 0;
  const write = (l) => {
    lines.push(l);
    if (!l.startsWith('@operator ')) return;
    const msg = JSON.parse(l.slice(10));
    if (msg.type === 'rpc' && waiters.has(msg.id)) { waiters.get(msg.id)(msg); waiters.delete(msg.id); }
  };
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const n = ++id;
    waiters.set(n, (m) => (m.ok ? resolve(m.result) : reject(Object.assign(Error(m.error), { code: m.code }))));
    stdin.write(JSON.stringify({ id: n, method, params }) + '\n');
  });
  const messages = () => lines.filter((l) => l.startsWith('@operator ')).map((l) => JSON.parse(l.slice(10)));
  const logs = [];
  const done = runShell({ env, stdin, write, log: (m) => logs.push(m), chromium: false, platform: 'linux' });
  return { stdin, call, messages, done, logs };
}

function setup(t) {
  const base = mkdtempSync('/tmp/opinst-');
  const home = join(base, 'home');
  const applications = join(base, 'Applications');
  for (const d of [applications, join(home, 'Downloads')]) mkdirSync(d, { recursive: true });
  const env = {
    ...process.env, HOME: home, OPERATOR_HOME: join(home, '.operator'), OPERATOR_DAEMON_DIR: join(home, 'daemon'), OPERATOR_APPLICATIONS_DIR: applications,
    OPERATOR_DAEMON_BIN: daemonBinary(), OPERATOR_PROACTIVE: '0', OPERATOR_INTELLIGENCE: '0', OPERATOR_MONITOR_SECONDS: '0', OPERATOR_APP_PID: String(process.pid),
  };
  for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'DEEPSEEK_API_KEY']) delete env[k];
  t.after(async () => { await stopDaemon({ env, paths: daemonPaths(env) }).catch(() => {}); rmSync(base, { recursive: true, force: true }); });
  return { base, home, applications, env };
}

test('a Downloads copy uses the core without taking it over while Operator is installed', { timeout: 120000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const s = setup(t);
  const installed = fakeApp(s.applications, '18.0.0', 100);
  const download = fakeApp(join(s.home, 'Downloads'), '18.0.0', 100);
  const h = harness({ ...s.env, OPERATOR_APP_BUNDLE: download });
  t.after(async () => { h.stdin.write('quit\n'); await h.done; });
  await until(() => h.messages().some((m) => m.type === 'ready'), { timeoutMs: 60000, message: 'host ready' });
  const info = await h.call('app.info');
  assert.equal(info.core, 'running', h.logs.join('\n'));
  assert.equal(info.install.mayOwn, false);
  assert.equal(info.install.canonical, installed);
  // It did not write its own agent host into workers.json or record itself.
  assert.equal(existsSync(join(s.home, 'daemon', 'workers.json')), false);
  assert.equal(existsSync(join(s.home, '.operator/install/current.json')), false);
  const ev = h.messages().find((m) => m.type === 'event' && m.channel === 'install');
  assert.ok(ev?.data.problems.some((p) => p.id === 'not_canonical' && p.repair.id === 'open_canonical'), JSON.stringify(ev));
  assert.ok(h.messages().some((m) => m.type === 'shell' && m.action === 'notify' && /installed/.test(m.title)));
  await assert.rejects(h.call('install.repair', { id: 'open_canonical' }), /macOS/);
  // Updates go to the installed Operator: this copy does not keep itself current beside it.
  const up = await h.call('update', { kind: 'status' });
  assert.match(up.blocker, new RegExp(`not the installed Operator \\(${installed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`));
});

test('the installed copy records itself and archives an extra copy only when confirmed', { timeout: 120000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const s = setup(t);
  const installed = fakeApp(s.applications, '18.0.0', 100);
  const old = fakeApp(join(s.home, 'Downloads'), '17.1.0', 95);
  const h = harness({ ...s.env, OPERATOR_APP_BUNDLE: installed });
  t.after(async () => { h.stdin.write('quit\n'); await h.done; });
  await until(() => h.messages().some((m) => m.type === 'ready'), { timeoutMs: 60000, message: 'host ready' });
  assert.equal(JSON.parse(readFileSync(join(s.home, '.operator/install/current.json'), 'utf8')).app, installed);
  const st = await h.call('install.status');
  const dup = st.problems.find((p) => p.id === `duplicate:${old}`);
  assert.equal(dup.repair.id, 'archive');
  await assert.rejects(h.call('install.repair', { id: 'archive', target: old }), /confirmation/);
  assert.ok(existsSync(old));
  const a = await h.call('install.repair', { id: 'archive', target: old, confirm: true });
  assert.equal(existsSync(old), false);
  assert.ok(existsSync(a.archived));
  assert.equal((await h.call('install.status')).problems.some((p) => p.id.startsWith('duplicate:')), false);
  assert.equal((await h.call('install.archived'))[0].original, old);
});
