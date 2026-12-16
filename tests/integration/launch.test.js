// The launcher path: operatord started on demand, supervising the real agent host, picking up a
// changed host entry without a restart, and the side panel's owner bridge.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCore, coreBridge, hostSpec, HOST_NAME, ensureWorkersFile } from '../../apps/core/launch.js';
import { daemonPaths } from '../../packages/daemon-client/index.js';
import { skipWithoutDaemon, until } from '../helpers/daemon.js';

test('the launcher starts the daemon, which supervises the agent host and reloads its entry live', { timeout: 60000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const home = await mkdtemp(join(tmpdir(), 'op-launch-'));
  // No provider keys: the host starts with no agents and says why.
  const env = { PATH: process.env.PATH, HOME: home, OPERATOR_HOME: join(home, '.operator'), OPERATOR_DAEMON_BIN: process.env.OPERATOR_DAEMON_BIN || '' };
  if (!env.OPERATOR_DAEMON_BIN) delete env.OPERATOR_DAEMON_BIN;
  const core = await startCore({ env });
  t.after(async () => {
    await core.owner?.call('daemon.shutdown').catch(() => {});
    core.close?.();
    await new Promise((r) => setTimeout(r, 300));
    await rm(home, { recursive: true, force: true });
  });
  assert.equal(core.available, true, core.reason);
  assert.equal(core.started, true);

  const paths = daemonPaths(env);
  const workers = JSON.parse(await readFile(join(paths.dir, 'workers.json'), 'utf8'));
  assert.equal(workers[0].name, HOST_NAME);
  assert.ok(!JSON.stringify(workers).match(/API_KEY|TOKEN/), 'no credentials in workers.json');

  const running = await until(async () => (await core.owner.call('process.list')).find((p) => p.name === HOST_NAME && p.status === 'running'), { timeoutMs: 15000, message: 'host running' });
  const started = await until(async () => (await core.owner.call('event.list', { types: ['host.started'] })).at(-1), { timeoutMs: 15000, message: 'host.started' });
  // Without any model key only the browser worker runs: scripted browser tasks in Chrome need no model.
  assert.deepEqual(started.data.workers.map((w) => w.name), ['browser-agents']);
  assert.ok(started.data.notes.some((n) => /model provider key/.test(n)));

  // A second launch with a changed setting: the running daemon reloads, the host restarts.
  const again = await startCore({ env: { ...env, OPERATOR_TOOL_AGENTS: '2' } });
  t.after(() => again.close?.());
  assert.equal(again.started, false, 'connected to the running daemon');
  const restarted = await until(async () => (await core.owner.call('process.list')).find((p) => p.name === HOST_NAME && p.status === 'running' && p.pid !== running.pid), { timeoutMs: 15000, message: 'host restarted' });
  assert.ok(restarted.pid);
  assert.ok((await core.owner.call('event.list', { types: ['daemon.process.reloaded'] })).length >= 1);

  // The owner turning the host off is respected by later launches.
  const list = JSON.parse(await readFile(join(paths.dir, 'workers.json'), 'utf8'));
  list[0].enabled = false;
  await writeFile(join(paths.dir, 'workers.json'), JSON.stringify(list));
  assert.equal(await ensureWorkersFile(paths, hostSpec({ env })), false);
});

test('the panel bridge only serves the dedicated panel and allowlisted methods', async () => {
  const calls = [];
  const frame = { url: () => 'chrome-extension://x/sidepanel/sidepanel.html' };
  const panel = { mainFrame: () => frame };
  const core = { available: true, owner: { call: async (m, p) => { calls.push(m); return { m, p }; } } };
  const bridge = coreBridge(panel, frame.url(), core, { importMemory: async (_c, records) => ({ imported: records.length }) });
  assert.deepEqual(await bridge({ page: panel, frame }, 'task.create', { kind: 'research', goal: 'x' }), { m: 'task.create', p: { kind: 'research', goal: 'x' } });
  await assert.rejects(bridge({ page: panel, frame }, 'daemon.shutdown'), /not available/);
  await assert.rejects(bridge({ page: panel, frame }, 'memory.merge', { records: [] }), /not available/);
  await assert.rejects(bridge({ page: {}, frame }, 'task.list'), /Dedicated Operator panel only/);
  await assert.rejects(bridge({ page: panel, frame: { url: () => 'https://evil.example' } }, 'task.list'), /Dedicated Operator panel only/);
  assert.deepEqual(await bridge({ page: panel, frame }, 'memory.import', { records: [{ id: 1 }, { id: 2 }] }), { imported: 2 });
  assert.deepEqual(calls, ['task.create']);
  await assert.rejects(coreBridge(panel, frame.url(), { available: false, reason: 'not built' })({ page: panel, frame }, 'task.list'), /not built/);
});
