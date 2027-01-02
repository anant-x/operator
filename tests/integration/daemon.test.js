// operatord + daemon client: authentication, concurrency, delegation, recovery and fault injection.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Worker, DaemonClient } from '../../packages/daemon-client/index.js';
import { NotAuthorized } from '../../packages/daemon-client/worker.js';
import { startDaemon, skipWithoutDaemon, until } from '../helpers/daemon.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CLIENT = new URL('../../packages/daemon-client/index.js', import.meta.url).href;

test('only same-user clients with the current token connect; agents cannot act as the owner', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(() => d.stop());
  writeFileSync(join(d.dir, 'stolen'), 'f'.repeat(64));
  const bad = new DaemonClient({ socket: d.paths.socket, tokenFile: join(d.dir, 'stolen'), reconnect: false });
  await assert.rejects(bad.open(), (e) => e.code === 'unauthorized');
  const agent = await d.client('agent');
  assert.equal(agent.info.role, 'agent');
  const r = await agent.call('authz.check', { category: 'send', summary: 'email Sam' });
  assert.equal(r.decision, 'ask');
  await assert.rejects(agent.call('approval.decide', { id: r.approval_id, approved: true }), (e) => e.code === 'forbidden');
  await assert.rejects(agent.call('authz.rules.add', { effect: 'allow', match: { categories: ['send'] } }), (e) => e.code === 'forbidden');
  const owner = await d.client('owner');
  const decided = await owner.call('approval.decide', { id: r.approval_id, approved: true });
  assert.equal(decided.status, 'approved');
});

test('agents run concurrently while the physical input lock is held by one at a time', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(() => d.stop());
  const owner = await d.client('owner');
  const spans = { input: [], api: [] };
  const handler = (kind) => async (ctx) => {
    if (kind === 'desktop') {
      const lock = await ctx.lock('input:physical');
      const start = Date.now();
      await sleep(40);
      spans.input.push([start, Date.now(), lock.token]);
      await lock.release();
    } else {
      const start = Date.now();
      await sleep(120);
      spans.api.push([start, Date.now()]);
    }
    return { result: { ok: true } };
  };
  const workers = [];
  for (let i = 0; i < 3; i++) {
    const c = await d.client('agent', `desk${i}`);
    workers.push(await new Worker(c, { name: `desk${i}`, kinds: ['desktop'], capacity: 2, handler: handler('desktop') }).start());
  }
  const api = await d.client('agent', 'api');
  workers.push(await new Worker(api, { name: 'api', kinds: ['api', 'research'], capacity: 4, handler: handler('api') }).start());
  t.after(() => Promise.all(workers.map((w) => w.stop({ graceMs: 100 }))));

  const ids = [];
  for (let i = 0; i < 8; i++) ids.push((await owner.call('task.create', { kind: 'desktop', goal: `click ${i}` })).id);
  for (let i = 0; i < 8; i++) ids.push((await owner.call('task.create', { kind: i % 2 ? 'api' : 'research', goal: `fetch ${i}` })).id);
  const r = await owner.call('task.wait', { ids, wait_ms: 20000 });
  assert.equal(r.done, true);
  assert.ok(r.tasks.every((x) => x.status === 'completed'), JSON.stringify(r.tasks.map((x) => x.status)));

  const input = spans.input.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < input.length; i++) assert.ok(input[i][0] >= input[i - 1][1], 'physical input never overlaps');
  const tokens = input.map((s) => s[2]);
  assert.deepEqual([...tokens].sort((a, b) => a - b), tokens, 'fencing tokens increase in grant order');
  const api_ = spans.api.sort((a, b) => a[0] - b[0]);
  const overlapping = api_.some((s, i) => i > 0 && s[0] < api_[i - 1][1]);
  assert.ok(overlapping, 'API agents run at the same time');
  const apiDuring = api_.some((s) => input.some((u) => s[0] < u[1] && u[0] < s[1]));
  assert.ok(apiDuring, 'API agents keep working while a desktop agent holds the input');
});

test('a task delegates a dependency graph, waits without holding the input, and combines results', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(() => d.stop());
  const owner = await d.client('owner');
  let lockFreeWhileWaiting = null;
  const c1 = await d.client('agent', 'planner');
  const planner = await new Worker(c1, {
    name: 'planner', kinds: ['plan'], handler: async (ctx) => {
      await ctx.lock('input:physical');
      const g = await ctx.delegate([
        { ref: 'flights', kind: 'research', goal: 'find flights' },
        { ref: 'hotel', kind: 'research', goal: 'find a hotel' },
        { ref: 'summary', kind: 'research', goal: 'summarise', deps: ['flights', 'hotel'] },
      ]);
      const done = await ctx.wait(Object.values(g.ids));
      return { result: { parts: done.tasks.map((x) => x.result?.text) }, verified: true };
    },
  }).start();
  const c2 = await d.client('agent', 'researcher');
  const researcher = await new Worker(c2, {
    name: 'researcher', kinds: ['research'], capacity: 2, handler: async (ctx) => {
      if (ctx.task.goal === 'find flights') {
        // While the planner waits it must not hold the mouse and keyboard. This task can start
        // before the planner has begun to wait.
        await until(async () => (await c2.call('task.get', { id: ctx.task.parent_id })).status === 'waiting', { timeoutMs: 5000, message: 'the planner to wait' });
        const probe = await c2.call('lock.acquire', { resource: 'input:physical', holder: 'probe', ttl_ms: 1000 });
        lockFreeWhileWaiting = probe.acquired;
        await c2.call('lock.release', { resource: 'input:physical', holder: 'probe' });
      }
      return { result: { text: ctx.task.goal + ': done' } };
    },
  }).start();
  t.after(() => Promise.all([planner.stop({ graceMs: 100 }), researcher.stop({ graceMs: 100 })]));
  const task = await owner.call('task.create', { kind: 'plan', goal: 'plan a trip' });
  const r = await owner.call('task.wait', { ids: [task.id], wait_ms: 15000 });
  assert.equal(r.tasks[0].status, 'completed');
  assert.deepEqual(r.tasks[0].result.parts.sort(), ['find a hotel: done', 'find flights: done', 'summarise: done']);
  assert.equal(r.tasks[0].verified, true);
  assert.equal(lockFreeWhileWaiting, true);
  const children = await owner.call('task.list', { parent_id: task.id });
  assert.equal(children.length, 3);
});

test('a crashed worker\'s task is recovered quickly and its in-flight action must be reconciled', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(() => d.stop());
  const owner = await d.client('owner');
  const task = await owner.call('task.create', { kind: 'communication', goal: 'send the report' });
  // A separate process leases the task, starts sending, and is killed mid-action.
  const script = `
    import { DaemonClient, Worker } from ${JSON.stringify(CLIENT)};
    const c = await new DaemonClient({ socket: ${JSON.stringify(d.paths.socket)}, tokenFile: ${JSON.stringify(d.paths.token)} }).open();
    await new Worker(c, { name: 'doomed', kinds: ['communication'], handler: async (ctx) => {
      await ctx.act('email.send', { to: 'boss' }, async () => { console.log('SENDING'); await new Promise(() => {}); }, { key: 'report-email' });
    }}).start();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((res) => child.stdout.on('data', (b) => { if (String(b).includes('SENDING')) res(); }));
  const killedAt = Date.now();
  child.kill('SIGKILL');

  let reconcileSeen = null;
  const c = await d.client('agent', 'rescuer');
  const rescuer = await new Worker(c, {
    name: 'rescuer', kinds: ['communication'], handler: async (ctx) => {
      const uncertain = await ctx.uncertainActions();
      reconcileSeen = uncertain.length;
      // Blind retry is refused until the outcome is settled.
      await assert.rejects(ctx.act('email.send', { to: 'boss' }, async () => 'sent', { key: 'report-email' }), (e) => e.name === 'ReconcileRequired');
      await ctx.reconcile(uncertain[0].id, 'happened', 'found in Sent folder');
      const again = await ctx.act('email.send', { to: 'boss' }, async () => { throw Error('must not send twice'); }, { key: 'report-email' });
      assert.equal(again.duplicate, true);
      return { result: { recovered: true } };
    },
  }).start();
  t.after(() => rescuer.stop({ graceMs: 100 }));
  const r = await owner.call('task.wait', { ids: [task.id], wait_ms: 20000 });
  const recoveredMs = r.tasks[0].finished_at - killedAt;
  assert.equal(r.tasks[0].status, 'completed', r.tasks[0].error);
  assert.equal(reconcileSeen, 1);
  assert.ok(recoveredMs < 6000, `recovered in ${recoveredMs} ms`);
  const m = await owner.call('metrics.summary', {});
  assert.ok(JSON.stringify(m).includes('recovery'), JSON.stringify(m));
});

test('the daemon survives a crash: state persists and clients reconnect and resume their event stream', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(() => d.stop());
  const owner = await d.client('owner', 'ui');
  const seen = [];
  await owner.subscribe({ types: ['demo.'] }, (e) => seen.push(e.data.n));
  await owner.call('event.publish', { type: 'demo.tick', data: { n: 1 } });
  const task = await owner.call('task.create', { kind: 'api', goal: 'survive' });
  await until(() => seen.length === 1, { message: 'first event' });
  await d.kill();
  await d.restart();
  // The client reconnects by itself (re-reading the rotated token).
  await until(() => owner.connected, { message: 'reconnect' });
  const other = await d.client('agent', 'publisher');
  await other.call('event.publish', { type: 'demo.tick', data: { n: 2 } });
  await other.call('event.publish', { type: 'demo.tick', data: { n: 3 } });
  await until(() => seen.length === 3, { message: 'events after restart' });
  assert.deepEqual(seen, [1, 2, 3]);
  const again = await owner.call('task.get', { id: task.id });
  assert.equal(again.status, 'queued');
  const started = await owner.call('event.list', { types: ['daemon.started'] });
  assert.equal(started.at(-1).data.previous.clean_shutdown, false, 'the crash is recorded');
});

test('authorization waits for the owner without blocking other agents, and remembered approvals apply next time', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(() => d.stop());
  const owner = await d.client('owner');
  const sent = [];
  const c = await d.client('agent', 'comms');
  const w = await new Worker(c, {
    name: 'comms', kinds: ['communication'], capacity: 2, handler: async (ctx) => {
      await ctx.authorize({ category: 'send', summary: ctx.task.goal, domain: 'mail.example.com' });
      sent.push(ctx.task.goal);
      return { result: 'sent' };
    },
  }).start();
  const c2 = await d.client('agent', 'other');
  const other = await new Worker(c2, { name: 'other', kinds: ['api'], handler: async () => ({ result: 'ok' }) }).start();
  t.after(() => Promise.all([w.stop({ graceMs: 100 }), other.stop({ graceMs: 100 })]));

  const first = await owner.call('task.create', { kind: 'communication', goal: 'reply to Sam' });
  const pending = await until(async () => (await owner.call('approval.list', {}))[0], { message: 'approval request' });
  assert.equal((await owner.call('task.get', { id: first.id })).status, 'waiting');
  const side = await owner.call('task.create', { kind: 'api', goal: 'unrelated' });
  assert.equal((await owner.call('task.wait', { ids: [side.id], wait_ms: 5000 })).done, true, 'others continue meanwhile');
  await owner.call('approval.decide', { id: pending.id, approved: true, remember: { scope: 'kind' } });
  await owner.call('task.wait', { ids: [first.id], wait_ms: 5000 });
  const second = await owner.call('task.create', { kind: 'communication', goal: 'reply to Alex' });
  const r = await owner.call('task.wait', { ids: [second.id], wait_ms: 5000 });
  assert.equal(r.tasks[0].status, 'completed');
  assert.equal((await owner.call('approval.list', {})).length, 0, 'no second prompt');
  assert.deepEqual(sent, ['reply to Sam', 'reply to Alex']);

  // A denial fails the task instead of acting.
  await owner.call('authz.rules.add', { effect: 'deny', match: { categories: ['send'], goal_contains: ['everyone'] } });
  const third = await owner.call('task.create', { kind: 'communication', goal: 'email everyone' });
  const r3 = await owner.call('task.wait', { ids: [third.id], wait_ms: 5000 });
  assert.equal(r3.tasks[0].status, 'failed');
  assert.match(r3.tasks[0].error, /standing rule/);
  assert.ok(NotAuthorized);
});

test('cancellation interrupts a running agent', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(() => d.stop());
  const owner = await d.client('owner');
  const c = await d.client('agent', 'slow');
  let aborted = false;
  const w = await new Worker(c, {
    name: 'slow', kinds: ['research'], leaseMs: 3000, handler: async (ctx) => {
      await new Promise((res) => ctx.signal.addEventListener('abort', res));
      aborted = true;
      ctx.throwIfCancelled();
    },
  }).start();
  t.after(() => w.stop({ graceMs: 100 }));
  const task = await owner.call('task.create', { kind: 'research', goal: 'long job' });
  await until(async () => (await owner.call('task.get', { id: task.id })).status === 'running', { message: 'running' });
  await owner.call('task.cancel', { id: task.id });
  const r = await owner.call('task.wait', { ids: [task.id], wait_ms: 5000 });
  assert.equal(r.tasks[0].status, 'cancelled');
  assert.equal(aborted, true);
});

test('a stopped worker takes no more tasks, even with a lease request parked in the daemon', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(() => d.stop());
  const owner = await d.client('owner');
  const c = await d.client('agent', 'stopping');
  const ran = [];
  const w = await new Worker(c, { name: 'stopping', kinds: ['research'], handler: async (ctx) => { ran.push(ctx.id); return 'ok'; } }).start();
  await sleep(200); // its task.lease is now parked in the daemon (wait_ms 15 s)
  const t0 = Date.now();
  await w.stop({ graceMs: 100 });
  assert.ok(Date.now() - t0 < 2500, 'stop() returns without waiting out the parked lease');
  const task = await owner.call('task.create', { kind: 'research', goal: 'after stop' });
  await sleep(700);
  assert.deepEqual(ran, []);
  assert.equal((await owner.call('task.get', { id: task.id })).status, 'queued');
  const status = (await owner.call('worker.list', {})).find((x) => x.id === w.id)?.status;
  assert.equal(status, 'stopped');
  await assert.rejects(c.call('task.lease', { worker_id: w.id, kinds: ['research'] }), (e) => e.code === 'conflict');
  // A heartbeat that arrives late does not revive it; registering again does.
  await c.call('worker.heartbeat', { id: w.id });
  assert.equal((await owner.call('worker.list', {})).find((x) => x.id === w.id)?.status, 'stopped');
  const w2 = await new Worker(c, { name: 'stopping', id: w.id, kinds: ['research'], handler: async (ctx) => { ran.push(ctx.id); return 'ok'; } }).start();
  t.after(() => w2.stop({ graceMs: 100 }));
  assert.equal((await owner.call('task.wait', { ids: [task.id], wait_ms: 5000 })).tasks[0].status, 'completed');
  assert.deepEqual(ran, [task.id]);
});

test('supervised worker processes are restarted after a crash', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const script = `
    import { DaemonClient } from ${JSON.stringify(CLIENT)};
    const c = await new DaemonClient({ socket: process.env.OPERATOR_DAEMON_SOCKET, tokenFile: process.env.OPERATOR_DAEMON_TOKEN_FILE }).open();
    await c.call('worker.register', { id: 'sup-' + process.pid, kinds: ['api'] });
    setInterval(() => {}, 1000);`;
  const d = await startDaemon({ workers: [{ name: 'host', command: process.execPath, args: ['--input-type=module', '-e', script], restart: 'always' }] });
  t.after(() => d.stop());
  const owner = await d.client('owner');
  const first = await until(async () => (await owner.call('process.list', {})).find((p) => p.status === 'running'), { message: 'supervised process' });
  await until(async () => (await owner.call('worker.list', {})).some((w) => w.id === 'sup-' + first.pid), { message: 'it registered' });
  process.kill(first.pid, 'SIGKILL');
  const second = await until(async () => (await owner.call('process.list', {})).find((p) => p.status === 'running' && p.pid !== first.pid), { message: 'restart' });
  assert.ok(second.restarts >= 1);
  await until(async () => (await owner.call('worker.list', {})).some((w) => w.id === 'sup-' + second.pid && w.status === 'online'), { message: 're-registered' });
});
