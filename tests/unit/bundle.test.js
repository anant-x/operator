// The Mac app ships a staged copy of the source tree. These tests stage it the way
// scripts/build-mac.sh does and check that the copy is self-contained.
import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, rm, symlink, writeFile, chmod, readFile, realpath } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { stage, ENTRIES, ROOT } from '../../scripts/stage-bundle.js';
import { importClosure } from '../../scripts/import-closure.js';
import { parsePlist } from '../../apps/desktop/update/plist.js';

async function staged(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'op-bundle-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await stage(dir, { nodeModules: false });
  await symlink(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  return dir;
}

test('every import of the app and the agent host resolves inside the staged bundle', async (t) => {
  const dir = await staged(t);
  const { files, missing, packages } = importClosure(ENTRIES.map((e) => join(dir, e)));
  assert.deepEqual(missing, []);
  const outside = files.filter((f) => relative(dir, f).startsWith('..') || relative(dir, f).split(sep)[0] === '');
  assert.deepEqual(outside, []);
  const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
  const declared = new Set([...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {})]);
  assert.deepEqual(packages.filter((p) => !declared.has(p)), [], 'every bare import is a declared package');
  assert.ok(files.some((f) => f.endsWith(join('apps', 'core', 'launch.js'))));
  assert.ok(files.some((f) => f.endsWith(join('packages', 'daemon-client', 'worker.js'))));
  assert.ok(files.some((f) => f.endsWith(join('apps', 'chrome', 'host.js'))), 'the Chrome native-messaging host ships in the app');
  assert.ok(files.some((f) => f.endsWith(join('apps', 'chrome', 'install.js'))), 'Connect Chrome ships in the app');
});

test('the staged core loads on its own and finds the bundled daemon, not the source tree\'s', async (t) => {
  const dir = await staged(t);
  const fake = join(dir, 'operatord');
  await writeFile(fake, '#!/bin/sh\necho 14.0.0\n');
  await chmod(fake, 0o755);
  const script = `
    await import(${JSON.stringify(join(dir, 'apps/core/launch.js'))});
    await import(${JSON.stringify(join(dir, 'apps/core/host.js'))});
    const { HOST_SCRIPT, EXTENSION_SOURCE } = await import(${JSON.stringify(join(dir, 'apps/chrome/install.js'))});
    if (!HOST_SCRIPT.startsWith(${JSON.stringify(dir)}) || !EXTENSION_SOURCE.startsWith(${JSON.stringify(dir)})) throw Error('the Chrome bridge points outside the bundle');
    const { findDaemonBinary } = await import(${JSON.stringify(join(dir, 'packages/daemon-client/index.js'))});
    console.log(JSON.stringify({ bundled: findDaemonBinary({ OPERATOR_BUNDLED_DAEMON: ${JSON.stringify(fake)}, PATH: '' }), none: findDaemonBinary({ PATH: '' }) }));`;
  const out = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: dir, encoding: 'utf8' }).trim().split('\n').at(-1));
  assert.equal(out.bundled, fake);
  assert.equal(out.none, null, 'the staged copy never reaches back into a source checkout');
});

test('the build script stages through stage-bundle.js and ships the app, its runtime and operatord', async () => {
  const sh = await readFile(join(ROOT, 'scripts/build-mac.sh'), 'utf8');
  assert.match(sh, /node scripts\/stage-bundle\.js "\$contents\/Resources"/);
  assert.match(sh, /cp native\/operatord\/target\/release\/operatord "\$contents\/Helpers\/operatord"/);
  // The native app is the bundle's executable, a release build with the interface built in.
  assert.match(sh, /cargo build --release --locked --features custom-protocol --manifest-path native\/app\/Cargo\.toml/);
  assert.match(sh, /cp native\/app\/target\/release\/operator-app "\$contents\/MacOS\/Operator"/);
  const cargo = await readFile(join(ROOT, 'native/app/Cargo.toml'), 'utf8');
  assert.match(cargo, /^custom-protocol = \["tauri\/custom-protocol"\]$/m);
  // A pinned Node, checked against a pinned SHA-256, where the app looks for it.
  assert.match(sh, /bash scripts\/fetch-node\.sh "\$contents\/Helpers\/node"/);
  const fetch = await readFile(join(ROOT, 'scripts/fetch-node.sh'), 'utf8');
  assert.match(fetch, /^version=\d+\.\d+\.\d+$/m);
  assert.equal(fetch.match(/sha=[0-9a-f]{64}\b/g).length, 2, 'arm64 and x64 checksums are pinned');
  assert.match(fetch, /does not match its pinned SHA-256/);
  const host = await readFile(join(ROOT, 'native/app/src/host.rs'), 'utf8');
  for (const s of ['Helpers/node', 'Resources/apps/desktop/shell.js', 'OPERATOR_BUNDLED_DAEMON', 'OPERATOR_APP_BUNDLE', 'OPERATOR_APP_PID']) assert.ok(host.includes(s), s);
  // The bundled host and core are loaded with the bundled runtime before signing.
  assert.match(sh, /"\$contents\/Helpers\/node" --input-type=module -e "await import\('\$contents\/Resources\/apps\/desktop\/shell\.js'\)/);
  // Signing (one release identity, or ad hoc locally) covers the helpers, the runtime and the app.
  assert.match(sh, /bash scripts\/sign-mac\.sh "\$app"/);
  const sign = await readFile(join(ROOT, 'scripts/sign-mac.sh'), 'utf8');
  assert.match(sign, /Contents\/Helpers\/OperatorMac/);
  assert.match(sign, /Contents\/Helpers\/operatord/);
  assert.match(sign, /Contents\/Helpers\/node/);
  assert.match(sign, /designated => identifier/);
  // The core is built stamped with the release's version and build, and checked.
  assert.match(sh, /OPERATOR_VERSION="\$version" OPERATOR_BUILD="\$build" cargo build/);
  assert.match(sh, /operatord" build \|/);
});

test('the app keeps the bundle identity the installed version\'s updater checks', async () => {
  const sh = await readFile(join(ROOT, 'scripts/build-mac.sh'), 'utf8');
  const body = /cat > "\$contents\/Info\.plist" <<PLIST\n([\s\S]*?)\nPLIST\n/.exec(sh)[1];
  const xml = body.replace(/\$short/g, '17.0.0').replace(/\$build/g, '70').replace(/\$version/g, '17.0.0').replace(/\$channel/g, 'stable');
  // Read with the parser an installed v16 updater uses on the bundle it downloaded.
  const info = parsePlist(xml);
  assert.equal(info.CFBundleIdentifier, 'dev.anant-x.operator');
  assert.equal(info.CFBundleExecutable, 'Operator');
  assert.equal(info.CFBundleShortVersionString, '17.0.0');
  assert.equal(info.CFBundleVersion, '70');
  assert.equal(info.OperatorVersion, '17.0.0');
  // A Dock app with its own icon and the operator:// links; the menu-bar-only flag is gone.
  assert.equal(info.LSUIElement, undefined);
  assert.equal(info.CFBundleIconFile, 'Operator');
  assert.ok(info.NSMicrophoneUsageDescription);
  assert.match(xml, /<key>CFBundleURLSchemes<\/key><array><string>operator<\/string><\/array>/);
  await access(join(ROOT, 'native/app/icons/Operator.icns'));
  // Well-formed XML for macOS too.
  const py = spawnSync('python3', ['-c', 'import plistlib,sys; d=plistlib.loads(sys.stdin.buffer.read()); print(d["CFBundleIdentifier"], d["CFBundleURLTypes"][0]["CFBundleURLSchemes"][0])'], { input: xml, encoding: 'utf8' });
  if (py.error) return; // no python3 here
  assert.equal(py.status, 0, py.stderr);
  assert.equal(py.stdout.trim(), 'dev.anant-x.operator operator');
  const conf = JSON.parse(await readFile(join(ROOT, 'native/app/tauri.conf.json'), 'utf8'));
  assert.equal(conf.identifier, 'dev.anant-x.operator', 'the same id for login items and single-instance');
});
