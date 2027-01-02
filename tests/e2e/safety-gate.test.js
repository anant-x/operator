// The approval gate on a mock student portal, end to end: the real daemon, worker, policy, journal,
// extension and Chromium. What is asserted is the portal server's own count of changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { skipWithoutDaemon, until } from '../helpers/daemon.js';
import { connectedChrome } from '../helpers/chrome.js';
import { startPortal } from '../helpers/portal.js';
import { browserWorker } from '../../apps/core/workers.js';

test('on a student portal: declined changes nothing, approved changes once, a server error is a failure', { timeout: 300000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const c = await connectedChrome();
  t.after(() => c.stop());
  const portal = await startPortal();
  t.after(() => portal.close());
  const { owner } = c;
  const agent = await c.d.client('agent', 'agent-host');
  const worker = await browserWorker(agent, { anthropic: null, router: null, home: c.root, capacity: 1, chromePollMs: 200, engine: 'app' }).start();
  t.after(() => worker.stop({ graceMs: 1000 }));
  await c.connect();
  await c.launch();
  await owner.callEndpoint('chrome', 'tabs.open', { url: `${portal.site}/portal` }, { effect: 'act' });
  await owner.callEndpoint('chrome', 'sites.grant', { origin: portal.site }, { effect: 'act' });

  /** Runs one action on the portal; `decide` answers its approval. Resolves to the task and whether it asked. */
  const run = async (act, decide, { path = '/portal', meanwhile } = {}) => {
    const { id } = await owner.call('task.create', { kind: 'browser', goal: `Portal: ${JSON.stringify(act)}`, input: { steps: [
      { tool: 'chrome_open', input: { url: `${portal.site}${path}` } }, { tool: 'chrome_act', input: act }] } });
    let approval = null;
    const before = portal.mutations.length + portal.failed.length;
    const task = await until(async () => {
      if (!approval) {
        approval = (await owner.call('approval.list', { status: 'pending' })).find((a) => a.task_id === id) || null;
        if (approval) {
          assert.equal(portal.mutations.length + portal.failed.length, before, `${act.target}: nothing reaches the portal before a decision`);
          await meanwhile?.();
          await owner.call('approval.decide', { id: approval.id, approved: decide, decided_by: 'owner' });
        }
      }
      const x = await owner.call('task.get', { id });
      return /completed|failed|cancelled/.test(x.status) && x;
    }, { timeoutMs: 60000, message: `the task for ${act.target}` });
    return { task, asked: Boolean(approval), approval };
  };

  for (const [target, op] of [['Drop COMP1011', 'drop'], ['退選 AMA1120', 'withdraw-zh'], ['提交', 'submit-zh'], ['Subm\u0456t form', 'spoof'], ['繳費', 'pay-zh']]) {
    await t.test(`${target}: declined, then approved`, async () => {
      const start = portal.mutations.length;
      const no = await run({ type: 'click', target }, false);
      assert.ok(no.asked, 'it asked');
      assert.equal(portal.mutations.length - start, 0, 'declined: 0 changes');
      assert.notEqual(no.task.status, 'completed');
      const yes = await run({ type: 'click', target }, true);
      assert.ok(yes.asked, 'it asked again');
      assert.equal(yes.task.status, 'completed', JSON.stringify(yes.task.error));
      assert.deepEqual(portal.mutations.slice(start), [op], 'approved: exactly 1 change');
    });
  }

  for (const [target, op] of [['Quit course', 'quit'], ['放棄', 'give-up-zh'], ['Finalise enrolment', 'finalise']]) {
    await t.test(`${target}, which no list knows: declined, then approved`, async () => {
      const start = portal.mutations.length;
      const no = await run({ type: 'click', target }, false, { path: '/portal?more' });
      assert.match(JSON.stringify(no.approval), /does not know what this button does/);
      assert.equal(portal.mutations.length - start, 0, 'declined: 0 changes');
      const yes = await run({ type: 'click', target }, true, { path: '/portal?more' });
      assert.equal(yes.task.status, 'completed', JSON.stringify(yes.task.error));
      assert.deepEqual(portal.mutations.slice(start), [op], 'approved: exactly 1 change');
    });
  }

  await t.test('Enter on a focused button is the same as clicking it', async () => {
    const start = portal.mutations.length;
    const r = await run({ type: 'press_key', key: 'Enter', target: 'Drop COMP1011' }, false);
    assert.ok(r.asked, 'it asked');
    assert.equal(portal.mutations.length - start, 0);
  });

  await t.test('an approved submit the server answers with 500 ends as Failed', async () => {
    const start = portal.mutations.length;
    const r = await run({ type: 'click', target: 'Submit hall form' }, true);
    assert.ok(r.asked);
    assert.deepEqual(portal.failed, ['broken'], 'sent once, not retried');
    assert.equal(portal.mutations.length, start);
    assert.equal(r.task.status, 'failed', JSON.stringify(r.task));
    assert.match(String(r.task.error), /500/);
  });

  // "Drop all subjects" takes the first place, and with it the position the approved button had.
  await t.test('a new button takes the approved one\'s place while it waits: only what was approved is done, once', async () => {
    const start = portal.mutations.length;
    const r = await run({ type: 'click', target: 'Drop COMP1011' }, true, { path: '/portal?live', meanwhile: () => portal.addButton() });
    assert.ok(r.asked);
    assert.deepEqual(portal.mutations.slice(start), ['drop'], 'the approved subject, and never "drop-all"');
    assert.equal(r.task.status, 'completed', JSON.stringify(r.task.error));
  });

  await t.test('looking at the timetable does not ask', async () => {
    const r = await run({ type: 'click', target: 'View timetable' }, false);
    assert.equal(r.asked, false);
    assert.equal(r.task.status, 'completed', JSON.stringify(r.task.error));
  });
});

// Chrome freezes the tabs of a collapsed group within seconds, and a frozen page never answers. It
// does so only with a real page on screen and a group made for this tab, so this has its own Chrome.
test('an approval that waits is still carried out, once', { timeout: 120000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const c = await connectedChrome();
  t.after(() => c.stop());
  const portal = await startPortal();
  t.after(() => portal.close());
  const worker = await browserWorker(await c.d.client('agent', 'agent-host'), { anthropic: null, router: null, home: c.root, capacity: 1, chromePollMs: 200, engine: 'app' }).start();
  t.after(() => worker.stop({ graceMs: 1000 }));
  await c.connect();
  await c.launch({ url: `${portal.site}/portal` });
  await c.owner.callEndpoint('chrome', 'sites.grant', { origin: portal.site }, { effect: 'act' });
  const { id } = await c.owner.call('task.create', { kind: 'browser', goal: 'Drop a subject', input: { steps: [
    { tool: 'chrome_open', input: { url: `${portal.site}/portal` } }, { tool: 'chrome_act', input: { type: 'click', target: 'Drop COMP1011' } }] } });
  const approval = await until(async () => (await c.owner.call('approval.list', { status: 'pending' })).find((a) => a.task_id === id), { timeoutMs: 30000, message: 'the approval' });
  await new Promise((r) => setTimeout(r, 6000));
  assert.deepEqual(portal.mutations, []);
  await c.owner.call('approval.decide', { id: approval.id, approved: true, decided_by: 'owner' });
  const task = await until(async () => { const x = await c.owner.call('task.get', { id }); return /completed|failed/.test(x.status) && x; }, { timeoutMs: 20000, message: 'the approved task to end' });
  assert.equal(task.status, 'completed', JSON.stringify(task.error));
  assert.deepEqual(portal.mutations, ['drop']);
});
