// v18 Chrome connection reliability: the launcher finds the installed app at every start (and
// survives the app moving, never uses a translocated copy, explains itself when nothing can run),
// the host's probe and core diagnostics, heartbeats and the shared configuration over the bridge,
// and Repair Chrome Connection against a real operatord.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync, unlinkSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startDaemon, skipWithoutDaemon, until } from '../helpers/daemon.js';
import { EXTENSION_ID, HOST_NAME } from '../../apps/chrome/identity.js';
import { FrameReader, encode } from '../../apps/chrome/framing.js';
import { runHost, chromePaths, coreProblem } from '../../apps/chrome/host.js';
import { ChromeConnector, launcherScript, BUNDLE_NODE, BUNDLE_HOST } from '../../apps/chrome/install.js';

const tmp = (p) => mkdtempSync(join(tmpdir(), p));

/** A stand-in Operator.app: real Node, a host script that says which copy ran. */
function fakeApp(root, name = 'Operator.app') {
  const app = join(root, name);
  mkdirSync(join(app, 'Contents/Helpers'), { recursive: true });
  mkdirSync(join(app, 'Contents/Resources/apps/chrome'), { recursive: true });
  symlinkSync(process.execPath, join(app, BUNDLE_NODE));
  writeFileSync(join(app, BUNDLE_HOST), 'process.stdout.write(JSON.stringify({ ran: process.env.OPERATOR_CHROME_APP, args: process.argv.slice(2) }))');
  return app;
}
function launch(file, home, args = []) {
  const r = spawnSync('/bin/sh', [file, ...args], { env: { PATH: process.env.PATH, HOME: home }, encoding: 'latin1' });
  return { code: r.status, out: r.stdout };
}
const frame = (raw) => { const n = raw.charCodeAt(0) + raw.charCodeAt(1) * 256; return { n, body: JSON.parse(raw.slice(4, 4 + n)), exact: raw.length === 4 + n }; };

test('the launcher finds the installed app every time, survives a move, never uses a translocated copy, and explains a failure', () => {
  // Not the default temp folder: on a Mac that is /var/folders, where the launcher rightly refuses to run an app.
  const root = mkdtempSync('/tmp/op-launch-');
  try {
    const home = join(root, 'home');
    mkdirSync(join(home, '.operator/install'), { recursive: true });
    const record = (app) => writeFileSync(join(home, '.operator/install/current.json'), JSON.stringify({ app, version: '18.0.0', build: '1' }, null, 2));
    const apps = join(root, 'Applications');
    mkdirSync(apps);
    const file = join(root, 'operator-chrome-host');
    writeFileSync(file, launcherScript({ env: {}, applications: apps }));
    chmodSync(file, 0o700);

    const a = fakeApp(join(root, 'A'));
    record(a);
    let r = launch(file, home, ['chrome-extension://x/']);
    assert.deepEqual(JSON.parse(r.out), { ran: a, args: ['chrome-extension://x/'] });

    // Moved to Applications: the record is stale, the standard location still works.
    mkdirSync(join(root, 'B'));
    renameSync(a, join(apps, 'Operator.app'));
    r = launch(file, home);
    assert.equal(JSON.parse(r.out).ran, join(apps, 'Operator.app'));

    // A translocated copy in the record is never used, even when it exists.
    const trans = fakeApp(join(root, 'private/var/folders/zz/AppTranslocation/ABC/d'));
    record(trans);
    r = launch(file, home);
    assert.equal(JSON.parse(r.out).ran, join(apps, 'Operator.app'));

    // Nothing installed: one native-messaging frame saying why, then a non-zero exit.
    rmSync(join(apps, 'Operator.app'), { recursive: true });
    rmSync(trans, { recursive: true });
    r = launch(file, home);
    assert.equal(r.code, 3);
    const f = frame(r.out);
    assert.equal(f.exact, true, 'a correctly framed message');
    assert.equal(f.body.type, 'launch_failed');
    assert.equal(f.body.code, 'app_missing');
    assert.match(f.body.message, /Repair Chrome Connection/);

    // Written by a translocated copy: its own paths are never baked in.
    const fromTrans = launcherScript({ env: {}, appBundle: '/private/var/folders/x/AppTranslocation/y/Operator.app', node: '/private/var/folders/x/AppTranslocation/y/Operator.app/Contents/Helpers/node', host: '/private/var/folders/x/AppTranslocation/y/Operator.app/Contents/Resources/apps/chrome/host.js' });
    assert.doesNotMatch(fromTrans, /AppTranslocation\/y/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('core problems are explained in words the owner can act on', () => {
  assert.equal(coreProblem(Object.assign(Error('connect ENOENT /x/operatord.sock'), { code: 'ENOENT' })).code, 'not_running');
  assert.equal(coreProblem(Object.assign(Error('bad token'), { code: 'unauthorized' })).code, 'refused');
  assert.equal(coreProblem(Object.assign(Error('timeout'), { code: 'timeout' })).code, 'not_answering');
});

function setup(t, d) {
  const home = tmp('op-chr18-');
  const env = { ...process.env, HOME: home, OPERATOR_HOME: join(home, '.operator'), OPERATOR_CHROME_NM_DIRS: join(home, 'nm'), OPERATOR_CHROME_EXTENSION_DIR: join(home, 'ext'),
    OPERATOR_CHROME_NO_OPEN: '1', ...(d ? { OPERATOR_DAEMON_DIR: d.dir, OPERATOR_DAEMON_SOCKET: '' } : {}) };
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, env };
}

function extensionPort(env) {
  const toHost = new PassThrough(), fromHost = new PassThrough();
  const got = [];
  const reader = new FrameReader((m) => got.push(m));
  fromHost.on('data', (c) => reader.push(c));
  const done = runHost({ env, argv: ['node', 'host.js', `chrome-extension://${EXTENSION_ID}/`], stdin: toHost, stdout: fromHost, paths: chromePaths(env), retryMs: 100, pairingCheckMs: 200 });
  return { got, done, send: (m) => toHost.write(encode(m)), wait: (pred, message) => until(() => got.find(pred), { timeoutMs: 10000, message }), close: () => toHost.end() };
}

test('probe and Repair Chrome Connection: before/after, each step, and the extension reconnecting', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(() => d.stop());
  const { home, env } = setup(t, d);
  const owner = await d.client('owner', 'test-owner');
  const c = new ChromeConnector({ env, platform: 'linux', home, version: '18.0.0', node: process.execPath, owner: () => owner, applications: join(home, 'none') });

  assert.equal((await c.state()).state, 'not_set_up');
  await c.connect({ open: false });
  assert.equal((await c.state()).state, 'waiting_for_extension');
  const p = await c.probe();
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.equal(p.core.reachable, true);

  // Chrome's connection file goes missing (an old version's uninstaller, a cleanup tool), long after setup.
  for (const f of readdirSync(join(home, 'nm'))) unlinkSync(join(home, 'nm', f));
  await c.pairings.closeWindow();
  assert.equal((await c.state()).state, 'manifest_missing');
  const diag = await c.diagnose();
  assert.equal(diag.state, 'manifest_missing');

  // Repair, while the extension (its retry alarm) connects during the wait.
  const repairing = c.repair({ waitMs: 15000, pollMs: 100 });
  await until(() => c.pairings.windowOpen(), { message: 'Repair opened the pairing window' });
  const ext = extensionPort(env);
  t.after(() => ext.close());
  ext.send({ type: 'hello', id: EXTENSION_ID, version: '18.0.0', instance: 'inst-repair', protocol: 2 });
  const r = await repairing;
  assert.equal(r.before.state, 'manifest_missing');
  assert.equal(r.after.state, 'connected', JSON.stringify(r.steps));
  assert.equal(r.fixed, true);
  assert.deepEqual(r.steps.map((s) => [s.id, s.ok]), [['extension', true], ['host', true], ['probe', true], ['pairing', true], ['reconnect', true]]);
  assert.equal(r.steps.find((s) => s.id === 'host').changed, true);

  // Protocol 2: welcome carries the protocol, the shared configuration follows the core, heartbeats answer.
  const welcome = await ext.wait((m) => m.type === 'welcome', 'welcome');
  assert.equal(welcome.protocol, 2);
  await owner.call('config.set', { patch: { providers: { gemini: { model: 'gemini-3.8-flash' } } } });
  const cfg = await ext.wait((m) => m.type === 'config' && m.providers?.gemini?.model === 'gemini-3.8-flash', 'config pushed on change');
  assert.equal(cfg.revision, 1);
  ext.send({ type: 'ping', t: 42 });
  const pong = await ext.wait((m) => m.type === 'pong', 'pong');
  assert.deepEqual([pong.core, pong.t], ['connected', 42]);
  await until(async () => (await c.endpoint())?.info?.last_seen, { message: 'heartbeat recorded on the endpoint' });
  assert.equal((await c.state()).state, 'connected');

  // The core stops: the probe says so in plain words.
  await d.stop();
  const down = await c.probe();
  assert.equal(down.ok, false);
  assert.equal(down.stage, 'core');
  assert.equal(down.code, 'not_running');
});

test('the host tells the extension why the core is unreachable', async (t) => {
  const { env } = setup(t, null);
  env.OPERATOR_DAEMON_DIR = join(env.HOME, 'no-daemon');
  env.OPERATOR_DAEMON_SOCKET = '';
  const paths = chromePaths(env);
  mkdirSync(paths.dir, { recursive: true });
  writeFileSync(paths.config, JSON.stringify({ extension_ids: [EXTENSION_ID] }));
  const { Pairings } = await import('../../apps/chrome/pairing.js');
  const pairings = new Pairings(paths.dir);
  await pairings.openWindow();
  const ext = extensionPort(env);
  t.after(() => ext.close());
  ext.send({ type: 'hello', id: EXTENSION_ID, version: '18.0.0', instance: 'inst-x', protocol: 2 });
  const st = await ext.wait((m) => m.type === 'status' && m.core_detail, 'status with core detail');
  assert.equal(st.core, 'waiting');
  assert.equal(st.core_detail.code, 'not_running');
  assert.match(st.core_detail.message, /Open the Operator app/);
});

test('launcher output from the app writes atomically and keeps manifests stable', async (t) => {
  const { home, env } = setup(t, null);
  const c = new ChromeConnector({ env, platform: 'linux', home, version: '18.0.0', node: process.execPath });
  await c.connect({ open: false });
  const id = () => { const s = statSync(join(home, 'nm', `${HOST_NAME}.json`)); return `${s.mtimeMs} ${s.ino}`; };
  const first = id();
  await new Promise((r) => setTimeout(r, 20));
  await c.refresh();
  assert.equal(id(), first, 'an unchanged manifest is not rewritten');
  assert.ok((await c.manifests()).every((m) => m.ok));
});
