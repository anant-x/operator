// Starts a private operatord for a test: its own directory, socket and tokens.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findDaemonBinary, DaemonClient } from '../../packages/daemon-client/index.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Returns the binary, building it once if a Rust toolchain is present. Null when unavailable. */
export function daemonBinary() {
  let bin = findDaemonBinary();
  if (bin) return bin;
  try {
    execFileSync('cargo', ['build', '--release', '--manifest-path', new URL('../../native/operatord/Cargo.toml', import.meta.url).pathname], { stdio: 'ignore', timeout: 600000 });
  } catch { return null; }
  return findDaemonBinary();
}

/** In CI a missing daemon is a failure, locally it skips the test. */
export function skipWithoutDaemon(t) {
  if (daemonBinary()) return false;
  if (process.env.CI) throw Error('operatord binary missing in CI');
  t.skip('operatord is not built (cargo build --release in native/operatord)');
  return true;
}

export async function startDaemon({ workers, args = [] } = {}) {
  const bin = daemonBinary();
  const dir = mkdtempSync('/tmp/opd-');
  if (workers) writeFileSync(join(dir, 'workers.json'), JSON.stringify(workers));
  const paths = { dir, socket: join(dir, 'operatord.sock'), token: join(dir, 'token'), ownerToken: join(dir, 'owner-token') };
  const env = { ...process.env, OPERATOR_DAEMON_DIR: dir, OPERATOR_DAEMON_SOCKET: '' };
  let child, out = '';
  const launch = async () => {
    out = '';
    child = spawn(bin, ['run', '--dir', dir, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env });
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const end = Date.now() + 10000;
    while (!out.includes('ready')) {
      if (Date.now() > end) throw Error('daemon did not start: ' + out);
      if (child.exitCode !== null) throw Error('daemon exited: ' + out);
      await sleep(20);
    }
    return child;
  };
  await launch();
  const clients = [];
  const api = {
    dir, paths, env, bin,
    get output() { return out; },
    get pid() { return child.pid; },
    async client(role = 'agent', name = 'test', opts = {}) {
      const c = new DaemonClient({ socket: paths.socket, tokenFile: role === 'owner' ? paths.ownerToken : paths.token, client: { name }, ...opts });
      await c.open();
      clients.push(c);
      return c;
    },
    /** Simulates a crash: SIGKILL, no clean shutdown. */
    async kill() {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill('SIGKILL');
      await exited;
    },
    restart: launch,
    async stop() {
      for (const c of clients) c.close();
      if (child.exitCode === null) {
        const exited = new Promise((r) => child.once('exit', r));
        child.kill('SIGTERM');
        await Promise.race([exited, sleep(5000)]);
        if (child.exitCode === null) child.kill('SIGKILL');
      }
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    },
  };
  return api;
}

export async function until(fn, { timeoutMs = 10000, everyMs = 25, message = 'condition' } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw Error(`Timed out waiting for ${message}`);
    await sleep(everyMs);
  }
}
