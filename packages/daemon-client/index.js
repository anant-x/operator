// Client for operatord, Operator's persistent core. Zero dependencies (node:net, node:fs).
//
//   const daemon = await connect({ role: 'agent', client: { name: 'browser-host' } });
//   const task = await daemon.call('task.create', { kind: 'research', goal: '…' });
//   daemon.subscribe({ types: ['task.'] }, (event) => …);
//
// The connection authenticates with the token file written by the daemon at start, reconnects
// after a daemon restart (re-reading the rotated token) and resumes subscriptions from the last
// event it delivered, so no event is lost or repeated across a restart.
//
// An agent on another machine uses connectRemote() with the pairing the owner issued
// (`operatord remote pair`): TLS to the daemon's remote port, the certificate pinned by its
// SHA-256 fingerprint (checked before the device token is sent), and the remote role.
import { EventEmitter } from 'node:events';
import { createConnection } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { readFile, stat, mkdir } from 'node:fs/promises';
import { existsSync, openSync, closeSync } from 'node:fs';
import { spawn, execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DAEMON_CONTRACT, validateCall } from '../contracts/daemon.js';

export const PROTOCOL = 1;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class DaemonError extends Error {
  constructor(code, message) { super(message); this.code = code; this.name = 'DaemonError'; }
}

/** Where the daemon keeps its socket and tokens. Mirrors operatord's own resolution. */
export function daemonPaths(env = process.env) {
  const home = env.OPERATOR_HOME || join(env.HOME || homedir(), '.operator');
  const dir = resolve(env.OPERATOR_DAEMON_DIR || join(home, 'daemon'));
  return {
    dir,
    socket: env.OPERATOR_DAEMON_SOCKET || join(dir, 'operatord.sock'),
    token: env.OPERATOR_DAEMON_TOKEN_FILE || join(dir, 'token'),
    ownerToken: join(dir, 'owner-token'),
  };
}

/** The operatord binary: explicit, bundled in the Mac app, built in this checkout, or on PATH. */
export function findDaemonBinary(env = process.env) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const candidates = [
    env.OPERATOR_DAEMON_BIN,
    env.OPERATOR_BUNDLED_DAEMON,
    join(root, 'native', 'operatord', 'target', 'release', 'operatord'),
    join(root, 'native', 'operatord', 'target', 'debug', 'operatord'),
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  for (const dir of String(env.PATH || '').split(':')) {
    if (dir && existsSync(join(dir, 'operatord'))) return join(dir, 'operatord');
  }
  return null;
}

export class DaemonClient extends EventEmitter {
  /**
   * Local: {socket, tokenFile}. Remote: {remote: {host, port, fingerprint, token}} where token is
   * the device token or an async function returning it.
   */
  constructor({ socket, tokenFile, remote = null, client = {}, reconnect = true, callTimeoutMs = 30000, validate = true } = {}) {
    super();
    Object.assign(this, { socketPath: socket, tokenFile, remote, clientInfo: client, reconnect, callTimeoutMs, validate });
    this.nextId = 1;
    this.pending = new Map();
    this.subs = new Map();      // local id -> {params, handler, remoteId, lastSeq}
    this.remoteToLocal = new Map();
    this.endpoints = new Map(); // name -> {info, handler}: calls this client serves for others
    this.closed = false;
    this.connected = false;
    this.info = null;
    this.ready = null;
    this.setMaxListeners(100);
  }

  async open() {
    this.ready = this.#dial();
    await this.ready;
    return this;
  }

  /** Prefix a remote device's worker ids, lock holders and lock resources carry ('' locally). */
  get namespace() { return this.info?.device_id ? `${this.info.device_id}/` : ''; }

  async #connectRemote() {
    const { host, port, fingerprint } = this.remote;
    const want = String(fingerprint || '').toUpperCase();
    if (!/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(want)) throw new DaemonError('bad_params', 'The pairing has no valid certificate fingerprint.');
    // The certificate is self-signed, so trust comes from the pinned fingerprint alone, checked
    // before anything (above all the device token) is sent.
    const sock = tlsConnect({ host, port, rejectUnauthorized: false, minVersion: 'TLSv1.3', servername: /^[\d.:]+$/.test(host) ? undefined : host });
    await new Promise((res, rej) => { sock.once('secureConnect', res); sock.once('error', rej); });
    const got = String(sock.getPeerCertificate()?.fingerprint256 || '').toUpperCase();
    if (got !== want) {
      sock.destroy();
      throw new DaemonError('untrusted', `The Operator core at ${host}:${port} presented a different certificate (${got || 'none'}); refusing to send the device token.`);
    }
    return sock;
  }

  async #dial() {
    let sock, hello;
    if (this.remote) {
      sock = await this.#connectRemote();
    } else {
      const token = (await readFile(this.tokenFile, 'utf8')).trim();
      sock = createConnection(this.socketPath);
      await new Promise((res, rej) => { sock.once('connect', res); sock.once('error', rej); });
      sock.token = token;
    }
    sock.setNoDelay(true);
    this.sock = sock;
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) this.#onLine(line);
      }
    });
    sock.on('error', () => {});
    sock.on('close', () => this.#onClose(sock));
    const auth = this.remote
      ? { device_token: typeof this.remote.token === 'function' ? await this.remote.token() : this.remote.token }
      : { token: sock.token };
    delete sock.token;
    try { hello = await this.#send('hello', { ...auth, protocol: PROTOCOL, client: { pid: process.pid, ...this.clientInfo } }, 10000); }
    catch (e) { sock.destroy(); throw e; }
    this.info = hello;
    this.connected = true;
    // Re-establish subscriptions from the last delivered event.
    for (const [localId, s] of this.subs) await this.#subscribeRemote(localId, s);
    for (const [name, e] of this.endpoints) await this.#send('endpoint.register', { name, info: e.info }, 10000);
    this.emit('connected', hello);
  }

  #onLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.subscription && msg.event) {
      const localId = this.remoteToLocal.get(msg.subscription);
      const s = localId && this.subs.get(localId);
      if (!s || msg.event.seq <= s.lastSeq) return;
      s.lastSeq = msg.event.seq;
      try { s.handler(msg.event); } catch (e) { this.emit('handler-error', e); }
      return;
    }
    if (msg.endpoint_call) { this.#serveCall(msg.endpoint_call); return; }
    if (msg.endpoint_notice) {
      // Another connection registered the same endpoint (another browser profile): stop serving
      // it here, and do not take it back on the next reconnect.
      if (msg.endpoint_notice.state === 'replaced') this.endpoints.delete(msg.endpoint_notice.name);
      this.emit('endpoint-notice', msg.endpoint_notice);
      return;
    }
    if (msg.id === null && msg.error) {
      // Connection-level refusal (bad token, not same user, protocol).
      for (const p of this.pending.values()) p.reject(new DaemonError(msg.error.code, msg.error.message));
      this.pending.clear();
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new DaemonError(msg.error.code, msg.error.message));
    else p.resolve(msg.result);
  }

  #onClose(sock) {
    if (sock !== this.sock) return;
    const was = this.connected;
    this.connected = false;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new DaemonError('disconnected', 'The Operator core disconnected.')); }
    this.pending.clear();
    this.remoteToLocal.clear();
    if (was) this.emit('disconnected');
    if (!this.closed && this.reconnect) this.#reconnectLoop();
  }

  async #reconnectLoop() {
    if (this.reconnecting) return;
    this.reconnecting = true;
    let delay = 100;
    while (!this.closed) {
      await new Promise((r) => setTimeout(r, delay).unref?.());
      try { this.ready = this.#dial(); await this.ready; break; }
      catch (e) {
        // A remote device whose token was revoked (or a moved certificate) will not get back in.
        if (this.remote && ['unauthorized', 'untrusted'].includes(e.code)) { this.emit('refused', e); this.close(); break; }
        delay = Math.min(delay * 2, this.remote ? 15000 : 3000);
      }
    }
    this.reconnecting = false;
  }

  #send(method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!this.sock || this.sock.destroyed) return reject(new DaemonError('disconnected', 'Not connected to the Operator core.'));
      const id = this.nextId++;
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(new DaemonError('timeout', `${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs) : null;
      this.pending.set(id, { resolve, reject, timer });
      this.sock.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }

  /**
   * Calls a daemon method. Long-polling methods get a timeout that covers their wait.
   * With `retry`, a call that fails because the daemon restarted is sent again once connected
   * (only use it for idempotent calls).
   */
  async call(method, params = {}, { timeoutMs, retry = false } = {}) {
    // Calls are checked against the daemon's generated contract before they go on the wire.
    if (this.validate && DAEMON_CONTRACT.methods[method]) {
      const v = validateCall(method, params ?? {});
      if (!v.ok) throw new DaemonError('bad_params', `${method}: ${v.errors.join('; ')}`);
    }
    const wait = Number(params?.wait_ms) || 0;
    const t = timeoutMs ?? (this.callTimeoutMs + wait);
    for (let attempt = 0; ; attempt++) {
      if (this.closed) throw new DaemonError('closed', 'Client closed.');
      if (!this.connected && this.ready) await this.#waitConnected(t);
      try { return await this.#send(method, params, t); }
      catch (e) {
        if (!(retry && e.code === 'disconnected' && attempt < 5 && !this.closed)) throw e;
        await this.#waitConnected(t);
      }
    }
  }

  #waitConnected(timeoutMs) {
    if (this.connected) return Promise.resolve();
    if (this.closed) return Promise.reject(new DaemonError('closed', 'Client closed.'));
    return new Promise((res, rej) => {
      const done = (err) => { clearTimeout(timer); this.off('connected', ok); this.off('closed', gone); err ? rej(err) : res(); };
      const ok = () => done();
      const gone = () => done(new DaemonError('closed', 'Client closed.'));
      const timer = setTimeout(() => done(new DaemonError('disconnected', 'The Operator core is not reachable.')), timeoutMs);
      timer.unref?.();
      this.once('connected', ok);
      this.once('closed', gone);
    });
  }

  async #subscribeRemote(localId, s) {
    const r = await this.#send('event.subscribe', { types: s.params.types || [], task_id: s.params.task_id, since: s.lastSeq }, 10000);
    s.remoteId = r.subscription_id;
    if (s.lastSeq < 0) s.lastSeq = r.since;
    this.remoteToLocal.set(r.subscription_id, localId);
  }

  /**
   * Streams events matching `types` (exact, "prefix." or "*") from `since` (default: from now).
   * Returns {close()}.
   */
  async subscribe(params, handler) {
    const localId = `l${this.nextId++}`;
    const s = { params, handler, remoteId: null, lastSeq: params.since ?? -1 };
    this.subs.set(localId, s);
    if (this.connected) await this.#subscribeRemote(localId, s);
    return {
      get lastSeq() { return s.lastSeq; },
      close: async () => {
        this.subs.delete(localId);
        if (s.remoteId && this.connected) {
          this.remoteToLocal.delete(s.remoteId);
          await this.#send('event.unsubscribe', { subscription_id: s.remoteId }, 5000).catch(() => {});
        }
      },
    };
  }

  /**
   * Serves the calls other clients make with `endpoint.call({ name, method, params })`.
   * `handler(method, params, { effect, role, source })` returns the result, or throws an error
   * whose `code` (e.g. 'not_authorized') reaches the caller. Registration is renewed after every
   * reconnect, so the endpoint comes back with the connection.
   */
  async serveEndpoint(name, info, handler) {
    this.endpoints.set(name, { info, handler });
    if (this.connected) await this.#send('endpoint.register', { name, info }, 10000);
    return {
      update: async (next) => {
        const e = this.endpoints.get(name);
        if (!e) return;
        e.info = next;
        if (this.connected) await this.#send('endpoint.register', { name, info: next }, 10000);
      },
      close: async () => {
        this.endpoints.delete(name);
        if (this.connected) await this.#send('endpoint.unregister', { name }, 5000).catch(() => {});
      },
    };
  }

  async #serveCall(c) {
    const e = this.endpoints.get(c.name);
    let reply;
    try {
      if (!e) throw Object.assign(Error('This endpoint is no longer served here.'), { code: 'unavailable' });
      const result = await e.handler(c.method, c.params || {}, { effect: c.effect, role: c.role, source: c.source, call_id: c.call_id });
      reply = { call_id: c.call_id, result: result ?? null };
    } catch (err) {
      reply = { call_id: c.call_id, error: { code: err?.code || 'failed', message: String(err?.message || err).slice(0, 2000) } };
    }
    await this.#send('endpoint.reply', reply, 10000).catch(() => {});
  }

  /**
   * Calls a connected endpoint through the daemon. `effect: 'read'` for calls that only look;
   * anything else is refused while the owner's stop is on.
   */
  callEndpoint(name, method, params = {}, { effect = 'act', timeoutMs = 30000 } = {}) {
    return this.call('endpoint.call', { name, method, params, effect, timeout_ms: timeoutMs }, { timeoutMs: timeoutMs + 5000 });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit('closed');
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new DaemonError('closed', 'Client closed.')); }
    this.pending.clear();
    this.sock?.destroy();
  }
}

/** Connects to a running daemon. `role: 'owner'` uses the owner token (UI and CLI only). */
export async function connect({ role = 'agent', client = {}, env = process.env, reconnect = true, paths = daemonPaths(env) } = {}) {
  const tokenFile = role === 'owner' ? paths.ownerToken : paths.token;
  const c = new DaemonClient({ socket: paths.socket, tokenFile, client, reconnect });
  return c.open();
}

/**
 * Connects to operatord on another machine as a paired device:
 *   connectRemote({ host, port, fingerprint, token })  // from `operatord remote pair`
 */
export async function connectRemote({ host, port, fingerprint, token, client = {}, reconnect = true } = {}) {
  if (!host || !port || !token) throw new DaemonError('bad_params', 'connectRemote needs host, port, fingerprint and token.');
  const c = new DaemonClient({ remote: { host, port: Number(port), fingerprint, token }, client, reconnect });
  return c.open();
}

/** True when a daemon answers on the socket. */
export async function isRunning({ env = process.env, paths = daemonPaths(env) } = {}) {
  try {
    const c = new DaemonClient({ socket: paths.socket, tokenFile: paths.ownerToken, reconnect: false, client: { name: 'probe' } });
    await c.open();
    c.close();
    return true;
  } catch { return false; }
}

/**
 * Starts operatord when it is not running (detached, so it outlives this process) and waits
 * until it accepts connections. Returns {started, binary} or throws when no binary exists.
 */
export async function ensureDaemon({ env = process.env, paths = daemonPaths(env), binary = findDaemonBinary(env), timeoutMs = 10000, detached = true } = {}) {
  if (await isRunning({ paths })) return { started: false, binary };
  if (!binary) throw new DaemonError('no_binary', 'operatord is not built. Run: cargo build --release --manifest-path native/operatord/Cargo.toml');
  await mkdir(paths.dir, { recursive: true, mode: 0o700 });
  // Its output goes to operatord.log, so a failed start (a migration, say) can be explained.
  let log = 'ignore';
  try { log = openSync(join(paths.dir, 'operatord.log'), 'a', 0o600); } catch { /* keep going without a log */ }
  const child = spawn(binary, ['run', '--dir', paths.dir], {
    detached, stdio: ['ignore', log, log],
    env: { ...env, OPERATOR_DAEMON_SOCKET: paths.socket },
  });
  if (typeof log === 'number') closeSync(log);
  child.unref();
  const deadline = Date.now() + timeoutMs;
  let exited = null;
  child.once('exit', (code) => { exited = code; });
  while (Date.now() < deadline) {
    if (await isRunning({ paths })) return { started: true, binary, pid: child.pid };
    if (exited !== null && exited !== 0) throw new DaemonError('start_failed', `operatord exited with code ${exited}`);
    await sleep(50);
  }
  throw new DaemonError('start_failed', 'operatord did not start in time.');
}

/** What a daemon binary is: {version, build, schema}. Older binaries only report a version. */
export function describeBinary(binary) {
  const run = (args) => new Promise((res) => execFile(binary, args, { timeout: 10000 }, (e, out) => res(e ? null : String(out).trim())));
  return run(['build']).then(async (out) => {
    try { const b = JSON.parse(out); return { version: String(b.version), build: String(b.build ?? '0'), schema: Number(b.schema) }; } catch { /* older binary */ }
    const version = await run(['version']);
    return version ? { version, build: null, schema: null } : null;
  });
}

/** Asks a running daemon to stop and waits until it has (its tasks are handed back first). */
export async function stopDaemon({ env = process.env, paths = daemonPaths(env), client = null, timeoutMs = 60000 } = {}) {
  if (!(await isRunning({ paths }))) return { stopped: false };
  const owner = client || await connect({ role: 'owner', client: { name: 'stop' }, env, paths, reconnect: false });
  try { await owner.call('daemon.shutdown', {}, { timeoutMs: 5000 }); } catch { /* it may close the connection first */ }
  if (!client) owner.close();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isRunning({ paths }))) return { stopped: true };
    await sleep(100);
  }
  throw new DaemonError('stop_failed', 'operatord did not stop in time.');
}

export async function socketExists(paths = daemonPaths()) {
  return Boolean(await stat(paths.socket).catch(() => null));
}

export { Worker } from './worker.js';
