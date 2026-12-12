// The Mac app ships a staged copy of the source tree. These tests stage it the way
// scripts/build-mac.sh does and check that the copy is self-contained.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile, chmod, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { stage, ENTRIES, ROOT } from '../../scripts/stage-bundle.js';
import { importClosure } from '../../scripts/import-closure.js';

async function staged(t) {
  const dir = await mkdtemp(join(tmpdir(), 'op-bundle-'));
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
});

test('the staged core loads on its own and finds the bundled daemon, not the source tree\'s', async (t) => {
  const dir = await staged(t);
  const fake = join(dir, 'operatord');
  await writeFile(fake, '#!/bin/sh\necho 14.0.0\n');
  await chmod(fake, 0o755);
  const script = `
    await import(${JSON.stringify(join(dir, 'apps/core/launch.js'))});
    await import(${JSON.stringify(join(dir, 'apps/core/host.js'))});
    const { findDaemonBinary } = await import(${JSON.stringify(join(dir, 'packages/daemon-client/index.js'))});
    console.log(JSON.stringify({ bundled: findDaemonBinary({ OPERATOR_BUNDLED_DAEMON: ${JSON.stringify(fake)}, PATH: '' }), none: findDaemonBinary({ PATH: '' }) }));`;
  const out = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: dir, encoding: 'utf8' }).trim().split('\n').at(-1));
  assert.equal(out.bundled, fake);
  assert.equal(out.none, null, 'the staged copy never reaches back into a source checkout');
});

test('the build script stages through stage-bundle.js and ships operatord', async () => {
  const sh = await readFile(join(ROOT, 'scripts/build-mac.sh'), 'utf8');
  assert.match(sh, /node scripts\/stage-bundle\.js "\$contents\/Resources"/);
  assert.match(sh, /cp native\/operatord\/target\/release\/operatord "\$contents\/Helpers\/operatord"/);
  // Signing (one release identity, or ad hoc locally) covers both helpers and the app.
  assert.match(sh, /bash scripts\/sign-mac\.sh "\$app"/);
  const sign = await readFile(join(ROOT, 'scripts/sign-mac.sh'), 'utf8');
  assert.match(sign, /Contents\/Helpers\/OperatorMac/);
  assert.match(sign, /Contents\/Helpers\/operatord/);
  assert.match(sign, /designated => identifier/);
  // The core is built stamped with the release's version and build, and checked.
  assert.match(sh, /OPERATOR_VERSION="\$version" OPERATOR_BUILD="\$build" cargo build/);
  assert.match(sh, /operatord" build \|/);
  const swift = await readFile(join(ROOT, 'apps/desktop/Launcher.swift'), 'utf8');
  assert.match(swift, /Contents\/Helpers\/operatord/);
  assert.match(swift, /OPERATOR_BUNDLED_DAEMON/);
});
