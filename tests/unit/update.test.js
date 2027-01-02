// The updater's pure parts: signatures, the manifest and which build is chosen, versions, the
// resumable download against a real HTTP server, idleness and the settings store.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archiveMessage, generateKeys, keyId, publicFromPrivate, signBytes, verifyBytes } from '../../apps/desktop/update/crypto.js';
import { addRelease, fetchManifest, selectUpdate, signArchive, signManifest, verifyManifest } from '../../apps/desktop/update/manifest.js';
import { bumpPatch, compareOs, compareVersions } from '../../apps/desktop/update/version.js';
import { parsePlist, renderPlist } from '../../apps/desktop/update/plist.js';
import { DownloadError, downloadUpdate, sha256File } from '../../apps/desktop/update/download.js';
import { checkIdle, userIdleMs } from '../../apps/desktop/update/idle.js';
import { UpdateStore, updatePaths } from '../../apps/desktop/update/store.js';
import { codeSignature, installBlocker, verifyBundle } from '../../apps/desktop/update/bundle.js';
import { decide, readTxn } from '../../apps/desktop/update/health.js';
import { BUNDLE_ID, makeBundle, startFeed } from '../helpers/update-fixtures.js';

const keys = generateKeys();
const tmp = () => mkdtempSync(join(tmpdir(), 'opu-unit-'));

test('signatures: a key pair round-trips, any change to the bytes or key fails', () => {
  assert.equal(publicFromPrivate(keys.private), keys.public);
  const sig = signBytes('hello', keys.private);
  assert.equal(verifyBytes('hello', sig, keys.public), true);
  assert.equal(verifyBytes('hellO', sig, keys.public), false);
  assert.equal(verifyBytes('hello', sig, generateKeys().public), false);
  assert.equal(verifyBytes('hello', 'not base64!!', keys.public), false);
  assert.equal(verifyBytes('hello', sig.slice(0, -4), keys.public), false);
  assert.throws(() => signBytes('x', 'c2hvcnQ='), /32 bytes/);
  assert.equal(keyId(keys.public).length, 16);
  // An archive signature binds the build and platform: it cannot vouch for another build.
  const m = { platform: 'mac-arm64', build: 7, size: 10, sha256: 'a'.repeat(64) };
  const s = signBytes(archiveMessage(m), keys.private);
  assert.equal(verifyBytes(archiveMessage({ ...m, build: 8 }), s, keys.public), false);
  assert.equal(verifyBytes(archiveMessage({ ...m, platform: 'mac-x64' }), s, keys.public), false);
});

const asset = (build, extra = {}) => {
  const a = { url: `https://x/${build}.zip`, size: 100, sha256: 'b'.repeat(64) };
  return { 'mac-arm64': { ...a, signature: signArchive({ platform: 'mac-arm64', build, size: a.size, sha256: a.sha256 }, keys.private), ...extra } };
};
const rel = (build, channel = 'stable', extra = {}) => ({ product: 'p', version: `14.0.${build}`, build, channel, assets: asset(build), ci: { passed: true }, ...extra });

test('the manifest: verified as signed bytes, replays and foreign keys refused', async () => {
  let m = addRelease(null, rel(10));
  m = addRelease(m, rel(11, 'nightly'));
  assert.equal(m.sequence, 2);
  m.key_id = keyId(keys.public);
  const { body, signature } = signManifest(m, keys.private);
  assert.equal(verifyManifest(body, signature, keys.public, { product: 'p' }).releases.length, 2);
  assert.throws(() => verifyManifest(body.replace('14.0.10', '14.0.99'), signature, keys.public), { code: 'bad_signature' });
  assert.throws(() => verifyManifest(body, signature, generateKeys().public), { code: 'bad_signature' });
  assert.throws(() => verifyManifest(body, signature, keys.public, { product: 'other' }), { code: 'wrong_product' });
  const other = generateKeys();
  const foreign = signManifest(m, other.private); // signed by another key but naming ours
  assert.throws(() => verifyManifest(foreign.body, foreign.signature, other.public), /different release key/);
  const notJson = signManifest('x', keys.private);
  assert.throws(() => verifyManifest('{', signBytes('{', keys.private), keys.public), { code: 'bad_manifest' });
  assert.throws(() => verifyManifest(notJson.body, notJson.signature, keys.public), { code: 'bad_manifest' });

  const fetchImpl = async (u) => ({ ok: true, arrayBuffer: async () => Buffer.from(u.endsWith('.sig') ? signature : body) });
  assert.equal((await fetchManifest({ url: 'https://x/m.json', publicKey: keys.public, product: 'p', fetchImpl, previous: 2 })).stale, false);
  assert.equal((await fetchManifest({ url: 'https://x/m.json', publicKey: keys.public, product: 'p', fetchImpl, previous: 3 })).stale, true);
  await assert.rejects(fetchManifest({ url: 'https://x/m.json', publicKey: keys.public, fetchImpl: async () => ({ ok: false, status: 404 }) }), { code: 'unreachable' });
  // A stale signature from a cache: retried once past the cache, then accepted.
  const old = signManifest({ ...m, sequence: 1 }, keys.private);
  const asked = [];
  const cdn = async (u) => { asked.push(u); const fresh = u.includes('?fresh='); return { ok: true, arrayBuffer: async () => Buffer.from(u.includes('.sig') ? (fresh ? signature : old.signature) : body) }; };
  assert.equal((await fetchManifest({ url: 'https://x/m.json', publicKey: keys.public, fetchImpl: cdn })).manifest.sequence, 2);
  assert.equal(asked.filter((u) => u.includes('?fresh=')).length, 2);
});

test('choosing a build: channel, CI, bad builds, minimum build and OS, platform', () => {
  const m = { releases: [rel(10), rel(12, 'nightly'), rel(11), rel(13, 'stable', { ci: { passed: false } }), rel(14, 'stable', { min_build: 11 }), rel(15, 'stable', { min_os: '15.0' })] };
  const pick = (o) => selectUpdate(m, { platform: 'mac-arm64', build: 9, ...o })?.build ?? null;
  assert.equal(pick({ channel: 'stable', os: '14.5' }), 11, 'stable users: stable only; failed CI never; min_build and min_os respected');
  assert.equal(pick({ channel: 'nightly', os: '14.5' }), 12, 'nightly users get nightly and stable');
  assert.equal(pick({ channel: 'stable', os: '15.1' }), 15);
  assert.equal(pick({ channel: 'stable', os: '14.5', build: 11 }), 14, 'build 11 satisfies min_build 11');
  assert.equal(pick({ channel: 'stable', os: '14.5', bad: [11] }), 10, 'a build that failed here is skipped');
  assert.equal(pick({ channel: 'stable', os: '14.5', build: 15 }), null, 'nothing newer');
  assert.equal(pick({ channel: 'stable', os: '14.5', platform: 'mac-x64' }), null, 'no asset for this machine');
  const broken = { releases: [rel(20, 'stable', { assets: { 'mac-arm64': { url: 'u', size: 1, sha256: 'nothex' } } })] };
  assert.equal(selectUpdate(broken, { platform: 'mac-arm64', build: 1 }), null, 'unsigned or malformed assets are ignored');
});

test('addRelease replaces a republished build and keeps a bounded history per channel', () => {
  let m = null;
  for (let b = 1; b <= 30; b++) m = addRelease(m, rel(b, b % 2 ? 'nightly' : 'stable'), { keep: 5 });
  assert.equal(m.releases.filter((r) => r.channel === 'nightly').length, 5);
  assert.equal(m.releases.filter((r) => r.channel === 'stable').length, 5);
  assert.equal(m.releases[0].build, 30);
  m = addRelease(m, { ...rel(30, 'stable'), notes: 'again' }, { keep: 5 });
  assert.equal(m.releases.filter((r) => r.build === 30).length, 1);
  assert.equal(m.releases[0].notes, 'again');
  assert.equal(m.sequence, 31);
});

test('versions, OS versions and Info.plist', () => {
  assert.equal(compareVersions('14.0.10', '14.0.9'), 1);
  assert.equal(compareVersions('14.1.0-nightly.5', '14.1.0'), -1);
  assert.equal(compareVersions('14.1.0-nightly.10', '14.1.0-nightly.9'), 1);
  assert.equal(compareVersions('14.1.0', '14.1.0'), 0);
  assert.throws(() => compareVersions('x', '1.0.0'));
  assert.equal(bumpPatch('14.0.9'), '14.0.10');
  assert.equal(compareOs('14.10', '14.9'), 1);
  assert.equal(compareOs('15', '15.0.0'), 0);
  const p = parsePlist(renderPlist({ CFBundleVersion: '512', Name: 'A & <B>', LSUIElement: true }));
  assert.deepEqual(p, { CFBundleVersion: '512', Name: 'A & <B>', LSUIElement: true });
});

test('download: resumes after a cut, restarts when the server ignores ranges, deletes tampered bytes', { timeout: 30000 }, async (t) => {
  const dir = tmp();
  const feed = await startFeed({ keys });
  t.after(async () => { await feed.close(); rmSync(dir, { recursive: true, force: true }); });
  const file = join(dir, 'Operator.zip');
  writeFileSync(file, Buffer.alloc(300000, 7).map((_, i) => (i * 31) % 251));
  const sha256 = await sha256File(file);
  const archive = { file, size: statSync(file).size, sha256 };
  const a = feed.publish({ archive, version: '14.0.1', build: 5 });
  const dest = join(dir, 'dl', 'u.zip');
  const go = (o = {}) => downloadUpdate({ asset: a, build: 5, platform: Object.keys(feed.manifest.releases[0].assets)[0], dest, publicKey: keys.public, ...o });

  feed.faults.cutAfter = 100000;
  feed.faults.cutHoldMs = 20000;
  const cutWhenArrived = (n) => ({ onProgress: (p) => { if (p * archive.size >= n) feed.cut(); } });
  await assert.rejects(go(cutWhenArrived(100000)), (e) => e instanceof DownloadError && e.code === 'interrupted' && e.retryable);
  assert.ok(statSync(dest + '.part').size >= 100000, 'what arrived is kept');
  const progress = [];
  const r = await go({ onProgress: (p) => progress.push(p) });
  assert.equal(r.resumed, true);
  assert.ok(r.bytes < archive.size);
  assert.ok(progress[0] > 0.3 && progress.at(-1) === 1);
  assert.equal(await sha256File(dest), sha256);
  assert.equal(existsSync(dest + '.part.json'), false);
  // Already downloaded and intact: nothing is fetched again.
  const before = feed.requests.length;
  assert.equal((await go()).bytes, 0);
  assert.equal(feed.requests.length, before);

  // The server ignores the range request: start again from zero.
  rmSync(dest);
  feed.faults.cutAfter = 50000;
  await assert.rejects(go(cutWhenArrived(50000)), { code: 'interrupted' });
  feed.faults.ignoreRange = true;
  const full = await go();
  assert.equal(full.resumed, false);
  assert.equal(await sha256File(dest), sha256);
  feed.faults.ignoreRange = false;

  // Tampered bytes: refused and deleted, nothing left to resume from.
  rmSync(dest);
  feed.faults.tamper = true;
  await assert.rejects(go(), (e) => e.code === 'corrupt' && /checksum/.test(e.message));
  assert.equal(existsSync(dest + '.part'), false);
  assert.equal(existsSync(dest), false);
  feed.faults.tamper = false;

  // A valid file signed for another build is refused.
  await assert.rejects(downloadUpdate({ asset: a, build: 6, platform: 'mac-arm64', dest, publicKey: keys.public }), { code: 'corrupt' });
  // A server error is retryable for 5xx, not for 404.
  await assert.rejects(go({ fetchImpl: async () => ({ status: 503, headers: new Headers() }) }), (e) => e.code === 'network' && e.retryable);
  await assert.rejects(go({ fetchImpl: async () => ({ status: 404, headers: new Headers() }) }), (e) => e.code === 'network' && !e.retryable);
});

test('idle: waits for running tasks, an Autopilot run and the keyboard, unless forced', async () => {
  const owner = (n) => ({ call: async (m, p) => { assert.equal(m, 'task.list'); assert.deepEqual(p.status, ['running', 'waiting']); return Array.from({ length: n }, (_, i) => ({ id: i })); } });
  assert.deepEqual((await checkIdle({ owner: owner(0), idleMs: async () => null })).idle, true);
  assert.match((await checkIdle({ owner: owner(2), idleMs: async () => null })).reason, /2 tasks are running/);
  assert.match((await checkIdle({ owner: owner(0), autopilotBusy: () => true })).reason, /Autopilot/);
  assert.match((await checkIdle({ owner: owner(0), idleMs: async () => 1000, minUserIdleMs: 60000 })).reason, /using the computer/);
  assert.equal((await checkIdle({ owner: owner(3), force: true })).idle, true);
  assert.equal((await checkIdle({ owner: owner(0), autopilotBusy: () => true, force: true })).idle, false, 'a live Autopilot run is never cut off');
  const ioreg = async () => ({ stdout: '| |   "HIDIdleTime" = 125000000000\n' });
  assert.equal(await userIdleMs({ platform: 'darwin', exec: ioreg }), 125000);
  assert.equal(await userIdleMs({ platform: 'linux' }), null);
});

test('store: settings are validated, history and bad builds persist', async (t) => {
  const home = tmp();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = updatePaths({ OPERATOR_HOME: home });
  const s = new UpdateStore(paths);
  assert.deepEqual(await s.settings(), { channel: 'stable', auto: true });
  await s.setSettings({ channel: 'nightly' });
  await assert.rejects(s.setSettings({ channel: 'beta' }), /stable or nightly/);
  assert.deepEqual(await s.settings(), { channel: 'nightly', auto: true });
  for (let i = 0; i < 205; i++) await s.record({ event: 'checked', i });
  const h = await s.history();
  assert.equal(h.length, 200);
  assert.equal(h.at(-1).i, 204);
  await s.markBad(12); await s.markBad(12); await s.markBad(13);
  assert.deepEqual(await s.badBuilds(), [12, 13]);
  writeFileSync(paths.bad, '12\nnot a build\n\n14\n');
  assert.deepEqual(await s.badBuilds(), [12, 14]);
});

test('the outcome of an update is decided once, by whoever is first', async (t) => {
  const home = tmp();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = updatePaths({ OPERATOR_HOME: home });
  const { mkdirSync } = await import('node:fs');
  mkdirSync(paths.txn, { recursive: true });
  writeFileSync(join(paths.txn, 'status'), 'launched\n');
  const [a, b] = await Promise.all([decide(paths, 'committed'), decide(paths, 'failed', 'late')]);
  assert.equal([a, b].filter(Boolean).length, 1);
  const txn = await readTxn(paths);
  assert.equal(txn.status, a ? 'committed' : 'failed');
});

test('bundle checks: identity, build, signature and where Operator runs from', async (t) => {
  const exec = (answers) => async (cmd, args) => {
    const key = [cmd.split('/').pop(), ...args.filter((x) => !x.startsWith('/'))].join(' ');
    const a = answers[key];
    if (a instanceof Error) throw a;
    if (!a) throw Object.assign(new Error('unexpected ' + key), { stderr: '' });
    return a;
  };
  assert.deepEqual(await codeSignature('/A.app', { exec: exec({ 'codesign -dv --verbose=2': { stderr: 'Signature=adhoc\n' } }) }), { adhoc: true, requirement: null, team: null });
  const signed = await codeSignature('/A.app', { exec: exec({
    'codesign -dv --verbose=2': { stderr: 'Authority=Operator Release\nTeamIdentifier=not set\n' },
    'codesign -d -r-': { stdout: 'designated => identifier "dev.anant-x.operator" and certificate leaf = H"abc"\n' },
  }) });
  assert.equal(signed.requirement, 'identifier "dev.anant-x.operator" and certificate leaf = H"abc"');

  assert.match(await installBlocker('/private/var/folders/x/AppTranslocation/1/d/Operator.app'), /temporary copy/);
  assert.match(await installBlocker('/Volumes/Operator/Operator.app'), /disk image/);
  assert.match(await installBlocker('/proc/1/Operator.app'), /cannot replace itself/);
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(await installBlocker(join(dir, 'Operator.app')), null);
  await assert.rejects(verifyBundle(join(dir, 'Missing.app'), { id: 'x' }, { build: 1, version: '1.0.0' }), /missing Contents\/Info.plist/);

  // An update whose core cannot run on this processor says so (not "reports build unknown").
  const next = join(dir, 'Next.app');
  makeBundle(next, { version: '1.0.1', build: 2, daemon: existsSync('/bin/true') ? '/bin/true' : '/usr/bin/true', publicKey: keys.public, feed: 'http://127.0.0.1:1/feed' });
  const current = { id: BUNDLE_ID, path: join(dir, 'Current.app') };
  await assert.rejects(verifyBundle(next, current, { build: 2, version: '1.0.1' }, { platform: 'linux', exec: async () => { throw Object.assign(new Error('spawn ENOEXEC'), { stderr: 'Bad CPU type in executable' }); } }),
    /not built for this Mac's processor/);
  await assert.rejects(verifyBundle(next, current, { build: 2, version: '1.0.1' }, { platform: 'linux', exec: async () => ({ stdout: '{"build":"3","schema":7}' }) }), /reports build 3, not 2/);
});

test('the installer script is valid POSIX shell', async () => {
  const { execFileSync } = await import('node:child_process');
  execFileSync('sh', ['-n', new URL('../../apps/desktop/update/install.sh', import.meta.url).pathname]);
  const text = readFileSync(new URL('../../apps/desktop/update/install.sh', import.meta.url), 'utf8');
  assert.match(text, /^#!\/bin\/sh/);
  assert.doesNotMatch(text, /\[\[|\bfunction\b|\$\{[A-Z_]+\^/, 'no bashisms');
});

test('the app glue: menu commands, status lines, and the panel bridge only for the panel', async (t) => {
  const { createAppUpdater, line } = await import('../../apps/desktop/update/app.js');
  const home = tmp();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const lines = [];
  const app = await createAppUpdater({ env: { HOME: home, OPERATOR_HOME: home }, core: { current: null }, out: (l) => lines.push(l), onRestart: () => {} });
  assert.equal(app.updater.enabled, false, 'running from source: updates are off');
  const parse = (l) => JSON.parse(l.slice('@operator '.length));
  assert.equal(parse(lines[0]).state, 'disabled');
  assert.match(parse(lines[0]).disabled, /runs from source/);
  assert.equal(await app.command('update.status'), true);
  assert.equal(await app.command('show'), false, 'other menu commands are left alone');
  await app.command('update.install');
  assert.equal(parse(lines.at(-1)).type, 'update.error');
  await app.command('update.channel beta');
  assert.match(parse(lines.at(-1)).message, /stable or nightly/);
  await app.command('update.channel nightly');
  assert.equal((await app.updater.store.settings()).channel, 'nightly');
  await app.command('update.history');
  assert.equal(parse(lines.at(-1)).type, 'update.history');
  assert.equal(line('x', { a: 1 }), '@operator {"type":"x","a":1}');

  const frame = { url: () => 'chrome-extension://abc/sidepanel/sidepanel.html' };
  const panel = { mainFrame: () => frame };
  const bridge = app.bridge(panel, frame.url());
  assert.equal((await bridge({ page: panel, frame }, { kind: 'status' })).state, 'disabled');
  await assert.rejects(bridge({ page: {}, frame }, { kind: 'status' }), /Dedicated Operator panel only/);
  await assert.rejects(bridge({ page: panel, frame: { url: () => 'https://evil.example' } }, { kind: 'install' }), /Dedicated Operator panel only/);
  await assert.rejects(bridge({ page: panel, frame }, { kind: 'shell' }), /Unknown update request/);
});
