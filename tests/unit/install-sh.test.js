// install.sh starts the installed app the way Finder does: no second instance (`open` without -n),
// LaunchServices registered again when it refuses (-600), and the executable itself as a last
// resort. Run with stand-ins for open and lsregister, so it runs on any POSIX machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const INSTALL = new URL('../../apps/desktop/update/install.sh', import.meta.url).pathname;
const skip = process.platform === 'win32' ? 'POSIX only' : false;

function bundle(dir, build) {
  for (const sub of ['Contents/MacOS', 'Contents/Helpers']) mkdirSync(join(dir, sub), { recursive: true });
  writeFileSync(join(dir, 'Contents/build'), String(build));
  return dir;
}

/** `open` fails `failures` times with LaunchServices' -600, then "opens" by committing the update. */
function stage(t, { failures }) {
  const root = mkdtempSync(join(tmpdir(), 'opu-sh-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const txn = join(root, 'txn');
  mkdirSync(txn);
  const app = bundle(join(root, 'Applications/Operator.app'), 1);
  const staged = bundle(join(root, 'staged/Operator.app'), 2);
  const rollback = bundle(join(root, 'rollback/Operator.app'), 1);
  // The new version's executable, started directly only as the last resort.
  writeFileSync(join(staged, 'Contents/MacOS/Operator'), `#!/bin/sh\necho "$0" > "${root}/exec-started"\nmkdir "${txn}/decided" 2>/dev/null; echo committed > "${txn}/status"\n`);
  chmodSync(join(staged, 'Contents/MacOS/Operator'), 0o755);
  const open = join(root, 'open');
  writeFileSync(open, `#!/bin/sh
echo "$*" >> "${root}/open-calls"
n=$(cat "${root}/open-count" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "${root}/open-count"
if [ $n -le ${failures} ]; then echo "LSOpenURLsWithRole() failed with error -600 for the file $1." >&2; exit 1; fi
mkdir "${txn}/decided" 2>/dev/null; echo committed > "${txn}/status"
`);
  const lsregister = join(root, 'lsregister');
  writeFileSync(lsregister, `#!/bin/sh\necho "$*" >> "${root}/lsregister-calls"\n`);
  chmodSync(open, 0o755);
  chmodSync(lsregister, 0o755);
  const env = {
    PATH: process.env.PATH, OPU_TXN: txn, OPU_APP: app, OPU_STAGED: staged, OPU_ROLLBACK: rollback,
    OPU_DAEMON_DIR: join(root, 'daemon'), OPU_DB: join(root, 'daemon/operator.db'), OPU_DB_BACKUP: '', OPU_WAIT_PIDS: '',
    OPU_HEALTH_TIMEOUT: '10', OPU_NEW_BUILD: '2', OPU_BAD_FILE: join(root, 'bad'),
    OPU_PLATFORM: 'Darwin', OPU_OPEN: open, OPU_LSREGISTER: lsregister,
  };
  const read = (f) => (existsSync(join(root, f)) ? readFileSync(join(root, f), 'utf8') : '');
  const run = () => spawnSync('/bin/sh', [INSTALL], { env, encoding: 'utf8', timeout: 30000 });
  return { root, app, txn, run, read, log: () => readFileSync(join(txn, 'install.log'), 'utf8') };
}

test('the installer opens the new version as Finder does: one instance, no -n', { skip }, (t) => {
  const s = stage(t, { failures: 0 });
  assert.equal(s.run().status, 0);
  assert.equal(readFileSync(join(s.app, 'Contents/build'), 'utf8'), '2');
  assert.equal(s.read('open-calls').trim(), s.app, 'open was given the app and nothing else');
  assert.equal(s.read('lsregister-calls'), '', 'LaunchServices was not touched');
  assert.match(s.log(), /committed/);
});

test('when LaunchServices refuses (-600), the installer registers the app again and opens it once more', { skip }, (t) => {
  const s = stage(t, { failures: 1 });
  assert.equal(s.run().status, 0);
  assert.equal(s.read('lsregister-calls').trim(), `-f ${s.app}`);
  assert.equal(s.read('open-calls').trim().split('\n').length, 2);
  assert.match(s.log(), /-600/);
  assert.match(s.log(), /opened after registering/);
  assert.equal(s.read('exec-started'), '');
});

test('when open keeps failing, the installer starts the app\'s executable itself', { skip }, (t) => {
  const s = stage(t, { failures: 99 });
  assert.equal(s.run().status, 0);
  assert.equal(s.read('exec-started').trim(), join(s.app, 'Contents/MacOS/Operator'));
  assert.match(s.log(), /starting the executable directly/);
});
