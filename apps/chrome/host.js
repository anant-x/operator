#!/usr/bin/env node
// Operator's native-messaging host. Chrome starts it (through the launcher the app writes) when
// Operator's extension calls chrome.runtime.connectNative, and keeps it running while the port is
// open. It joins the two authenticated halves of the bridge:
//   extension <-> host   Chrome starts the host only for the extension IDs in the host manifest
//                        and passes the caller's origin; the host checks it, and the install must
//                        be paired (pairing.js) before anything is relayed.
//   host <-> operatord   the daemon's Unix socket, same OS user, the agent token.
// The host registers the "chrome" endpoint, so the app and the agents call the browser through
// operatord (which applies the owner's stop), and forwards a few requests from the extension
// (queueing a task, unified memory, events) the other way. stdout carries Chrome's frames only.
import { appendFileSync, mkdirSync, readFileSync, statSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, daemonPaths } from '../../packages/daemon-client/index.js';
import { isMain } from '../core/entry.js';
import { ENDPOINT, EXTENSION_ID } from './identity.js';
import { FrameReader, encode } from './framing.js';
import { Pairings } from './pairing.js';

const CALL_TIMEOUT_MS = 11 * 60 * 1000; // the daemon's own limit (10 min) answers the caller first
const REQUESTS = new Set(['task.create', 'task.get', 'task.list', 'task.cancel', 'memory.search', 'memory.import', 'control.status', 'config.get', 'model.complete', 'model.status']);
// Bridge protocol: 2 adds heartbeats (ping/pong with the core's state), core error details,
// the shared model configuration and launch_failed from the launcher. Version-1 extensions work.
export const PROTOCOL = 2;
export const MIN_PROTOCOL = 1;

/** Why the core cannot be reached, in words the owner can act on. */
export function coreProblem(e) {
  const code = String(e?.code || '');
  const msg = String(e?.message || e || '');
  if (/ENOENT|ECONNREFUSED|not_running/.test(code + msg)) return { code: 'not_running', message: 'Operator\'s background service is not running. Open the Operator app.' };
  if (/unauthorized|EACCES|token/i.test(code + msg)) return { code: 'refused', message: 'Operator\'s background service refused this connection. Click Repair Chrome Connection in Operator.' };
  if (/timeout|ETIMEDOUT/i.test(code + msg)) return { code: 'not_answering', message: 'Operator\'s background service is not answering. Operator repairs this when it opens.' };
  if (/conflict|protocol|version/i.test(code + msg)) return { code: 'incompatible', message: 'This Chrome bridge and Operator\'s background service are different versions. Click Repair Chrome Connection in Operator.' };
  return { code: code || 'unreachable', message: `Operator's background service could not be reached (${msg.slice(0, 120)}).` };
}

/**
 * `host.js --probe`: what the app's Repair runs through the launcher. Checks that the host
 * starts on this Node and can reach operatord as an agent, prints one JSON line and exits.
 */
export async function probe({ env = process.env, connectCore = (o) => connect(o), timeoutMs = 4000 } = {}) {
  const out = { ok: false, protocol: PROTOCOL, node: process.versions.node, host: fileURLToPath(import.meta.url), app: env.OPERATOR_CHROME_APP || null, core: null };
  try {
    const c = await Promise.race([
      connectCore({ role: 'agent', client: { name: 'chrome-bridge-probe', kind: 'chrome' }, env, paths: daemonPaths(env), reconnect: false }),
      new Promise((_, rej) => setTimeout(() => rej(Object.assign(Error('timeout'), { code: 'timeout' })), timeoutMs).unref?.()),
    ]);
    const h = await c.call('health').catch(() => null);
    c.close();
    out.core = { reachable: true, version: h?.version || null };
    out.ok = true;
  } catch (e) {
    out.core = { reachable: false, ...coreProblem(e) };
  }
  return out;
}

export function chromePaths(env = process.env, home = env.HOME || homedir()) {
  const operatorHome = env.OPERATOR_HOME || join(home, '.operator');
  const dir = join(operatorHome, 'chrome');
  return { operatorHome, dir, config: join(dir, 'host.json'), log: join(operatorHome, 'logs', 'chrome-host.log') };
}

export function readConfig(paths) {
  try { return JSON.parse(readFileSync(paths.config, 'utf8')); } catch { return {}; }
}

/** The extension IDs this host serves: Operator's fixed ID, plus any the owner added for development. */
export function allowedIds(config) {
  const ids = Array.isArray(config.extension_ids) && config.extension_ids.length ? config.extension_ids : [EXTENSION_ID];
  return new Set(ids.filter((x) => /^[a-p]{32}$/.test(x)));
}

export function originId(argv) {
  const o = argv.find((a) => /^chrome-extension:\/\/[a-p]{32}\/?$/.test(a));
  return o ? o.slice('chrome-extension://'.length, 'chrome-extension://'.length + 32) : null;
}

/**
 * Runs the host on the given streams. Returns a promise that settles when Chrome closes the port.
 * Everything it needs is injectable, so tests drive it without Chrome.
 */
export async function runHost({
  env = process.env, argv = process.argv, stdin = process.stdin, stdout = process.stdout,
  paths = chromePaths(env), connectCore = (o) => connect(o), retryMs = 1000, pairingCheckMs = 2000,
} = {}) {
  mkdirSync(join(paths.operatorHome, 'logs'), { recursive: true, mode: 0o700 });
  const log = (m) => {
    try {
      if (statSync(paths.log, { throwIfNoEntry: false })?.size > 1_000_000) renameSync(paths.log, paths.log + '.1');
      appendFileSync(paths.log, `${new Date().toISOString()} [${process.pid}] ${m}\n`, { mode: 0o600 });
    } catch { /* logging never breaks the bridge */ }
  };
  const config = readConfig(paths);
  const allowed = allowedIds(config);
  const caller = originId(argv);
  const pairings = new Pairings(paths.dir);
  const send = (msg) => { try { stdout.write(encode(msg)); } catch (e) { log(`not sent: ${e.message}`); } };

  let hello = null, paired = false, client = null, endpoint = null, closed = false;
  let core = 'waiting', halted = null, replaced = false, coreDetail = null, lastSeenSent = 0;
  const calls = new Map();
  let seq = 0;
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });

  log(`started for ${caller || 'an unknown caller'} (Node ${process.versions.node})`);
  const status = () => send({ type: 'status', core, halted, replaced, paired, ...(coreDetail && core !== 'connected' ? { core_detail: coreDetail } : {}) });

  const info = () => ({
    extension_id: hello?.id, version: hello?.version, instance: hello?.instance,
    browser: String(hello?.browser || '').slice(0, 120), profile: String(hello?.profile || '').slice(0, 80),
    host_pid: process.pid, connected_at: connectedAt, protocol: hello?.protocol || 1, app: env.OPERATOR_CHROME_APP || null,
  });
  const connectedAt = Date.now();

  // The owner can disconnect this browser from the app at any time (Disconnect, or forgetting the
  // pairing): the live connection ends then, not at Chrome's next restart.
  let pairingWatch = null;
  const stillPaired = async () => Boolean((await pairings.all())[hello?.instance]);
  function revoked() {
    if (closed) return;
    log(`the pairing for ${hello?.instance} was removed in the app; disconnecting`);
    send({ type: 'unpaired', revoked: true, message: 'Operator disconnected this browser. Click Connect Chrome in Operator to connect it again.' });
    finish();
  }

  /** A call from the app or an agent, through operatord, to the extension. */
  const forward = async (method, params, meta) => {
    if (!(await stillPaired().catch(() => true))) { revoked(); throw Object.assign(Error('This browser was disconnected from Operator.'), { code: 'unavailable' }); }
    return relay(method, params, meta);
  };
  const relay = (method, params, meta) => new Promise((resolve, reject) => {
    if (closed) return reject(Object.assign(Error('Chrome closed the connection.'), { code: 'unavailable' }));
    const id = ++seq;
    const timer = setTimeout(() => { calls.delete(id); reject(Object.assign(Error(`Chrome did not answer ${method}.`), { code: 'timeout' })); }, CALL_TIMEOUT_MS);
    calls.set(id, { resolve, reject, timer, method });
    send({ type: 'call', id, method, params, effect: meta.effect, role: meta.role, source: meta.source });
  });

  async function joinCore() {
    let delay = retryMs;
    while (!closed && !client) {
      try {
        client = await connectCore({ role: 'agent', client: { name: 'chrome-bridge', kind: 'chrome' }, env, paths: daemonPaths(env) });
      } catch (e) {
        const p = coreProblem(e);
        if (core !== 'waiting' || coreDetail?.code !== p.code) { core = 'waiting'; coreDetail = { ...p, since: coreDetail?.since || Date.now() }; status(); }
        log(`Operator core not reachable (${e.code || e.message}); retrying`);
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, 5000);
      }
    }
    if (closed) { client?.close(); return; }
    client.on('disconnected', () => { core = 'reconnecting'; status(); log('core disconnected; reconnecting'); });
    client.on('connected', () => { core = 'connected'; status(); log('core reconnected'); });
    client.on('endpoint-notice', (n) => {
      if (n.state !== 'replaced') return;
      replaced = true; status();
      log('another Chrome profile connected to Operator; this one stands by');
    });
    endpoint = await client.serveEndpoint(ENDPOINT, info(), forward);
    await client.subscribe({ types: ['control.'] }, (e) => {
      halted = e.type === 'control.halted' ? { reason: e.data?.reason || 'Stopped by you.' } : null;
      send({ type: 'control', halted });
    });
    const c = await client.call('control.status').catch(() => null);
    halted = c?.halted ? { reason: c.reason || 'Stopped by you.' } : null;
    core = 'connected';
    coreDetail = null;
    status();
    log(`registered the ${ENDPOINT} endpoint for ${hello.id} ${hello.version}`);
    // The shared model configuration (owned by operatord) for the extension's own model calls.
    const sendConfig = async () => {
      const doc = await client.call('config.get', {}).catch(() => null);
      if (doc && typeof doc.revision === 'number') send({ type: 'config', revision: doc.revision, mode: doc.config?.routing?.mode || null, providers: Object.fromEntries(Object.entries(doc.config?.providers || {}).map(([k, v]) => [k, { model: typeof v?.model === 'string' ? v.model : null, enabled: v?.enabled !== false }])) });
    };
    await sendConfig();
    await client.subscribe({ types: ['config.changed'] }, () => { sendConfig().catch(() => {}); }).catch(() => {});
  }

  async function onHello(h) {
    hello = { id: String(h.id || ''), version: String(h.version || ''), instance: String(h.instance || ''), browser: h.browser, profile: h.profile, protocol: Number(h.protocol) || 1 };
    if (!caller || hello.id !== caller || !allowed.has(caller)) {
      log(`refused ${hello.id} (origin ${caller})`);
      send({ type: 'refused', message: 'This extension is not the Operator extension the app set up. Click Connect Chrome in Operator.' });
      return finish();
    }
    if (await pairings.verify(hello.instance, h.secret)) paired = true;
    else {
      // Not paired yet: wait (checking every second) for the owner to click Connect Chrome.
      send({ type: 'unpaired', message: 'Open Operator and click Connect Chrome to allow this browser.' });
      log(`waiting for the owner to pair ${hello.instance || 'a new install'}`);
      while (!closed && !paired) {
        if (await pairings.windowOpen()) {
          const p = await pairings.pair(hello.instance, { browser: hello.browser, label: hello.profile }).catch(() => null);
          if (p) { hello.instance = p.instance; paired = true; send({ type: 'paired', instance: p.instance, secret: p.secret }); log(`paired ${p.instance}`); }
        }
        if (!paired) await new Promise((r) => setTimeout(r, 1000));
      }
      if (closed) return;
    }
    let onDisk = null;
    try { onDisk = JSON.parse(readFileSync(join(config.extension_dir || '', 'manifest.json'), 'utf8')).version; } catch { /* not installed by the app */ }
    pairingWatch = setInterval(() => { stillPaired().then((ok) => { if (!ok) revoked(); }, () => {}); }, pairingCheckMs);
    pairingWatch.unref?.();
    send({ type: 'welcome', instance: hello.instance, operator_version: config.operator_version || null, extension_on_disk: onDisk, protocol: PROTOCOL, min_protocol: MIN_PROTOCOL });
    status();
    joinCore().catch((e) => log(`could not join the core: ${e.message}`));
  }

  /** Requests from the extension to Operator, limited to what the extension needs. */
  async function onRequest(r) {
    const reply = (ok, body) => send({ type: 'response', id: r.id, ok, ...(ok ? { result: body } : { error: body }) });
    try {
      if (!paired) throw Object.assign(Error('This browser is not paired with Operator.'), { code: 'not_paired' });
      if (!REQUESTS.has(r.method)) throw Object.assign(Error(`${r.method} is not available to the extension.`), { code: 'forbidden' });
      if (!client?.connected) throw Object.assign(Error('Operator is not running. Open the Operator app.'), { code: 'unavailable' });
      const p = r.params || {};
      let result;
      if (r.method === 'task.create') {
        // The shared queue: work started in Chrome runs in Operator, on Chrome.
        result = await client.call('task.create', {
          kind: 'browser', goal: String(p.goal || '').slice(0, 4000), source: 'chrome',
          input: { ...(p.input && typeof p.input === 'object' ? p.input : {}), via: 'chrome' },
          requirements: { capabilities: ['chrome'] }, ...(Number.isFinite(p.priority) ? { priority: p.priority } : {}),
        });
      } else if (r.method === 'memory.import') {
        result = await importMemories(client, p.records, hello.instance);
      } else if (r.method === 'model.complete' || r.method === 'model.status') {
        // The app's models for the extension's browser engine (apps/core/modelEndpoint.js): the same
        // router, keys and fallback order as the app's own agents. A page's text and screenshot
        // reach the providers the owner configured in Operator, under its data boundary.
        result = await client.callEndpoint('models', r.method === 'model.status' ? 'status' : 'complete', p, { effect: 'read', timeoutMs: 180000 });
      } else if (r.method === 'task.list') {
        result = await client.call('task.list', { kind: 'browser', limit: Math.min(50, Number(p.limit) || 20), ...(Array.isArray(p.status) ? { status: p.status } : {}) });
      } else {
        result = await client.call(r.method, p);
      }
      reply(true, result);
    } catch (e) {
      reply(false, { code: e.code || 'failed', message: String(e.message || e).slice(0, 500) });
    }
  }

  function onEvent(m) {
    // Facts for the rest of Operator (a download finished, a site was allowed); no page content.
    if (!client?.connected || !/^[a-z][a-z_.]{1,40}$/.test(String(m.name || ''))) return;
    client.call('event.publish', { type: `chrome.${m.name}`, data: m.data && typeof m.data === 'object' ? m.data : {} }).catch(() => {});
  }

  function onMessage(m) {
    if (!m || typeof m !== 'object') return;
    if (m.type === 'hello') { if (!hello) onHello(m).catch((e) => { log(`hello failed: ${e.message}`); finish(); }); return; }
    if (m.type === 'request' && !paired) { onRequest(m); return; } // answered: not paired
    if (!hello || !paired) return;
    if (m.type === 'result') {
      const c = calls.get(m.id);
      if (!c) return;
      calls.delete(m.id);
      clearTimeout(c.timer);
      if (m.ok) c.resolve(m.result ?? null);
      else c.reject(Object.assign(Error(String(m.error?.message || 'Chrome could not do that.')), { code: m.error?.code || 'failed' }));
    } else if (m.type === 'request') onRequest(m);
    else if (m.type === 'event') onEvent(m);
    else if (m.type === 'info') endpoint?.update({ ...info(), ...(m.info && typeof m.info === 'object' ? { tabs: m.info.tabs, sites: m.info.sites } : {}) }).catch(() => {});
    else if (m.type === 'ping') {
      send({ type: 'pong', core, t: m.t ?? null });
      // The heartbeat reaches the app through the endpoint record (at most every 20 s).
      if (endpoint && Date.now() - lastSeenSent > 20000) { lastSeenSent = Date.now(); endpoint.update({ ...info(), last_seen: lastSeenSent }).catch(() => {}); }
    }
  }

  function finish() {
    if (closed) return;
    closed = true;
    clearInterval(pairingWatch);
    // These calls reached Chrome: whatever they did is unknown, not undone.
    for (const c of calls.values()) { clearTimeout(c.timer); c.reject(Object.assign(Error('Chrome closed the connection before answering.'), { code: 'interrupted' })); }
    calls.clear();
    client?.close();
    log('Chrome closed the connection');
    resolveDone();
  }

  const reader = new FrameReader(onMessage, { onError: (e) => { log(e.message); finish(); } });
  stdin.on('data', (c) => reader.push(c));
  stdin.on('end', finish);
  stdin.on('close', finish);
  return done;
}

/** The extension's own memories, into Operator's memory (stable ids, so a re-import updates). */
export async function importMemories(client, records, instance = '') {
  const list = (Array.isArray(records) ? records : []).filter((r) => r && r.id && (r.text || r.content)).slice(0, 5000);
  let imported = 0;
  for (const r of list) {
    const content = String(r.text || r.content).slice(0, 2000);
    await client.call('memory.put', {
      id: `mem_chrome_${String(r.id).replace(/[^\w-]/g, '').slice(0, 40)}`, content, source: 'chrome',
      type: ['episodic', 'semantic', 'procedural', 'preference', 'profile', 'project', 'task', 'decision'].includes(r.type) ? r.type : 'semantic',
      confidence: Math.min(1, Math.max(0, Number(r.confidence) || 0.75)), observed_at: Number(r.createdAt) || Date.now(),
      provenance: { from: 'chrome-extension', instance },
    });
    imported++;
  }
  return { imported };
}

if (isMain(import.meta.url)) {
  if (process.argv.includes('--probe')) probe().then((r) => { process.stdout.write(JSON.stringify(r) + '\n'); process.exit(r.ok ? 0 : 2); });
  else runHost().then(() => process.exit(0), () => process.exit(1));
}
