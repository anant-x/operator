// v18 fault injection: the native application goes away (crash or quit) and is opened again. The
// core and the agent host it supervises keep running; the new app attaches to the same core instead
// of starting a second one, and queued work is still there.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { runShell } from '../../apps/desktop/shell.js';
import { daemonBinary, skipWithoutDaemon, until } from '../helpers/daemon.js';
import { stopDaemon, daemonPaths } from '../../packages/daemon-client/index.js';

function host(env) {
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
  const done = runShell({ env, stdin, write, log: (m) => logs.push(m), chromium: false });
  return { stdin, call, messages, done, logs };
}

// operatord processes serving this test's directory (never anything else on the machine).
const daemonsFor = (dir) => {
  let out = '';
  try { out = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }); } catch { return []; }
  return out.split('\n').filter((l) => l.includes('operatord') && l.includes(dir) && /\brun\b/.test(l)).map((l) => Number(l.trim().split(/\s+/)[0]));
};

test('reopening the app attaches to the running core: same daemon, same agent host, queued work intact', { timeout: 180000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const home = mkdtempSync('/tmp/oprestart-');
  const env = {
    ...process.env, HOME: home, OPERATOR_HOME: join(home, '.operator'), OPERATOR_DAEMON_DIR: join(home, 'daemon'),
    OPERATOR_DAEMON_BIN: daemonBinary(), OPERATOR_PROACTIVE: '0', OPERATOR_INTELLIGENCE: '0', OPERATOR_MONITOR_SECONDS: '0',
    OPERATOR_APP_BUNDLE: '', OPERATOR_APP_PID: String(process.pid),
  };
  for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'DEEPSEEK_API_KEY']) delete env[k];
  t.after(async () => {
    await stopDaemon({ env, paths: daemonPaths(env) }).catch(() => {});
    rmSync(home, { recursive: true, force: true });
  });

  const a = host(env);
  await until(() => a.messages().some((m) => m.type === 'ready'), { timeoutMs: 60000, message: 'first app ready' });
  assert.equal(a.messages().find((m) => m.type === 'ready').core, true, a.logs.join('\n'));
  const before = await a.call('core.call', { method: 'health' });
  const agentHost = await until(async () => (await a.call('core.call', { method: 'process.list' })).find((p) => p.name === 'agent-host' && p.status === 'running'),
    { timeoutMs: 60000, message: 'agent host running' });
  // Work that must survive: a task scheduled for later, and an objective.
  const later = await a.call('core.call', { method: 'task.create', params: { kind: 'research', goal: 'compare laptop prices next week', not_before: Date.now() + 7 * 86400000 } });
  const objective = await a.call('core.call', { method: 'objective.upsert', params: { title: 'Finish the thesis draft', priority: 3 } });

  // The app goes away without warning: its stdio closes.
  a.stdin.end();
  assert.equal(await a.done, 0);
  const alive = await until(() => daemonsFor(env.OPERATOR_DAEMON_DIR).length === 1 && daemonsFor(env.OPERATOR_DAEMON_DIR)[0], { message: 'core still running alone' });
  assert.equal(alive, before.pid, 'the core outlived the app');

  const b = host(env);
  t.after(async () => { b.stdin.end(); await b.done; });
  await until(() => b.messages().some((m) => m.type === 'ready'), { timeoutMs: 60000, message: 'second app ready' });
  assert.equal(b.messages().find((m) => m.type === 'ready').core, true, b.logs.join('\n'));
  const after = await b.call('core.call', { method: 'health' });
  assert.equal(after.pid, before.pid, 'no second daemon and no restart');
  assert.equal(after.started_at, before.started_at);
  assert.deepEqual(daemonsFor(env.OPERATOR_DAEMON_DIR), [before.pid]);
  const hostNow = (await b.call('core.call', { method: 'process.list' })).find((p) => p.name === 'agent-host');
  assert.equal(hostNow.pid, agentHost.pid, 'the agent host was not restarted');
  assert.equal(hostNow.status, 'running');
  const kept = await b.call('core.call', { method: 'task.get', params: { id: later.id } });
  assert.equal(kept.status, 'queued');
  assert.equal(kept.goal, 'compare laptop prices next week');
  const objectives = await b.call('core.call', { method: 'objective.list' });
  assert.ok(objectives.some((o) => o.id === (objective.id ?? objective.objective?.id) || o.title === 'Finish the thesis draft'), JSON.stringify(objectives));
  // The new app sees the core as healthy.
  const report = await b.call('health.report');
  const core = report.components.find((c) => c.id === 'core');
  assert.equal(core.status, 'ok', JSON.stringify(core));
});
