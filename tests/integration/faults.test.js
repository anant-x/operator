// v18 fault injection against a real operatord: the daemon is killed while a worker is in the
// middle of a consequential action. Each test checks what the world looks like afterwards (how
// many times the side effect happened, the journal, the task's final state and attempt count),
// not merely that an error was caught.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from '../../packages/daemon-client/index.js';
import { startCore, HOST_NAME } from '../../apps/core/launch.js';
import { startDaemon, skipWithoutDaemon, until } from '../helpers/daemon.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };

test('the daemon is killed while an action is in flight: the action is recorded once and the task finishes on the same attempt', { timeout: 60000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(() => d.stop());
  const owner = await d.client('owner', 'ui');
  const sent = [];             // the outside world: what was actually written
  const inAction = gate();
  const finishAction = gate();
  const c = await d.client('agent', 'writer');
  const w = await new Worker(c, {
    name: 'writer', kinds: ['files'], leaseMs: 15000, handler: async (ctx) => {
      const r = await ctx.act('file.write', { path: 'report.pdf' }, async () => {
        sent.push(ctx.task.id);
        inAction.open();
        await finishAction.p;  // the daemon dies here: the write happened, the journal does not know yet
        return { bytes: 1024 };
      }, { key: 'report-write' });
      await ctx.save({ step: 'written' });
      return { result: { duplicate: r.duplicate, bytes: r.result.bytes } };
    },
  }).start();
  t.after(() => w.stop({ graceMs: 100 }));

  const task = await owner.call('task.create', { kind: 'files', goal: 'save the report' });
  await inAction.p;
  const before = await owner.call('task.get', { id: task.id });
  assert.equal(before.status, 'running');
  await d.kill();
  await d.restart();
  await until(() => c.connected && owner.connected, { message: 'clients reconnect' });
  finishAction.open();

  const r = await owner.call('task.wait', { ids: [task.id], wait_ms: 20000 });
  const done = r.tasks[0];
  assert.equal(done.status, 'completed', done.error);
  assert.equal(done.attempts, 1, 'not requeued: the lease outlived the restart');
  assert.deepEqual(done.result, { duplicate: false, bytes: 1024 });
  assert.equal(sent.length, 1, 'the side effect happened once');
  const journal = await owner.call('journal.list', { task_id: task.id });
  assert.equal(journal.length, 1);
  assert.equal(journal[0].status, 'succeeded', 'the outcome reached the journal after the restart');
  const started = await owner.call('event.list', { types: ['daemon.started'] });
  assert.equal(started.at(-1).data.previous.clean_shutdown, false, 'the crash is recorded');
});

test('the daemon is down longer than the lease: the retry cannot repeat the action blindly, and it happens once', { timeout: 60000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(() => d.stop());
  const owner = await d.client('owner', 'ui');
  const sent = [];
  const attempts = [];
  const inAction = gate();
  const c = await d.client('agent', 'mailer');
  const w = await new Worker(c, {
    name: 'mailer', kinds: ['communication'], leaseMs: 2000, handler: async (ctx) => {
      attempts.push(ctx.task.attempts);
      const send = async () => {
        sent.push(ctx.task.id);
        inAction.open();
        if (sent.length === 1) await sleep(4500); // still sending while the daemon is gone
        return { message_id: 'm-1' };
      };
      try {
        const r = await ctx.act('email.send', { to: 'mira' }, send, { key: 'weekly-update' });
        return { result: { duplicate: r.duplicate } };
      } catch (e) {
        if (e.name !== 'ReconcileRequired') throw e;
        // The retry looks at the world (the Sent folder) instead of sending again.
        const [uncertain] = await ctx.uncertainActions();
        await ctx.reconcile(uncertain.id, sent.length ? 'happened' : 'not_happened', `sent folder has ${sent.length}`);
        const again = await ctx.act('email.send', { to: 'mira' }, send, { key: 'weekly-update' });
        return { result: { duplicate: again.duplicate, reconciled: true } };
      }
    },
  }).start();
  t.after(() => w.stop({ graceMs: 100 }));

  const task = await owner.call('task.create', { kind: 'communication', goal: 'send the weekly update to mira' });
  await inAction.p;
  await d.kill();
  await sleep(2600); // past the 2 s lease
  await d.restart();

  const r = await owner.call('task.wait', { ids: [task.id], wait_ms: 30000 }).catch(async () => {
    await until(() => owner.connected, { message: 'owner reconnects' });
    return owner.call('task.wait', { ids: [task.id], wait_ms: 30000 });
  });
  const done = r.tasks[0];
  assert.equal(done.status, 'completed', done.error);
  assert.equal(sent.length, 1, `the email went out once (attempts ${JSON.stringify(attempts)})`);
  assert.equal(done.result.duplicate, true, 'the second attempt found the first one\'s send');
  const journal = await owner.call('journal.list', { task_id: task.id });
  assert.equal(journal.length, 1, 'one action, not two');
  // Either the first attempt's outcome reached the journal after the restart, or the retry settled it
  // from the world; both end as one succeeded send.
  assert.equal(journal[0].status, 'succeeded', JSON.stringify(journal[0]));
  assert.ok(done.attempts >= 2, 'the expired lease was requeued');
});

// A daemon killed outright (SIGKILL, a crash) cannot stop the agent host it supervises. That host
// must not outlive it: the restarted daemon starts its own, and a leftover one would keep taking
// tasks with code nobody manages (after an update, the old version's).
test('the daemon is killed: its agent host does not outlive it, and the restarted daemon runs exactly one', { timeout: 90000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const home = await mkdtemp(join(tmpdir(), 'op-orphan-'));
  const env = { PATH: process.env.PATH, HOME: home, OPERATOR_HOME: join(home, '.operator'), ...(process.env.OPERATOR_DAEMON_BIN ? { OPERATOR_DAEMON_BIN: process.env.OPERATOR_DAEMON_BIN } : {}) };
  // A process that exited but was not yet reaped (a zombie, re-parented to pid 1) is not running.
  const alive = (pid) => {
    try { process.kill(pid, 0); } catch { return false; }
    const r = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
    return r.status === 0 && !/^Z/.test(r.stdout.trim());
  };
  const leftovers = [];
  t.after(async () => {
    for (const pid of leftovers) if (alive(pid)) process.kill(pid, 'SIGKILL');
    await rm(home, { recursive: true, force: true });
  });
  const core = await startCore({ env });
  assert.equal(core.available, true, core.reason);
  const host = await until(async () => (await core.owner.call('process.list')).find((p) => p.name === HOST_NAME && p.status === 'running'), { timeoutMs: 20000, message: 'agent host running' });
  const daemonPid = (await core.owner.call('health')).pid;
  leftovers.push(host.pid);
  core.close();

  process.kill(daemonPid, 'SIGKILL');
  await until(() => !alive(daemonPid), { message: 'the daemon is gone' });
  const again = await startCore({ env });
  t.after(async () => { await again.owner?.call('daemon.shutdown').catch(() => {}); again.close?.(); await new Promise((r) => setTimeout(r, 300)); });
  assert.equal(again.available, true, again.reason);
  const next = await until(async () => (await again.owner.call('process.list')).find((p) => p.name === HOST_NAME && p.status === 'running'), { timeoutMs: 20000, message: 'a new agent host' });
  leftovers.push(next.pid);
  assert.notEqual(next.pid, host.pid);

  await until(() => !alive(host.pid), { timeoutMs: 15000, message: 'the old agent host to exit' });
  // Exactly one host's workers are online, and they are the new host's.
  await until(async () => {
    const online = (await again.owner.call('worker.list')).filter((w) => w.status === 'online');
    return online.length > 0 && online.every((w) => w.pid === undefined || w.pid === next.pid || w.meta?.pid === next.pid);
  }, { timeoutMs: 15000, message: 'only the new host\'s workers online' });
});
