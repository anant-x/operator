// v18 daemon lifecycle, against the real operatord binary: the instance lock records who holds
// it, `inspect` tells a healthy daemon from a hung, stale or foreign one, `run --takeover`
// recovers only a verified operatord, older copies of Operator cannot stop a daemon a newer app
// manages, and repeated crashes start the daemon in safe mode. Each test checks the resulting
// state (processes, lock, socket, answers), not just that an error was reported.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { DaemonClient, describeBinary, stopDaemon } from '../../packages/daemon-client/index.js';
import { daemonBinary, skipWithoutDaemon, startDaemon, until } from '../helpers/daemon.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

function run(bin, args, env = {}, timeoutMs = 30000) {
  return new Promise((resolve) => {
    execFile(bin, args, { env: { ...process.env, OPERATOR_DAEMON_SOCKET: '', ...env }, timeout: timeoutMs }, (e, stdout, stderr) => {
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : -1) : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}
const inspect = async (bin, dir, env) => {
  const r = await run(bin, ['inspect', '--dir', dir], { OPERATOR_INSPECT_TIMEOUT_MS: '1500', ...env });
  return { code: r.code, ...JSON.parse(r.stdout) };
};

/** Starts `operatord run` detached and waits for "ready" (or exit). */
async function launch(bin, dir, args = [], env = {}) {
  const child = spawn(bin, ['run', '--dir', dir, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, OPERATOR_DAEMON_SOCKET: '', ...env } });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const end = Date.now() + 30000;
  while (!out.includes(' ready ') && child.exitCode === null && Date.now() < end) await sleep(25);
  return { child, get out() { return out; } };
}

/** A process that holds the lock without being operatord (python's flock), optionally under a decoy name. */
function holdLock(lockPath, recordPid) {
  const script = `import fcntl,sys,time,os\nf=open(sys.argv[1],'a+')\nfcntl.flock(f,fcntl.LOCK_EX)\nprint('held',flush=True)\ntime.sleep(120)\n`;
  const p = spawn('python3', ['-c', script, lockPath], { stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((resolve) => p.stdout.once('data', () => {
    writeFileSync(lockPath, JSON.stringify({ pid: recordPid ?? p.pid, start_ms: Date.now() - 50 }) + '\n');
    resolve(p);
  }));
}

test('inspect reports a healthy daemon and the identity it recorded in the lock', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(() => d.stop());
  const i = await inspect(d.bin, d.dir);
  assert.equal(i.verdict, 'healthy', JSON.stringify(i));
  assert.equal(i.code, 0);
  assert.equal(i.lock.held, true);
  assert.equal(i.lock.record.pid, d.pid);
  assert.ok(i.lock.record.start_ms > 0, 'process start time recorded');
  assert.match(i.lock.record.exe, /operatord$/);
  assert.equal(i.holder.verified, true);
  assert.equal(i.socket.probe.state, 'ok');
  // A second plain start leaves the healthy daemon alone and says so (exit 0).
  const again = await run(d.bin, ['run', '--dir', d.dir]);
  assert.equal(again.code, 0);
  assert.match(again.stderr, /already running/);
  assert.ok(alive(d.pid));
});

test('a hung daemon is detected, refused without --takeover, and replaced with it', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(async () => { try { process.kill(d.pid, 'SIGCONT'); } catch { /* gone */ } await d.stop(); });
  process.kill(d.pid, 'SIGSTOP'); // alive, holds the lock, accepts nothing
  const i = await inspect(d.bin, d.dir);
  assert.equal(i.verdict, 'hung', JSON.stringify(i));
  assert.equal(i.code, 4);
  assert.equal(i.holder.verified, true);

  // v17.1 exited 0 with "already running" here; v18 refuses with the reason (exit 4).
  const plain = await run(d.bin, ['run', '--dir', d.dir], { OPERATOR_INSPECT_TIMEOUT_MS: '1500' });
  assert.equal(plain.code, 4, plain.stderr);
  assert.match(plain.stderr, /did not answer/);
  assert.ok(alive(d.pid), 'not touched without --takeover');

  const started = Date.now();
  const n = await launch(d.bin, d.dir, ['--takeover'], { OPERATOR_INSPECT_TIMEOUT_MS: '1500', OPERATOR_TAKEOVER_GRACE_MS: '800' });
  t.after(() => n.child.kill('SIGKILL'));
  assert.match(n.out, / ready /, n.out);
  await until(() => !alive(d.pid), { message: 'old daemon gone', timeoutMs: 15000 });
  const after = await inspect(d.bin, d.dir);
  assert.equal(after.verdict, 'healthy');
  assert.equal(after.lock.record.pid, n.child.pid);
  assert.ok(Date.now() - started < 20000, 'recovered within a bounded time');
  // The recovery is on record for the Health Center.
  const owner = new DaemonClient({ socket: join(d.dir, 'operatord.sock'), tokenFile: join(d.dir, 'owner-token'), client: { name: 't' }, reconnect: false });
  await owner.open();
  const events = await owner.call('event.list', { types: ['daemon.recovered'], limit: 5 });
  owner.close();
  const ev = (events.events || events).find((e) => e.type === 'daemon.recovered');
  assert.ok(ev, 'daemon.recovered event');
  assert.equal(ev.data.detail.previous.pid, d.pid);
  assert.ok(['SIGTERM', 'SIGKILL'].includes(ev.data.detail.stopped.signal));
});

test('a stale socket and a stale lock from a crashed daemon do not block a new start', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(() => d.stop());
  await d.kill(); // SIGKILL: socket file and lock record stay behind
  assert.ok(existsSync(d.paths.socket), 'socket file left behind');
  const i = await inspect(d.bin, d.dir);
  assert.equal(i.verdict, 'stale_socket', JSON.stringify(i));
  assert.equal(i.code, 1);
  assert.equal(i.lock.held, false);
  await d.restart();
  assert.equal((await inspect(d.bin, d.dir)).verdict, 'healthy');
});

test('a lock held by something that is not operatord is never signalled, even under a decoy name', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const bin = daemonBinary();
  const dir = mkdtempSync('/tmp/opd-');
  const bindir = mkdtempSync('/tmp/opd-bin-');
  t.after(() => { rmSync(dir, { recursive: true, force: true }); rmSync(bindir, { recursive: true, force: true }); });
  // An unrelated long-running process whose executable is called "operatord".
  const decoyExe = join(bindir, 'operatord');
  copyFileSync('/bin/sleep', decoyExe);
  chmodSync(decoyExe, 0o755);
  const decoy = spawn(decoyExe, ['120'], { stdio: 'ignore' });
  t.after(() => decoy.kill('SIGKILL'));
  await sleep(200);
  // The lock is held by python, and its record points at the decoy with a start time that is not the decoy's.
  const holder = await holdLock(join(dir, 'operatord.lock'), decoy.pid);
  t.after(() => holder.kill('SIGKILL'));
  writeFileSync(join(dir, 'operatord.lock'), JSON.stringify({ pid: decoy.pid, start_ms: Date.now() - 3600000 }) + '\n');
  const i = await inspect(bin, dir);
  assert.equal(i.holder.verified, false, JSON.stringify(i));
  assert.match(i.holder.detail, /reused/);
  assert.equal(i.verdict, 'foreign_holder');
  const r = await run(bin, ['run', '--dir', dir, '--takeover'], { OPERATOR_INSPECT_TIMEOUT_MS: '1000', OPERATOR_TAKEOVER_GRACE_MS: '300' });
  assert.equal(r.code, 5, r.stderr);
  await sleep(300);
  assert.ok(alive(decoy.pid), 'the decoy named operatord was not signalled');
  assert.ok(alive(holder.pid), 'the real lock holder was not signalled');
});

test('an older copy of Operator cannot stop or reload a daemon that a newer app manages', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(() => d.stop());
  const app = await d.client('owner', 'app', { client: { name: 'launcher', version: '18.0.0', build: '200' } });
  const reg = await app.call('app.register', { version: '18.0.0', build: '200', path: '/Applications/Operator.app' });
  assert.equal(reg.app.version, '18.0.0');
  // Operator 16 to 17.1 say only their name and pid.
  const legacy = await d.client('owner', 'launcher');
  await assert.rejects(legacy.call('daemon.shutdown'), (e) => e.code === 'conflict' && /older copy of Operator/.test(e.message));
  await assert.rejects(legacy.call('process.reload'), (e) => e.code === 'conflict');
  const older = await d.client('owner', 'launcher', { client: { name: 'launcher', version: '17.1.0', build: '95' } });
  await assert.rejects(older.call('daemon.shutdown'), (e) => e.code === 'conflict');
  assert.ok(alive(d.pid));
  assert.equal((await app.call('health')).owner_app.path, '/Applications/Operator.app');
  const conflicts = await app.call('event.list', { types: ['install.conflict'], limit: 10 });
  assert.equal((conflicts.events || conflicts).filter((e) => e.type === 'install.conflict').length, 3);
  // The same version, or a newer one, may still stop it (the updater, the CLI of this build).
  const same = await d.client('owner', 'cli', { client: { name: 'cli', version: '18.0.0', build: '200' } });
  assert.deepEqual(await same.call('process.reload'), { ok: true });
  // Once the app is gone, nothing is protected any more (a rollback must be able to stop it).
  app.close();
  await until(async () => !(await legacy.call('health')).owner_app, { message: 'app unregistered' });
  assert.deepEqual(await legacy.call('daemon.shutdown'), { ok: true });
  await until(() => !alive(d.pid), { message: 'daemon stopped', timeoutMs: 15000 });
});

test('stopDaemon says which version asks, so this build can stop a daemon its own app manages', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(() => d.stop());
  const bin = daemonBinary();
  const own = await describeBinary(bin);
  const app = await d.client('owner', 'app', { client: { name: 'launcher', version: own.version, build: own.build } });
  await app.call('app.register', { version: own.version, build: own.build, path: '/Applications/Operator.app' });
  // Before v18.0 shipped, this anonymous stop was refused as "an older copy" and left the daemon running.
  const r = await stopDaemon({ env: d.env, paths: d.paths, binary: bin, timeoutMs: 15000 });
  assert.equal(r.stopped, true);
  await until(() => !alive(d.pid), { message: 'daemon stopped', timeoutMs: 15000 });
});

test('repeated crashes start the daemon in safe mode without its workers, until the owner leaves it', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const worker = { name: 'w', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], restart: 'always' };
  const d = await startDaemon({ workers: [worker] });
  t.after(() => d.stop());
  for (let i = 0; i < 3; i++) { await d.kill(); await d.restart(); }
  const owner = await d.client('owner', 'app');
  const h = await owner.call('health');
  assert.equal(h.safe_mode.on, true, JSON.stringify(h.safe_mode));
  assert.match(h.safe_mode.reason, /3 times in ten minutes/);
  await sleep(500);
  assert.equal((await owner.call('process.list')).length, 0, 'no workers in safe mode');
  assert.equal((await inspect(d.bin, d.dir)).lock.record.safe_mode, true);
  assert.deepEqual(await owner.call('daemon.safe_mode', { on: false }), { ok: true, was_on: true });
  await until(async () => (await owner.call('process.list')).some((p) => p.name === 'w' && p.status === 'running'), { message: 'worker started after safe mode' });
  assert.equal((await owner.call('health')).safe_mode, null);
});
