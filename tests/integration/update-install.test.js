// The whole update path with real parts: operatord builds stamped 100/101/102, Operator.app
// bundles, a signed feed, the updater in the running app, install.sh swapping bundles, and a
// launched "new version" that runs its health checks. Covers a clean update that keeps a running
// task's checkpoint, a failed health check that rolls back and restores the database, a new
// version that crashes (the installer's timeout rolls back), a migration that fails on a copy of
// the data, an interrupted download, and going back to the previous version on request.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startCore } from '../../apps/core/launch.js';
import { readBundle } from '../../apps/desktop/update/bundle.js';
import { updatePaths } from '../../apps/desktop/update/store.js';
import { Updater } from '../../apps/desktop/update/updater.js';
import { checkUpdates } from '../../apps/desktop/health/checks.js';
import { daemonPaths, stopDaemon } from '../../packages/daemon-client/index.js';
import { until } from '../helpers/daemon.js';
import { daemonVariant, makeBundle, makeSigningIdentity, signBundle, startFeed, zipBundle } from '../helpers/update-fixtures.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const FAKE_APP = join(HERE, '../helpers/update-fake-app.js');
const PROBE = join(HERE, '../helpers/update-probe-worker.js');
const EXT = 'abcdefghijklmnopabcdefghijklmnop';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const skip = process.platform === 'win32' ? 'POSIX only' : false;

let bins = null;
function variants(t) {
  if (bins) return bins;
  const v = {
    100: daemonVariant({ version: '14.0.0', build: 100 }),
    101: daemonVariant({ version: '14.1.0', build: 101 }),
    102: daemonVariant({ version: '14.2.0', build: 102, schemaBump: true }),
  };
  if (Object.values(v).some((b) => !b)) {
    if (process.env.CI) throw Error('could not build operatord variants in CI');
    t.skip('needs a Rust toolchain to build operatord');
    return null;
  }
  return (bins = v);
}

const VERSIONS = { 100: '14.0.0', 101: '14.1.0', 102: '14.2.0' };
// The schema the released builds write (the schema-bump variant adds one migration on top).
const baseSchema = (bin) => JSON.parse(execFileSync(bin, ['build'], { encoding: 'utf8' })).schema;
const schemaOf = (bin, db) => {
  try { return JSON.parse(execFileSync(bin, ['schema', '--db', db], { encoding: 'utf8' })); }
  catch (e) { return { exit: e.status, ...JSON.parse(e.stdout || '{}') }; }
};

// On macOS every bundle is code signed by one release identity (as scripts/sign-mac.sh does in
// CI), so the updater's codesign checks run for real.
const MAC = process.platform === 'darwin';
let identities = null;
const signing = () => identities ??= { release: makeSigningIdentity(mkdtempSync('/tmp/opu-id-')), other: makeSigningIdentity(mkdtempSync('/tmp/opu-id-'), 'Someone Else') };

/**
 * One machine: a home, an installed app at build 100, a feed, the core and the app's updater.
 * macOS only: `foreign` builds are signed by another identity, `tampered` ones changed after signing.
 */
async function scenario(t, { publish = [101], modes = {}, healthTimeoutS = 40, foreign = [], tampered = [], freeSpace = null } = {}) {
  const v = variants(t);
  if (!v) return null;
  const root = mkdtempSync('/tmp/opu-');
  const home = join(root, 'h');
  const out = join(root, 'out');
  mkdirSync(out, { recursive: true });
  const feed = await startFeed();
  // Registered first, so a setup step that fails cannot leave the server keeping the run alive.
  t.after(() => feed.close());
  const keys = feed.keys;
  const app = join(root, 'Applications/Operator.app');
  makeBundle(app, { version: VERSIONS[100], build: 100, daemon: v[100], publicKey: keys.public, feed: feed.feed });
  if (MAC) signBundle(app, signing().release);
  const archives = {};
  for (const b of publish) {
    const dir = join(root, `build-${b}`);
    makeBundle(join(dir, 'Operator.app'), { version: VERSIONS[b], build: b, daemon: v[b], publicKey: keys.public, feed: feed.feed });
    if (MAC) signBundle(join(dir, 'Operator.app'), foreign.includes(b) ? signing().other : signing().release);
    if (tampered.includes(b)) writeFileSync(join(dir, 'Operator.app/Contents/Resources/apps/core/host.js'), '// changed after signing\n');
    archives[b] = zipBundle(join(dir, 'Operator.app'), join(root, `Operator-${b}.zip`));
    feed.publish({ archive: archives[b], version: VERSIONS[b], build: b });
  }
  const env = { PATH: process.env.PATH, HOME: home, OPERATOR_HOME: join(home, '.operator') };
  const profile = join(home, '.operator/browser');
  mkdirSync(profile, { recursive: true });
  // Things an update must not touch: settings, the browser profile, memories outside the bundle.
  writeFileSync(join(home, '.operator/settings.json'), JSON.stringify({ model: 'kept' }));
  writeFileSync(join(profile, 'Cookies'), 'session=kept');
  const spec = { name: 'agent-host', command: process.execPath, args: [PROBE], env: { PATH: process.env.PATH, HOME: home, PROBE_LOG: join(out, 'probe.log') }, restart: 'always', max_restarts: 10, enabled: true, stop_timeout_ms: 8000 };
  const cfgFile = join(root, 'app.json');
  const launch = `"${process.execPath}" "${FAKE_APP}" "${cfgFile}"`;
  writeFileSync(cfgFile, JSON.stringify({ app, out, env, spec, modes, launch, healthTimeoutS, profile }));

  const appEnv = { ...env, OPERATOR_BUNDLED_DAEMON: join(app, 'Contents/Helpers/operatord') };
  let core = await startCore({ env: appEnv, spec });
  // The running app's own processes: the installer waits for them to exit before the swap.
  const appProcess = spawn('sleep', ['600'], { stdio: 'ignore' });
  const updater = new Updater({ app, env: appEnv, core: () => core, waitPids: [appProcess.pid], launchCommand: launch, healthTimeoutS, profile, idleMs: async () => null, minUserIdleMs: 0, ...(freeSpace ? { freeSpace } : {}) });
  updater.extensionId = EXT;
  updater.on('restart', () => { core?.close(); core = null; appProcess.kill('SIGTERM'); });

  t.after(async () => {
    appProcess.kill('SIGKILL');
    for (const n of readdirSync(out).filter((n) => n.startsWith('pid-'))) { try { process.kill(Number(n.slice(4)), 'SIGKILL'); } catch { /* gone */ } }
    core?.close();
    // Stopped with the installed bundle's own operatord: the daemon refuses a stop from an older
    // version than the app that manages it (the update may have installed a newer one).
    const paths = daemonPaths(env);
    const bundled = join(app, 'Contents/Helpers/operatord');
    await stopDaemon({ env, paths, ...(existsSync(bundled) ? { binary: bundled } : {}), timeoutMs: 20000 }).catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });

  const reports = (build) => readdirSync(out).filter((n) => n.startsWith(`app-${build}-`)).map((n) => JSON.parse(readFileSync(join(out, n), 'utf8')));
  return {
    v, root, home, out, feed, app, env, appEnv, spec, updater, archives, profile,
    get core() { return core; },
    paths: updatePaths(env),
    db: join(daemonPaths(env).dir, 'operator.db'),
    reports,
    report: (build, timeoutMs = 60000) => until(() => reports(build)[0], { timeoutMs, everyMs: 200, message: `the app at build ${build} to report` }),
    probeLog: () => existsSync(join(out, 'probe.log')) ? readFileSync(join(out, 'probe.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [],
    txnStatus: () => { try { return readFileSync(join(updatePaths(env).txn, 'status'), 'utf8').trim(); } catch { return null; } },
    installed: () => readBundle(app),
    history: async () => JSON.parse(readFileSync(updatePaths(env).history, 'utf8')),
  };
}

test('an update installs when asked, hands a running task back with its checkpoint and keeps the data', { skip, timeout: 240000 }, async (t) => {
  const s = await scenario(t);
  if (!s) return;
  await s.updater.init();
  assert.equal(s.updater.enabled, true, s.updater.disabled);

  // A task in progress on the old version, with a saved checkpoint.
  const { id } = await s.core.owner.call('task.create', { kind: 'probe', goal: 'long job' });
  await until(async () => (await s.core.owner.call('task.get', { id })).checkpoint?.step === 1, { message: 'checkpoint saved' });

  // The download is cut off halfway the first time; the next check resumes it.
  s.feed.faults.cutAfter = Math.floor(s.archives[101].size / 2);
  let st = await s.updater.check({ manual: true });
  assert.equal(st.state, 'error');
  assert.match(st.error, /interrupted|stopped/);
  st = await s.updater.check({ manual: true });
  // Ready, but not installed on its own while a task is running.
  assert.equal(st.state, 'ready', st.error);
  assert.deepEqual(st.ready, { version: '14.1.0', build: 101 });
  assert.match(st.waiting, /1 task is running/);
  const ranges = s.feed.requests.filter((r) => r.url.startsWith('/download/'));
  assert.equal(ranges.length, 2);
  assert.match(ranges[1].range, /^bytes=\d+-$/, 'the second download resumed with a range request');
  assert.equal((await s.history()).find((e) => e.event === 'downloaded').resumed, true);

  // Install Now: the task is handed back, the core stops, the installer swaps and launches 101.
  const restarted = new Promise((r) => s.updater.once('restart', r));
  await s.updater.install({ force: true });
  await restarted;
  const report = await s.report(101);
  assert.equal(report.verify, true);
  assert.equal(report.result.ok, true, JSON.stringify(report.result.checks));
  await until(() => s.txnStatus() === 'committed', { message: 'committed' });

  assert.equal((await s.installed()).build, 101);
  const backHome = await startCore({ env: s.appEnv, spec: s.spec });
  t.after(() => backHome.close());
  const health = await backHome.owner.call('health');
  assert.equal(health.build, '101');
  // The task kept its checkpoint and is picked up again by the new version's worker. The health
  // checks only need the agent host's process running, so the worker may claim it a moment later.
  const task = await backHome.owner.call('task.get', { id });
  assert.ok(['running', 'queued'].includes(task.status), task.status);
  await until(() => s.probeLog().some((l) => l.task === id && l.resumed_from?.step === 1), { timeoutMs: 30000, everyMs: 200, message: 'the new worker to resume from the checkpoint' })
    .catch(async (e) => {
      const now = await backHome.owner.call('task.get', { id });
      assert.fail(`${e.message}. Task ${now.status}, checkpoint ${JSON.stringify(now.checkpoint)}. Probe log: ${JSON.stringify(s.probeLog())}`);
    });
  const events = (await backHome.owner.call('event.list', { types: ['task.released'] })).filter((e) => e.task_id === id || e.data?.reason === 'worker stopping');
  assert.ok(events.length >= 1, 'released on shutdown rather than failed');
  // Settings, browser profile and history are untouched; the old version is kept for going back.
  assert.equal(JSON.parse(readFileSync(join(s.home, '.operator/settings.json'), 'utf8')).model, 'kept');
  assert.equal(readFileSync(join(s.profile, 'Cookies'), 'utf8'), 'session=kept');
  assert.equal((await readBundle(join(s.paths.rollback, 'Operator.app'))).build, 100);
  const h = await s.history();
  assert.deepEqual(h.map((e) => e.event).filter((e) => ['downloaded', 'install_started', 'installed'].includes(e)), ['downloaded', 'install_started', 'installed']);
  assert.equal(h.find((e) => e.event === 'install_started').tasks_handed_back, 1);

  // The new version can go back to the previous one on request; 101 is then never offered again.
  const appProcess = spawn('sleep', ['600'], { stdio: 'ignore' });
  t.after(() => appProcess.kill('SIGKILL'));
  let core = backHome;
  // This app's processes now include the launched 101 (the stand-in app), which quits too.
  const now = new Updater({ app: s.app, env: s.appEnv, core: () => core, waitPids: [appProcess.pid, report.pid], launchCommand: readCfg(s).launch, healthTimeoutS: 40, idleMs: async () => null });
  await now.init();
  const target = await now.rollbackTarget();
  assert.deepEqual({ version: target.version, build: target.build, possible: target.possible }, { version: '14.0.0', build: 100, possible: true });
  now.once('restart', () => { core.close(); appProcess.kill('SIGTERM'); process.kill(report.pid, 'SIGTERM'); });
  await now.rollback();
  const back = await until(() => s.reports(100).find((r) => r.verify), { timeoutMs: 60000, everyMs: 200, message: 'the previous version to verify' });
  assert.equal(back.result.ok, true, JSON.stringify(back.result.checks));
  await until(() => s.txnStatus() === 'committed', { message: 'rollback committed' });
  assert.equal((await s.installed()).build, 100);
  assert.ok((await s.history()).some((e) => e.event === 'rolled_back_by_owner'));
  assert.ok(readFileSync(s.paths.bad, 'utf8').split('\n').includes('101'));
});

function readCfg(s) { return JSON.parse(readFileSync(join(s.root, 'app.json'), 'utf8')); }

test('a new version that fails its health checks is rolled back and the database restored', { skip, timeout: 240000 }, async (t) => {
  const s = await scenario(t, { publish: [102], modes: { 102: 'unhealthy' } });
  if (!s) return;
  await s.updater.init();
  const { id } = await s.core.owner.call('task.create', { kind: 'note', goal: 'must survive the rollback' });
  assert.equal(schemaOf(s.v[100], s.db).user_version, baseSchema(s.v[100]));

  // Nothing is running: it installs on its own once it is ready.
  const restarted = new Promise((r) => s.updater.once('restart', r));
  const st = await s.updater.check({ manual: true });
  assert.ok(['installing', 'ready'].includes(st.state), `${st.state} ${st.error || ''}`);
  await restarted;

  // The new version migrated the live database to its schema, then failed a check.
  const bad = await s.report(102);
  assert.equal(bad.result.ok, false);
  assert.match(bad.result.checks.find((c) => !c.ok).name, /extension/);
  // The installer stopped it, put build 100 back, restored the database and started 100.
  const old = await s.report(100);
  assert.equal(old.verify, false);
  assert.match(old.status.notice, /went back to 14\.0\.0/);
  assert.equal((await s.installed()).build, 100);
  assert.equal(schemaOf(s.v[100], s.db).user_version, baseSchema(s.v[100]));
  const rolled = (await s.history()).find((e) => e.event === 'rolled_back');
  assert.equal(rolled.database_restored, true);
  assert.equal(rolled.to.build, 102);
  assert.ok(readFileSync(s.paths.bad, 'utf8').split('\n').includes('102'));
  const core = await startCore({ env: s.appEnv, spec: s.spec });
  t.after(() => core.close());
  assert.equal((await core.owner.call('health')).build, '100');
  assert.equal((await core.owner.call('task.get', { id })).goal, 'must survive the rollback');

  // 102 is not offered again, and Operator says it is blocked and why, never "up to date" (18.0.1).
  const again = new Updater({ app: s.app, env: s.appEnv, core: () => core, idleMs: async () => null });
  await again.init();
  const later = await again.check({ manual: true });
  assert.equal(later.state, 'blocked');
  assert.equal(later.blocked.build, 102);
  assert.equal(later.blocked.can_retry, false);
  assert.match(later.blocked.reason, /failed its checks after installing/);
});

test('a new version that crashes on launch is rolled back when its checks never arrive', { skip, timeout: 240000 }, async (t) => {
  const s = await scenario(t, { publish: [101], modes: { 101: 'crash' }, healthTimeoutS: 8 });
  if (!s) return;
  await s.updater.init();
  const restarted = new Promise((r) => s.updater.once('restart', r));
  await s.updater.check({ manual: true });
  await restarted;
  const old = await s.report(100, 90000);
  assert.match(old.status.notice, /did not pass its health checks within 8 seconds/);
  assert.equal((await s.installed()).build, 100);
  const rolled = (await s.history()).find((e) => e.event === 'rolled_back');
  assert.equal(rolled.database_restored, false, 'same schema: the live database is kept');
  assert.ok(readFileSync(s.paths.bad, 'utf8').split('\n').includes('101'));
  assert.match(readFileSync(join(s.paths.archive, readdirSync(s.paths.archive)[0], 'install.log'), 'utf8'), /status rolled_back/);
});

test('a new version that finds the core held by another process is kept: going back would not help', { skip, timeout: 240000 }, async (t) => {
  const s = await scenario(t, { publish: [101], modes: { 101: 'external' } });
  if (!s) return;
  await s.updater.init();
  const restarted = new Promise((r) => s.updater.once('restart', r));
  await s.updater.check({ manual: true });
  await restarted;
  const report = await s.report(101);
  assert.equal(report.result.ok, false);
  assert.equal(report.result.kept, true, JSON.stringify(report.result));
  assert.match(report.result.external, /another process holds/);
  await until(() => s.txnStatus() === 'committed', { message: 'committed (kept)' });
  // The installer exits without rolling back: 100 never starts again, 101 stays installed and is not marked bad.
  await sleep(3000);
  assert.equal(s.reports(100).length, 0, 'no rollback');
  assert.equal((await s.installed()).build, 101);
  assert.ok(!existsSync(s.paths.bad) || !readFileSync(s.paths.bad, 'utf8').split('\n').includes('101'));
  const h = await s.history();
  assert.ok(h.some((e) => e.event === 'installed_unverified' && /another process holds/.test(e.reason)));
  assert.match(report.status.notice, /could not check its background service/);
});

test('an install interrupted before the new version is in place (the Mac restarted): the old version runs, says so, and the update installs on the next try', { skip, timeout: 300000 }, async (t) => {
  const s = await scenario(t, { publish: [101] });
  if (!s) return;
  await s.updater.init();
  // Something keeps the installer waiting, so the interruption lands before the swap.
  const blocker = spawn('sleep', ['600'], { stdio: 'ignore' });
  t.after(() => blocker.kill('SIGKILL'));
  s.updater.waitPids.push(blocker.pid);
  const restarted = new Promise((r) => s.updater.once('restart', r));
  await s.updater.check({ manual: true });
  await restarted;
  const pidFile = join(s.paths.txn, 'installer.pid');
  const installerPid = await until(() => existsSync(pidFile) && Number(readFileSync(pidFile, 'utf8').trim()), { message: 'the installer to start' });
  // The power goes: the installer dies in the middle of copying the new bundle (the state install.sh
  // leaves at that point: status "installing" and a hidden, half-written copy beside the app).
  process.kill(installerPid, 'SIGKILL');
  blocker.kill('SIGKILL');
  await until(() => { try { process.kill(installerPid, 0); return false; } catch { return true; } }, { message: 'the installer gone' });
  writeFileSync(join(s.paths.txn, 'status'), 'installing\n');
  const partial = join(s.root, 'Applications', `.Operator.app.new.${installerPid}`);
  mkdirSync(join(partial, 'Contents'), { recursive: true });
  writeFileSync(join(partial, 'Contents', 'Info.plist'), '<?xml version="1.0"');
  // Something else in the folder that must be left alone.
  const unrelated = join(s.root, 'Applications', '.Operator.app.old.notes');
  writeFileSync(unrelated, 'not the installer\'s');

  // The owner opens Operator again: the old version, still installed and whole.
  assert.equal((await s.installed()).build, 100);
  const core = await startCore({ env: s.appEnv, spec: s.spec });
  t.after(() => core.close());
  const again = new Updater({ app: s.app, env: s.appEnv, core: () => core, waitPids: [], launchCommand: JSON.parse(readFileSync(join(s.root, 'app.json'), 'utf8')).launch, healthTimeoutS: 40, profile: s.profile, idleMs: async () => null, minUserIdleMs: 0 });
  again.extensionId = EXT;
  const first = await again.init();
  assert.equal(first.verify, undefined, 'the old version does not run the new version\'s checks');
  assert.match(again.notice, /update to 14\.1\.0 was interrupted before it was installed, so Operator kept 14\.0\.0/);
  assert.equal(s.txnStatus(), null, 'the transaction is settled, not left pending');
  assert.equal(existsSync(partial), false, 'the half-written copy is gone');
  assert.equal(existsSync(unrelated), true, 'nothing else in the folder was touched');
  const event = (await s.history()).find((e) => e.event === 'interrupted');
  assert.deepEqual(event.removed_partial_copies, [`.Operator.app.new.${installerPid}`]);
  assert.match(event.reason, /while copying the new version/);
  assert.ok(!existsSync(s.paths.bad) || !readFileSync(s.paths.bad, 'utf8').split('\n').includes('101'), 'an interruption does not mark the build bad');
  const health = await core.owner.call('health');
  assert.equal(health.build, '100', 'the old core runs');

  // The update is offered again and this time goes through.
  const restartedAgain = new Promise((r) => again.once('restart', r));
  again.on('restart', () => core.close());
  await again.check({ manual: true });
  await restartedAgain;
  const report = await s.report(101);
  assert.equal(report.result.ok, true, JSON.stringify(report.result.checks));
  await until(() => s.txnStatus() === 'committed', { message: 'committed' });
  assert.equal((await s.installed()).build, 101);
});

test('low disk space: nothing is downloaded, nothing is stopped, and the update waits with the reason', { skip, timeout: 240000 }, async (t) => {
  let room = 50 * 2 ** 20;
  const s = await scenario(t, { publish: [101], freeSpace: async () => room });
  if (!s) return;
  await s.updater.init();
  await s.updater.setSettings({ auto: false });
  let st = await s.updater.check({ manual: true });
  // Waiting for room, not failed: the release is fine and freeing space is the fix (18.0.1).
  assert.equal(st.state, 'waiting');
  assert.match(st.waiting, /Not enough free disk space for the update: it needs about .* and 50 MB is free/);
  assert.equal(st.blocked, null);
  assert.equal(s.feed.requests.filter((r) => r.url.startsWith('/download/')).length, 0, 'not a byte downloaded');
  assert.ok(!existsSync(s.paths.bad) || !readFileSync(s.paths.bad, 'utf8').includes('101'), 'the build is not blamed');
  assert.equal(checkUpdates(st).issues[0].code, 'updates.disk');

  room = 500 * 2 ** 30;
  st = await s.updater.check({ manual: true });
  assert.equal(st.state, 'ready', st.error);

  // At install time the disk has filled up again: the core keeps running and nothing is swapped.
  room = 50 * 2 ** 20;
  await assert.rejects(s.updater.install({ force: true }), /Not enough free disk space/);
  assert.equal((await s.core.owner.call('health')).build, '100');
  assert.equal(existsSync(join(s.paths.txn, 'plan.json')), false);
  st = s.updater.status();
  assert.equal(st.state, 'ready');
  assert.equal(checkUpdates(st).issues[0].code, 'updates.disk');
  assert.equal((await s.installed()).build, 100);
});

test('an update whose migration fails on a copy of the data is never installed', { skip, timeout: 240000 }, async (t) => {
  const s = await scenario(t, { publish: [102] });
  if (!s) return;
  // The user's database has something the test build's extra migration trips over.
  await stopDaemon({ env: s.env, paths: daemonPaths(s.env), client: s.core.owner });
  s.core.close();
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(s.db);
  db.exec('CREATE TABLE update_probe (legacy TEXT)');
  db.close();
  const before = readFileSync(s.db);
  await s.updater.init();
  const st = await s.updater.check({ manual: true });
  // A migration that runs and fails is a verdict on the release: blocked for good, and said so.
  assert.equal(st.state, 'blocked');
  assert.equal(st.blocked.build, 102);
  assert.equal(st.blocked.code, 'migration_failed');
  assert.equal(st.blocked.can_retry, false);
  assert.match(st.blocked.reason, new RegExp(`migration fails on a copy of your data: .*migration ${baseSchema(s.v[100]) + 1} failed`));
  assert.equal((await s.installed()).build, 100);
  assert.deepEqual(readFileSync(s.db), before, 'the live database was not touched');
  assert.equal(schemaOf(s.v[100], s.db).user_version, baseSchema(s.v[100]));
  assert.ok(readFileSync(s.paths.bad, 'utf8').split('\n').includes('102'));
  assert.equal((await s.history()).at(-1).event, 'rejected');
  assert.equal(existsSync(s.paths.txn), false);
  assert.equal(existsSync(join(s.paths.staged, '102')), false);
});

test('a tampered archive, a manifest signed by another key and a replayed manifest are refused', { skip, timeout: 120000 }, async (t) => {
  const s = await scenario(t, { publish: [101] });
  if (!s) return;
  await s.updater.init();
  s.updater.settings.auto = false;

  s.feed.faults.tamper = true;
  let st = await s.updater.check({ manual: true });
  assert.equal(st.state, 'error');
  assert.match(st.error, /checksum/);
  assert.equal((await s.history()).at(-1).event, 'download_rejected');
  assert.equal(existsSync(join(s.paths.downloads, `Operator-101-${process.platform === 'darwin' ? 'mac' : process.platform}-${process.arch}.zip.part`)), false, 'the bad bytes were deleted');
  s.feed.faults.tamper = false;

  // A manifest signed with a key this copy does not trust.
  const { generateKeys } = await import('../../apps/desktop/update/crypto.js');
  const { signManifest } = await import('../../apps/desktop/update/manifest.js');
  const evil = signManifest({ ...s.feed.manifest, key_id: undefined }, generateKeys().private);
  s.feed.serveRaw(evil.body, evil.signature);
  st = await s.updater.check({ manual: true });
  assert.match(st.error, /not signed by Operator's release key/);

  // The real manifest works; afterwards, an older one (a replay) is ignored.
  const old = signManifest({ ...s.feed.manifest, sequence: 1, releases: [] }, s.feed.keys.private);
  s.feed.manifest.sequence = 5;
  s.feed.resign();
  st = await s.updater.check({ manual: true });
  assert.equal(st.state, 'ready', st.error);
  s.feed.serveRaw(old.body, old.signature);
  st = await s.updater.check({ manual: true });
  assert.equal(st.state, 'ready', 'the replayed manifest did not cancel the update');
  assert.equal((await s.updater.store.state()).manifest_sequence, 5);
});

test('macOS: an update signed by another identity, or changed after signing, is refused', { skip: MAC ? skip : 'macOS code signing', timeout: 240000 }, async (t) => {
  for (const [opts, error, code] of [[{ foreign: [101] }, /signed by a different identity/, 'identity_mismatch'], [{ tampered: [101] }, /code signature is invalid/, 'signature_invalid']]) {
    const s = await scenario(t, { publish: [101], ...opts });
    if (!s) return;
    await s.updater.init();
    const st = await s.updater.check({ manual: true });
    // A signature failure is permanent (confirmed on a fresh unpack): this release is shown as
    // blocked, with the reason, never as up to date, and Retry Update cannot unblock it.
    assert.equal(st.state, 'blocked', st.error);
    assert.equal(st.blocked.code, code);
    assert.equal(st.blocked.can_retry, false);
    assert.match(st.blocked.reason, error);
    assert.equal((await s.installed()).build, 100);
    assert.ok(readFileSync(s.paths.bad, 'utf8').split('\n').includes('101'));
  }
});
