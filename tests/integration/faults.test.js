// v18 fault injection against a real operatord: the daemon is killed while a worker is in the
// middle of a consequential action. Each test checks what the world looks like afterwards (how
// many times the side effect happened, the journal, the task's final state and attempt count),
// not merely that an error was caught.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from '../../packages/daemon-client/index.js';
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
  if (process.env.FAULT_DEBUG) console.error('attempts', attempts, 'journal', JSON.stringify(journal), 'task', done.attempts, JSON.stringify(done.result));
  assert.equal(journal.length, 1, 'one action, not two');
  // Either the first attempt's outcome reached the journal after the restart, or the retry settled it
  // from the world; both end as one succeeded send.
  assert.equal(journal[0].status, 'succeeded', JSON.stringify(journal[0]));
  assert.ok(done.attempts >= 2, 'the expired lease was requeued');
});
