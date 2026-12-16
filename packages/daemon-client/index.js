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
import { readFile, stat, mkdir, appendFile, rename } from 'node:fs/promises';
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
  constructor({ socket, tokenFile, remote = null, client = {}, reconnect = true, callTimeoutMs = 30000, validate = true, helloTimeoutMs = 10000 } = {}) {
    super();
    Object.assign(this, { socketPath: socket, tokenFile, remote, clientInfo: client, reconnect, callTimeoutMs, validate, helloTimeoutMs });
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
    try { hello = await this.#send('hello', { ...auth, protocol: PROTOCOL, client: { pid: process.pid, ...this.clientInfo } }, this.helloTimeoutMs); }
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
    // In flight: the core may have acted on these requests before the connection dropped.
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(Object.assign(new DaemonError('disconnected', 'The Operator core disconnected.'), { inFlight: true })); }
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
        reject(Object.assign(new DaemonError('timeout', `${method} timed out after ${timeoutMs} ms`), { inFlight: true }));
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
export async function connect({ role = 'agent', client = {}, env = process.env, reconnect = true, paths = daemonPaths(env), helloTimeoutMs = 10000 } = {}) {
  const tokenFile = role === 'owner' ? paths.ownerToken : paths.token;
  const c = new DaemonClient({ socket: paths.socket, tokenFile, client, reconnect, helloTimeoutMs });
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

/** True when a daemon answers on the socket (within `timeoutMs`: a hung daemon is not running). */
export async function isRunning({ env = process.env, paths = daemonPaths(env), timeoutMs = 3000 } = {}) {
  try {
    const c = new DaemonClient({ socket: paths.socket, tokenFile: paths.ownerToken, reconnect: false, client: { name: 'probe' }, helloTimeoutMs: timeoutMs });
    await c.open();
    c.close();
    return true;
  } catch { return false; }
}

const run = (binary, args, { env, timeoutMs }) => new Promise((res) => {
  execFile(binary, args, { env, timeout: timeoutMs, maxBuffer: 1 << 20 }, (e, stdout, stderr) => {
    res({ code: e ? (typeof e.code === 'number' ? e.code : null) : 0, stdout: String(stdout || ''), stderr: String(stderr || ''), killed: Boolean(e?.killed) });
  });
});

/** Dotted version comparison with the build number as tie-break: is (a, aBuild) newer than (b, bBuild)? */
export function isNewer(a, aBuild, b, bBuild) {
  const parts = (v) => String(v || '0').split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  const x = parts(a), y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  }
  return (Number(aBuild) || 0) > (Number(bBuild) || 0);
}

/**
 * Who holds the daemon directory and in what state, from `operatord inspect` (which reads the
 * instance lock and its holder record, so it works when the daemon does not answer):
 *   {verdict, code, summary, evidence, holder, lock, socket, inspected: true}
 * verdicts: healthy, starting, stopping (fine); not_running, stale_socket (startable);
 * hung, unreachable (recoverable by takeover); foreign_holder, foreign_listener (not ours: never
 * touched); error. A binary from before v18 has no `inspect`: the answer then comes from a hello
 * probe alone and says so (`inspected: false`).
 */
export async function inspectDaemon({ env = process.env, paths = daemonPaths(env), binary = findDaemonBinary(env), timeoutMs = 3000 } = {}) {
  if (binary) {
    const r = await run(binary, ['inspect', '--dir', paths.dir], {
      env: { ...env, OPERATOR_DAEMON_SOCKET: paths.socket, OPERATOR_INSPECT_TIMEOUT_MS: String(timeoutMs) }, timeoutMs: timeoutMs + 5000,
    });
    try {
      const j = JSON.parse(r.stdout);
      if (j && typeof j.verdict === 'string') return { ...j, code: r.code, inspected: true };
    } catch { /* an older binary prints its usage */ }
  }
  const up = await isRunning({ paths, timeoutMs });
  const sock = await socketExists(paths);
  return {
    verdict: up ? 'healthy' : sock ? 'unreachable_unverified' : 'not_running', code: up ? 0 : 1, inspected: false,
    summary: up ? 'operatord is answering.' : sock ? 'The socket exists but nothing answered; this operatord cannot identify the holder.' : 'operatord is not running.',
    evidence: [`hello probe: ${up ? 'answered' : 'no answer'} within ${timeoutMs} ms`, `socket file ${sock ? 'present' : 'absent'}`],
  };
}

/** Appends one recovery attempt to ~/.operator/health/recoveries.jsonl (bounded; never throws). */
export async function journalRecovery(entry, { env = process.env } = {}) {
  try {
    const home = env.OPERATOR_HOME || join(env.HOME || homedir(), '.operator');
    const dir = join(home, 'health');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, 'recoveries.jsonl');
    const st = await stat(file).catch(() => null);
    if (st && st.size > 512 * 1024) await rename(file, `${file}.1`).catch(() => {});
    const rec = { id: `rec_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, at: Date.now(), ...entry };
    await appendFile(file, JSON.stringify(rec) + '\n', { mode: 0o600 });
    return rec;
  } catch { return null; }
}

/**
 * Makes sure operatord is running and answering, acting on what `inspect` reports:
 *   healthy → nothing to do; starting → wait; stopping → wait for it to finish, then start;
 *   not_running / stale_socket → start; hung / unreachable → start with --takeover, which stops
 *   the verified holder (SIGTERM, bounded wait, SIGKILL) and takes its place;
 *   foreign_holder / foreign_listener → refuse with the evidence (nothing is signalled).
 * Returns {started, binary, pid?, recovered?, inspect}. Throws DaemonError with `.inspect`.
 */
export async function ensureDaemon({ env = process.env, paths = daemonPaths(env), binary = findDaemonBinary(env), timeoutMs = 15000, detached = true, journal = true } = {}) {
  if (await isRunning({ paths, timeoutMs: 2000 })) return { started: false, binary };
  if (!binary) throw new DaemonError('no_binary', 'operatord is not built. Run: cargo build --release --manifest-path native/operatord/Cargo.toml');
  const deadline = Date.now() + timeoutMs;
  let i = await inspectDaemon({ env, paths, binary });
  // A daemon that is starting or shutting down gets the time it needs before anything else.
  // A stopping daemon still answers, so only its exit counts.
  while (['starting', 'stopping', 'healthy'].includes(i.verdict) && Date.now() < deadline) {
    if (i.verdict !== 'stopping' && await isRunning({ paths, timeoutMs: 2000 })) return { started: false, binary, inspect: i };
    await sleep(250);
    i = await inspectDaemon({ env, paths, binary });
  }
  const fail = (code, message) => Object.assign(new DaemonError(code, message), { inspect: i });
  if (['foreign_holder', 'foreign_listener', 'error'].includes(i.verdict)) {
    if (journal) await journalRecovery({ component: 'daemon', failure: { kind: i.verdict }, step: 'unresolved', action: 'none', ok: false, detail: i.summary }, { env });
    throw fail(i.verdict, `${i.summary} Operator will not stop a process it cannot verify as its own core.`);
  }
  const takeover = ['hung', 'unreachable'].includes(i.verdict);
  if (!['not_running', 'stale_socket', 'hung', 'unreachable', 'unreachable_unverified'].includes(i.verdict)) {
    throw fail('start_failed', `operatord did not become ready (${i.verdict}): ${i.summary}`);
  }
  await mkdir(paths.dir, { recursive: true, mode: 0o700 });
  // Its output goes to operatord.log, so a failed start (a migration, say) can be explained.
  let log = 'ignore';
  try { log = openSync(join(paths.dir, 'operatord.log'), 'a', 0o600); } catch { /* keep going without a log */ }
  const args = ['run', '--dir', paths.dir, ...(takeover ? ['--takeover'] : [])];
  const t0 = Date.now();
  const child = spawn(binary, args, { detached, stdio: ['ignore', log, log], env: { ...env, OPERATOR_DAEMON_SOCKET: paths.socket } });
  if (typeof log === 'number') closeSync(log);
  child.unref();
  let exited = null;
  child.once('exit', (code) => { exited = code ?? -1; });
  child.once('error', () => { exited = -1; });
  // A takeover may wait out the holder's grace period and a SIGKILL before the new daemon starts.
  while (Date.now() < Math.max(deadline, t0 + (takeover ? 35000 : 12000))) {
    if (await isRunning({ paths, timeoutMs: 1000 })) {
      const out = { started: exited === null, binary, pid: child.pid, inspect: i };
      if (takeover) {
        out.recovered = { action: 'takeover', from: i.verdict, holder: i.holder?.pid ?? null };
        if (journal) await journalRecovery({ component: 'daemon', failure: { kind: i.verdict, signature: `daemon:${i.verdict}` }, step: 'restart', action: 'takeover', ok: true, detail: i.summary, duration_ms: Date.now() - t0 }, { env });
      }
      return out;
    }
    // Exit 0 means another start won the race and that daemon is coming up: keep waiting.
    if (exited !== null && exited !== 0) {
      const after = await inspectDaemon({ env, paths, binary });
      if (journal) await journalRecovery({ component: 'daemon', failure: { kind: i.verdict }, step: takeover ? 'restart' : 'repair', action: takeover ? 'takeover' : 'start', ok: false, detail: `exit ${exited}: ${after.summary}` }, { env });
      throw Object.assign(new DaemonError(exited === 5 ? after.verdict : 'start_failed', `operatord exited with code ${exited}: ${after.summary}`), { inspect: after });
    }
    await sleep(50);
  }
  throw fail('start_failed', 'operatord did not start in time.');
}

/** What a daemon binary is: {version, build, schema}. Older binaries only report a version. */
export function describeBinary(binary) {
  const once = (args) => new Promise((res) => execFile(binary, args, { timeout: 10000 }, (e, out) => res(e ? null : String(out).trim())));
  return once(['build']).then(async (out) => {
    try { const b = JSON.parse(out); return { version: String(b.version), build: String(b.build ?? '0'), schema: Number(b.schema) }; } catch { /* older binary */ }
    const version = await once(['version']);
    return version ? { version, build: null, schema: null } : null;
  });
}

/**
 * Stops the running daemon: a graceful `daemon.shutdown` first (it hands running tasks back with
 * their checkpoints), a bounded wait, then — only if it is still holding on — `operatord
 * terminate`, which signals the lock holder after verifying it is that operatord process.
 * Returns {stopped, how: 'graceful'|'terminated'|'not_running'}.
 */
export async function stopDaemon({ env = process.env, paths = daemonPaths(env), client = null, timeoutMs = 60000, binary = findDaemonBinary(env), escalate = true, graceMs = 8000 } = {}) {
  const lockHeld = async () => {
    if (!binary) return isRunning({ paths, timeoutMs: 1000 });
    const i = await inspectDaemon({ env, paths, binary, timeoutMs: 1000 });
    return i.inspected ? Boolean(i.lock?.held) : i.verdict === 'healthy';
  };
  const answering = await isRunning({ paths, timeoutMs: 2000 });
  if (!answering && !(await lockHeld())) return { stopped: false, how: 'not_running' };
  let refused = null;
  // One that does not answer cannot be asked: it goes straight to the bounded wait and escalation.
  if (answering) {
    try {
      // Says which version asks (the operatord it would start next): a v18 daemon refuses a stop
      // from a client that names no version, as Operator 16 to 17.1 did, or an older one, while a
      // newer app manages it.
      const desc = binary ? await describeBinary(binary).catch(() => null) : null;
      const owner = client || await connect({ role: 'owner', client: { name: 'stop', ...(desc?.version ? { version: desc.version } : {}), ...(desc?.build ? { build: String(desc.build) } : {}) }, env, paths, reconnect: false, helloTimeoutMs: 3000 });
      try { await owner.call('daemon.shutdown', {}, { timeoutMs: 5000 }); }
      catch (e) { if (e.code === 'conflict') refused = e; /* otherwise it may close the connection first */ }
      if (!client) owner.close();
    } catch { /* stopped answering meanwhile */ }
  }
  if (refused) throw refused;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isRunning({ paths, timeoutMs: 1000 })) && !(await lockHeld())) return { stopped: true, how: 'graceful' };
    await sleep(150);
  }
  if (!escalate || !binary) throw new DaemonError('stop_failed', 'operatord did not stop in time.');
  const r = await run(binary, ['terminate', '--dir', paths.dir, '--grace', String(graceMs)], {
    env: { ...env, OPERATOR_DAEMON_SOCKET: paths.socket, OPERATOR_INSPECT_TIMEOUT_MS: '1500' }, timeoutMs: graceMs + 20000,
  });
  let j = null;
  try { j = JSON.parse(r.stdout); } catch { /* older binary: no terminate */ }
  await journalRecovery({ component: 'daemon', failure: { kind: 'stop_timeout' }, step: 'restart', action: 'terminate', ok: r.code === 0, detail: j ? JSON.stringify(j).slice(0, 400) : r.stderr.slice(0, 400) }, { env });
  if (r.code === 0) return { stopped: true, how: j?.stopped ? 'terminated' : 'graceful', detail: j };
  throw Object.assign(new DaemonError(r.code === 5 ? 'foreign_holder' : 'stop_failed',
    j?.refused ? `operatord did not stop, and the process holding its lock could not be verified (${j.refused}); it was not signalled.` : 'operatord did not stop in time.'), { detail: j });
}

export async function socketExists(paths = daemonPaths()) {
  return Boolean(await stat(paths.socket).catch(() => null));
}

export { Worker } from './worker.js';
