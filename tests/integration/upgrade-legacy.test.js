// Upgrading from the released versions, with their real cores: operatord 16.0.0, 17.0.0 and
// 17.1.0 built from the commits they were released from (tests/helpers/legacy-daemon.js). When
// v18 starts on a Mac where one of them is still running (the app was updated, or an old copy in
// Downloads started it), v18 replaces it and keeps its data; a hung old core (v17.1 then said
// "already running" and nothing could reach it) is taken over within a bounded time; and the
// socket file a crashed old core left behind does not block the start.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { startCore } from '../../apps/core/launch.js';
import { DaemonClient, daemonPaths, inspectDaemon, stopDaemon } from '../../packages/daemon-client/index.js';
import { until } from '../helpers/daemon.js';
import { RELEASED, legacyDaemon, legacyUnavailable } from '../helpers/legacy-daemon.js';
import { daemonVariant } from '../helpers/update-fixtures.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const unavailable = (process.platform === 'win32' ? 'POSIX only' : legacyUnavailable()) || false;
if (unavailable && process.env.OPERATOR_REQUIRE_LEGACY) throw Error(`upgrade-legacy: ${unavailable}`);
// A stand-in agent host: the test is about the core, not the agents.
const SPEC = { name: 'agent-host', command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], restart: 'always', max_restarts: 5, enabled: true, stop_timeout_ms: 3000 };

/** v18's operatord (this checkout's sources, stamped 18.0.0). */
const v18 = () => daemonVariant({ version: '18.0.0', build: 200 });

/** A home where an old Operator's core runs, as that version started it. */
async function machine(t, version) {
  const old = legacyDaemon(version);
  const next = v18();
  assert.ok(old && next, 'builds');
  const base = mkdtempSync('/tmp/op-legacy-');
  const home = join(base, 'home');
  mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home, OPERATOR_HOME: join(home, '.operator'), OPERATOR_DAEMON_DIR: join(home, 'daemon'), OPERATOR_BUNDLED_DAEMON: next, OPERATOR_DAEMON_SOCKET: '' };
  delete env.OPERATOR_DAEMON_BIN;
  const paths = daemonPaths(env);
  mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  const child = spawn(old, ['run', '--dir', paths.dir], { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, OPERATOR_DAEMON_SOCKET: paths.socket } });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const end = Date.now() + 30000;
  while (!/ ready /.test(out) && child.exitCode === null && Date.now() < end) await sleep(25);
  assert.match(out, new RegExp(`operatord ${version.replace(/\./g, '\\.')} ready`), out);
  const cores = [];
  t.after(async () => {
    for (const c of cores) c.close?.();
    try { process.kill(child.pid, 'SIGCONT'); } catch { /* gone */ }
    try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ }
    await stopDaemon({ env, paths, binary: next, timeoutMs: 20000 }).catch(() => {});
    rmSync(base, { recursive: true, force: true });
  });
  // The old app's data: a task it created.
  const c = new DaemonClient({ socket: paths.socket, tokenFile: paths.ownerToken, client: { name: `operator ${version}` }, reconnect: false });
  await c.open();
  const { id } = await c.call('task.create', { kind: 'note', goal: `made by ${version}` });
  // A memory and an objective the owner had, written by the old core itself.
  const memory = await c.call('memory.put', { type: 'preference', content: `mira prefers morning meetings (${version})` });
  const objective = await c.call('objective.upsert', { title: `Finish the thesis draft (${version})` });
  c.close();
  return { env, paths, child, task: id, memory, objective, next, start: async () => { const core = await startCore({ env, spec: SPEC }); cores.push(core); return core; } };
}

/** The old version's memory, objective and pending task, read through v18's core. */
async function keptData(core, m, version) {
  const task = await core.owner.call('task.get', { id: m.task });
  assert.equal(task.goal, `made by ${version}`);
  assert.equal(task.status, 'queued', 'still pending');
  const found = await core.owner.call('memory.search', { query: 'morning meetings' });
  const hits = Array.isArray(found) ? found : found.results || found.items || [];
  assert.ok(hits.some((h) => String(h.content || h.memory?.content || '').includes(`mira prefers morning meetings (${version})`)), JSON.stringify(found).slice(0, 400));
  const objectives = await core.owner.call('objective.list', {});
  const list = Array.isArray(objectives) ? objectives : objectives.objectives || [];
  assert.ok(list.some((o) => o.title === `Finish the thesis draft (${version})`), JSON.stringify(objectives).slice(0, 400));
}

for (const { version } of RELEASED) {
  test(`a running ${version} core is replaced when v18 starts, and its tasks, memories and objectives are kept`, { skip: unavailable, timeout: 600000 }, async (t) => {
    const m = await machine(t, version);
    const core = await m.start();
    assert.equal(core.available, true, core.reason);
    assert.equal(core.relation, 'replaced_older');
    await until(() => !alive(m.child.pid), { timeoutMs: 20000, message: `the ${version} core to exit` });
    const health = await core.owner.call('health');
    assert.equal(health.version, '18.0.0');
    await keptData(core, m, version);
    const i = await inspectDaemon({ env: m.env, binary: m.next });
    assert.equal(i.verdict, 'healthy', JSON.stringify(i));
    assert.equal(i.lock.record.pid, health.pid);
  });
}

test('a hung 17.1.0 core does not block v18: it is taken over within a bounded time', { skip: unavailable, timeout: 600000 }, async (t) => {
  const m = await machine(t, '17.1.0');
  process.kill(m.child.pid, 'SIGSTOP'); // holds the lock, answers nothing (v17.1 said "already running")
  const t0 = Date.now();
  const core = await m.start();
  assert.equal(core.available, true, `${core.reason} ${JSON.stringify(core.inspect || {})}`);
  assert.ok(Date.now() - t0 < 60000, `recovered in ${Date.now() - t0} ms`);
  await until(() => !alive(m.child.pid), { timeoutMs: 20000, message: 'the hung core to be stopped' });
  assert.equal((await core.owner.call('health')).version, '18.0.0');
  await keptData(core, m, '17.1.0');
});

test('the socket a crashed 17.1.0 core left behind does not block v18', { skip: unavailable, timeout: 600000 }, async (t) => {
  const m = await machine(t, '17.1.0');
  process.kill(m.child.pid, 'SIGKILL');
  await until(() => !alive(m.child.pid), { message: 'crashed' });
  const core = await m.start();
  assert.equal(core.available, true, core.reason);
  assert.equal(core.started, true);
  await keptData(core, m, '17.1.0');
});
