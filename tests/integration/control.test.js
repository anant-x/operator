// The owner's global stop, enforced by operatord whatever an agent asks: nothing is leased, every
// authorization check is refused, no input lock is granted, running tasks are handed back (not
// lost), the stop survives a daemon restart, and only the owner can lift it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Worker } from '../../packages/daemon-client/index.js';
import { startDaemon, skipWithoutDaemon, until } from '../helpers/daemon.js';

const run = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('a halt refuses leases, checks and locks until the owner resumes', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(() => d.stop());
  const owner = await d.client('owner');
  const agent = await d.client('agent');

  await assert.rejects(agent.call('control.halt', {}), (e) => e.code === 'forbidden');
  const halted = await owner.call('control.halt', { reason: 'Testing the stop.' });
  assert.equal(halted.halted, true);
  const status = await owner.call('control.status');
  assert.equal(status.halted, true);
  assert.equal(status.reason, 'Testing the stop.');
  assert.equal((await owner.call('health')).halted, true);

  const check = await agent.call('authz.check', { category: 'read', summary: 'read a page', default: 'allow' });
  assert.equal(check.decision, 'deny');
  assert.equal(check.halted, true);
  await assert.rejects(agent.call('lock.acquire', { resource: 'input:physical', holder: 'a/1' }), (e) => e.code === 'forbidden');

  await agent.call('worker.register', { id: 'w1', name: 'w1', kinds: ['api'], capacity: 1 });
  await owner.call('task.create', { kind: 'api', goal: 'do something' });
  const t0 = Date.now();
  const leased = await agent.call('task.lease', { worker_id: 'w1', kinds: ['api'], max: 1, wait_ms: 600 });
  assert.deepEqual(leased, []);
  assert.ok(Date.now() - t0 >= 500, 'a halted lease waits out its wait time instead of spinning');

  // Agents cannot lift it; a parked lease request gets the task as soon as the owner does.
  await assert.rejects(agent.call('control.resume', {}), (e) => e.code === 'forbidden');
  const parked = agent.call('task.lease', { worker_id: 'w1', kinds: ['api'], max: 1, wait_ms: 5000 });
  await sleep(100);
  await owner.call('control.resume');
  const got = await parked;
  assert.equal(got.length, 1);
  assert.equal((await agent.call('authz.check', { category: 'read', summary: 'read a page', default: 'allow' })).decision, 'allow');
});

test('running tasks are handed back with their checkpoint and resume after the stop', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(() => d.stop());
  const owner = await d.client('owner');
  const runs = [];
  const client = await d.client('agent', 'w');
  const worker = await new Worker(client, {
    name: 'w', kinds: ['api'], capacity: 1,
    handler: async (ctx) => {
      runs.push(ctx.checkpoint);
      if (!ctx.checkpoint) await ctx.save({ step: 1 });
      while (!ctx.cancelled && runs.length === 1) await sleep(20);
      ctx.throwIfCancelled();
      return { result: { done: true, from: ctx.checkpoint } };
    },
  }).start();
  t.after(() => worker.stop({ graceMs: 100 }));
  const { id } = await owner.call('task.create', { kind: 'api', goal: 'long job' });
  await until(async () => (await owner.call('task.get', { id })).status === 'running');
  await until(() => runs.length === 1 && worker.running.get(id)?.checkpoint);

  await owner.call('control.halt', { reason: 'pause everything' });
  await until(async () => (await owner.call('task.get', { id })).status === 'queued', { message: 'task handed back' });
  await sleep(300);
  assert.equal(runs.length, 1, 'nothing runs while stopped');

  await owner.call('control.resume');
  await until(async () => (await owner.call('task.get', { id })).status === 'completed', { message: 'task finished after resume' });
  assert.deepEqual(runs[1], { step: 1 }, 'the second run starts from the checkpoint');
  const task = await owner.call('task.get', { id });
  assert.deepEqual(task.result, { done: true, from: { step: 1 } });
});

test('the stop survives a crash of the daemon, and the CLI can halt and resume', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(() => d.stop());
  const { stdout } = await run(d.bin, ['halt', 'from the command line', '--dir', d.dir], { env: d.env });
  assert.equal(JSON.parse(stdout).halted, true);
  await d.kill();
  await d.restart();
  const owner = await d.client('owner', 'after-crash');
  const status = await owner.call('control.status');
  assert.equal(status.halted, true);
  assert.equal(status.reason, 'from the command line');
  const agent = await d.client('agent', 'after-crash-agent');
  assert.equal((await agent.call('authz.check', { category: 'read', summary: 'x', default: 'allow' })).decision, 'deny');
  await run(d.bin, ['resume', '--dir', d.dir], { env: d.env });
  assert.equal((await owner.call('control.status')).halted, false);
});
