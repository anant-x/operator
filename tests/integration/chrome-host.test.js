// The Chrome bridge without Chrome: the native-messaging host (apps/chrome/host.js) driven over
// in-memory streams that carry Chrome's real framing, against a real operatord. Covers the
// origin check, pairing (refused while the owner's window is closed, paired once it opens, the
// secret proving the install afterwards), the endpoint the app and agents call, requests from the
// extension into the shared queue and memory, the owner's stop, the core restarting under the
// host, and the Connect Chrome installer (extension copy with the fixed key, launcher, host
// manifest, status, disconnect).
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync, readFileSync, statSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startDaemon, skipWithoutDaemon, until } from '../helpers/daemon.js';
import { CHROME_KEY, EXTENSION_ID, HOST_NAME, extensionIdFromKey } from '../../apps/chrome/identity.js';
import { FrameReader, encode } from '../../apps/chrome/framing.js';
import { Pairings } from '../../apps/chrome/pairing.js';
import { runHost, chromePaths, originId } from '../../apps/chrome/host.js';
import { ChromeConnector, installExtension, nativeHostDirs } from '../../apps/chrome/install.js';

const tmp = (p) => mkdtempSync(join(tmpdir(), p));

/** The extension's end of the port: frames in, frames out, like chrome.runtime.connectNative. */
function fakeExtension({ env, id = EXTENSION_ID, paths = chromePaths(env) } = {}) {
  const toHost = new PassThrough(), fromHost = new PassThrough();
  const got = [];
  const reader = new FrameReader((m) => got.push(m));
  fromHost.on('data', (c) => reader.push(c));
  const done = runHost({ env, argv: ['node', 'host.js', `chrome-extension://${id}/`, '--parent-window=0'], stdin: toHost, stdout: fromHost, paths, retryMs: 100, pairingCheckMs: 200 });
  let rid = 0;
  const ext = {
    got, done,
    send: (m) => toHost.write(encode(m)),
    wait: (pred, message) => until(() => got.find(pred), { timeoutMs: 10000, message }),
    async request(method, params) {
      const id = ++rid;
      ext.send({ type: 'request', id, method, params });
      const r = await ext.wait((m) => m.type === 'response' && m.id === id, `response to ${method}`);
      if (!r.ok) throw Object.assign(Error(r.error.message), { code: r.error.code });
      return r.result;
    },
    /** Answers the host's calls (from operatord) with `handler`. */
    serve(handler) {
      const seen = new Set();
      const tick = setInterval(async () => {
        for (const m of got) {
          if (m.type !== 'call' || seen.has(m.id)) continue;
          seen.add(m.id);
          try { ext.send({ type: 'result', id: m.id, ok: true, result: await handler(m) }); } catch (e) { ext.send({ type: 'result', id: m.id, ok: false, error: { code: e.code || 'failed', message: e.message } }); }
        }
      }, 10);
      return () => clearInterval(tick);
    },
    close: () => toHost.end(),
  };
  return ext;
}

test('identity, framing and pairing', async () => {
  assert.equal(extensionIdFromKey(CHROME_KEY), EXTENSION_ID);
  assert.match(EXTENSION_ID, /^[a-p]{32}$/);
  assert.equal(HOST_NAME, 'dev.anant_x.operator');
  assert.equal(originId(['x', `chrome-extension://${EXTENSION_ID}/`]), EXTENSION_ID);
  assert.equal(originId(['x', 'chrome-extension://not-an-id/']), null);

  const out = [];
  const r = new FrameReader((m) => out.push(m));
  const a = encode({ a: 1 }), b = encode({ b: 'é'.repeat(1000) });
  const both = Buffer.concat([a, b]);
  for (let i = 0; i < both.length; i += 7) r.push(both.subarray(i, i + 7)); // arbitrary chunking
  assert.deepEqual(out, [{ a: 1 }, { b: 'é'.repeat(1000) }]);
  assert.equal(a.readUInt32LE(0), a.length - 4);
  assert.throws(() => encode({ big: 'x'.repeat(1024 * 1024) }), (e) => e.code === 'too_large');
  let err = null;
  const small = new FrameReader(() => {}, { max: 10, onError: (e) => { err = e; } });
  small.push(encode({ more: 'than ten bytes' }));
  assert.ok(err, 'an oversized frame from Chrome is an error');

  const dir = tmp('pair-');
  try {
    let now = 1_000_000;
    const p = new Pairings(dir, { now: () => now });
    await assert.rejects(p.pair('instance-0001'), (e) => e.code === 'not_paired');
    await p.openWindow(60_000);
    const { instance, secret } = await p.pair('instance-0001', { browser: 'Chrome 140' });
    assert.equal(instance, 'instance-0001');
    assert.equal(await p.verify(instance, secret), true);
    assert.equal(await p.verify(instance, secret.slice(0, -2) + 'AA'), false);
    assert.equal(await p.verify('instance-0002', secret), false);
    assert.ok(!readFileSync(join(dir, 'pairings.json'), 'utf8').includes(secret), 'only a hash of the secret is stored');
    assert.equal(statSync(join(dir, 'pairings.json')).mode & 0o777, 0o600);
    now += 61_000;
    assert.equal(await p.windowOpen(), false, 'the window closes by itself');
    assert.deepEqual((await p.list()).map((x) => x.id), ['instance-0001']);
    await p.revoke(instance);
    assert.equal(await p.verify(instance, secret), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the host pairs an install, serves the chrome endpoint and forwards the extension\'s requests', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  const home = tmp('ophome-');
  t.after(async () => { await d.stop(); rmSync(home, { recursive: true, force: true }); });
  const env = { ...process.env, HOME: home, OPERATOR_HOME: home, OPERATOR_DAEMON_DIR: d.dir, OPERATOR_DAEMON_SOCKET: '' };
  const paths = chromePaths(env);
  const owner = await d.client('owner', 'app');
  const agent = await d.client('agent', 'agent-host');

  // A different extension: refused before anything else.
  const stranger = fakeExtension({ env, id: 'a'.repeat(32) });
  stranger.send({ type: 'hello', id: 'a'.repeat(32), version: '17.1.0', instance: 'instance-x1' });
  await stranger.wait((m) => m.type === 'refused', 'refusal');
  await stranger.done;

  // Operator's extension, not paired yet: it waits for the owner's click.
  const ext = fakeExtension({ env });
  t.after(() => ext.close());
  ext.send({ type: 'hello', id: EXTENSION_ID, version: '17.1.0', instance: 'instance-a1', browser: 'Chrome/140', profile: 'Person 1' });
  await ext.wait((m) => m.type === 'unpaired', 'unpaired');
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!ext.got.some((m) => m.type === 'welcome'), 'nothing happens before the owner opens pairing');
  assert.deepEqual(await owner.call('endpoint.list'), []);
  await assert.rejects(ext.request('task.list', {}), (e) => e.code === 'not_paired');

  await new Pairings(paths.dir).openWindow();
  const paired = await ext.wait((m) => m.type === 'paired', 'paired');
  assert.equal(paired.instance, 'instance-a1');
  assert.ok(paired.secret.length >= 40);
  await ext.wait((m) => m.type === 'welcome', 'welcome');
  await ext.wait((m) => m.type === 'status' && m.core === 'connected', 'core connected');
  const stop = ext.serve(async (m) => {
    if (m.method === 'tabs.list') return { tabs: [{ id: 7, url: 'https://lms.example.test/courses', title: 'Courses' }], role: m.role, effect: m.effect };
    if (m.method === 'page.act') throw Object.assign(Error('Operator is not allowed on this site.'), { code: 'not_authorized' });
    return { echo: m.params };
  });
  t.after(stop);

  // The app (owner) and an agent call the browser through operatord.
  const ep = await until(async () => (await owner.call('endpoint.list')).find((e) => e.name === 'chrome'), { message: 'chrome endpoint' });
  assert.equal(ep.info.extension_id, EXTENSION_ID);
  assert.equal(ep.info.instance, 'instance-a1');
  const tabs = await agent.callEndpoint('chrome', 'tabs.list', {}, { effect: 'read' });
  assert.deepEqual([tabs.tabs[0].id, tabs.role, tabs.effect], [7, 'agent', 'read']);
  assert.equal((await owner.callEndpoint('chrome', 'tabs.list', {}, { effect: 'read' })).role, 'owner');
  await assert.rejects(agent.callEndpoint('chrome', 'page.act', { tab: 7 }), (e) => e.code === 'not_authorized');

  // The extension queues work into Operator's shared queue and reads it back.
  const task = await ext.request('task.create', { goal: 'Summarize my open assignments', kind: 'shell', requirements: { capabilities: ['shell'] } });
  const stored = await owner.call('task.get', { id: task.id });
  assert.equal(stored.kind, 'browser', 'the extension can only queue browser work');
  assert.equal(stored.source, 'chrome');
  assert.deepEqual(stored.requirements.capabilities, ['chrome']);
  assert.ok((await ext.request('task.list', {})).some((x) => x.id === task.id));
  await assert.rejects(ext.request('memory.merge', {}), (e) => e.code === 'forbidden');
  await assert.rejects(ext.request('control.halt', {}), (e) => e.code === 'forbidden');

  // Unified memory: the extension's memories become Operator's.
  assert.deepEqual(await ext.request('memory.import', { records: [{ id: 'm1', text: 'Prefers replies under three sentences', type: 'preference' }, { id: 'bad' }] }), { imported: 1 });
  const found = await owner.call('memory.search', { query: 'three sentences' });
  assert.ok(found.some((m) => m.id === 'mem_chrome_m1' && m.source === 'chrome'), JSON.stringify(found));

  // The owner's stop reaches the extension; calls that act are refused, reads pass.
  await owner.call('control.halt', { reason: 'test' });
  await ext.wait((m) => m.type === 'control' && m.halted, 'halt notice');
  await assert.rejects(agent.callEndpoint('chrome', 'page.click', {}), (e) => e.code === 'halted');
  await agent.callEndpoint('chrome', 'tabs.list', {}, { effect: 'read' });
  await owner.call('control.resume', {});
  await ext.wait((m) => m.type === 'control' && m.halted === null, 'resume notice');

  // The core restarts under the host: the endpoint comes back by itself.
  await d.kill();
  await ext.wait((m) => m.type === 'status' && m.core === 'reconnecting', 'reconnecting status');
  await d.restart();
  const owner2 = await d.client('owner', 'app2');
  await until(async () => (await owner2.call('endpoint.list').catch(() => [])).some((e) => e.name === 'chrome'), { timeoutMs: 15000, message: 'endpoint back after restart' });
  assert.equal((await owner2.callEndpoint('chrome', 'tabs.list', {}, { effect: 'read' })).tabs[0].id, 7);

  // A second connection proves itself with the secret; no pairing window needed.
  await new Pairings(paths.dir).closeWindow();
  ext.close();
  await ext.done;
  await until(async () => !(await owner2.call('endpoint.list')).some((e) => e.name === 'chrome'), { message: 'endpoint gone when Chrome closes the port' });
  const again = fakeExtension({ env });
  again.send({ type: 'hello', id: EXTENSION_ID, version: '17.1.0', instance: 'instance-a1', secret: paired.secret });
  await again.wait((m) => m.type === 'welcome', 'welcome with the secret');
  assert.ok(!again.got.some((m) => m.type === 'unpaired'));
  await until(async () => (await owner2.call('endpoint.list')).some((e) => e.name === 'chrome'), { message: 'endpoint back with the secret' });

  // The owner disconnects this browser in the app: the live connection ends at once, not at
  // Chrome's next restart, and nothing more reaches the browser.
  await new Pairings(paths.dir).revoke('instance-a1');
  await again.wait((m) => m.type === 'unpaired' && m.revoked, 'revocation notice');
  await again.done;
  await until(async () => !(await owner2.call('endpoint.list')).some((e) => e.name === 'chrome'), { message: 'endpoint gone after the pairing was revoked' });
  await assert.rejects(owner2.callEndpoint('chrome', 'tabs.list', {}, { effect: 'read' }));
  again.close();

  // A wrong (or revoked) secret is just an unpaired install again.
  const wrong = fakeExtension({ env });
  wrong.send({ type: 'hello', id: EXTENSION_ID, version: '17.1.0', instance: 'instance-a1', secret: 'x'.repeat(43) });
  await wrong.wait((m) => m.type === 'unpaired', 'unpaired with a wrong secret');
  wrong.close();
  await wrong.done;
  assert.ok(existsSync(paths.log));
  assert.ok(!readFileSync(paths.log, 'utf8').includes(paired.secret), 'the log never holds the secret');
});

test('Connect Chrome installs the extension copy, launcher and host manifest, and disconnect removes them', async () => {
  const home = tmp('ophome-');
  try {
    const nm = [join(home, 'Chrome/NativeMessagingHosts'), join(home, 'Chromium/NativeMessagingHosts')];
    mkdirSync(join(home, 'Chromium'), { recursive: true });
    const env = { HOME: home, OPERATOR_HOME: join(home, '.operator'), OPERATOR_DAEMON_DIR: join(home, 'daemon'), OPERATOR_CHROME_NM_DIRS: nm.join(':'), OPERATOR_CHROME_EXTENSION_DIR: join(home, 'Operator/Chrome Extension') };
    assert.deepEqual(nativeHostDirs({ env }), nm);
    assert.ok(nativeHostDirs({ platform: 'darwin', home: '/Users/x', env: {} })[0].endsWith('Library/Application Support/Google/Chrome/NativeMessagingHosts'));
    assert.ok(nativeHostDirs({ platform: 'linux', home: '/home/x', env: {} })[0].endsWith('.config/google-chrome/NativeMessagingHosts'));

    const opened = [];
    const c = new ChromeConnector({ env, platform: 'linux', home, version: '17.1.0', node: process.execPath, opener: async (a) => opened.push(a) });
    const s = await c.connect({ open: false });
    assert.equal(s.installed, true);
    assert.equal(s.connected, false);
    assert.ok(s.pairing_until > Date.now());
    assert.equal(s.steps.length, 3);
    assert.equal(opened.length, 0);

    const manifest = JSON.parse(readFileSync(join(nm[0], `${HOST_NAME}.json`), 'utf8'));
    assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${EXTENSION_ID}/`]);
    assert.equal(manifest.type, 'stdio');
    assert.equal(manifest.name, HOST_NAME);
    assert.ok(existsSync(join(nm[1], `${HOST_NAME}.json`)), 'Chromium gets the manifest too when it is installed');
    const launcher = readFileSync(manifest.path, 'utf8');
    assert.equal(statSync(manifest.path).mode & 0o777, 0o700);
    assert.match(launcher, /^#!\/bin\/sh/);
    assert.ok(launcher.includes(`export OPERATOR_HOME='${env.OPERATOR_HOME}'`));
    assert.ok(launcher.includes(`exec '${process.execPath}' '`) && launcher.includes('apps/chrome/host.js'));

    const ext = JSON.parse(readFileSync(join(env.OPERATOR_CHROME_EXTENSION_DIR, 'manifest.json'), 'utf8'));
    assert.equal(ext.key, CHROME_KEY);
    assert.equal(ext.version, '17.1.0');
    assert.ok(ext.permissions.includes('nativeMessaging'), 'the extension asks for native messaging');
    const bundled = JSON.parse(readFileSync(new URL('../../apps/extension/manifest.json', import.meta.url), 'utf8'));
    assert.equal(bundled.key, undefined, 'the copy bundled in the app keeps its path-derived ID');
    const cfg = JSON.parse(readFileSync(join(env.OPERATOR_HOME, 'chrome/host.json'), 'utf8'));
    assert.deepEqual(cfg.extension_ids, [EXTENSION_ID]);
    assert.equal(cfg.extension_dir, env.OPERATOR_CHROME_EXTENSION_DIR);

    // An app update refreshes the copy (and the extension reloads itself from it).
    writeFileSync(join(env.OPERATOR_CHROME_EXTENSION_DIR, 'stale.txt'), 'old');
    const c2 = new ChromeConnector({ env, platform: 'linux', home, version: '17.2.0', node: process.execPath });
    assert.deepEqual(await c2.refresh(), { refreshed: true, extension_updated: true });
    assert.equal(JSON.parse(readFileSync(join(env.OPERATOR_CHROME_EXTENSION_DIR, 'manifest.json'), 'utf8')).version, '17.2.0');
    assert.ok(!existsSync(join(env.OPERATOR_CHROME_EXTENSION_DIR, 'stale.txt')), 'the copy is replaced whole');
    assert.deepEqual(await c2.refresh(), { refreshed: true, extension_updated: false });

    const after = await c2.disconnect();
    assert.equal(after.installed, false);
    assert.ok(!existsSync(join(nm[0], `${HOST_NAME}.json`)));
    assert.deepEqual(await c2.refresh(), { refreshed: false }, 'nothing comes back by itself after a disconnect');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('installExtension never leaves a half-written copy', async () => {
  const dir = tmp('extcopy-');
  try {
    const dest = join(dir, 'Chrome Extension');
    await installExtension({ dest, version: '17.1.0-beta.2' });
    const m = JSON.parse(readFileSync(join(dest, 'manifest.json'), 'utf8'));
    assert.equal(m.version, '17.1.0');
    assert.equal(m.version_name, '17.1.0-beta.2');
    assert.ok(!existsSync(`${dest}.new`) && !existsSync(`${dest}.old`));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
