// 18.0.1: an update that fails for a passing reason is retried, never blocked for good, and never
// reported as "up to date"; only a failure confirmed on a fresh unpack blocks a release; Retry
// Update and Repair Updater unblock what an earlier version blocked by mistake (never a release
// blocked for a security reason); two copies of Operator never stage an update at once; there must
// be room to unpack before unpacking; and a failed unpack is recorded with its exit code and output.
// Real parts: operatord builds stamped 100/101, signed bundles on macOS, a signed feed on localhost.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extract, runCaptured } from '../../apps/desktop/update/bundle.js';
import { UpdateFailure, legacyRejectionKind } from '../../apps/desktop/update/failure.js';
import { acquireLock } from '../../apps/desktop/update/lock.js';
import { updatePaths } from '../../apps/desktop/update/store.js';
import { Updater } from '../../apps/desktop/update/updater.js';
import { zipSummary } from '../../apps/desktop/update/zip.js';
import { checkUpdates } from '../../apps/desktop/health/checks.js';
import { daemonVariant, makeBundle, makeSigningIdentity, signBundle, startFeed, zipBundle } from '../helpers/update-fixtures.js';

const skip = process.platform === 'win32' ? 'POSIX only' : false;
const MAC = process.platform === 'darwin';
const VERSIONS = { 100: '14.0.0', 101: '14.1.0' };
let bins = null, identity = null;

function variants(t) {
  if (bins) return bins;
  const v = { 100: daemonVariant({ version: VERSIONS[100], build: 100 }), 101: daemonVariant({ version: VERSIONS[101], build: 101 }) };
  if (Object.values(v).some((b) => !b)) {
    if (process.env.CI) throw Error('could not build operatord variants in CI');
    t.skip('needs a Rust toolchain to build operatord');
    return null;
  }
  return (bins = v);
}

/** A failure like the one an owner's Mac reported: ditto exits 1 part way through. */
const dittoFailure = () => new UpdateFailure('extract', 'temporary', 'extract_failed', 'Unpacking the update failed: ditto exited with code 1: ditto: Couldn\'t read PKZip signature',
  { command: '/usr/bin/ditto -x -k …', exit_code: 1, signal: null, timed_out: false, stderr: 'ditto: Couldn\'t read PKZip signature\n', stdout_bytes: 0, stderr_bytes: 38, duration_ms: 1200 });

/**
 * One Mac: an installed app at build 100 (and optionally a second copy), a feed publishing 101.
 * `wrongCore`: the published 101 bundle carries the 100 core (not what the manifest promised).
 */
async function setup(t, { wrongCore = false, secondCopy = false } = {}) {
  const v = variants(t);
  if (!v) return null;
  const root = mkdtempSync('/tmp/opu-hf-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const feed = await startFeed();
  t.after(() => feed.close());
  if (MAC) identity ??= makeSigningIdentity(mkdtempSync('/tmp/opu-id-'));
  const app = join(root, 'Applications/Operator.app');
  makeBundle(app, { version: VERSIONS[100], build: 100, daemon: v[100], publicKey: feed.keys.public, feed: feed.feed });
  if (MAC) signBundle(app, identity);
  const next = join(root, 'build-101/Operator.app');
  makeBundle(next, { version: VERSIONS[101], build: 101, daemon: wrongCore ? v[100] : v[101], publicKey: feed.keys.public, feed: feed.feed });
  if (MAC) signBundle(next, identity);
  const archive = zipBundle(next, join(root, 'Operator-101.zip'));
  feed.publish({ archive, version: VERSIONS[101], build: 101 });
  let copy = null;
  if (secondCopy) { copy = join(root, 'Downloads/Operator.app'); mkdirSync(join(root, 'Downloads')); cpSync(app, copy, { recursive: true }); }
  const home = join(root, 'h');
  const env = { PATH: process.env.PATH, HOME: home, OPERATOR_HOME: join(home, '.operator') };
  const paths = updatePaths(env);
  mkdirSync(paths.dir, { recursive: true });
  // Automatic install off: these tests are about checking, unpacking and verifying.
  writeFileSync(paths.settings, JSON.stringify({ channel: 'stable', auto: false }));
  let clock = Date.now();
  const make = async (opts = {}, at = app) => {
    const u = new Updater({ app: at, env, waitPids: [], extractRetryDelaysMs: [5, 5], now: () => clock, ...opts });
    await u.init();
    return u;
  };
  const history = () => (existsSync(paths.history) ? JSON.parse(readFileSync(paths.history, 'utf8')) : []);
  const bad = () => (existsSync(paths.bad) ? readFileSync(paths.bad, 'utf8').split('\n').filter(Boolean).map(Number) : []);
  return { root, app, copy, env, paths, feed, archive, make, history, bad, advance: (ms) => { clock += ms; }, get now() { return clock; } };
}

test('a failed unpack is temporary: retried, never blocks the release, and never reads "up to date"', { skip, timeout: 300000 }, async (t) => {
  const s = await setup(t);
  if (!s) return;
  let calls = 0;
  const u = await s.make({ unpack: async (...a) => { if (calls++ < 3) throw dittoFailure(); return extract(...a); } });
  const first = await u.check();
  assert.equal(calls, 3, 'the unpack was tried three times in the check (a fresh folder each time)');
  assert.equal(first.state, 'error');
  assert.notEqual(first.state, 'up_to_date');
  assert.equal(first.available.build, 101);
  assert.deepEqual(first.retry && [first.retry.attempt, first.retry.max, first.retry.stage], [1, 5, 'extract']);
  assert.deepEqual(s.bad(), [], 'a temporary failure never blocks a build');
  const failed = s.history().filter((e) => e.event === 'attempt_failed');
  assert.equal(failed.length, 1);
  // The diagnostics an owner's report needs: the exit code and what ditto printed.
  assert.equal(failed[0].diagnostics.exit_code, 1);
  assert.match(failed[0].diagnostics.stderr, /PKZip/);
  assert.equal(s.history().filter((e) => e.event === 'rejected').length, 0);
  // Health says what happened and that Operator retries; Retry Update is offered.
  const h = checkUpdates(first);
  assert.equal(h.issues[0].code, 'updates.retrying');
  assert.ok(h.issues[0].ladder.includes('updates.retry'));
  // Before the next attempt is due, an automatic check does not try again.
  s.advance(60 * 1000);
  const waiting = await u.check();
  assert.equal(calls, 3);
  assert.equal(waiting.state, 'error');
  assert.ok(waiting.retry.at > s.now);
  // When it is due, it tries again and the update is staged.
  s.advance(5 * 60 * 1000);
  const ok = await u.check();
  assert.equal(ok.state, 'ready', JSON.stringify(ok));
  assert.equal(ok.ready.build, 101);
  assert.ok(existsSync(join(s.paths.staged, '101/Operator.app/Contents/Info.plist')));
  const downloaded = s.history().find((e) => e.event === 'downloaded');
  assert.equal(downloaded.after_attempts, 1);
  assert.deepEqual(JSON.parse(readFileSync(s.paths.state, 'utf8')).attempts, {}, 'the attempt count is cleared once it works');
  assert.ok(!existsSync(s.paths.lock), 'the lock is released');
});

test('retries are bounded: after the last automatic attempt it stops, says blocked, and Retry Update tries again', { skip, timeout: 300000 }, async (t) => {
  const s = await setup(t);
  if (!s) return;
  let failing = true, calls = 0;
  const u = await s.make({ maxAutomaticAttempts: 3, extractRetryDelaysMs: [], unpack: async (...a) => { calls++; if (failing) throw dittoFailure(); return extract(...a); } });
  for (let i = 0; i < 3; i++) { await u.check(); s.advance(9 * 60 * 60 * 1000); }
  const st = u.status();
  assert.equal(st.state, 'blocked');
  assert.equal(st.blocked.build, 101);
  assert.equal(st.blocked.can_retry, true);
  assert.equal(st.blocked.attempts, 3);
  assert.deepEqual(s.bad(), [], 'still not blocked for good');
  // No more automatic attempts; a fresh launch says the same, not "up to date".
  const before = calls;
  await u.check();
  assert.equal(calls, before);
  const relaunched = await (await s.make({ maxAutomaticAttempts: 3, unpack: async () => { calls++; throw dittoFailure(); } })).check();
  assert.equal(relaunched.state, 'blocked');
  assert.equal(calls, before);
  const h = checkUpdates(st);
  assert.equal(h.issues[0].code, 'updates.blocked_temporary');
  assert.deepEqual(h.issues[0].ladder, ['updates.retry', 'updates.repair']);
  // Retry Update: tried again now.
  failing = false;
  const r = await u.retryUpdate();
  assert.equal(r.state, 'ready', JSON.stringify(r));
  assert.equal(r.blocked, null);
});

test('a permanent failure is confirmed on a fresh unpack, blocks only that release, and Retry Update does not unblock it', { skip, timeout: 300000 }, async (t) => {
  const s = await setup(t, { wrongCore: true });
  if (!s) return;
  let calls = 0;
  const u = await s.make({ unpack: async (...a) => { calls++; return extract(...a); } });
  const st = await u.check();
  assert.equal(calls, 2, 'unpacked twice: the failure was confirmed on a fresh unpack');
  assert.equal(st.state, 'blocked');
  assert.notEqual(st.state, 'up_to_date');
  assert.equal(st.blocked.can_retry, false);
  assert.equal(st.blocked.code, 'core_build_mismatch');
  assert.deepEqual(s.bad(), [101]);
  const rejected = s.history().find((e) => e.event === 'rejected');
  assert.equal(rejected.kind, 'permanent');
  assert.equal(rejected.diagnostics.confirmed_on_fresh_unpack, true);
  assert.equal(checkUpdates(st).issues[0].code, 'updates.blocked_permanent');
  const again = await u.retryUpdate();
  assert.equal(again.state, 'blocked');
  assert.deepEqual(s.bad(), [101], 'a release blocked for an integrity reason stays blocked');
  assert.equal(calls, 2);
  const repaired = await u.repair();
  assert.equal(repaired.status.state, 'blocked');
  assert.ok(repaired.findings.some((f) => /Build 101 stays blocked/.test(f)));
  assert.deepEqual(s.bad(), [101]);
});

test('a release that Operator 17.1/18.0.0 blocked after a failed unpack: shown as blocked, and Retry Update or Repair Updater installs it', { skip, timeout: 300000 }, async (t) => {
  const s = await setup(t);
  if (!s) return;
  // What 17.1 leaves after its ditto step failed: the build in bad-builds, the message in the history.
  const legacy = (reason) => {
    writeFileSync(s.paths.bad, '101\n');
    writeFileSync(s.paths.history, JSON.stringify([{ at: new Date().toISOString(), event: 'rejected', to: { version: VERSIONS[101], build: 101 }, reason }]));
  };
  legacy('Command failed: /usr/bin/ditto -x -k /Users/mira/.operator/updates/downloads/Operator-101-darwin-arm64.zip /Users/mira/.operator/updates/staged/101\nditto: /Users/mira/.operator/updates/staged/101/Operator.app/Contents/Resources: No such file or directory\n');
  const u = await s.make();
  const st = await u.check();
  assert.equal(st.state, 'blocked', '17.1 said "up to date" here');
  assert.equal(st.blocked.can_retry, true);
  const r = await u.retryUpdate();
  assert.equal(r.state, 'ready', JSON.stringify(r));
  assert.deepEqual(s.bad(), []);
  assert.ok(s.history().some((e) => e.event === 'unblocked'));

  // Repair Updater does the same, and leaves a release blocked for a signature reason alone.
  rmSync(s.paths.staged, { recursive: true, force: true });
  legacy('The update\'s code signature is invalid: a sealed resource is missing or invalid');
  const v = await s.make();
  assert.equal((await v.check()).state, 'blocked');
  const kept = await v.repair();
  assert.equal(kept.status.state, 'blocked');
  assert.deepEqual(s.bad(), [101]);
  legacy('Command failed: /usr/bin/ditto -x -k a.zip staged/101');
  const w = await s.make();
  const fixed = await w.repair();
  assert.ok(fixed.actions.some((a) => /Unblocked build 101/.test(a)), JSON.stringify(fixed));
  assert.equal(fixed.status.state, 'ready', JSON.stringify(fixed.status));
});

test('two copies of Operator sharing one home never stage the same update at the same time', { skip, timeout: 300000 }, async (t) => {
  const s = await setup(t, { secondCopy: true });
  if (!s) return;
  let inside = 0, overlap = false;
  const slow = async (...a) => { inside++; if (inside > 1) overlap = true; await new Promise((r) => setTimeout(r, 400)); try { return await extract(...a); } finally { inside--; } };
  const a = await s.make({ unpack: slow }, s.app);
  const b = await s.make({ unpack: slow }, s.copy);
  const [ra, rb] = await Promise.all([a.check(), b.check()]);
  assert.equal(overlap, false, 'never two unpacks at once');
  const states = [ra.state, rb.state].sort();
  assert.deepEqual(states, ['ready', 'waiting'], JSON.stringify([ra, rb]));
  const waiter = ra.state === 'waiting' ? ra : rb;
  assert.match(waiter.waiting, /another copy of Operator|another Operator process/);
  assert.equal(checkUpdates(waiter).issues[0].code, 'updates.busy');
  assert.deepEqual(s.bad(), []);
  assert.equal(s.history().filter((e) => ['attempt_failed', 'rejected'].includes(e.event)).length, 0);
  // Once the first is done, the other proceeds.
  const later = await (ra.state === 'waiting' ? a : b).check();
  assert.equal(later.state, 'ready');
});

test('storage is checked before unpacking, from the archive\'s own size; waiting for room is not a failed attempt', { skip, timeout: 300000 }, async (t) => {
  const s = await setup(t);
  if (!s) return;
  const zip = await zipSummary(s.archive.file);
  assert.ok(zip.entries > 5 && zip.uncompressed > 0);
  // Room to download, not to unpack.
  const answers = [1e12, 1];
  let calls = 0;
  const u = await s.make({ freeSpace: async () => answers[Math.min(calls++, answers.length - 1)], unpack: async () => { throw Error('must not unpack without room'); } });
  const st = await u.check();
  assert.equal(st.state, 'waiting');
  assert.match(st.waiting, /unpacking the update/);
  assert.equal(checkUpdates(st).issues[0].code, 'updates.disk');
  assert.ok(readdirSync(s.paths.downloads).some((n) => /^Operator-101-.*\.zip$/.test(n)), 'the verified download is kept for when there is room');
  const failed = s.history().find((e) => e.event === 'check_failed' && e.stage === 'extract');
  assert.ok(failed && failed.need_bytes > zip.uncompressed, JSON.stringify(s.history()));
  assert.equal(s.history().filter((e) => e.event === 'attempt_failed').length, 0);
  assert.equal(JSON.parse(readFileSync(s.paths.state, 'utf8')).attempts, undefined);
});

test('a real unpacking failure is captured whole: exit code, output, sizes, free space (no output limit)', { skip, timeout: 120000 }, async (t) => {
  const s = await setup(t);
  if (!s) return;
  const broken = join(s.root, 'broken.zip');
  cpSync(s.archive.file, broken);
  truncateSync(broken, Math.floor(s.archive.size / 2));
  const dir = join(s.root, 'x');
  const err = await extract(broken, dir).then(() => null, (e) => e);
  assert.ok(err instanceof UpdateFailure, String(err));
  assert.equal(err.stage, 'extract');
  assert.equal(err.kind, 'temporary');
  const d = err.diagnostics;
  assert.notEqual(d.exit_code, 0);
  assert.ok(d.stderr_bytes + d.stdout_bytes > 0, 'the tool said why');
  assert.equal(d.archive_bytes, Math.floor(s.archive.size / 2));
  assert.ok(Number.isFinite(d.free_bytes) && d.free_bytes > 0);
  assert.ok(d.duration_ms >= 0);
  assert.match(err.message, new RegExp(`${MAC ? 'ditto' : 'unzip'} exited with code ${d.exit_code}`));
  // A command that prints more than execFile's 1 MB buffer is not killed for it.
  const loud = await runCaptured(process.execPath, ['-e', 'process.stderr.write("x".repeat(3e6)); process.exitCode = 3']);
  assert.equal(loud.code, 3);
  assert.equal(loud.stderr_bytes, 3e6);
  assert.equal(loud.stderr.length, 16384);
  const slow = await runCaptured(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { timeout: 300 });
  assert.equal(slow.timed_out, true);
});

test('the update lock: a live holder is respected, a dead one is taken over', { skip }, async (t) => {
  const dir = mkdtempSync('/tmp/opu-lock-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'lock');
  const other = spawn('sleep', ['30'], { stdio: 'ignore' });
  t.after(() => other.kill('SIGKILL'));
  writeFileSync(file, JSON.stringify({ pid: other.pid, app: '/Users/mira/Downloads/Operator.app', at: Date.now() }));
  const busy = await acquireLock(file, { app: '/Applications/Operator.app' });
  assert.equal(busy.ok, false);
  assert.equal(busy.holder.app, '/Users/mira/Downloads/Operator.app');
  other.kill('SIGKILL');
  await new Promise((r) => other.on('exit', r));
  const mine = await acquireLock(file, { app: '/Applications/Operator.app' });
  assert.equal(mine.ok, true);
  assert.equal((await acquireLock(file)).ok, false, 'held while this process holds it');
  await mine.release();
  assert.ok(!existsSync(file));
});

test('reasons recorded by earlier versions are read conservatively', () => {
  // Recorded on macOS 26 (Apple silicon) with the published 17.1.0 updater and the published 18.0.0
  // archive: two unpacks into one folder at once, and a volume too small for the unpacked app.
  const observed = [
    'Command failed: /usr/bin/ditto -x -k /tmp/opinv/pub/Operator-v18-mac-arm64.zip /tmp/opinv/x-two-1\nditto: /private/tmp/opinv/x-two-1/Operator.app/Contents: File exists\n',
    'Command failed: /usr/bin/ditto -x -k /tmp/opinv/vol/h-full/.operator/updates/downloads/Operator-96-mac-arm64.zip /tmp/opinv/vol/h-full/.operator/updates/staged/96\nditto: /private/tmp/opinv/vol/h-full/.operator/updates/staged/96/Operator.app/Contents/Helpers/node: No space left on device\nditto: Couldn\'t read pkzip signature.\n',
  ];
  for (const r of observed) assert.equal(legacyRejectionKind(r), 'temporary', r);
  for (const r of ['Command failed: /usr/bin/ditto -x -k a b\nditto: b: No space left on device', 'The update archive does not contain one app.', 'Command failed: /usr/bin/ditto -x -k a b', 'stdout maxBuffer length exceeded', "The update's core reports build unknown, not 96.", 'The update is missing Contents/Helpers/operatord.']) {
    assert.equal(legacyRejectionKind(r), 'temporary', r);
  }
  for (const r of ["The update's code signature is invalid: a sealed resource is missing", 'The update is signed by a different identity than this copy of Operator.', 'The update is for com.example.other, not dev.anant-x.operator.', "The update's database migration fails on a copy of your data: no such table", "The update's core reports build 95, not 96.", '', 'something nobody recorded']) {
    assert.equal(legacyRejectionKind(r), 'permanent', r);
  }
});
