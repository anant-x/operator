// v18 launcher and daemon client against the real operatord: the launcher recovers a hung core
// by verified takeover, never downgrades a newer core (or rewrites its workers), replaces an
// older one gracefully, keeps workers.json intact, and stopDaemon escalates only to a verified
// operatord. Different app versions are simulated with a wrapper that answers `build` with
// another version and runs the real binary for everything else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { startCore, checkWorkersFile, ensureWorkersFile, HOST_NAME } from '../../apps/core/launch.js';
import { daemonPaths, ensureDaemon, inspectDaemon, isNewer, isRunning, stopDaemon, connect } from '../../packages/daemon-client/index.js';
import { daemonBinary, skipWithoutDaemon, startDaemon, until } from '../helpers/daemon.js';

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

function setup(t) {
  const home = mkdtempSync('/tmp/opl-');
  const dir = join(home, 'daemon');
  const env = { ...process.env, OPERATOR_HOME: home, OPERATOR_DAEMON_DIR: dir, OPERATOR_DAEMON_SOCKET: '', OPERATOR_DAEMON_BIN: daemonBinary(), OPERATOR_TAKEOVER_GRACE_MS: '800' };
  const paths = daemonPaths(env);
  t.after(async () => {
    const i = await inspectDaemon({ env, paths, binary: daemonBinary(), timeoutMs: 800 }).catch(() => null);
    const pid = i?.lock?.record?.pid;
    if (pid && alive(pid)) { try { process.kill(pid, 'SIGCONT'); process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    rmSync(home, { recursive: true, force: true });
  });
  return { home, dir, env, paths };
}

/** A copy of operatord that says it is another version (the real binary does the work). */
function versioned(home, version, build) {
  const real = daemonBinary();
  const file = join(home, `operatord-${version}`);
  writeFileSync(file, `#!/bin/sh\nif [ "$1" = build ]; then echo '{"version":"${version}","build":"${build}","schema":7,"protocol":1}'; exit 0; fi\nif [ "$1" = version ]; then echo ${version}; exit 0; fi\nexec "${real}" "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

const worker = (tag) => ({ name: HOST_NAME, command: process.execPath, args: ['-e', `setInterval(()=>{}, 1e9) // ${tag}`], env: {}, restart: 'always', max_restarts: 3, enabled: true, stop_timeout_ms: 2000 });
const workersOf = (paths) => JSON.parse(readFileSync(join(paths.dir, 'workers.json'), 'utf8'));

test('isNewer orders versions and builds', () => {
  assert.equal(isNewer('18.0.0', '1', '17.1.0', '95'), true);
  assert.equal(isNewer('17.1.0', '95', '18.0.0', '1'), false);
  assert.equal(isNewer('18.0.0', '7', '18.0.0', '6'), true);
  assert.equal(isNewer('18.0.0', '6', '18.0.0', '6'), false);
  assert.equal(isNewer('18.0.10', '0', '18.0.9', '0'), true);
  assert.equal(isNewer('18.0.0', null, '18.0.0', '0'), false);
});

test('the launcher recovers a hung core by verified takeover and journals the recovery', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const s = setup(t);
  const first = await startCore({ env: s.env, spec: worker('a') });
  assert.equal(first.available, true, first.reason);
  assert.equal(first.started, true);
  const oldPid = first.daemon.pid;
  first.close();
  process.kill(oldPid, 'SIGSTOP'); // holds the lock, answers nothing: what made v17.1 loop on "already running"

  const t0 = Date.now();
  const core = await startCore({ env: s.env, spec: worker('a') });
  t.after(() => core.close?.());
  assert.equal(core.available, true, core.reason);
  assert.equal(core.recovered?.action, 'takeover');
  assert.equal(core.recovered?.from, 'hung');
  assert.notEqual(core.daemon.pid, oldPid);
  await until(() => !alive(oldPid), { message: 'the hung daemon to be gone' });
  assert.ok(Date.now() - t0 < 30000, 'bounded recovery');
  const journal = readFileSync(join(s.home, 'health', 'recoveries.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const rec = journal.find((r) => r.action === 'takeover');
  assert.ok(rec && rec.ok === true && rec.component === 'daemon' && rec.failure.kind === 'hung', JSON.stringify(journal));
  const events = await core.owner.call('event.list', { types: ['daemon.recovered'] });
  assert.ok((events.events || events).some((e) => e.type === 'daemon.recovered'), 'the daemon recorded the takeover');
  await until(async () => (await core.owner.call('process.list')).find((p) => p.name === HOST_NAME)?.status === 'running', { message: 'the worker to run under the new core' });
  await stopDaemon({ env: s.env, paths: s.paths, client: core.owner });
});

test('an outdated copy never downgrades a newer core and leaves its workers alone', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const s = setup(t);
  const current = await startCore({ env: { ...s.env, OPERATOR_APP_BUNDLE: '/Applications/Operator.app' }, spec: worker('current') });
  t.after(() => current.close?.());
  assert.equal(current.started, true);
  const pid = current.daemon.pid;
  const before = workersOf(s.paths);

  const old = versioned(s.home, '16.0.0', '40');
  const outdated = await startCore({ env: { ...s.env, OPERATOR_DAEMON_BIN: old, OPERATOR_APP_BUNDLE: '/Users/x/Downloads/Operator.app' }, spec: worker('outdated') });
  t.after(() => outdated.close?.());
  assert.equal(outdated.available, true);
  assert.equal(outdated.relation, 'newer_running');
  assert.equal(outdated.started, false);
  assert.equal(outdated.daemon.pid, pid, 'the newer core kept running');
  assert.deepEqual(workersOf(s.paths), before, 'workers.json untouched by the outdated copy');
  const app = (await current.owner.call('app.get')).app;
  assert.equal(app.path, '/Applications/Operator.app', 'the current app stays registered');
  // And the outdated copy may not stop or reconfigure the core while the current app is connected.
  await assert.rejects(outdated.owner.call('daemon.shutdown'), (e) => e.code === 'conflict');
  await assert.rejects(outdated.owner.call('process.reload'), (e) => e.code === 'conflict');
  await assert.rejects(outdated.owner.call('app.register', { version: '16.0.0', build: '40', path: '/Users/x/Downloads/Operator.app' }), (e) => e.code === 'conflict');
  assert.equal((await current.owner.call('app.get')).app.path, '/Applications/Operator.app');
  assert.ok(alive(pid));
  await stopDaemon({ env: s.env, paths: s.paths, client: current.owner });
});

test('a newer copy replaces an older core gracefully and takes over its workers', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const s = setup(t);
  const older = await startCore({ env: s.env, spec: worker('older') });
  t.after(() => older.close?.());
  const oldPid = older.daemon.pid;
  const newer = await startCore({ env: { ...s.env, OPERATOR_DAEMON_BIN: versioned(s.home, '99.0.0', '1'), OPERATOR_APP_BUNDLE: '/Applications/Operator.app' }, spec: worker('newer') });
  t.after(() => newer.close?.());
  assert.equal(newer.available, true, newer.reason);
  assert.equal(newer.relation, 'replaced_older');
  assert.notEqual(newer.daemon.pid, oldPid);
  await until(() => !alive(oldPid), { message: 'the older core to exit' });
  assert.match(workersOf(s.paths).find((w) => w.name === HOST_NAME).args[1], /newer/);
  // The older app's connection comes back to the new core but cannot take the registration.
  await until(() => older.owner.connected, { message: 'the older client to reconnect' });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await newer.owner.call('app.get')).app.version, '99.0.0');
  await stopDaemon({ env: s.env, paths: s.paths, client: newer.owner });
});

test('workers.json: a corrupt file is preserved, missing programs are reported and replaced', async (t) => {
  const home = mkdtempSync('/tmp/opw-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = { dir: join(home, 'daemon') };
  mkdirSync(paths.dir);
  writeFileSync(join(paths.dir, 'workers.json'), '[{"name": "agent-host", "command": ');
  const c = await checkWorkersFile(paths);
  assert.equal(c.corrupt, true);
  assert.ok(existsSync(c.preserved), 'the unreadable file is kept');
  assert.equal(await ensureWorkersFile(paths, worker('fresh')), true);
  assert.equal(workersOf(paths)[0].args[1].includes('fresh'), true);
  assert.ok(readdirSync(paths.dir).some((f) => f.startsWith('workers.json.corrupt-')));

  const gone = { name: HOST_NAME, command: '/private/var/folders/xy/T/AppTranslocation/ABC/d/Operator.app/Contents/Helpers/node', args: ['/nonexistent/Operator.app/Contents/Resources/apps/core/host.js'], enabled: true };
  const other = { name: 'mine', command: '/bin/sh', args: ['-c', 'sleep 1'], enabled: true };
  writeFileSync(join(paths.dir, 'workers.json'), JSON.stringify([gone, other]));
  const c2 = await checkWorkersFile(paths);
  assert.deepEqual(c2.problems.map((p) => p.problem).sort(), ['points into a temporary copy of the app', 'program missing', 'script missing']);
  assert.equal(await ensureWorkersFile(paths, worker('fixed')), true);
  const after = workersOf(paths);
  assert.equal(after.length, 2, 'other workers are kept');
  assert.deepEqual(after[1], other);
  assert.deepEqual((await checkWorkersFile(paths)).problems, []);
});

test('stopDaemon escalates to a verified terminate, and never signals an unverified holder', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(async () => { try { process.kill(d.pid, 'SIGCONT'); } catch { /* gone */ } await d.stop(); });
  process.kill(d.pid, 'SIGSTOP');
  const r = await stopDaemon({ env: d.env, paths: d.paths, binary: d.bin, timeoutMs: 400, graceMs: 300 });
  assert.equal(r.stopped, true);
  assert.equal(r.how, 'terminated');
  assert.equal(r.detail.how.signal, 'SIGKILL', 'a stopped process only yields to SIGKILL');
  await until(() => !alive(d.pid), { message: 'the stopped daemon to be gone' });

  // A process that is not operatord holds the lock: refused, and it keeps running.
  const home = mkdtempSync('/tmp/opf-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, OPERATOR_HOME: home, OPERATOR_DAEMON_DIR: join(home, 'daemon'), OPERATOR_DAEMON_SOCKET: '' };
  const paths = daemonPaths(env);
  mkdirSync(paths.dir, { recursive: true });
  const lock = join(paths.dir, 'operatord.lock');
  const holder = spawn('python3', ['-c', 'import fcntl,sys,time\nf=open(sys.argv[1],"a+")\nfcntl.flock(f,fcntl.LOCK_EX)\nprint("held",flush=True)\ntime.sleep(60)\n', lock], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => holder.kill('SIGKILL'));
  await new Promise((res) => holder.stdout.once('data', res));
  writeFileSync(lock, JSON.stringify({ pid: holder.pid, start_ms: Date.now() }) + '\n');
  await assert.rejects(stopDaemon({ env, paths, binary: d.bin, timeoutMs: 300, graceMs: 200 }), (e) => e.code === 'foreign_holder');
  await assert.rejects(ensureDaemon({ env, paths, binary: d.bin, timeoutMs: 3000, journal: false }), (e) => e.code === 'foreign_holder' && e.inspect?.verdict === 'foreign_holder');
  assert.ok(alive(holder.pid), 'the unrelated process was not signalled');
  assert.equal(await isRunning({ paths }), false);
});

test('ensureDaemon starts after a crash (stale socket) and says what it found', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(() => d.stop());
  await d.kill();
  const before = await inspectDaemon({ env: d.env, paths: d.paths, binary: d.bin });
  assert.equal(before.verdict, 'stale_socket');
  const r = await ensureDaemon({ env: d.env, paths: d.paths, binary: d.bin, journal: false });
  assert.equal(r.started, true);
  assert.equal(r.inspect.verdict, 'stale_socket');
  const owner = await connect({ role: 'owner', env: d.env, paths: d.paths, reconnect: false });
  const pid = (await owner.call('health')).pid;
  owner.close();
  await stopDaemon({ env: d.env, paths: d.paths, binary: d.bin });
  assert.ok(!alive(pid) || await until(() => !alive(pid)));
});
