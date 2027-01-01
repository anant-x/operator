// v18 installation manager with fake Operator bundles on disk and fake running copies (real
// processes started from inside those bundles). Checks the decisions (canonical copy, whether
// this copy may own the core, what the record says) and the resulting state of each repair:
// archived copies are moved, never deleted, and only verified Operator processes are signalled.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { InstallManager, classifyProcess, locationOf, programArguments, BUNDLE_ID } from '../../apps/desktop/install/manager.js';
import { placeSleeper, sleeperArgs } from '../helpers/sleeper.js';

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function world(t) {
  const base = mkdtempSync('/tmp/opi-');
  const home = join(base, 'home');
  const roots = { applications: join(base, 'Applications'), userApplications: join(home, 'Applications'), downloads: join(home, 'Downloads'), desktop: join(home, 'Desktop') };
  for (const d of Object.values(roots)) mkdirSync(d, { recursive: true });
  const procs = [];
  t.after(() => { for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* gone */ } } rmSync(base, { recursive: true, force: true }); });
  /** A bundle with the files the updater requires, an executable and a node helper (copies of sleep; tests/helpers/sleeper.js). */
  const app = (dir, name, version, build, { id = BUNDLE_ID } = {}) => {
    const p = join(dir, name);
    for (const sub of ['Contents/MacOS', 'Contents/Helpers', 'Contents/Resources/apps/desktop/update', 'Contents/Resources/apps/core', 'Contents/Resources/apps/extension']) mkdirSync(join(p, sub), { recursive: true });
    writeFileSync(join(p, 'Contents/Info.plist'), `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleShortVersionString</key><string>${version}</string><key>CFBundleVersion</key><string>${build}</string></dict></plist>`);
    for (const f of ['Contents/MacOS/Operator', 'Contents/Helpers/node', 'Contents/Helpers/operatord']) placeSleeper(join(p, f));
    for (const f of ['Contents/Resources/update.json', 'Contents/Resources/package.json', 'Contents/Resources/apps/desktop/start.js', 'Contents/Resources/apps/desktop/update/install.sh', 'Contents/Resources/apps/core/host.js', 'Contents/Resources/apps/extension/manifest.json']) writeFileSync(join(p, f), '{}');
    return p;
  };
  /** Runs a bundle's executable so it shows up in ps like a running copy. */
  const launch = async (bundle, exe = 'Contents/MacOS/Operator', args = sleeperArgs(300)) => {
    const p = spawn(join(bundle, exe), args, { stdio: 'ignore' });
    procs.push(p);
    await sleep(150);
    return p;
  };
  const manager = (self, extra = {}) => new InstallManager({ env: {}, self, home, operatorHome: join(home, '.operator'), platform: 'linux', roots, mdfind: false, ...extra });
  return { base, home, roots, app, launch, manager, procs };
}

test('locations, process roles and login item arguments are recognised', () => {
  const roots = { applications: '/Applications', userApplications: '/Users/a/Applications', downloads: '/Users/a/Downloads', desktop: '/Users/a/Desktop' };
  const at = (p) => locationOf(p, { home: '/Users/a', roots });
  assert.equal(at('/Applications/Operator.app'), 'applications');
  assert.equal(at('/Users/a/Applications/Operator.app'), 'user_applications');
  assert.equal(at('/Users/a/Downloads/Operator.app'), 'downloads');
  assert.equal(at('/Users/a/Downloads/Operator 17.1/Operator.app'), 'downloads');
  assert.equal(at('/private/var/folders/x/T/AppTranslocation/1A2B/d/Operator.app'), 'translocated');
  assert.equal(at('/Volumes/Operator/Operator.app'), 'disk_image');
  assert.equal(at('/Applications/Tools/Operator.app'), 'other');
  assert.deepEqual(classifyProcess('/Applications/Operator.app/Contents/MacOS/Operator --background'), { app: '/Applications/Operator.app', role: 'app', executable: '/Applications/Operator.app/Contents/MacOS/Operator' });
  assert.equal(classifyProcess('/Users/a/Downloads/Operator.app/Contents/Helpers/node /Users/a/Downloads/Operator.app/Contents/Resources/apps/desktop/shell.js').role, 'host');
  assert.equal(classifyProcess('/Applications/Operator.app/Contents/Helpers/node /Applications/Operator.app/Contents/Resources/apps/core/host.js').role, 'agent_host');
  assert.equal(classifyProcess('/Applications/Operator.app/Contents/Helpers/operatord run --dir /x').role, 'daemon');
  assert.equal(classifyProcess('/usr/local/bin/Operator'), null, 'a process merely named Operator is not a copy of the app');
  assert.equal(classifyProcess('/Applications/Operator.app.archived/Contents/MacOS/Operator'), null);
  assert.deepEqual(programArguments('<key>ProgramArguments</key>\n<array><string>/A &amp; B/Operator.app/Contents/MacOS/Operator</string><string>--background</string></array>'), ['/A & B/Operator.app/Contents/MacOS/Operator', '--background']);
});

test('the copy in Applications is canonical; a Downloads copy of the same or an older version may not own the core', async (t) => {
  const w = world(t);
  const installed = w.app(w.roots.applications, 'Operator.app', '18.0.0', 100);
  const download = w.app(w.roots.downloads, 'Operator.app', '17.1.0', 95);
  const m = w.manager(download);
  const a = await m.assess();
  assert.equal(a.canonical, installed);
  assert.equal(a.mayOwn, false);
  const p = a.problems.find((x) => x.id === 'not_canonical');
  assert.ok(p, JSON.stringify(a.problems));
  assert.equal(p.repair.id, 'open_canonical');
  assert.equal(p.repair.target, installed);
  // It does not record itself as the installation.
  const r = await m.writeRecord();
  assert.equal(r.written, false);
  assert.match(r.reason, /installed/);
  // The installed copy records itself.
  const own = await w.manager(installed).writeRecord();
  assert.equal(own.written, true);
  assert.equal(JSON.parse(readFileSync(join(w.home, '.operator/install/current.json'), 'utf8')).app, installed);
});

test('a newer copy in Downloads may own the core and offers to install itself, archiving the old copy', async (t) => {
  const w = world(t);
  const old = w.app(w.roots.applications, 'Operator.app', '16.0.0', 40);
  const fresh = w.app(w.roots.downloads, 'Operator.app', '18.0.0', 100);
  const m = w.manager(fresh);
  const a = await m.assess();
  assert.equal(a.mayOwn, true);
  const p = a.problems.find((x) => x.id === 'newer_than_installed');
  assert.equal(p.repair.id, 'install_self');
  assert.equal(p.repair.consequential, true);
  await assert.rejects(m.installSelf(), /confirmation/);
  const r = await m.installSelf({ confirm: true });
  assert.equal(r.installed, join(w.roots.applications, 'Operator.app'));
  assert.equal((await m.bundle(r.installed)).version, '18.0.0');
  // The old copy was moved into the archive with a manifest, not deleted.
  assert.ok(existsSync(r.archived.archived));
  assert.equal(r.archived.original, old);
  assert.equal(r.archived.version, '16.0.0');
  assert.equal(existsSync(join(r.archived.archived, 'Contents/MacOS/Operator')), true);
});

test('duplicates are reported with the right repair; a running copy must be quit before it is archived', async (t) => {
  const w = world(t);
  const installed = w.app(w.roots.applications, 'Operator.app', '18.0.0', 100);
  const v16 = w.app(w.roots.userApplications, 'Operator.app', '16.0.0', 40);
  const v17 = w.app(w.roots.downloads, 'Operator 17.1.app', '17.1.0', 95);
  const running = await w.launch(v17);
  const m = w.manager(installed);
  const a = await m.assess();
  const dup16 = a.problems.find((p) => p.id === `duplicate:${v16}`);
  const dup17 = a.problems.find((p) => p.id === `duplicate:${v17}`);
  assert.equal(dup16.repair.id, 'archive');
  assert.equal(dup17.repair.id, 'quit_instance');
  assert.equal(dup17.repair.target, running.pid);
  assert.ok(a.instances.some((i) => i.pid === running.pid && i.role === 'app' && i.app === v17));
  await assert.rejects(m.archive(v17, { confirm: true }), /running/);
  assert.ok(existsSync(v17), 'a running copy is not moved');
  const q = await m.quitInstance(running.pid, { confirm: true });
  assert.equal(q.quit, true);
  const arch = await m.archive(v17, { confirm: true });
  assert.equal(existsSync(v17), false);
  assert.ok(existsSync(arch.archived) && arch.archived.endsWith('.app.archived'), 'renamed so it is no longer an app bundle');
  assert.deepEqual((await m.archived()).map((x) => x.original), [v17]);
  // And it can be put back.
  await m.restore(arch.id);
  assert.ok(existsSync(join(v17, 'Contents/Info.plist')));
});

test('only verified Operator processes are signalled', async (t) => {
  const w = world(t);
  const installed = w.app(w.roots.applications, 'Operator.app', '18.0.0', 100);
  // Same executable name, but the bundle is someone else's app.
  const impostor = w.app(w.roots.downloads, 'Operator.app', '1.0.0', 1, { id: 'com.example.other' });
  const p1 = await w.launch(impostor);
  // A program named Operator outside any bundle.
  mkdirSync(join(w.base, 'bin'));
  const p2 = spawn(join(w.base, 'bin', 'Operator'), placeSleeper(join(w.base, 'bin', 'Operator'), 300), { stdio: 'ignore' });
  w.procs.push(p2);
  // The shared daemon of another copy.
  const v17 = w.app(w.roots.userApplications, 'Operator.app', '17.1.0', 95);
  const p3 = await w.launch(v17, 'Contents/Helpers/operatord');
  const m = w.manager(installed);
  await assert.rejects(m.quitInstance(p1.pid, { confirm: true }), /not an Operator bundle/);
  await assert.rejects(m.quitInstance(p2.pid, { confirm: true }), /not a running copy of Operator/);
  await assert.rejects(m.quitInstance(p3.pid, { confirm: true }), /managed separately/);
  await assert.rejects(m.quitInstance(process.pid, { confirm: true }), /cannot be quit/);
  await assert.rejects(m.archive(impostor, { confirm: true }), /not a copy of Operator/);
  // Nor is another app reported as a second Operator (on a Mac, every running app matches the process pattern).
  const { problems } = await m.assess();
  assert.deepEqual(problems.filter((p) => p.kind === 'other_instance').map((p) => p.id), []);
  assert.ok(alive(p1.pid) && alive(p2.pid) && alive(p3.pid), 'nothing was signalled');
  assert.ok(existsSync(impostor));
});

test('a translocated copy records its original in Downloads and is told to move', async (t) => {
  const w = world(t);
  const original = w.app(w.roots.downloads, 'Operator.app', '18.0.0', 100);
  const tdir = join(w.base, 'private/var/folders/xy/T/AppTranslocation/0A1B2C/d');
  mkdirSync(tdir, { recursive: true });
  const translocated = w.app(tdir, 'Operator.app', '18.0.0', 100);
  const m = w.manager(translocated);
  const a = await m.assess();
  assert.equal(a.self.location, 'translocated');
  const p = a.problems.find((x) => x.id === 'translocated');
  assert.equal(p.severity, 'error');
  assert.equal(p.repair.target, original);
  const r = await m.writeRecord();
  assert.equal(r.written, true);
  assert.equal(r.record.app, original, 'the temporary path is never recorded');
  assert.equal(r.record.launched_from, 'translocated');
});

test('Open at login pointing at a moved or temporary copy is repaired to the installed copy', async (t) => {
  const w = world(t);
  const installed = w.app(w.roots.applications, 'Operator.app', '18.0.0', 100);
  const la = join(w.home, 'Library/LaunchAgents');
  mkdirSync(la, { recursive: true });
  writeFileSync(join(la, 'Operator.plist'), '<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>Operator</string><key>ProgramArguments</key><array><string>/private/var/folders/xy/T/AppTranslocation/0A/d/Operator.app/Contents/MacOS/Operator</string><string>--background</string></array><key>RunAtLoad</key><true/></dict></plist>');
  const m = w.manager(installed);
  const a = await m.assess();
  const p = a.problems.find((x) => x.id === 'launch_agent');
  assert.ok(p, JSON.stringify(a.problems));
  assert.equal(p.repair.automatic, true);
  const r = await m.repairLaunchAgent();
  assert.equal(r.changed, true);
  assert.deepEqual(programArguments(readFileSync(join(la, 'Operator.plist'), 'utf8')), [join(installed, 'Contents/MacOS/Operator'), '--background']);
  assert.equal((await m.assess()).problems.some((x) => x.id === 'launch_agent'), false);
});

test('a damaged copy and a stale record are reported', async (t) => {
  const w = world(t);
  const installed = w.app(w.roots.applications, 'Operator.app', '18.0.0', 100);
  rmSync(join(installed, 'Contents/Resources/apps/core/host.js'));
  mkdirSync(join(w.home, '.operator/install'), { recursive: true });
  writeFileSync(join(w.home, '.operator/install/current.json'), JSON.stringify({ app: join(w.roots.downloads, 'Gone.app') }));
  const a = await w.manager(installed).assess();
  assert.deepEqual(a.problems.find((p) => p.id === 'integrity').evidence, ['missing Contents/Resources/apps/core/host.js']);
  assert.equal(a.problems.find((p) => p.id === 'stale_record').repair.automatic, true);
  assert.equal(a.canonical, installed, 'falls back to Applications when the record is stale');
});

// ---- 18.0.1: App Translocation, from the mount table ---------------------------------------------

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { openAfterExit, translocationMounts, translocationOriginal } from '../../apps/desktop/install/manager.js';

/** The manager's commands, with `/sbin/mount` answering as macOS does for a translocated app. */
const withMounts = (text) => { const real = promisify(execFile); return (cmd, args, o) => (cmd === '/sbin/mount' ? Promise.resolve({ stdout: text, stderr: '' }) : real(cmd, args, o)); };
const mountLine = (source, mountpoint) => `${source} on ${mountpoint} (nullfs, local, nodev, nosuid, read-only, nobrowse, mounted by mira)`;

test('the original of a translocated app is read from the mount table', () => {
  const text = [
    '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)',
    mountLine('/Users/mira/Downloads/Operator.app', '/private/var/folders/xy/abc/T/AppTranslocation/0A1B2C3D'),
    mountLine('/Users/mira/Downloads/Other', '/private/var/folders/xy/abc/T/AppTranslocation/9F9F'),
  ].join('\n');
  const mounts = translocationMounts(text);
  assert.equal(mounts.length, 2);
  // The app path macOS runs (with or without /private), and the folder form of the mount.
  assert.equal(translocationOriginal('/private/var/folders/xy/abc/T/AppTranslocation/0A1B2C3D/d/Operator.app', mounts), '/Users/mira/Downloads/Operator.app');
  assert.equal(translocationOriginal('/var/folders/xy/abc/T/AppTranslocation/0A1B2C3D/d/Operator.app', mounts), '/Users/mira/Downloads/Operator.app');
  assert.equal(translocationOriginal('/private/var/folders/xy/abc/T/AppTranslocation/9F9F/d/Operator.app', mounts), '/Users/mira/Downloads/Other/Operator.app');
  assert.equal(translocationOriginal('/Applications/Operator.app', mounts), null);
  assert.equal(translocationOriginal('/private/var/folders/xy/abc/T/AppTranslocation/0A1B2C3D9/d/Operator.app', mounts), null, 'a mount point is matched whole');
});

test('a translocated copy whose original was moved to Applications offers to switch to it (no second problem)', async (t) => {
  const w = world(t);
  const installed = w.app(w.roots.applications, 'Operator.app', '18.0.1', 97);
  const tdir = join(w.base, 'private/var/folders/xy/T/AppTranslocation/0A1B2C/d');
  mkdirSync(tdir, { recursive: true });
  const translocated = w.app(tdir, 'Operator.app', '18.0.1', 97);
  // macOS made it from Downloads; the owner has since moved that copy to Applications in Finder.
  const m = w.manager(translocated, { exec: withMounts(mountLine(join(w.roots.downloads, 'Operator.app'), join(w.base, 'private/var/folders/xy/T/AppTranslocation/0A1B2C'))) });
  const a = await m.assess();
  const p = a.problems.find((x) => x.id === 'translocated');
  assert.equal(p.code, 'translocated_moved');
  assert.equal(p.repair.id, 'open_canonical');
  assert.equal(p.repair.target, installed);
  assert.equal(p.repair.label, 'Switch to the installed Operator');
  assert.ok(p.evidence.some((e) => /no longer there: it was moved/.test(e)), p.evidence.join('\n'));
  assert.equal(a.problems.filter((x) => x.id === 'not_canonical').length, 0, 'one problem, one repair');
  assert.equal(a.mayOwn, false, 'the temporary copy leaves the core and the updates to the installed one');
  const r = await m.writeRecord({ copies: a.copies });
  assert.equal(r.written, false);
  assert.equal(existsSync(join(w.home, '.operator/install/current.json')), false, 'the temporary path is never recorded');
});

test('an Applications copy that macOS still translocates is explained, with Finder as the fix and nothing changed', async (t) => {
  const w = world(t);
  const installed = w.app(w.roots.applications, 'Operator.app', '18.0.1', 97);
  const tdir = join(w.base, 'private/var/folders/xy/T/AppTranslocation/77AA/d');
  mkdirSync(tdir, { recursive: true });
  const translocated = w.app(tdir, 'Operator.app', '18.0.1', 97);
  const m = w.manager(translocated, { exec: withMounts(mountLine(installed, join(w.base, 'private/var/folders/xy/T/AppTranslocation/77AA'))) });
  const a = await m.assess();
  const p = a.problems.find((x) => x.id === 'translocated');
  assert.equal(p.code, 'translocated_installed');
  assert.equal(p.repair.id, 'reveal');
  assert.equal(p.repair.target, installed);
  assert.match(p.owner_action, /In Finder, drag Operator from Applications to the Desktop and back to Applications/);
  assert.doesNotMatch(JSON.stringify(a.problems), /xattr|quarantine -d|spctl|--remove/i, 'no advice to switch off a macOS check');
  // It is the installed copy run from a temporary path: no "switch to" itself, and it owns the core.
  assert.equal(a.problems.filter((x) => x.id === 'not_canonical' || x.repair?.id === 'open_canonical').length, 0);
  assert.equal(a.mayOwn, true);
  // The record names the real copy, not the temporary path.
  const r = await m.writeRecord({ copies: a.copies });
  assert.equal(r.written, true);
  assert.equal(r.record.app, installed);
});

test('a translocated copy from Downloads (not moved yet) points at its original in Finder', async (t) => {
  const w = world(t);
  const original = w.app(join(w.home, 'Desktop'), 'Operator.app', '18.0.1', 97);
  const tdir = join(w.base, 'private/var/folders/xy/T/AppTranslocation/55BB/d');
  mkdirSync(tdir, { recursive: true });
  const translocated = w.app(tdir, 'Operator.app', '18.0.1', 97);
  const m = w.manager(translocated, { exec: withMounts(mountLine(original, join(w.base, 'private/var/folders/xy/T/AppTranslocation/55BB'))) });
  const p = (await m.assess()).problems.find((x) => x.id === 'translocated');
  assert.equal(p.code, 'translocated');
  assert.equal(p.repair.target, original, 'found from the mount table, not only in Downloads');
  assert.match(p.owner_action, /drag Operator from .*Desktop to Applications in Finder/);
});

test('switching copies opens the installed one only after this app has exited', async (t) => {
  const base = mkdtempSync('/tmp/opi-');
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const opened = join(base, 'opened');
  const fakeOpen = join(base, 'open');
  writeFileSync(fakeOpen, `#!/bin/sh\necho "$1" > "${opened}"\n`, { mode: 0o755 });
  const app = spawn('sleep', ['30'], { stdio: 'ignore' });
  t.after(() => { try { app.kill('SIGKILL'); } catch { /* gone */ } });
  await openAfterExit('/Applications/Operator.app', app.pid, { open: fakeOpen });
  await sleep(1200);
  assert.equal(existsSync(opened), false, 'nothing is opened while this copy runs');
  app.kill('SIGTERM');
  for (let i = 0; i < 50 && !existsSync(opened); i++) await sleep(100);
  assert.equal(readFileSync(opened, 'utf8').trim(), '/Applications/Operator.app');
  // A copy that never exits: the switch gives up instead of opening into it.
  const stuck = spawn('sleep', ['30'], { stdio: 'ignore' });
  t.after(() => { try { stuck.kill('SIGKILL'); } catch { /* gone */ } });
  rmSync(opened);
  await openAfterExit('/Applications/Operator.app', stuck.pid, { open: fakeOpen, waitS: 1 });
  await sleep(2500);
  assert.equal(existsSync(opened), false);
});
