// v17.1 → v18 through the signed updater, with the code that is on the owner's Mac today: the 17.1
// updater and installer script (from the 17.1.0 release commit) and the 17.1.0 core running the
// owner's data. 17.1 checks a signed feed, downloads and verifies the v18 bundle, hands the work
// back, stops its core and runs its own install.sh; v18 then starts, replaces the core, runs its
// health checks and commits. Afterwards the data, settings and browser profile are all there. Then
// the owner goes back: v18's updater restores the 17.1 copy, and 17.1's own code settles it.
//
// Needs git history with the 17.1.0 commit (fcddc2d) and a Rust toolchain; CI fetches the commit
// and sets OPERATOR_REQUIRE_LEGACY=1 so a missing build fails instead of skipping.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startCore } from '../../apps/core/launch.js';
import { Updater } from '../../apps/desktop/update/updater.js';
import { readBundle } from '../../apps/desktop/update/bundle.js';
import { updatePaths } from '../../apps/desktop/update/store.js';
import { daemonPaths, stopDaemon } from '../../packages/daemon-client/index.js';
import { until } from '../helpers/daemon.js';
import { daemonVariant, makeBundle, makeSigningIdentity, signBundle, startFeed, zipBundle } from '../helpers/update-fixtures.js';
import { legacyDaemon, legacySource, legacyUnavailable } from '../helpers/legacy-daemon.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const FAKE_APP = join(HERE, '../helpers/update-fake-app.js');
const PROBE = join(HERE, '../helpers/update-probe-worker.js');
const EXT = 'abcdefghijklmnopabcdefghijklmnop';
const MAC = process.platform === 'darwin';
const unavailable = (process.platform === 'win32' ? 'POSIX only' : legacyUnavailable()) || false;
if (unavailable && process.env.OPERATOR_REQUIRE_LEGACY) throw Error(`update-17_1: ${unavailable}`);

test('an installed 17.1 updates itself to v18 with its own signed updater, v18 commits with the data kept, and the owner can go back to a working 17.1', { skip: unavailable, timeout: 600000 }, async (t) => {
  const src = legacySource('17.1.0');
  const oldCore = legacyDaemon('17.1.0');
  const newCore = daemonVariant({ version: '18.0.0', build: 200 });
  assert.ok(src && oldCore && newCore, 'the 17.1.0 sources and both cores');
  const { Updater: Updater171 } = await import(pathToFileURL(join(src, 'apps/desktop/update/updater.js')).href);
  const { startCore: startCore171 } = await import(pathToFileURL(join(src, 'apps/core/launch.js')).href);

  const root = mkdtempSync('/tmp/opu171-');
  const home = join(root, 'h');
  const out = join(root, 'out');
  mkdirSync(out, { recursive: true });
  const feed = await startFeed();
  t.after(() => feed.close());
  const identity = MAC ? makeSigningIdentity(mkdtempSync('/tmp/opu171-id-')) : null;

  // The Mac as 17.1 left it: Operator 17.1.0 (build 95) with its core and its own installer script.
  const app = join(root, 'Applications/Operator.app');
  makeBundle(app, { version: '17.1.0', build: 95, daemon: oldCore, publicKey: feed.keys.public, feed: feed.feed });
  copyFileSync(join(src, 'apps/desktop/update/install.sh'), join(app, 'Contents/Resources/apps/desktop/update/install.sh'));
  if (MAC) signBundle(app, identity);
  // v18 on the feed, signed with the same key (and, on macOS, the same identity).
  const next = join(root, 'build-200/Operator.app');
  makeBundle(next, { version: '18.0.0', build: 200, daemon: newCore, publicKey: feed.keys.public, feed: feed.feed });
  if (MAC) signBundle(next, identity);
  feed.publish({ archive: zipBundle(next, join(root, 'Operator-200.zip')), version: '18.0.0', build: 200 });

  const env = { PATH: process.env.PATH, HOME: home, OPERATOR_HOME: join(home, '.operator') };
  const profile = join(home, '.operator/browser');
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(home, '.operator/settings.json'), JSON.stringify({ model: 'kept' }));
  writeFileSync(join(profile, 'Cookies'), 'session=kept');
  const spec = { name: 'agent-host', command: process.execPath, args: [PROBE], env: { PATH: process.env.PATH, HOME: home, PROBE_LOG: join(out, 'probe.log') }, restart: 'always', max_restarts: 10, enabled: true, stop_timeout_ms: 8000 };
  const cfgFile = join(root, 'app.json');
  // What opening Operator.app does after a swap: that version's own start settles the update. The
  // same stand-in runs from inside the 17.1 sources, so its imports are 17.1's updater and launcher.
  const fake171 = join(src, 'tests/helpers/update-fake-app.js');
  mkdirSync(join(src, 'tests/helpers'), { recursive: true });
  copyFileSync(FAKE_APP, fake171);
  const launch = `if grep -q '<string>17.1.0</string>' "${app}/Contents/Info.plist"; then exec "${process.execPath}" "${fake171}" "${cfgFile}"; else exec "${process.execPath}" "${FAKE_APP}" "${cfgFile}"; fi`;
  writeFileSync(cfgFile, JSON.stringify({ app, out, env, spec, modes: {}, launch, healthTimeoutS: 60, profile }));

  // 17.1 running: its launcher started its core, and the owner has work in it.
  const appEnv = { ...env, OPERATOR_BUNDLED_DAEMON: join(app, 'Contents/Helpers/operatord') };
  let core = await startCore171({ env: appEnv, spec });
  assert.equal(core.available, true, core.reason);
  assert.equal((await core.owner.call('health')).version, '17.1.0');
  const pending = await core.owner.call('task.create', { kind: 'note', goal: 'renew the library books' });
  await core.owner.call('memory.put', { type: 'preference', content: 'mira prefers morning meetings' });
  await core.owner.call('objective.upsert', { title: 'Finish the thesis draft' });

  const appProcess = spawn('sleep', ['600'], { stdio: 'ignore' });
  const updater = new Updater171({ app, env: appEnv, core: () => core, waitPids: [appProcess.pid], launchCommand: launch, healthTimeoutS: 60, profile, idleMs: async () => null, minUserIdleMs: 0 });
  updater.extensionId = EXT;
  updater.on('restart', () => { core?.close(); core = null; appProcess.kill('SIGTERM'); });
  t.after(async () => {
    appProcess.kill('SIGKILL');
    for (const n of readdirSync(out).filter((n) => n.startsWith('pid-'))) { try { process.kill(Number(n.slice(4)), 'SIGKILL'); } catch { /* gone */ } }
    core?.close();
    const bundled = join(app, 'Contents/Helpers/operatord');
    await stopDaemon({ env, paths: daemonPaths(env), ...(existsSync(bundled) ? { binary: bundled } : {}), timeoutMs: 20000 }).catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });

  // 17.1's own steps: settle, check the signed feed, download and verify, then install.
  await updater.init();
  assert.equal(updater.enabled, true, updater.disabled);
  const restarted = new Promise((r) => updater.once('restart', r));
  let st = await updater.check({ manual: true });
  assert.notEqual(st.state, 'error', st.error);
  if (st.state === 'ready') st = await updater.install({ force: true });
  await restarted;

  // v18 started from the swapped bundle, passed its checks and committed what 17.1 began.
  const report = await until(() => readdirSync(out).filter((n) => n.startsWith('app-200-')).map((n) => JSON.parse(readFileSync(join(out, n), 'utf8')))[0], { timeoutMs: 120000, everyMs: 200, message: 'v18 to report' });
  assert.equal(report.verify, true, 'v18 recognised the update 17.1 started');
  assert.equal(report.result.ok, true, JSON.stringify(report.result.checks));
  const paths = updatePaths(env);
  await until(() => { try { return readFileSync(join(paths.txn, 'status'), 'utf8').trim() === 'committed'; } catch { return false; } }, { message: 'committed' });
  assert.equal((await readBundle(app)).build, 200);
  assert.equal((await readBundle(app)).version, '18.0.0');

  // One core, v18's, with everything 17.1 had.
  const v18 = await startCore({ env: { ...env, OPERATOR_BUNDLED_DAEMON: join(app, 'Contents/Helpers/operatord') }, spec });
  t.after(() => v18.close());
  assert.equal(v18.available, true, v18.reason);
  const health = await v18.owner.call('health');
  assert.equal(health.version, '18.0.0');
  const task = await v18.owner.call('task.get', { id: pending.id });
  assert.equal(task.goal, 'renew the library books');
  assert.equal(task.status, 'queued');
  const memories = await v18.owner.call('memory.search', { query: 'morning meetings' });
  const hits = Array.isArray(memories) ? memories : memories.results || memories.items || [];
  assert.ok(hits.some((h) => String(h.content || h.memory?.content || '').includes('mira prefers morning meetings')), JSON.stringify(memories).slice(0, 300));
  const objectives = await v18.owner.call('objective.list', {});
  assert.ok((Array.isArray(objectives) ? objectives : objectives.objectives || []).some((o) => o.title === 'Finish the thesis draft'));
  assert.equal(JSON.parse(readFileSync(join(home, '.operator/settings.json'), 'utf8')).model, 'kept');
  assert.equal(readFileSync(join(profile, 'Cookies'), 'utf8'), 'session=kept');
  // It was 17.1's installer script that swapped the bundles (v18's differs; see git diff fcddc2d).
  const archived = (existsSync(paths.archive) ? readdirSync(paths.archive).sort().map((a) => join(paths.archive, a, 'install.log')).filter((f) => existsSync(f)).at(-1) : null)
    || join(paths.txn, 'install.log');
  assert.match(readFileSync(archived, 'utf8'), /install of build 200/);
  assert.equal(readFileSync(join(paths.bin, 'install.sh'), 'utf8'), readFileSync(join(src, 'apps/desktop/update/install.sh'), 'utf8'));
  // 17.1 kept a copy of itself for going back.
  assert.equal((await readBundle(join(paths.rollback, 'Operator.app'))).version, '17.1.0');

  // Going back: v18's updater restores 17.1 (same database format, so it is allowed).
  await v18.owner.call('memory.put', { type: 'semantic', content: 'the library is open until 9 pm' }); // written under v18
  let live = v18;
  const now = new Updater({ app, env: { ...env, OPERATOR_BUNDLED_DAEMON: join(app, 'Contents/Helpers/operatord') }, core: () => live, waitPids: [report.pid], launchCommand: launch, healthTimeoutS: 60, profile, idleMs: async () => null, minUserIdleMs: 0 });
  now.extensionId = EXT;
  await now.init();
  const target = await now.rollbackTarget();
  assert.deepEqual({ version: target.version, possible: target.possible }, { version: '17.1.0', possible: true }, target.reason);
  now.once('restart', () => { live?.close(); live = null; try { process.kill(report.pid, 'SIGTERM'); } catch { /* gone */ } });
  await now.rollback();
  const back = await until(() => readdirSync(out).filter((n) => n.startsWith('app-95-')).map((n) => JSON.parse(readFileSync(join(out, n), 'utf8'))).find((r) => r.verify), { timeoutMs: 120000, everyMs: 200, message: '17.1 to start again and verify' });
  assert.equal(back.result.ok, true, JSON.stringify(back.result.checks));
  await until(() => {
    const dirs = [paths.txn, ...(existsSync(paths.archive) ? readdirSync(paths.archive).sort().slice(-2).map((a) => join(paths.archive, a)) : [])];
    return dirs.some((d) => { try { return readFileSync(join(d, 'status'), 'utf8').trim() === 'committed' && JSON.parse(readFileSync(join(d, 'plan.json'), 'utf8')).rollback === true; } catch { return false; } });
  }, { message: 'the return to 17.1 committed' });
  assert.equal((await readBundle(app)).version, '17.1.0');
  assert.ok(back.history.some((e) => e.event === 'rolled_back_by_owner'), '17.1 recorded the owner\'s return');
  // A working 17.1: its own launcher starts its core, with the data from before and after.
  const again = await startCore171({ env: { ...env, OPERATOR_BUNDLED_DAEMON: join(app, 'Contents/Helpers/operatord') }, spec });
  t.after(() => again.close());
  assert.equal(again.available, true, again.reason);
  assert.equal((await again.owner.call('health')).version, '17.1.0');
  assert.equal((await again.owner.call('task.get', { id: pending.id })).goal, 'renew the library books');
  const facts = await again.owner.call('memory.search', { query: 'library open' });
  assert.ok((Array.isArray(facts) ? facts : facts.results || facts.items || []).some((h) => String(h.content || h.memory?.content || '').includes('until 9 pm')), 'what was learned under v18 is kept');
});

// The owner's case (18.0.1): the installed Operator (17.1 build 95, or 18.0.0 build 96) blocked the
// next release for good after its ditto step failed, then said "up to date". Its code cannot be
// changed on that Mac, so the fix must arrive through it. With its own shipped code it is shown to
// do exactly that; then the fixed release (a new build, so not on its blocked list) is published,
// and that same installed code downloads, verifies and installs it, and 18.0.1 commits.
for (const [installedVersion, installedBuild] of [['17.1.0', 95], ['18.0.0', 96]]) test(`an installed ${installedVersion} that blocked the next release after a failed unpack updates itself to 18.0.1, with the data kept`, { skip: unavailable, timeout: 600000 }, async (t) => {
  const src = legacySource(installedVersion);
  const oldCore = legacyDaemon(installedVersion);
  const newCore = daemonVariant({ version: '18.0.0', build: 200 });
  assert.ok(src && oldCore && newCore, `the ${installedVersion} sources and both cores`);
  const { Updater: Updater171 } = await import(pathToFileURL(join(src, 'apps/desktop/update/updater.js')).href);
  const { startCore: startCore171 } = await import(pathToFileURL(join(src, 'apps/core/launch.js')).href);
  const root = mkdtempSync('/tmp/opu171b-');
  const home = join(root, 'h');
  const out = join(root, 'out');
  mkdirSync(out, { recursive: true });
  const feed = await startFeed();
  t.after(() => feed.close());
  const identity = MAC ? makeSigningIdentity(mkdtempSync('/tmp/opu171b-id-')) : null;
  const app = join(root, 'Applications/Operator.app');
  makeBundle(app, { version: installedVersion, build: installedBuild, daemon: oldCore, publicKey: feed.keys.public, feed: feed.feed });
  copyFileSync(join(src, 'apps/desktop/update/install.sh'), join(app, 'Contents/Resources/apps/desktop/update/install.sh'));
  if (MAC) signBundle(app, identity);
  // The next release (199 here), blocked on this Mac; never downloaded again.
  const blocked = join(root, 'build-199/Operator.app');
  makeBundle(blocked, { version: '18.0.0', build: 199, daemon: newCore, publicKey: feed.keys.public, feed: feed.feed });
  if (MAC) signBundle(blocked, identity);
  feed.publish({ archive: zipBundle(blocked, join(root, 'Operator-199.zip')), version: '18.0.0', build: 199 });

  const env = { PATH: process.env.PATH, HOME: home, OPERATOR_HOME: join(home, '.operator') };
  const paths = updatePaths(env);
  const profile = join(home, '.operator/browser');
  mkdirSync(profile, { recursive: true });
  mkdirSync(paths.dir, { recursive: true });
  writeFileSync(join(home, '.operator/settings.json'), JSON.stringify({ model: 'kept' }));
  writeFileSync(join(profile, 'Cookies'), 'session=kept');
  // Exactly what 17.1 and 18.0.0 write after their ditto step fails.
  writeFileSync(paths.bad, '199\n');
  writeFileSync(paths.history, JSON.stringify([{ at: new Date(Date.now() - 86400000).toISOString(), event: 'rejected', to: { version: '18.0.0', build: 199 },
    reason: `Command failed: /usr/bin/ditto -x -k ${paths.downloads}/Operator-199-darwin-arm64.zip ${paths.staged}/199\nditto: ${paths.staged}/199/Operator.app/Contents/Resources/apps: No such file or directory\n` }]));

  const spec = { name: 'agent-host', command: process.execPath, args: [PROBE], env: { PATH: process.env.PATH, HOME: home, PROBE_LOG: join(out, 'probe.log') }, restart: 'always', max_restarts: 10, enabled: true, stop_timeout_ms: 8000 };
  const cfgFile = join(root, 'app.json');
  const fake171 = join(src, 'tests/helpers/update-fake-app.js');
  mkdirSync(join(src, 'tests/helpers'), { recursive: true });
  copyFileSync(FAKE_APP, fake171);
  const launch = `if grep -q '<string>${installedVersion}</string>' "${app}/Contents/Info.plist"; then exec "${process.execPath}" "${fake171}" "${cfgFile}"; else exec "${process.execPath}" "${FAKE_APP}" "${cfgFile}"; fi`;
  writeFileSync(cfgFile, JSON.stringify({ app, out, env, spec, modes: {}, launch, healthTimeoutS: 60, profile }));

  const appEnv = { ...env, OPERATOR_BUNDLED_DAEMON: join(app, 'Contents/Helpers/operatord') };
  let core = await startCore171({ env: appEnv, spec });
  assert.equal(core.available, true, core.reason);
  const pending = await core.owner.call('task.create', { kind: 'note', goal: 'pay the electricity bill' });
  const appProcess = spawn('sleep', ['600'], { stdio: 'ignore' });
  const updater = new Updater171({ app, env: appEnv, core: () => core, waitPids: [appProcess.pid], launchCommand: launch, healthTimeoutS: 60, profile, idleMs: async () => null, minUserIdleMs: 0 });
  updater.extensionId = EXT;
  updater.on('restart', () => { core?.close(); core = null; appProcess.kill('SIGTERM'); });
  t.after(async () => {
    appProcess.kill('SIGKILL');
    for (const n of readdirSync(out).filter((n) => n.startsWith('pid-'))) { try { process.kill(Number(n.slice(4)), 'SIGKILL'); } catch { /* gone */ } }
    core?.close();
    const bundled = join(app, 'Contents/Helpers/operatord');
    await stopDaemon({ env, paths: daemonPaths(env), ...(existsSync(bundled) ? { binary: bundled } : {}), timeoutMs: 20000 }).catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });

  await updater.init();
  // The reported behaviour, in the shipped code: with the next release blocked, it says "up to date".
  const stuck = await updater.check({ manual: true });
  assert.equal(stuck.state, 'up_to_date');
  assert.ok(!feed.requests.some((r) => /199/.test(r.url) && r.url !== '/manifest.json'), 'the blocked build is not downloaded');

  // 18.0.1 is published (a new build, so it is not on the blocked list).
  const fixed = join(root, 'build-200/Operator.app');
  makeBundle(fixed, { version: '18.0.1', build: 200, daemon: newCore, publicKey: feed.keys.public, feed: feed.feed });
  if (MAC) signBundle(fixed, identity);
  feed.publish({ archive: zipBundle(fixed, join(root, 'Operator-200.zip')), version: '18.0.1', build: 200 });
  const restarted = new Promise((r) => updater.once('restart', r));
  let st = await updater.check({ manual: true });
  // Installed automatically by default once Operator is idle; otherwise Install Now does.
  assert.ok(['ready', 'installing'].includes(st.state), `${installedVersion} staged 18.0.1: ${st.error || st.state}`);
  assert.equal(JSON.parse(readFileSync(paths.history, 'utf8')).find((e) => e.event === 'downloaded')?.to?.build, 200);
  if (st.state === 'ready') st = await updater.install({ force: true });
  await restarted;

  // 18.0.1 started from the swapped bundle, passed its checks and committed.
  const report = await until(() => readdirSync(out).filter((n) => n.startsWith('app-200-')).map((n) => JSON.parse(readFileSync(join(out, n), 'utf8')))[0], { timeoutMs: 120000, everyMs: 200, message: '18.0.1 to report' });
  assert.equal(report.verify, true);
  assert.equal(report.result.ok, true, JSON.stringify(report.result.checks));
  await until(() => { try { return readFileSync(join(paths.txn, 'status'), 'utf8').trim() === 'committed'; } catch { return false; } }, { message: 'committed' });
  const installed = await readBundle(app);
  assert.deepEqual([installed.version, installed.build], ['18.0.1', 200]);

  // The data, settings and browser profile are there; 18.0.1's updater reports nothing blocked.
  const v18 = await startCore({ env: { ...env, OPERATOR_BUNDLED_DAEMON: join(app, 'Contents/Helpers/operatord') }, spec });
  t.after(() => v18.close());
  assert.equal(v18.available, true, v18.reason);
  assert.equal((await v18.owner.call('task.get', { id: pending.id })).goal, 'pay the electricity bill');
  assert.equal(JSON.parse(readFileSync(join(home, '.operator/settings.json'), 'utf8')).model, 'kept');
  assert.equal(readFileSync(join(profile, 'Cookies'), 'utf8'), 'session=kept');
  const now = new Updater({ app, env, waitPids: [] });
  await now.init();
  const after = await now.check({ manual: true });
  assert.equal(after.state, 'up_to_date', JSON.stringify(after));
  assert.equal(after.blocked, null);
});
