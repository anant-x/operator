// The app's browser worker on the extension's engine (apps/core/sharedBrowser.js), against a fake
// Chrome bridge: progress (phase, step, the controlled tab, a provider retry), the daemon's
// authorization and journal for each approval, sites, reconnection, failure kinds and cancelling.
// The real bridge and engine are covered end to end by tests/e2e/browser-parity.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runSharedBrowserTask, sharedEngine, progressOf, failureOf } from '../../apps/core/sharedBrowser.js';
import { submit, classify } from '../../apps/desktop/shell/command.js';

const TAB = { id: 12, title: 'Krillion', url: 'https://krillion.io/', allowed: true };

/** A fake bridge: agent.start, then agent.get walks through `views`; records every call. */
function fakeChrome(views, { capabilities = ['agent', 'models'], onCall } = {}) {
  const calls = [];
  let i = 0;
  const client = {
    async callEndpoint(name, method, params, opts) {
      calls.push({ name, method, params, opts });
      const hook = onCall?.(method, params, calls);
      if (hook !== undefined) return typeof hook === 'function' ? hook() : hook;
      if (method === 'status') return { connected: true, capabilities };
      if (method === 'agent.start') return { task_id: params.task_id, status: 'running', phase: 'planning', steps: 0, tab: TAB };
      if (method === 'agent.get') return views[Math.min(i++, views.length - 1)];
      if (method === 'agent.approve' || method === 'agent.reject' || method === 'agent.cancel') return views[Math.min(i, views.length - 1)];
      throw Object.assign(new Error(`unexpected ${method}`), { code: 'bad_request' });
    },
  };
  return { client, calls };
}

function context(client, over = {}) {
  const progress = [], blocked = [], acts = [], authorized = [], reconciled = [];
  const controller = new AbortController();
  const ctx = {
    id: 'task-1', task: { goal: 'play krillion and beat high score', input: {} }, client, signal: controller.signal,
    throwIfCancelled() { if (controller.signal.aborted) throw Object.assign(new Error('Cancelled.'), { name: 'TaskCancelled' }); },
    async progress(p) { progress.push(p); },
    async whileBlocked(reason, fn) { blocked.push(reason); return fn(); },
    async authorize(req) { authorized.push(req); return { decision: 'allow' }; },
    async act(kind, intent, fn, { key } = {}) { acts.push({ kind, intent, key }); return { duplicate: false, result: await fn({ id: `a${acts.length}` }) }; },
    async reconcile(id, outcome, note) { reconciled.push({ id, outcome, note }); },
    ...over,
  };
  return { ctx, progress, blocked, acts, authorized, reconciled, controller };
}

test('the extension\'s engine is used only when the connected extension offers it', async () => {
  assert.equal(await sharedEngine(fakeChrome([]).client), true);
  assert.equal(await sharedEngine(fakeChrome([], { capabilities: ['models'] }).client), false, 'an extension from before 18.1');
  assert.equal(await sharedEngine({ callEndpoint: async () => { throw Object.assign(new Error('no chrome'), { code: 'unavailable' }); } }), false);
});

test('a task runs on the engine: live progress with the controlled tab and a provider retry, then a verified result', async () => {
  const now = Date.now();
  const views = [
    { status: 'running', phase: 'observing', detail: 'Looking at Krillion', steps: 1, tab: TAB },
    { status: 'running', phase: 'retrying', detail: 'gemini is overloaded. Trying again in 5 s (2 of 6)', steps: 1, tab: TAB, retry: { kind: 'overloaded', provider: 'gemini', model: 'gemini-3.8-flash', attempt: 2, of: 6, next_at: now + 5000, reason: 'overloaded (503)' } },
    { status: 'running', phase: 'acting', detail: 'Typing an answer', steps: 2, tab: TAB, model: { provider: 'anthropic', model: 'a-model', via: 'app' } },
    { status: 'completed', phase: 'done', steps: 9, tab: TAB, final_answer: 'Scored 4120, above the high score of 3900.', model: { provider: 'anthropic', model: 'a-model', via: 'app' } },
  ];
  const { client, calls } = fakeChrome(views);
  const { ctx, progress } = context(client, { task: { goal: 'play krillion and beat high score', input: { route: 'browser', tab: 12, context: 'From the command window', target: { host: 'krillion.io' } } } });
  const out = await runSharedBrowserTask(ctx, { pollMs: 1 });
  assert.equal(out.verified, true);
  assert.equal(out.result.engine, 'chrome-extension');
  assert.equal(out.result.summary, 'Scored 4120, above the high score of 3900.');
  assert.deepEqual(out.result.tab, { id: 12, title: 'Krillion', host: 'krillion.io', allowed: true });
  assert.equal(out.result.model.via, 'app');

  const start = calls.find((c) => c.method === 'agent.start');
  assert.equal(start.params.task_id, 'task-1');
  assert.equal(start.params.tab, 12, 'works in the tab the router matched');
  assert.equal(start.params.route, 'browser');
  assert.match(start.params.goal, /^play krillion and beat high score\n\nContext from Operator: From the command window/);
  assert.equal(start.opts.effect, 'act');
  assert.ok(calls.filter((c) => c.method === 'agent.get').every((c) => c.opts.effect === 'read'));

  // Progress: shown once per change, with the tab, the retry countdown and the model.
  const phases = progress.map((p) => p.phase);
  assert.deepEqual(phases, ['planning', 'observing', 'retrying', 'acting', 'done']);
  assert.ok(progress.every((p) => p.engine === 'chrome' && p.tab?.host === 'krillion.io'));
  const retry = progress.find((p) => p.retry);
  assert.deepEqual({ ...retry.retry, next_at: undefined }, { kind: 'overloaded', provider: 'gemini', model: 'gemini-3.8-flash', attempt: 2, of: 6, next_at: undefined, reason: 'overloaded (503)' });
  assert.equal(progress.find((p) => p.phase === 'acting').model.provider, 'anthropic');
});

test('a run its completion check did not confirm is returned unverified; a watch keeps going', async () => {
  const mon = await runSharedBrowserTask(context(fakeChrome([{ status: 'monitoring', steps: 3, tab: TAB, final_answer: 'Watching for the next round.' }]).client).ctx, { pollMs: 1 });
  assert.equal(mon.verified, false);
  assert.equal(mon.result.monitoring, true);
});

test('each approval is decided by the daemon\'s policy and journaled once, then given to Chrome by its id', async () => {
  const pa = { id: 't9:4:abc', authority: 'operator', consequence: 'send', domain: 'web.whatsapp.com', action: { type: 'type', text: 'See you at 7', target: 'Type a message' } };
  const views = [
    { status: 'waiting_approval', steps: 4, tab: TAB, pending_approval: pa },
    { status: 'waiting_approval', steps: 4, tab: TAB, pending_approval: pa }, // not decided twice
    { status: 'completed', steps: 5, tab: TAB, final_answer: 'Replied.' },
  ];
  const { client, calls } = fakeChrome(views, { onCall: (m) => (m === 'agent.approve' ? { status: 'running', phase: 'acting', steps: 4, tab: TAB } : undefined) });
  const { ctx, authorized, acts } = context(client);
  const out = await runSharedBrowserTask(ctx, { pollMs: 1 });
  assert.equal(out.result.summary, 'Replied.');
  assert.deepEqual(authorized, [{ category: 'send', summary: 'Type "See you at 7" into Type a message on web.whatsapp.com', domain: 'web.whatsapp.com' }]);
  assert.equal(acts.length, 1);
  assert.equal(acts[0].kind, 'chrome.type');
  assert.equal(acts[0].key, 'task-1:chrome-engine:t9:4:abc');
  assert.equal(acts[0].intent.consequence, 'send');
  const approve = calls.filter((c) => c.method === 'agent.approve');
  assert.equal(approve.length, 1);
  assert.equal(approve[0].params.approval, 't9:4:abc');
  assert.equal(approve[0].opts.effect, 'act');
  // An approval the extension itself handles (a task started in the side panel) is not the app's.
  const own = fakeChrome([{ status: 'waiting_approval', steps: 1, tab: TAB, pending_approval: { ...pa, authority: 'extension' } }, { status: 'completed', steps: 2, tab: TAB }]);
  const c2 = context(own.client);
  await runSharedBrowserTask(c2.ctx, { pollMs: 1 });
  assert.equal(c2.authorized.length, 0);
});

test('refused by the policy: Chrome is told to decline that request, and the task fails as not authorized', async () => {
  const pa = { id: 'x:1:a', authority: 'operator', consequence: 'purchase', domain: 'shop.example', action: { type: 'click', target: 'Place order' } };
  const { client, calls } = fakeChrome([{ status: 'waiting_approval', steps: 2, tab: TAB, pending_approval: pa }]);
  const { ctx, acts } = context(client, { authorize: async () => { throw Object.assign(new Error('The owner declined.'), { name: 'NotAuthorized' }); } });
  await assert.rejects(runSharedBrowserTask(ctx, { pollMs: 1 }), (e) => e.name === 'NotAuthorized');
  const reject = calls.find((c) => c.method === 'agent.reject');
  assert.equal(reject.params.approval, 'x:1:a');
  assert.match(reject.params.reason, /Not authorized in Operator: The owner declined/);
  assert.equal(acts.length, 0, 'nothing journaled as done');
});

test('an approval interrupted before Chrome answered is reconciled as not given, then given once', async () => {
  const pa = { id: 'r:2:z', authority: 'operator', consequence: 'send', domain: 'mail.example', action: { type: 'click', target: 'Send' } };
  const { client } = fakeChrome([{ status: 'waiting_approval', steps: 2, tab: TAB, pending_approval: pa }, { status: 'waiting_approval', steps: 2, tab: TAB, pending_approval: pa }, { status: 'completed', steps: 3, tab: TAB }],
    { onCall: (m) => (m === 'agent.approve' ? { status: 'completed', steps: 3, tab: TAB, final_answer: 'Sent.' } : undefined) });
  let first = true;
  const c = context(client);
  c.ctx.act = async (kind, intent, fn, { key }) => {
    c.acts.push({ kind, key });
    if (first) { first = false; throw Object.assign(new Error('reconcile first'), { name: 'ReconcileRequired', action: { id: 'journal-7' } }); }
    return { duplicate: false, result: await fn() };
  };
  const out = await runSharedBrowserTask(c.ctx, { pollMs: 1 });
  assert.equal(out.result.summary, 'Sent.');
  assert.deepEqual(c.reconciled.map((r) => [r.id, r.outcome]), [['journal-7', 'not_happened']]);
  assert.equal(c.acts.length, 2);
  assert.equal(c.acts[0].key, c.acts[1].key);
});

test('a site the app may not use: the task waits for the owner, naming it, and carries on once allowed', async () => {
  const views = [
    { status: 'waiting_user_input', steps: 1, tab: { ...TAB, url: '', origin: 'https://krillion.io', allowed: false }, pending_site: { origin: 'https://krillion.io' }, pending_question: 'Operator is not allowed on krillion.io yet.' },
    { status: 'waiting_user_input', steps: 1, tab: TAB, pending_site: { origin: 'https://krillion.io' } },
    { status: 'running', phase: 'observing', steps: 1, tab: TAB },
    { status: 'completed', steps: 4, tab: TAB, final_answer: 'Done.' },
  ];
  const { client } = fakeChrome(views);
  const { ctx, blocked, progress } = context(client);
  const out = await runSharedBrowserTask(ctx, { pollMs: 1 });
  assert.equal(out.verified, true);
  assert.deepEqual(blocked, ['Allow krillion.io for Operator so the task can continue.']);
  const waiting = progress.find((p) => p.site);
  assert.equal(waiting.site, 'https://krillion.io');
  assert.equal(waiting.tab.allowed, false);
});

test('Chrome goes away mid-task: the task waits for it (freeing its slot), then follows the same run', async () => {
  let gets = 0;
  const { client, calls } = fakeChrome([], {
    onCall: (m) => {
      if (m === 'agent.get') {
        gets++;
        if (gets === 1) return () => { throw Object.assign(new Error('Chrome is not connected'), { code: 'unavailable' }); };
        return { status: 'completed', steps: 2, tab: TAB, final_answer: 'Done after reconnecting.' };
      }
      return undefined;
    },
  });
  const { ctx, blocked, progress } = context(client);
  const out = await runSharedBrowserTask(ctx, { pollMs: 1, reconnectPollMs: 1 });
  assert.equal(out.result.summary, 'Done after reconnecting.');
  assert.deepEqual(blocked, ['Waiting for Chrome to reconnect to Operator.']);
  assert.ok(progress.some((p) => p.phase === 'waiting_chrome'));
  assert.equal(calls.filter((c) => c.method === 'agent.start').length, 1, 'not started a second time');
});

test('failures keep their kind for the app\'s recovery; stopped and reset runs are not retried; cancelling stops Chrome too', async () => {
  const failed = fakeChrome([{ status: 'failed', steps: 3, error: 'gemini is overloaded after 7 tries', failure: { kind: 'overloaded', provider: 'gemini', attempts: [{ provider: 'gemini', ok: false }] } }]);
  const e = await runSharedBrowserTask(context(failed.client).ctx, { pollMs: 1 }).catch((x) => x);
  assert.equal(e.kind, 'overloaded');
  assert.equal(e.provider, 'gemini');
  assert.match(e.message, /overloaded after 7 tries/);
  assert.equal(e.attempts.length, 1);

  const stopped = await runSharedBrowserTask(context(fakeChrome([{ status: 'stopped' }]).client).ctx, { pollMs: 1 }).catch((x) => x);
  assert.equal(stopped.retryable, false);
  assert.equal(stopped.kind, 'cancelled');
  const reset = await runSharedBrowserTask(context(fakeChrome([{ status: 'unknown' }]).client).ctx, { pollMs: 1 }).catch((x) => x);
  assert.equal(reset.retryable, false);

  const running = fakeChrome([{ status: 'running', phase: 'acting', steps: 1, tab: TAB }]);
  const c = context(running.client);
  const run = runSharedBrowserTask(c.ctx, { pollMs: 5 });
  await new Promise((r) => setTimeout(r, 30));
  c.controller.abort(new Error('Cancelled by the owner'));
  await assert.rejects(run, (x) => x.name === 'TaskCancelled');
  assert.ok(running.calls.some((x) => x.method === 'agent.cancel'));

  assert.equal(failureOf({ error: 'x' }).kind, undefined, 'an engine failure with no provider kind is left to the default policy');
  assert.equal(progressOf({ status: 'queued' }).phase, 'queued');
});

test('the desktop command center sends the production command to the browser, in the open Krillion tab', async () => {
  const tabs = [{ id: 12, url: 'https://krillion.io/', title: 'Krillion', active: true }];
  assert.equal(classify('play krillion and beat high score', { tabs }).target.tab, 12);
  const created = [];
  const owner = { async call(method, params) { if (method === 'task.create') { created.push(params); return { id: 'task-1', ...params }; } return null; } };
  const r = await submit({ text: 'play krillion and beat high score' }, { owner, attachmentsDir: '/nonexistent', routing: async () => ({ tabs }) });
  assert.equal(r.route, 'browser');
  assert.equal(r.routing.suggested, 'browser');
  assert.equal(r.routing.confidence, 'high');
  assert.equal(created[0].kind, 'browser');
  assert.equal(created[0].input.tab, 12);
  assert.deepEqual(created[0].input.target, { host: 'krillion.io', title: 'Krillion', site: 'krillion' });
  // The route the owner picks is remembered for next time.
  const kv = new Map();
  const owner2 = { async call(method, params) { if (method === 'kv.get') return { value: kv.get(params.key) }; if (method === 'kv.set') { kv.set(params.key, params.value); return {}; } return { id: 't2', ...params }; } };
  await submit({ text: 'tidy the weekly standup notes', route: 'development' }, { owner: owner2, attachmentsDir: '/nonexistent' });
  assert.equal([...kv.values()][0][0].route, 'development');
});

test('keep_tabs reaches the engine only when the task asks for it', async () => {
  const done = [{ status: 'completed', steps: 2, tab: TAB, final_answer: 'Found it.' }];
  const keep = fakeChrome(done);
  await runSharedBrowserTask(context(keep.client, { task: { goal: 'find the release date', input: { keep_tabs: true } } }).ctx, { pollMs: 1 });
  assert.equal(keep.calls.find((c) => c.method === 'agent.start').params.keep_tabs, true);
  const plain = fakeChrome(done);
  await runSharedBrowserTask(context(plain.client, { task: { goal: 'find the release date', input: {} } }).ctx, { pollMs: 1 });
  assert.equal('keep_tabs' in plain.calls.find((c) => c.method === 'agent.start').params, false);
});
