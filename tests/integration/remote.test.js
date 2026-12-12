// Remote workers: a paired device joins operatord over TLS, runs the kinds it was paired for,
// reaches only its own work, and is cut off at once when the owner revokes it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { connect as netConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectRemote, Worker } from '../../packages/daemon-client/index.js';
import { joinRemote, parsePairing, startRemoteHost } from '../../apps/core/remote.js';
import { startDaemon, skipWithoutDaemon, until } from '../helpers/daemon.js';
import { call, checker, provider, routerFor } from '../helpers/scripted.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BAD_FP = Array(32).fill('AB').join(':');

/** A daemon with the remote listener and one paired device. `defer` cleanups run last-in first-out, before the daemon stops. */
async function setup(t, kinds = ['research']) {
  const d = await startDaemon({ args: ['--remote', '127.0.0.1:0'] });
  const cleanups = [];
  t.after(async () => {
    for (const f of cleanups.reverse()) await f();
    await d.stop();
  });
  const owner = await d.client('owner', 'owner');
  const pairing = await owner.call('remote.pair', { name: 'lab', kinds, host: '127.0.0.1' });
  return { d, owner, pairing, config: parsePairing(pairing).config, defer: (f) => cleanups.push(f) };
}

test('a device needs the pinned certificate and a valid token; only the owner pairs and lists devices', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const { d, owner, pairing, defer } = await setup(t);
  assert.match(pairing.fingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  assert.ok(pairing.port > 0 && d.output.includes(pairing.fingerprint));
  assert.match(pairing.device_id, /^dev_/);
  const remote = { host: '127.0.0.1', port: pairing.port, reconnect: false };
  await assert.rejects(connectRemote({ ...remote, fingerprint: BAD_FP, token: pairing.token }), (e) => e.code === 'untrusted');
  await assert.rejects(connectRemote({ ...remote, fingerprint: pairing.fingerprint, token: 'f'.repeat(64) }), (e) => e.code === 'unauthorized');
  const rc = await connectRemote({ ...remote, fingerprint: pairing.fingerprint, token: pairing.token });
  defer(() => rc.close());
  assert.equal(rc.info.role, 'remote');
  assert.equal(rc.namespace, `${pairing.device_id}/`);
  // A local agent cannot pair devices or list them; the owner can.
  const agent = await d.client('agent', 'local');
  await assert.rejects(agent.call('remote.pair', { name: 'x' }), (e) => e.code === 'forbidden');
  const list = await owner.call('remote.list', {});
  assert.equal(list[0].id, pairing.device_id);
  assert.ok(list[0].last_seen, 'connecting is recorded');
  assert.equal(JSON.stringify(list).includes(pairing.token), false, 'the token is never listed');
  // Nothing the owner keeps is in reach.
  for (const [m, p] of [['memory.search', { query: 'x' }], ['task.list', {}], ['kv.get', { key: 'briefing:latest' }], ['item.list', {}], ['worker.list', {}], ['approval.list', {}], ['task.create', { kind: 'research', goal: 'x' }]]) {
    await assert.rejects(rc.call(m, p), (e) => e.code === 'forbidden', m);
  }
});

test('a remote device runs its allowed kinds with namespaced workers and locks, and sees only its own task events', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const { owner, pairing, config, defer } = await setup(t, ['research']);
  const home = await mkdtemp(join(tmpdir(), 'op-remote-'));
  defer(() => rm(home, { recursive: true, force: true }));
  const rc = await connectRemote({ host: config.host, port: config.port, fingerprint: config.fingerprint, token: pairing.token });
  defer(() => rc.close());

  // The worker runtime namespaces lock names: the device's "input:physical" is its own screen.
  const seen = { events: [] };
  const w = await new Worker(rc, {
    name: 'locker', kinds: ['research'], handler: async (ctx) => {
      const sub = await ctx.onMessage((data) => seen.events.push(data));
      const l = await ctx.lock('input:physical');
      seen.resource = l.resource;
      seen.locks = (await owner.call('lock.list', {})).map((x) => x.resource);
      await l.release();
      await until(() => seen.events.length, { message: 'message to the task' });
      await sub.close();
      seen.forbidden = await rc.call('lock.acquire', { resources: ['input:physical'], holder: ctx.holder, task_id: ctx.id, ttl_ms: 5000 }).then(() => null, (e) => e.code);
      return 'locked';
    },
  }).start();
  assert.ok(w.id.startsWith(`${pairing.device_id}/`));
  const lt = await owner.call('task.create', { kind: 'research', goal: 'lock test' });
  await until(async () => (await owner.call('task.get', { id: lt.id })).status === 'running', { message: 'leased by the device' });
  await owner.call('task.message', { to_task_id: lt.id, data: { hello: 'device' } });
  assert.equal((await owner.call('task.wait', { ids: [lt.id], wait_ms: 10000 })).tasks[0].status, 'completed');
  assert.equal(seen.resource, 'input:physical');
  assert.deepEqual(seen.locks, [`${pairing.device_id}/input:physical`], 'the owner\'s input:physical stays free');
  assert.deepEqual(seen.events, [{ hello: 'device' }], 'only messages to its task, no other events');
  assert.equal(seen.forbidden, 'forbidden');
  await w.stop({ graceMs: 200 });

  // The remote host's tool agents do research tasks with this machine's models and workspace.
  const alpha = provider('alpha', (v) => (/Wrote \S*OUT\.md/.test(v.lastText)
    ? { toolCalls: [call('task_complete', { summary: 'written', evidence: v.lastText })] }
    : { toolCalls: [call('write_file', { path: 'OUT.md', content: 'from the lab' })] }));
  const host = await startRemoteHost({ config, token: pairing.token, env: { HOME: home }, home, anthropic: null, router: (client) => routerFor(client, alpha, checker()), log: () => {} });
  defer(() => host.stop({ graceMs: 200 }));
  assert.deepEqual(host.workers.map((x) => x.kinds), [['research']], 'only the kinds it was paired for');
  assert.equal(alpha.calls.length, 0);
  const task = await owner.call('task.create', { kind: 'research', goal: 'Write the lab report to OUT.md' });
  const [done] = (await owner.call('task.wait', { ids: [task.id], wait_ms: 15000 })).tasks;
  assert.equal(done.status, 'completed', done.error);
  assert.equal(await readFile(join(home, '.operator', 'workspaces', task.id, 'OUT.md'), 'utf8'), 'from the lab');
  const tools = alpha.calls[0].tools.map((x) => x.name);
  assert.ok(!tools.includes('remember') && !tools.includes('recall'), 'no memory tools on a remote device');
  // A kind it was not paired for stays with the owner's machine.
  const api = await owner.call('task.create', { kind: 'api', goal: 'not for the lab' });
  await sleep(600);
  assert.equal((await owner.call('task.get', { id: api.id })).status, 'queued');
  const workers = await owner.call('worker.list', {});
  assert.ok(workers.filter((x) => x.status === 'online').every((x) => x.id.startsWith(`${pairing.device_id}/`)));
});

test('revoking a device closes its session at once and its running task goes back to the queue', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const { d, owner, pairing, config, defer } = await setup(t);
  const rc = await connectRemote({ host: config.host, port: config.port, fingerprint: config.fingerprint, token: pairing.token });
  let refused = null;
  rc.on('refused', (e) => { refused = e; });
  const closed = new Promise((r) => rc.once('closed', r));
  const w = await new Worker(rc, { name: 'slow', kinds: ['research'], handler: (ctx) => new Promise((res) => ctx.signal.addEventListener('abort', res)) }).start();
  const task = await owner.call('task.create', { kind: 'research', goal: 'long job' });
  await until(async () => (await owner.call('task.get', { id: task.id })).lease_owner?.startsWith(pairing.device_id), { message: 'leased by the device' });
  const t0 = Date.now();
  const r = await owner.call('remote.revoke', { id: pairing.device_id });
  assert.equal(r.revoked, true);
  assert.equal(r.tasks_requeued, 1);
  await closed;
  assert.ok(Date.now() - t0 < 5000, 'the session closes without waiting for a timeout');
  assert.equal(refused?.code, 'unauthorized', 'it does not keep reconnecting');
  await until(async () => (await owner.call('task.get', { id: task.id })).status === 'queued', { message: 'requeued' });
  // A local agent picks the task up.
  const local = await d.client('agent', 'local');
  const lw = await new Worker(local, { name: 'local', kinds: ['research'], handler: async () => 'done here' }).start();
  defer(() => lw.stop({ graceMs: 200 }));
  assert.equal((await owner.call('task.wait', { ids: [task.id], wait_ms: 10000 })).tasks[0].status, 'completed');
  await assert.rejects(connectRemote({ host: config.host, port: config.port, fingerprint: config.fingerprint, token: pairing.token, reconnect: false }), (e) => e.code === 'unauthorized');
  assert.ok((await owner.call('remote.list', {}))[0].revoked_at);
  w.stopping = true;
  clearInterval(w.beat);
});

test('pairing from the CLI and joining keep the token out of files; pairing needs the listener', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const { d, defer } = await setup(t);
  const out = execFileSync(d.bin, ['remote', 'pair', 'Lab PC', '--host', '10.0.0.5', '--kinds', 'research,browser', '--dir', d.dir], { encoding: 'utf8', env: d.env });
  const pairing = JSON.parse(out);
  assert.deepEqual(pairing.kinds, ['research', 'browser']);
  assert.equal(pairing.host, '10.0.0.5');
  const home = await mkdtemp(join(tmpdir(), 'op-join-'));
  defer(() => rm(home, { recursive: true, force: true }));
  let secret = null;
  const r = await joinRemote(out, { env: { HOME: home }, store: async (account, value) => { secret = { account, value }; } });
  assert.deepEqual(secret, { account: 'remote', value: pairing.token });
  const saved = await readFile(r.file, 'utf8');
  assert.equal(saved.includes(pairing.token), false, 'the token is not written to the settings file');
  assert.equal(JSON.parse(saved).fingerprint, pairing.fingerprint);
  assert.equal((await stat(r.file)).mode & 0o077, 0, 'settings are private to the user');
  assert.throws(() => parsePairing({ ...pairing, fingerprint: 'nope' }), /fingerprint/);
  assert.throws(() => parsePairing({ ...pairing, host: undefined }), /--host/);
  // Without --remote there is nothing to pair with.
  const plain = await startDaemon();
  defer(() => plain.stop());
  const owner = await plain.client('owner');
  await assert.rejects(owner.call('remote.pair', { name: 'x' }), (e) => e.code === 'unavailable');
});

test('subtasks a device delegates run only on that device, whatever it asks for', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const { d, owner, pairing, config, defer } = await setup(t, ['research']);
  // A local research agent is idle and would take any task it may.
  const local = await d.client('agent', 'local');
  const lw = await new Worker(local, { name: 'local', kinds: ['research'], handler: async () => 'ran locally' }).start();
  defer(() => lw.stop({ graceMs: 200 }));
  const rc = await connectRemote({ host: config.host, port: config.port, fingerprint: config.fingerprint, token: pairing.token });
  defer(() => rc.close());
  let parentTask = null;
  const rw = await new Worker(rc, {
    name: 'lab', kinds: ['research'], capacity: 2, handler: async (ctx) => {
      if (ctx.task.parent_id) return 'ran on the lab';
      parentTask = ctx.id;
      // Asking for another device, or smuggling the server's own parameters, changes nothing.
      const g = await ctx.client.call('task.create_graph', { parent_id: ctx.id, _device: 'dev_other', tasks: [
        { ref: 'a', kind: 'research', goal: 'sub a', requirements: { device: 'dev_other' } },
        { ref: 'b', kind: 'research', goal: 'sub b' },
      ] });
      await assert.rejects(ctx.delegate([{ kind: 'api', goal: 'not paired for this' }]), (e) => e.code === 'forbidden');
      await assert.rejects(ctx.delegate([{ kind: 'research', goal: 'on the owner\'s screen', input: { display: 'physical' } }]), (e) => e.code === 'forbidden');
      const r = await ctx.wait(Object.values(g.ids), { timeoutMs: 10000 });
      return r.tasks.map((x) => x.result);
    },
  }).start();
  defer(() => rw.stop({ graceMs: 200 }));
  const task = await owner.call('task.create', { kind: 'research', goal: 'fan out', requirements: { device: pairing.device_id } });
  const [done] = (await owner.call('task.wait', { ids: [task.id], wait_ms: 15000 })).tasks;
  assert.equal(done.status, 'completed', done.error);
  assert.equal(parentTask, task.id);
  assert.deepEqual(done.result, ['ran on the lab', 'ran on the lab'], 'the idle local agent took none of them');
  const subs = (await owner.call('task.list', { parent_id: task.id })).filter((x) => x.parent_id === task.id);
  assert.equal(subs.length, 2);
  for (const s of subs) assert.equal(s.requirements.device, pairing.device_id);
});

/** Collects newline-delimited replies on a raw socket. */
function rawLines(sock) {
  const got = [];
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { got.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  const closed = new Promise((r) => sock.once('close', r));
  sock.on('error', () => {});
  return { got, closed };
}

test('oversized lines: a hello is refused as soon as it is too big, a large request gets an error and the session goes on', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const { d, pairing } = await setup(t);
  // Unauthenticated, over the network: refused at 64 KB, not after buffering the whole line or the 5 s hello timeout.
  const tls = tlsConnect({ host: '127.0.0.1', port: pairing.port, rejectUnauthorized: false }); // a test peer that skips the pin on purpose
  await new Promise((r, j) => { tls.once('secureConnect', r); tls.once('error', j); });
  const remote = rawLines(tls);
  const t0 = Date.now();
  tls.write('{"method":"hello","params":{"device_token":"' + 'a'.repeat(200 * 1024));
  await remote.closed;
  assert.ok(Date.now() - t0 < 3000, `closed after ${Date.now() - t0} ms`);
  assert.equal(remote.got[0]?.error?.code, 'unauthorized');
  // Authenticated: a request over 8 MB is dropped with an error and the next request on the same connection works.
  const sock = netConnect(join(d.dir, 'operatord.sock'));
  await new Promise((r, j) => { sock.once('connect', r); sock.once('error', j); });
  const local = rawLines(sock);
  const token = (await readFile(join(d.dir, 'token'), 'utf8')).trim();
  sock.write(JSON.stringify({ id: 1, method: 'hello', params: { token, client: { name: 'raw' } } }) + '\n');
  await until(() => local.got.length === 1, { message: 'hello reply' });
  assert.ok(local.got[0].result, JSON.stringify(local.got[0]));
  const big = JSON.stringify({ id: 2, method: 'kv.put', params: { key: 'k', value: 'x'.repeat(9 * 1024 * 1024) } });
  await new Promise((r) => sock.write(big + '\n', r));
  sock.write(JSON.stringify({ id: 3, method: 'ping', params: {} }) + '\n');
  await until(() => local.got.length === 3, { timeoutMs: 15000, message: 'error and ping replies' });
  assert.match(local.got[1].error.message, /larger than 8 MB/);
  assert.equal(local.got[2].id, 3);
  assert.ok(local.got[2].result, JSON.stringify(local.got[2]));
  sock.end();
});
