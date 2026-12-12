#!/usr/bin/env node
// Remote agent host: runs Operator agents on another machine for the owner's operatord.
//
// On the owner's machine (operatord started with --remote 0.0.0.0:7443):
//   operatord remote pair "Lab PC" --host 192.168.1.20 [--kinds research,api,browser]
// prints a one-time pairing (device id, token, certificate fingerprint). On the other machine:
//   node apps/core/remote.js join '<pairing JSON>'   saves it (the token goes to the OS credential
//                                                     store, never to a file)
//   node apps/core/remote.js run                      serves tasks until stopped
//
// The device leases only the kinds it was paired for, with its own model keys, browser and
// screen. It never reaches the owner's memory, inbox or settings, and its locks are its own: it
// cannot take the owner's mouse and keyboard. `operatord remote revoke <id>` cuts it off at once.
import Anthropic from '@anthropic-ai/sdk';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { connectRemote } from '../../packages/daemon-client/index.js';
import { createRouter, readSecret, resolveKey, writeSecret } from '../../packages/providers/index.js';
import { canRunVirtualDisplays, DisplayPool } from './displays.js';
import { browserWorker, desktopWorker, physicalDisplay, TOOL_KINDS, toolWorker } from './workers.js';

const int = (v, d) => (Number.isFinite(Number(v)) && v !== undefined && v !== '' ? Number(v) : d);

export function remoteConfigPath(env = process.env) {
  return join(env.OPERATOR_HOME || join(env.HOME || homedir(), '.operator'), 'remote.json');
}

/** Validates a pairing from `operatord remote pair` and splits it into config (file) and token (secret). */
export function parsePairing(text, { host } = {}) {
  let p;
  try { p = typeof text === 'string' ? JSON.parse(text) : text; } catch { throw Error('The pairing is not valid JSON. Copy the whole output of `operatord remote pair`.'); }
  const config = {
    host: host || p.host, port: Number(p.port), fingerprint: String(p.fingerprint || '').toUpperCase(),
    device_id: p.device_id, name: p.name, kinds: Array.isArray(p.kinds) ? p.kinds : [],
  };
  if (!config.host) throw Error('Give the owner machine\'s address with --host (or pair with --host).');
  if (!Number.isInteger(config.port) || config.port <= 0) throw Error('The pairing has no port: start operatord with --remote.');
  if (!/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(config.fingerprint)) throw Error('The pairing has no valid certificate fingerprint.');
  if (!/^dev_[\w]+$/.test(config.device_id || '')) throw Error('The pairing has no device id.');
  if (typeof p.token !== 'string' || p.token.length < 32) throw Error('The pairing has no device token.');
  return { config, token: p.token };
}

export async function joinRemote(text, { env = process.env, host, store = writeSecret } = {}) {
  const { config, token } = parsePairing(text, { host });
  let stored = true;
  try { await store('remote', token); } catch { stored = false; }
  const file = remoteConfigPath(env);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(`${file}.tmp`, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  await rename(`${file}.tmp`, file);
  return { config, file, stored };
}

export async function loadRemoteConfig(env = process.env) {
  return JSON.parse(await readFile(remoteConfigPath(env), 'utf8'));
}

/** The device token: OPERATOR_REMOTE_TOKEN, else the OS credential store (account "remote"). */
export async function remoteToken(env = process.env, read = readSecret) {
  return env.OPERATOR_REMOTE_TOKEN || (await read('remote').catch(() => null));
}

/**
 * Connects to the owner's operatord as a paired device and starts the agents this machine can run
 * among the kinds the device was paired for. `router` may be a function of the connected client.
 */
export async function startRemoteHost({ config, token, env = process.env, home = env.HOME || homedir(), router, anthropic, launch,
  toolCapacity = int(env.OPERATOR_TOOL_AGENTS, 4), browserCapacity = int(env.OPERATOR_BROWSER_AGENTS, 2),
  virtualDisplays = int(env.OPERATOR_VIRTUAL_DISPLAYS, 0), physical, fetchImpl, log = (m) => console.error(m) } = {}) {
  if (!token) throw Error('No device token: run `remote.js join` again, or set OPERATOR_REMOTE_TOKEN.');
  const client = await connectRemote({ host: config.host, port: config.port, fingerprint: config.fingerprint, token, client: { name: `remote-host:${config.name || 'device'}` } });
  const kinds = new Set(config.kinds || []);
  const allowed = (k) => kinds.has('*') || kinds.has(k);
  router = typeof router === 'function' ? router(client) : (router ?? await createRouter({ daemon: client, env }));
  if (anthropic === undefined) {
    const key = await resolveKey('anthropic', { env });
    anthropic = key ? new Anthropic({ apiKey: key }) : null;
  }
  const workers = [];
  const notes = [];
  let pool = null;
  const toolKinds = TOOL_KINDS.filter(allowed);
  if (toolKinds.length) {
    if (Object.keys(router.providers).length) workers.push(toolWorker(client, { router, home, capacity: toolCapacity, kinds: toolKinds, memory: false, ...(fetchImpl ? { fetchImpl } : {}) }));
    else notes.push('Tool agents need a model provider key on this machine.');
  }
  if (allowed('browser') || allowed('desktop')) {
    if (!anthropic) notes.push('Browser and desktop agents use computer use, which needs an Anthropic key on this machine.');
    else {
      if (allowed('browser') && browserCapacity > 0) workers.push(browserWorker(client, { anthropic, router, home, capacity: browserCapacity, launch, memory: false }));
      if (allowed('desktop')) {
        if (virtualDisplays > 0 && canRunVirtualDisplays()) pool = await DisplayPool.start(virtualDisplays);
        const phys = physical !== undefined ? physical : physicalDisplay({ env });
        if (pool || phys) workers.push(desktopWorker(client, { anthropic, router, home, pool, physical: phys, memory: false }));
        else notes.push('No display on this machine for desktop agents.');
      }
    }
  }
  await Promise.all(workers.map((w) => w.start()));
  client.on('refused', (e) => log(`The Operator core refused this device: ${e.message}`));
  let stopped = false;
  return {
    client, router, workers, notes, pool,
    async stop({ graceMs = 10000 } = {}) {
      if (stopped) return;
      stopped = true;
      await Promise.all(workers.map((w) => w.stop({ graceMs }).catch(() => {})));
      pool?.stop();
      client.close();
    },
  };
}

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  const env = process.env;
  const flag = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
  if (cmd === 'join' && arg) {
    const r = await joinRemote(arg, { env, host: flag('--host') });
    console.log(`Paired as ${r.config.name} (${r.config.device_id}) with ${r.config.host}:${r.config.port}. Settings saved to ${r.file}.`);
    if (!r.stored) console.log('Could not store the device token in the OS credential store. Set OPERATOR_REMOTE_TOKEN for `remote.js run` instead.');
    return;
  }
  if (cmd === 'run') {
    const config = await loadRemoteConfig(env);
    const host = await startRemoteHost({ config, token: await remoteToken(env) });
    console.log(`Operator remote host ready for ${config.host}:${config.port}: ${host.workers.map((w) => `${w.name}×${w.capacity}`).join(', ') || 'no workers'}`);
    for (const n of host.notes) console.log('  note: ' + n);
    const shutdown = async () => { await host.stop(); process.exit(0); };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
    host.client.on('refused', () => process.exit(2)); // revoked or the certificate changed: do not restart in a loop
    host.client.on('closed', () => process.exit(1));
    return;
  }
  console.error('usage: remote.js join \'<pairing JSON>\' [--host HOST] | remote.js run');
  process.exit(2);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((e) => { console.error('Remote host failed: ' + (e.message || e)); process.exit(1); });
}
