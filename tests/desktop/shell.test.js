// The v17 desktop host end to end, over the same stdio protocol the native app uses, against a
// real operatord: requests and replies, the global stop, commands, workflows with dependencies,
// schedules that fire automations, execution receipts, providers, settings and resource sampling.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runShell } from '../../apps/desktop/shell.js';
import { daemonBinary, skipWithoutDaemon, until } from '../helpers/daemon.js';
import { stopDaemon, daemonPaths } from '../../packages/daemon-client/index.js';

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
  const done = runShell({ env, stdin, write, log: (m) => logs.push(m), chromium: false });
  return { stdin, call, messages, done, logs };
}

test('the desktop host serves the workspace over stdio', { timeout: 120000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const home = mkdtempSync('/tmp/opshell-');
  const env = {
    ...process.env, HOME: home, OPERATOR_HOME: join(home, '.operator'), OPERATOR_DAEMON_DIR: join(home, 'daemon'),
    OPERATOR_DAEMON_BIN: daemonBinary(), OPERATOR_PROACTIVE: '0', OPERATOR_INTELLIGENCE: '0', OPERATOR_MONITOR_SECONDS: '0',
    OPERATOR_APP_BUNDLE: '', OPERATOR_APP_PID: String(process.pid),
  };
  for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'DEEPSEEK_API_KEY']) delete env[k];
  const h = harness(env);
  t.after(async () => {
    await stopDaemon({ env, paths: daemonPaths(env) }).catch(() => {});
    rmSync(home, { recursive: true, force: true });
  });

  await until(() => h.messages().some((m) => m.type === 'ready'), { timeoutMs: 60000, message: 'host ready' });
  const ready = h.messages().find((m) => m.type === 'ready');
  assert.equal(ready.core, true, h.logs.join('\n'));

  const info = await h.call('app.info');
  assert.equal(info.core, 'running');
  assert.equal(info.halted, false);

  // The daemon allowlist applies: the workspace cannot shut the daemon down or write raw values.
  await assert.rejects(h.call('core.call', { method: 'daemon.shutdown' }), /not available/);
  await assert.rejects(h.call('core.call', { method: 'kv.set', params: { key: 'x', value: 1 } }), /not available/);
  await assert.rejects(h.call('nope'), /Unknown request/);
  const health = await h.call('core.call', { method: 'health' });
  assert.equal(health.ok, true);

  // The global stop refuses new commands until resumed, and the menu bar hears about it.
  await h.call('control.halt', { reason: 'test stop' });
  assert.equal((await h.call('core.call', { method: 'control.status' })).halted, true);
  await assert.rejects(h.call('command.submit', { text: 'research the history of the transistor', route: 'research' }), /stopped/);
  await until(() => h.messages().some((m) => m.type === 'shell' && m.action === 'tray' && m.state === 'halted'), { message: 'tray shows halted' });
  await h.call('control.resume');

  // Commands: deterministic routing, then a real task in the daemon.
  assert.equal((await h.call('command.classify', { text: 'click the Save button in Xcode' })).route, 'desktop');
  assert.equal((await h.call('command.classify', { text: 'open https://example.com and fill in the form' })).route, 'browser');
  const sent = await h.call('command.submit', {
    text: 'research the history of the transistor', route: 'research', priority: 5,
    attachments: [{ name: 'notes.txt', data: 'data:text/plain;base64,' + Buffer.from('hello').toString('base64') }],
    context: { app: 'Notes', selection: 'Bell Labs 1947' },
  });
  assert.equal(sent.route, 'research');
  assert.equal(sent.task.status, 'queued');
  assert.equal(sent.task.priority, 5);
  const file = sent.task.input.attachments[0];
  assert.equal(readFileSync(file.path, 'utf8'), 'hello');
  assert.match(sent.task.goal, /Bell Labs 1947/);

  // Browser commands can name a profile; nothing else can, and the name is checked.
  const inProfile = await h.call('command.submit', { text: 'open https://example.com and check my orders', route: 'browser', profile: 'shopping' });
  assert.equal(inProfile.task.input.profile, 'shopping');
  await assert.rejects(h.call('command.submit', { text: 'research solar panels', route: 'research', profile: 'shopping' }), /Only browser agents/);
  await assert.rejects(h.call('command.submit', { text: 'open https://example.com', route: 'browser', profile: '../../etc' }), /profile name/);
  await h.call('core.call', { method: 'task.cancel', params: { id: inProfile.task.id } }).catch(() => {});
  assert.deepEqual(await h.call('browser.profiles'), []);

  // Receipts report what the daemon recorded, and say when something is unknown.
  const receipt = await h.call('receipt.get', { id: sent.task.id });
  assert.equal(receipt.outcome, 'queued');
  assert.equal(receipt.measured.model_calls, 0);
  assert.equal(receipt.measured.cost_usd, null);
  assert.ok(receipt.timeline.some((e) => e.type === 'task.created'));

  // Workflows: dependencies, priorities and retries become one task graph.
  const wf = await h.call('workflow.create', { nodes: [
    { ref: 'a', kind: 'research', goal: 'collect three quotes', priority: 3, retries: 1 },
    { ref: 'b', kind: 'communication', goal: 'draft the summary email', deps: ['a'] },
  ] });
  const ids = Object.values(wf.ids || {});
  assert.equal(ids.length, 2, JSON.stringify(wf));
  const b = await h.call('core.call', { method: 'task.get', params: { id: wf.ids.b } });
  assert.equal(b.max_attempts, 3);
  await assert.rejects(h.call('workflow.create', { nodes: [{ ref: 'x', goal: '' }] }), /goal/);

  // Schedules: stored in the daemon and attached to an owner-made automation rule.
  const sch = await h.call('schedule.set', { automation: { name: 'Morning digest', task: { kind: 'research', goal: 'summarize my morning' }, mode: 'suggest' }, schedule: { daily: '07:30' } });
  assert.deepEqual(sch.schedule, { daily: '07:30' });
  const autos = await h.call('core.call', { method: 'automation.list' });
  assert.ok(autos.some((a) => a.id === sch.automation.id && a.event_type === 'schedule.fired'));
  assert.ok((await h.call('schedule.list'))[sch.automation.id]);
  await h.call('schedule.remove', { id: sch.automation.id });
  assert.equal((await h.call('schedule.list'))[sch.automation.id], undefined);

  // The command center offers a schedule when a sentence says when, and creates it on request.
  const said = await h.call('command.classify', { text: 'every weekday at 9am summarize my unread email' });
  assert.deepEqual(said.schedule.schedule, { daily: '09:00', days: [1, 2, 3, 4, 5] });
  assert.equal(said.schedule.goal, 'Summarize my unread email');
  assert.equal((await h.call('command.classify', { text: 'summarize my unread email' })).schedule, null);
  const fromWords = await h.call('command.submit', { text: 'every weekday at 9am summarize my unread email', schedule: true });
  assert.equal(fromWords.route, 'schedule');
  assert.deepEqual((await h.call('schedule.list'))[fromWords.automation.id], { daily: '09:00', days: [1, 2, 3, 4, 5] });
  const rule = (await h.call('core.call', { method: 'automation.list' })).find((a) => a.id === fromWords.automation.id);
  assert.equal(rule.task.goal, 'Summarize my unread email');
  assert.equal(rule.task.kind, 'communication');
  await assert.rejects(h.call('command.submit', { text: 'summarize my unread email', schedule: true }), /when/i);
  await h.call('schedule.remove', { id: fromWords.automation.id });

  // Providers: which keys exist and where, never their values.
  const prov = await h.call('providers.list');
  assert.ok(prov.providers.some((p) => p.id === 'deepseek' && p.source === null));
  assert.ok(!JSON.stringify(prov).includes('sk-'));
  await assert.rejects(h.call('providers.setKey', { provider: 'anthropic', key: 'not a key' }), /API key|look like/);
  await assert.rejects(h.call('providers.setKey', { provider: 'evil', key: 'x'.repeat(30) }), /Unknown provider/);

  // Settings persist, and invalid values are refused.
  const s = await h.call('settings.set', { theme: 'light', shortcuts: { command: 'Alt+Shift+K', stop: 'rm -rf' } });
  assert.equal(s.theme, 'light');
  assert.equal(s.shortcuts.command, 'Alt+Shift+K');
  assert.equal(s.shortcuts.stop, 'Alt+Shift+Super+9');
  assert.equal(JSON.parse(readFileSync(join(home, '.operator', 'app.json'), 'utf8')).theme, 'light');

  // Resources are measured from ps for the host's own processes.
  await until(async () => (await h.call('resources.latest'))?.groups?.desktop, { timeoutMs: 15000, message: 'resource sample' });
  const r = await h.call('resources.latest');
  assert.ok(r.groups.desktop.rss_mb > 10);
  assert.ok(r.groups.daemon?.processes >= 1);

  if (process.env.SHELL_TEST_DEBUG) console.error("messages", h.messages().length, h.messages().map((m) => m.type + ":" + (m.action || m.channel || "")).slice(0, 12).join(" "));
  h.stdin.end(); // the app went away: the host exits, the core keeps running
  assert.equal(await h.done, 0);
});
