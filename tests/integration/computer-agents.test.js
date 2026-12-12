// Computer-use agents under a real operatord: browser agents on isolated Playwright contexts and
// desktop agents on Xvfb virtual displays and on a (fake) physical display. The model is a
// scripted computer-use client; the daemon, worker runtime, journal, locks, Autopilot loop,
// browser, X servers and drivers are real.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Router, textOf } from '../../packages/providers/index.js';
import { browserWorker, desktopWorker, PHYSICAL_INPUT } from '../../apps/core/workers.js';
import { canRunVirtualDisplays, DisplayPool } from '../../apps/core/displays.js';
import { fakeDriver } from '../../apps/desktop/autopilot/drivers.js';
import { startDaemon, skipWithoutDaemon } from '../helpers/daemon.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const has = (bin) => { try { execFileSync('which', [bin], { stdio: 'ignore' }); return true; } catch { return false; } };
// Same browser the e2e suite uses (Playwright's Chromium, or OPERATOR_CHROMIUM).
const { chromium } = await import('playwright-core');
let browserReady = Boolean(process.env.OPERATOR_CHROMIUM);
if (!browserReady) { try { await (await chromium.launch({ channel: 'chromium' })).close(); browserReady = true; } catch { /* no browser */ } }

/** A computer-use model scripted per task: each task's goal carries a tag like [T1]. */
function computerModel(plans) {
  const spans = {};
  const steps = {};
  const create = async (body) => {
    const tag = JSON.stringify(body.messages[0]).match(/\[(\w+)\]/)?.[1];
    const plan = plans[tag];
    if (!plan) throw Error('unknown task ' + tag);
    steps[tag] = (steps[tag] ?? -1) + 1;
    spans[tag] ??= { start: Date.now() };
    await sleep(250); // model latency: lets concurrent tasks overlap
    const step = plan[steps[tag]] || plan.at(-1);
    if (step.name === 'task_complete') spans[tag].end = Date.now();
    const block = { type: 'tool_use', id: `${tag}_${steps[tag]}`, name: step.name, input: step.input, ...(step.computer ? { toolset_name: 'computer' } : {}) };
    return { content: [block], stop_reason: 'tool_use', usage: { input_tokens: 500, output_tokens: 40 } };
  };
  return { client: { beta: { messages: { create } } }, spans, steps };
}

/** An independent checker on another provider that accepts claims with evidence. */
function checkerRouter(daemon) {
  const calls = [];
  const beta = {
    trust: 'personal',
    adapter: { name: 'beta', models: { m: { input: 1, output: 5 } }, async chat(req) {
      calls.push(req);
      const text = req.messages.map((m) => textOf(m.content)).join('\n');
      const ok = /evidence: (?!\(none\))\S/i.test(text);
      return { text: JSON.stringify({ verified: ok, reason: ok ? 'the evidence matches the goal' : 'no evidence' }), toolCalls: [], stopReason: 'end', usage: { inputTokens: 100, outputTokens: 20 }, model: 'm' };
    } },
  };
  const router = new Router({ daemon, providers: { beta }, routes: { verify: [['beta', 'm']], consult: [['beta', 'm']], reasoning: [['beta', 'm']] } });
  return { router, calls };
}

const overlap = (a, b) => a.start < b.end && b.start < a.end;

test('browser agents work in parallel, each in its own browser context', { skip: !browserReady && 'needs Chromium for Playwright', timeout: 90000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const clicks = [];
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/clicked') { clicks.push({ task: u.searchParams.get('task'), cookie: req.headers.cookie || '' }); res.end('ok'); return; }
    if (u.pathname !== '/') { res.statusCode = 404; res.end(); return; }
    res.setHeader('content-type', 'text/html');
    res.setHeader('set-cookie', `who=${u.searchParams.get('task')}; Path=/`);
    res.end(`<!doctype html><body style="margin:0"><button style="position:absolute;left:40px;top:40px;width:480px;height:260px"
      onclick="fetch('/clicked?task=${u.searchParams.get('task')}')">Confirm</button></body>`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = (task) => `http://127.0.0.1:${server.address().port}/?task=${task}`;
  const d = await startDaemon();
  const home = await mkdtemp(join(tmpdir(), 'op-browser-'));
  const agent = await d.client('agent', 'agent-host');
  const owner = await d.client('owner', 'owner');
  const plan = (tag) => [
    { name: 'open', input: { target: url(tag) } },
    { name: 'left_click', input: { coordinate: [200, 140] }, computer: true },
    { name: 'task_complete', input: { summary: `Confirmed ${tag}`, evidence: 'The Confirm button was clicked on the page.' } },
  ];
  const model = computerModel({ B1: plan('B1'), B2: plan('B2') });
  const { router, calls } = checkerRouter(agent);
  const worker = await browserWorker(agent, { anthropic: model.client, router, home, capacity: 2 }).start();
  t.after(async () => { await worker.stop({ graceMs: 1000 }); await d.stop(); server.closeAllConnections(); server.close(); await rm(home, { recursive: true, force: true }); });

  const t1 = await owner.call('task.create', { kind: 'browser', goal: '[B1] Press Confirm on page B1' });
  const t2 = await owner.call('task.create', { kind: 'browser', goal: '[B2] Press Confirm on page B2' });
  const { tasks } = await owner.call('task.wait', { ids: [t1.id, t2.id], wait_ms: 60000 });
  for (const task of tasks) assert.equal(task.status, 'completed', task.error);
  assert.ok(overlap(model.spans.B1, model.spans.B2), `ran concurrently: ${JSON.stringify(model.spans)}`);

  // Each agent clicked its own page, and its context only had its own cookie.
  assert.deepEqual(clicks.map((c) => c.task).sort(), ['B1', 'B2']);
  for (const c of clicks) assert.equal(c.cookie, `who=${c.task}`);
  assert.equal(calls.length, 2, 'each completion checked by the other provider');
  for (const task of tasks) {
    const journal = await owner.call('journal.list', { task_id: task.id });
    assert.deepEqual(journal.map((a) => [a.kind, a.status]), [['autopilot.open', 'succeeded'], ['autopilot.left_click', 'succeeded']]);
  }
});

const xReady = canRunVirtualDisplays() && has('import');
test('desktop agents: virtual displays run in parallel, the physical display is serialized', { skip: !xReady && 'needs Xvfb, xdotool and ImageMagick', timeout: 90000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  const home = await mkdtemp(join(tmpdir(), 'op-desktop-'));
  const agent = await d.client('agent', 'agent-host');
  const owner = await d.client('owner', 'owner');
  const pool = await DisplayPool.start(2, { from: 70 + Math.floor(Math.random() * 15), width: 1280, height: 800 });
  const plan = [
    { name: 'key', input: { text: 'ctrl+a' }, computer: true },
    { name: 'task_complete', input: { summary: 'Selected all', evidence: 'ctrl+a was sent and the screen was captured.' } },
  ];
  const model = computerModel({ V1: plan, V2: plan, P1: plan, P2: plan });
  const { router } = checkerRouter(agent);
  const physicalDriver = fakeDriver({ width: 1280, height: 800 });
  const worker = await desktopWorker(agent, { anthropic: model.client, router, home, pool, physical: { driver: physicalDriver, opener: async () => {} } }).start();
  t.after(async () => { await worker.stop({ graceMs: 1000 }); pool.stop(); await d.stop(); await rm(home, { recursive: true, force: true }); });
  assert.equal(worker.capacity, 3);

  const ids = [];
  for (const [tag, display] of [['V1', 'virtual'], ['V2', 'virtual'], ['P1', 'physical'], ['P2', 'physical']]) {
    ids.push((await owner.call('task.create', { kind: 'desktop', goal: `[${tag}] select everything`, input: display === 'physical' ? { display } : {} })).id);
  }
  const { tasks } = await owner.call('task.wait', { ids, wait_ms: 70000 });
  for (const task of tasks) assert.equal(task.status, 'completed', task.error);

  const s = model.spans;
  assert.ok(overlap(s.V1, s.V2), `virtual displays in parallel: ${JSON.stringify(s)}`);
  assert.ok(!overlap(s.P1, s.P2), `physical display serialized: ${JSON.stringify(s)}`);

  // The daemon's lock history: each virtual-display task had its own display, the physical
  // tasks took input:physical one after the other.
  const events = await owner.call('event.list', { types: ['lock.acquired'] });
  const held = Object.fromEntries(ids.map((id) => [id, events.filter((e) => e.task_id === id).map((e) => e.data.resource)]));
  assert.notDeepEqual(held[ids[0]], held[ids[1]]);
  assert.ok([...held[ids[0]], ...held[ids[1]]].every((r) => pool.resources.includes(r)), JSON.stringify(held));
  assert.deepEqual(held[ids[2]], [PHYSICAL_INPUT]);
  assert.deepEqual(held[ids[3]], [PHYSICAL_INPUT]);
});
