// The health engine inside the desktop host, against a real operatord: the report covers every
// component from real state; Repair All restores Chrome's missing connection files; a background
// service that stops while the app is open is started again by itself (journaled as automatic);
// and the diagnostic export is a private, redacted file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runShell } from '../../apps/desktop/shell.js';
import { daemonBinary, skipWithoutDaemon, until } from '../helpers/daemon.js';
import { stopDaemon, daemonPaths, isRunning } from '../../packages/daemon-client/index.js';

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

test('Health Center: real report, Repair All, automatic restart of the background service, redacted export', { timeout: 180000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const base = mkdtempSync('/tmp/ophealth-');
  const home = join(base, 'home');
  const applications = join(base, 'Applications');
  for (const d of [applications, join(home, 'Downloads')]) mkdirSync(d, { recursive: true });
  const installed = fakeApp(applications, '18.0.0', 100);
  const env = {
    ...process.env, HOME: home, OPERATOR_HOME: join(home, '.operator'), OPERATOR_DAEMON_DIR: join(home, 'daemon'), OPERATOR_APPLICATIONS_DIR: applications,
    OPERATOR_DAEMON_BIN: daemonBinary(), OPERATOR_PROACTIVE: '0', OPERATOR_INTELLIGENCE: '0', OPERATOR_MONITOR_SECONDS: '0', OPERATOR_APP_PID: String(process.pid),
    OPERATOR_APP_BUNDLE: installed, OPERATOR_CHROME_NM_DIRS: join(home, 'nm'), OPERATOR_CHROME_EXTENSION_DIR: join(home, 'ext'), OPERATOR_CHROME_NO_OPEN: '1',
    OPERATOR_DISCOVERY: '0',
  };
  for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'DEEPSEEK_API_KEY', 'OPENROUTER_API_KEY', 'GROQ_API_KEY', 'MISTRAL_API_KEY', 'XAI_API_KEY', 'PERPLEXITY_API_KEY']) delete env[k];
  const h = harness(env);
  t.after(async () => {
    h.stdin.write('quit\n');
    await h.done;
    await stopDaemon({ env, paths: daemonPaths(env), binary: daemonBinary() }).catch(() => {});
    rmSync(base, { recursive: true, force: true });
  });
  await until(() => h.messages().some((m) => m.type === 'ready'), { timeoutMs: 60000, message: 'host ready' });

  // 1. A full report from real state.
  let rep = await h.call('health.report', { deep: true });
  const comp = Object.fromEntries(rep.components.map((c) => [c.id, c]));
  assert.equal(comp.core.status, 'ok', JSON.stringify(rep.issues));
  assert.equal(comp.installation.status, 'ok', JSON.stringify(comp.installation));
  assert.ok(rep.issues.some((i) => i.code === 'providers.none'), 'no keys: said plainly');
  assert.ok(rep.issues.some((i) => i.code === 'chrome.not_set_up'));
  for (const i of rep.issues) {
    assert.ok(i.what && i.diagnostic_id.startsWith(`${i.code}#`), JSON.stringify(i));
    assert.equal(typeof i.automatic, 'boolean');
  }

  // 2. Chrome connected once, then its connection files disappear: Repair All restores them.
  await h.call('chrome.connect');
  for (const f of readdirSync(join(home, 'nm'))) unlinkSync(join(home, 'nm', f));
  rep = await h.call('health.report', { deep: true });
  assert.ok(rep.issues.some((i) => i.code === 'chrome.manifest_missing' && i.automatic), JSON.stringify(rep.issues.map((i) => i.code)));
  const all = await h.call('health.repairAll');
  const fix = all.actions.find((a) => a.code === 'chrome.manifest_missing');
  assert.equal(fix.step, 'chrome.repair');
  assert.equal(fix.ok, true, fix.detail);
  assert.ok(readdirSync(join(home, 'nm')).length > 0);
  assert.ok(!all.report.issues.some((i) => i.code === 'chrome.manifest_missing'));
  assert.ok(all.decisions.every((d) => d.repair), 'what Repair All did not do is listed with its repair');

  // 3. The background service stops while the app is open: the health engine starts it again.
  const paths = daemonPaths(env);
  await stopDaemon({ env, paths, binary: daemonBinary() });
  assert.equal(await isRunning({ paths }), false);
  await until(() => isRunning({ paths, timeoutMs: 1000 }), { timeoutMs: 45000, everyMs: 500, message: 'restarted by the health engine' });
  await until(async () => (await h.call('health.report')).components.find((c) => c.id === 'core').status === 'ok', { timeoutMs: 20000, everyMs: 500, message: 'core healthy again' });
  const journal = await h.call('health.journal', { limit: 20 });
  const auto = journal.find((e) => e.step === 'core.start');
  assert.equal(auto.source, 'auto');
  assert.equal(auto.ok, true, auto.detail);
  assert.ok(journal.some((e) => e.step === 'chrome.repair' && e.source === 'owner'));
  assert.ok(h.messages().some((m) => m.type === 'event' && m.channel === 'health'));

  // 4. The diagnostic report: private, redacted, complete.
  const ex = await h.call('health.export');
  assert.ok(ex.path.startsWith(join(home, '.operator/diagnostics')));
  assert.equal(statSync(ex.path).mode & 0o777, 0o600);
  const text = readFileSync(ex.path, 'utf8');
  assert.ok(!text.includes(home), 'no home path');
  const j = JSON.parse(text);
  for (const k of ['health', 'app', 'installation', 'daemon', 'core', 'chrome', 'providers', 'config', 'updates', 'recoveries', 'logs', 'redactions']) assert.ok(k in j, k);
  assert.ok(j.recoveries.some((e) => e.step === 'core.start'));
  await assert.rejects(h.call('health.reveal', { path: '/etc/passwd' }), /Only diagnostic reports/);
  assert.ok(existsSync(ex.path));
});
