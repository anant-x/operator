// v16 → v17 with the real parts: the updater an installed v16 runs downloads a v17 bundle from a
// signed feed, the installer swaps it in and starts its executable (the native app, a build of
// native/app), the app finds its bundled Node and staged host, and v17's host settles the update:
// its health checks pass and it commits, keeping the data, settings, browser profile and pending
// tasks. Then the owner goes back to v16, which the installer restores from the copy it kept.
//
// Needs a build of the native app (cargo build --manifest-path native/app/Cargo.toml) and a display
// (macOS, or xvfb-run on Linux). CI runs it in both; set OPERATOR_REQUIRE_APP=1 to fail, not skip.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startCore } from '../../apps/core/launch.js';
import { readBundle } from '../../apps/desktop/update/bundle.js';
import { updatePaths } from '../../apps/desktop/update/store.js';
import { Updater } from '../../apps/desktop/update/updater.js';
import { connect, daemonPaths, isRunning, stopDaemon } from '../../packages/daemon-client/index.js';
import { until } from '../helpers/daemon.js';
import { daemonVariant, makeBundle, makeSigningIdentity, makeV17Bundle, signBundle, startFeed, zipBundle } from '../helpers/update-fixtures.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const FAKE_V16 = join(ROOT, 'tests/helpers/update-fake-app.js');
const PROBE = join(ROOT, 'tests/helpers/update-probe-worker.js');
const MAC = process.platform === 'darwin';
const APP_BIN = ['release', 'debug'].map((p) => join(ROOT, 'native/app/target', p, 'operator-app')).find((f) => existsSync(f));
const reason = process.platform === 'win32' ? 'POSIX only'
  : !APP_BIN ? 'needs a build of the native app (cargo build --manifest-path native/app/Cargo.toml)'
  : !MAC && !process.env.DISPLAY ? 'needs a display (run under xvfb-run on Linux)' : false;
if (reason && process.env.OPERATOR_REQUIRE_APP) throw Error(`update-v17: ${reason}`);
const V16 = '16.0.0', V17 = '17.0.0';
const EXT = 'abcdefghijklmnopabcdefghijklmnop';

test('an installed v16 updates itself to v17, v17\'s own host commits it, and the owner can go back to v16', { skip: reason, timeout: 420000 }, async (t) => {
  const bins = { 100: daemonVariant({ version: V16, build: 100 }), 101: daemonVariant({ version: V17, build: 101 }) };
  if (!bins[100] || !bins[101]) {
    if (process.env.CI) throw Error('could not build operatord variants in CI');
    t.skip('needs a Rust toolchain to build operatord');
    return;
  }
  // On macOS /tmp is a symlink, so the installed app is started by a path that is not its real
  // path (the host must still know it is the program being run; tests/unit/entry.test.js).
  const root = mkdtempSync('/tmp/opu17-');
  const home = join(root, 'h');
  const out = join(root, 'out');
  mkdirSync(out, { recursive: true });
  const feed = await startFeed();
  t.after(() => feed.close());
  const identity = MAC ? makeSigningIdentity(mkdtempSync('/tmp/opu17-id-')) : null;

  // The Mac as v16 left it: the app at build 100, signed by the release identity.
  const app = join(root, 'Applications/Operator.app');
  makeBundle(app, { version: V16, build: 100, daemon: bins[100], publicKey: feed.keys.public, feed: feed.feed });
  if (MAC) signBundle(app, identity);
  // v17 on the feed: the native app, a bundled Node and the staged host, signed by the same identity.
  const next = join(root, 'build-101/Operator.app');
  await makeV17Bundle(next, { version: V17, build: 101, daemon: bins[101], appBinary: APP_BIN, publicKey: feed.keys.public, feed: feed.feed });
  if (MAC) signBundle(next, identity);
  const archive = zipBundle(next, join(root, 'Operator-101.zip'));
  feed.publish({ archive, version: V17, build: 101 });

  const env = { PATH: process.env.PATH, HOME: home, OPERATOR_HOME: join(home, '.operator') };
  const profile = join(home, '.operator/browser');
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(home, '.operator/settings.json'), JSON.stringify({ model: 'kept' }));
  writeFileSync(join(profile, 'Cookies'), 'session=kept');
  // v17's background browser stays off here: the extension check then runs as "headless" (the real
  // extension keeps its id because both versions load it from the same path inside the app).
  writeFileSync(join(home, '.operator/app.json'), JSON.stringify({ browserBackground: false }));
  const spec = { name: 'agent-host', command: process.execPath, args: [PROBE], env: { PATH: process.env.PATH, HOME: home, PROBE_LOG: join(out, 'probe.log') }, restart: 'always', max_restarts: 10, enabled: true, stop_timeout_ms: 8000 };
  const cfgFile = join(root, 'app.json');
  // What starting "Operator.app" does: v17 bundles run their native app; the v16 bundle here has a
  // stub executable, so its stand-in (the same updater steps as v16's start.js) runs instead.
  // The installer starts it with a minimal environment; under xvfb-run the display needs both.
  const display = MAC ? '' : `DISPLAY="${process.env.DISPLAY}" ${process.env.XAUTHORITY ? `XAUTHORITY="${process.env.XAUTHORITY}" ` : ''}`;
  const launch = `if [ -e "${app}/Contents/Helpers/node" ]; then ${display}exec "${app}/Contents/MacOS/Operator"; else exec "${process.execPath}" "${FAKE_V16}" "${cfgFile}"; fi`;
  writeFileSync(cfgFile, JSON.stringify({ app, out, env, spec, modes: {}, launch, healthTimeoutS: 120, profile }));

  const appEnv = { ...env, OPERATOR_BUNDLED_DAEMON: join(app, 'Contents/Helpers/operatord') };
  let core = await startCore({ env: appEnv, spec });
  const v16Process = spawn('sleep', ['600'], { stdio: 'ignore' });
  const updater = new Updater({ app, env: appEnv, core: () => core, waitPids: [v16Process.pid], launchCommand: launch, healthTimeoutS: 120, profile, idleMs: async () => null, minUserIdleMs: 0 });
  updater.extensionId = EXT;
  updater.on('restart', () => { core?.close(); core = null; v16Process.kill('SIGTERM'); });
  let v17Pids = [];
  t.after(async () => {
    v16Process.kill('SIGKILL');
    for (const pid of v17Pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    for (const n of readdirSync(out).filter((n) => n.startsWith('pid-'))) { try { process.kill(Number(n.slice(4)), 'SIGKILL'); } catch { /* gone */ } }
    core?.close();
    const paths = daemonPaths(env);
    if (await isRunning({ paths })) await stopDaemon({ env, paths }).catch(() => {});
    if (process.env.OPU_KEEP) console.log(`kept ${root}`); else rmSync(root, { recursive: true, force: true });
  });
  const paths = updatePaths(env);
  const txnStatus = () => { try { return readFileSync(join(paths.txn, 'status'), 'utf8').trim(); } catch { return null; } };
  // A settled transaction is archived by the version that settles it; read it there too.
  const lastArchived = () => existsSync(paths.archive) ? readdirSync(paths.archive).sort().at(-1) : null;
  const settled = () => {
    const live = txnStatus();
    if (['committed', 'rolled_back', 'rollback_failed'].includes(live)) return { status: live, dir: paths.txn };
    const a = lastArchived();
    if (!a) return null;
    try { return { status: readFileSync(join(paths.archive, a, 'status'), 'utf8').trim(), dir: join(paths.archive, a) }; } catch { return null; }
  };
  const launchLog = (dir) => { try { return readFileSync(join(dir, 'app.log'), 'utf8').slice(-3000); } catch { return '(no launch log)'; } };
  const tail = (f, n = 3000) => { try { const t = readFileSync(f, 'utf8'); return `${f} (${t.length} bytes)\n${t.slice(-n)}`; } catch { return `${f}: none`; } };
  const hostLog = () => [join(home, '.operator/logs/app.log'), join(home, 'Library/Logs/Operator/host.log')].map((f) => tail(f, 4000)).join('\n');
  // What a failed launch looked like while it was still running (the installer stops it on rollback).
  const run = (cmd, args, timeout = 20000) => {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout, env: { ...env, PATH: process.env.PATH } });
    return `$ ${cmd} ${args.join(' ')}  [exit ${r.status}${r.signal ? ` signal ${r.signal}` : ''}${r.error ? ` ${r.error.message}` : ''}]\n${(r.stdout || '').slice(-2500)}${(r.stderr || '').slice(-1500)}`;
  };
  const snapshot = () => {
    const parts = [];
    const dirs = [paths.txn, ...(existsSync(paths.archive) ? readdirSync(paths.archive).sort().slice(-2).map((a) => join(paths.archive, a)) : [])];
    for (const d of dirs) {
      if (!existsSync(d)) continue;
      parts.push(`${d}: ${readdirSync(d).map((n) => { try { return `${n}(${statSync(join(d, n)).size})`; } catch { return n; } }).join(' ')}`);
      for (const n of ['status', 'app.log', 'app.pids']) if (existsSync(join(d, n))) parts.push(tail(join(d, n)));
    }
    parts.push(hostLog(), tail(join(home, '.operator/daemon/operatord.log')));
    // Every process under the installed app, and where its host is waiting.
    const rows = spawnSync('ps', ['-axo', 'pid=,ppid=,stat=,etime=,command='], { encoding: 'utf8' }).stdout.split('\n')
      .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/)).filter(Boolean).map((m) => ({ pid: +m[1], ppid: +m[2], line: m[0], cmd: m[5] }));
    const mine = new Set(rows.filter((r) => r.cmd.includes(app) || r.cmd.includes(root)).map((r) => r.pid));
    for (let grew = true; grew;) { grew = false; for (const r of rows) if (!mine.has(r.pid) && mine.has(r.ppid)) { mine.add(r.pid); grew = true; } }
    parts.push('processes:\n' + (rows.filter((r) => mine.has(r.pid)).map((r) => r.line).join('\n') || '(none)'));
    for (const r of rows.filter((x) => mine.has(x.pid) && /Helpers\/node|shell\.js/.test(x.cmd))) {
      if (MAC) parts.push(run('sample', [String(r.pid), '2', '-mayDie'], 30000).replace(/^[\s\S]*?Call graph:/, 'Call graph:').slice(0, 5000));
      else { try { parts.push(`${r.pid} wchan=${readFileSync(`/proc/${r.pid}/wchan`, 'utf8')} ${readFileSync(`/proc/${r.pid}/status`, 'utf8').split('\n').find((l) => l.startsWith('State'))}`); } catch { /* gone */ } }
    }
    parts.push(run(join(app, 'Contents/Helpers/node'), ['-e', 'console.log("bundled node runs", process.version)']));
    if (MAC) {
      parts.push(run('codesign', ['-dvv', join(app, 'Contents/Helpers/node')]), run('codesign', ['--verify', '--deep', '--strict', '-v', app]));
      const reports = join(homedir(), 'Library/Logs/DiagnosticReports');
      if (existsSync(reports)) for (const n of readdirSync(reports).filter((n) => /Operator|operator|node/.test(n)).slice(-3)) parts.push(tail(join(reports, n), 2500));
      parts.push(run('log', ['show', '--last', '4m', '--style', 'compact', '--predicate', 'eventMessage CONTAINS[c] "opu17" OR eventMessage CONTAINS "Code Signature" OR eventMessage CONTAINS "CODE SIGNING"'], 60000).slice(-4000));
    }
    return parts.join('\n\n');
  };
  const history = () => JSON.parse(readFileSync(paths.history, 'utf8'));

  // Work in flight on v16: a pending task that must still be there on v17.
  await updater.init();
  assert.equal(updater.enabled, true, updater.disabled);
  const { id } = await core.owner.call('task.create', { kind: 'note', goal: 'carried from v16 to v17' });

  // v16 finds v17, downloads and verifies it, and installs it (nothing is running).
  const restarted = new Promise((r) => updater.once('restart', r));
  const st = await updater.check({ manual: true });
  assert.ok(['installing', 'ready'].includes(st.state), `${st.state} ${st.error || ''}`);
  await restarted;

  // v17's native app starts, runs its host from the bundle, and the host commits the update.
  let early = null;
  const waitStart = Date.now();
  const first = await until(() => {
    const s = settled();
    if (!s && !early && Date.now() - waitStart > 60000) early = snapshot();
    return s;
  }, { timeoutMs: 240000, everyMs: 500, message: 'v17 to settle the update' });
  assert.equal(first.status, 'committed', `launch log:\n${launchLog(first.dir)}\nhost log:\n${hostLog()}\n\n--- 60 s after the install, still unsettled ---\n${early || '(settled sooner)'}\n\n--- after it settled ---\n${snapshot()}`);
  v17Pids = readFileSync(join(first.dir, 'app.pids'), 'utf8').trim().split(/\s+/).map(Number).filter(Boolean);
  assert.equal(v17Pids.length, 2, 'the native app and its host recorded themselves for the installer');
  const installed = await readBundle(app);
  assert.deepEqual({ version: installed.version, build: installed.build }, { version: V17, build: 101 });
  assert.ok(existsSync(join(app, 'Contents/Helpers/node')) && existsSync(join(app, 'Contents/Resources/apps/desktop/shell.js')));

  // The core v17 started is v17's, with the v16 data: the pending task, settings and the profile.
  // This connection stands in for v17's own updater below, so it says which version it is, as the
  // app's connection does: a v18 core (the operatord this test builds as "17.0.0") does not let a
  // client that names no version, like Operator 16 to 17.1, stop it while an app is registered.
  const owner = await connect({ role: 'owner', client: { name: 'test', version: V17, build: '101' }, env, paths: daemonPaths(env), reconnect: false });
  const health = await owner.call('health');
  assert.equal(health.build, '101');
  const task = await owner.call('task.get', { id });
  assert.equal(task.goal, 'carried from v16 to v17');
  assert.ok(!['failed', 'cancelled'].includes(task.status), task.status);
  assert.equal(JSON.parse(readFileSync(join(home, '.operator/settings.json'), 'utf8')).model, 'kept');
  assert.equal(readFileSync(join(profile, 'Cookies'), 'utf8'), 'session=kept');
  assert.equal((await readBundle(join(paths.rollback, 'Operator.app'))).build, 100, 'v16 is kept for going back');
  assert.deepEqual(history().map((e) => e.event).filter((e) => ['downloaded', 'install_started', 'installed'].includes(e)), ['downloaded', 'install_started', 'installed']);

  // Going back: v17's updater (the same code) restores v16, which starts and commits.
  core = { available: true, owner, close: () => owner.close() };
  const now = new Updater({ app, env: { ...appEnv, OPERATOR_BUNDLED_DAEMON: join(app, 'Contents/Helpers/operatord') }, core: () => core, waitPids: v17Pids, launchCommand: launch, healthTimeoutS: 120, idleMs: async () => null });
  await now.init();
  const target = await now.rollbackTarget();
  assert.deepEqual({ version: target.version, build: target.build, possible: target.possible }, { version: V16, build: 100, possible: true });
  // The native app quits for the installer (as it does on exit code 75 from its host).
  now.once('restart', () => { owner.close(); core = null; process.kill(v17Pids[0], 'SIGTERM'); });
  await now.rollback();
  const back = await until(() => readdirSync(out).filter((n) => n.startsWith('app-100-')).map((n) => JSON.parse(readFileSync(join(out, n), 'utf8'))).find((r) => r.verify), { timeoutMs: 120000, everyMs: 300, message: 'v16 to start again and verify' });
  assert.equal(back.result.ok, true, JSON.stringify(back.result.checks));
  // The going-back transaction (its plan says so) is the one that commits.
  const plan = (dir) => { try { return JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8')); } catch { return {}; } };
  await until(() => { const x = settled(); return x && x.status === 'committed' && plan(x.dir).rollback === true; }, { message: 'the return to v16 committed' });
  assert.equal((await readBundle(app)).build, 100);
  for (const pid of v17Pids) assert.throws(() => process.kill(pid, 0), 'v17\'s processes are gone');
  assert.ok(history().some((e) => e.event === 'rolled_back_by_owner'));
  const again = await startCore({ env: appEnv, spec });
  t.after(() => again.close());
  assert.equal((await again.owner.call('health')).build, '100');
  assert.equal((await again.owner.call('task.get', { id })).goal, 'carried from v16 to v17');
});
