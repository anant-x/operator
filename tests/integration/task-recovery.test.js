// Task recovery (v18) with a real operatord: a task that runs while the network is down or the
// Mac sleeps finishes later without using its attempts; one the owner must fix fails at once and
// says why; agents hold back under memory pressure; and a send whose answer Chrome lost is
// recorded as uncertain and never repeated by the retry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { startDaemon, skipWithoutDaemon, until } from '../helpers/daemon.js';
import { Worker } from '../../packages/daemon-client/worker.js';
import { exhaustedError } from '../../packages/providers/router.js';
import { runChromeTask } from '../../apps/core/chromeAgent.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const offline = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND api.example.test' } });

async function setup(t) {
  const d = await startDaemon();
  const workers = [];
  t.after(async () => { for (const w of workers) await w.stop({ graceMs: 500 }).catch(() => {}); await d.stop(); });
  const owner = await d.client('owner', 'app');
  const agent = await d.client('agent', 'agent-host');
  const start = async (opts) => { const w = new Worker(agent, { retryDelay: () => 1000, pressure: null, ...opts }); workers.push(w); return w.start(); };
  const task = async (o) => (await owner.call('task.create', { kind: 'api', goal: 'recovery test', max_attempts: 1, ...o })).id;
  const settled = async (id, timeoutMs = 20000) => {
    let t0;
    await until(async () => { t0 = await owner.call('task.get', { id }); return ['completed', 'failed', 'cancelled'].includes(t0.status); }, { timeoutMs, everyMs: 100, message: `task ${id} settled` });
    return t0;
  };
  const events = (id, type) => owner.call('event.list', { types: [type], task_id: id });
  return { d, owner, agent, start, task, settled, events };
}

test('a task that runs while the network is down waits and finishes, without using its one attempt', { timeout: 60000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const { start, task, settled, events } = await setup(t);
  let runs = 0;
  await start({ name: 'net', kinds: ['api'], handler: async () => { runs++; if (runs <= 2) throw offline(); return 'answered'; } });
  const id = await task();
  const done = await settled(id);
  assert.equal(done.status, 'completed', JSON.stringify(done));
  assert.equal(runs, 3);
  const retries = await events(id, 'task.retry_scheduled');
  assert.deepEqual(retries.map((e) => [e.data.kind, e.data.transient, e.data.transient_retries]), [['network', true, 1], ['network', true, 2]]);
  assert.deepEqual(retries.map((e) => e.data.retry_in_ms), [1000, 2000], 'each wait is longer than the last');
});

test('a failure while the Mac slept is retried; one the owner must fix fails at once and says why', { timeout: 60000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const { start, task, settled, events } = await setup(t);
  // The wall clock jumps 5 minutes during the first attempt; the process's own clock does not.
  let skew = 0;
  const clock = { wall: () => Date.now() + skew, mono: () => performance.now() };
  let slept = 0;
  await start({ name: 'sleepy', kinds: ['api'], clock, handler: async () => {
    slept++;
    if (slept === 1) { skew += 5 * 60000; throw new Error('There is no element "Send" in tab 4 now.'); }
    return 'resumed';
  } });
  const id = await task();
  assert.equal((await settled(id)).status, 'completed');
  assert.equal((await events(id, 'task.retry_scheduled'))[0].data.kind, 'sleep');

  // Without sleep the same error is final, as in v17.1.
  const plain = await task({ kind: 'research' });
  let tries = 0;
  await start({ name: 'plain', kinds: ['research'], handler: async () => { tries++; throw new Error('There is no element "Send" in tab 4 now.'); } });
  assert.equal((await settled(plain)).status, 'failed');
  assert.equal(tries, 1);

  // A refused key: three attempts allowed, one used, and the failure names the fix.
  const keyed = await task({ kind: 'communication', max_attempts: 3 });
  let calls = 0;
  await start({ name: 'keyed', kinds: ['communication'], handler: async () => {
    calls++;
    throw exhaustedError([{ provider: 'google', model: 'gemini-3.8-flash', kind: 'auth', status: 401 }], Object.assign(new Error('API key not valid'), { status: 401 }));
  } });
  const f = await settled(keyed);
  assert.equal(f.status, 'failed');
  assert.equal(calls, 1, 'not retried: another attempt cannot fix a refused key');
  assert.equal((await events(keyed, 'task.failed'))[0].data.failure_kind, 'auth');
});

test('under memory pressure agents start nothing new (critical) or one task at a time (warning)', { timeout: 60000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const { owner, start, task, settled } = await setup(t);
  const seen = [];
  await owner.subscribe({ types: ['resources.'] }, (e) => seen.push(e));
  let level = 'critical';
  let active = 0, peak = 0, ran = 0;
  await start({ name: 'mem', kinds: ['api'], capacity: 3, pressureMs: 100, pressure: async () => ({ level, detail: 'test' }), handler: async () => {
    ran++; active++; peak = Math.max(peak, active);
    await sleep(300);
    active--;
    return 'ok';
  } });
  const first = await task();
  await sleep(1500);
  assert.equal(ran, 0, 'nothing starts while memory is critical');
  assert.equal((await owner.call('task.get', { id: first })).status, 'queued');
  await until(() => seen.some((e) => e.data?.level === 'critical'), { message: 'pressure event' });

  level = 'warn';
  const more = [await task(), await task()];
  for (const id of [first, ...more]) assert.equal((await settled(id)).status, 'completed');
  assert.equal(peak, 1, 'one task at a time under a memory warning');

  level = 'normal';
  peak = 0;
  const free = [await task(), await task(), await task()];
  for (const id of free) assert.equal((await settled(id)).status, 'completed');
  assert.ok(peak >= 2, `runs concurrently again (peak ${peak})`);
});

test('a send whose answer Chrome lost is recorded as uncertain, and the retry does not send it again', { timeout: 60000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const { d, owner, start, task, settled, events } = await setup(t);
  const home = mkdtempSync(join(tmpdir(), 'op-recovery-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  await owner.call('authz.rules.add', { effect: 'allow', match: { categories: ['send'], domains: ['chat.example.test'] }, note: 'test' });
  let sends = 0;
  const page = { url: 'https://chat.example.test/thread', title: 'Chat', text: 'Hello', elements: [{ id: 'e1', tag: 'button', type: 'submit', text: 'Send' }] };
  const serve = async (name) => {
    const bridge = await d.client('agent', name);
    await bridge.serveEndpoint('chrome', { browser: 'Chromium', version: '18.0.0' }, async (method) => {
      if (method === 'page.observe') return { observation: page };
      if (method === 'page.act') {
        sends++;
        // Chrome goes away after acting and before answering (the browser quit, the Mac slept).
        setTimeout(() => bridge.close(), 50);
        return new Promise(() => {});
      }
      if (method === 'tabs.close') return { ok: true };
      return { ok: true };
    });
    return bridge;
  };
  await serve('chrome-1');
  await start({ name: 'chrome-agents', kinds: ['browser'], handler: (ctx) => runChromeTask(ctx, { home, memory: false }) });
  const id = await task({ kind: 'browser', input: { steps: [{ tool: 'chrome_act', input: { tab: 1, type: 'click', target: 'Send' } }] } });

  await until(async () => (await events(id, 'task.retry_scheduled')).length > 0, { timeoutMs: 15000, message: 'retry scheduled after Chrome dropped' });
  assert.equal((await events(id, 'task.retry_scheduled'))[0].data.kind, 'chrome_disconnected');
  const actions = await owner.call('journal.list', { task_id: id });
  assert.deepEqual(actions.map((a) => [a.kind, a.status]), [['chrome.click', 'uncertain']], 'the send is uncertain, not failed');

  await serve('chrome-2'); // Chrome is back
  const f = await settled(id);
  assert.equal(f.status, 'failed');
  assert.equal(sends, 1, 'the retry did not send again');
  const failed = (await events(id, 'task.failed'))[0].data;
  assert.equal(failed.failure_kind, 'uncertain_action');
});
