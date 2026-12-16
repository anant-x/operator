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

  const t1 = await owner.call('task.create', { kind: 'browser', goal: '[B1] Press Confirm on page B1', input: { isolated: true } });
  const t2 = await owner.call('task.create', { kind: 'browser', goal: '[B2] Press Confirm on page B2', input: { isolated: true } });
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

test('a named browser profile keeps sign-ins between tasks and is held by one task at a time', { skip: !browserReady && 'needs Chromium for Playwright', timeout: 90000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const seen = [];
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/clicked') { res.end('ok'); return; }
    if (u.pathname !== '/') { res.statusCode = 404; res.end(); return; }
    // What each task arrives with: a signed-in profile brings the session cookie on its first request.
    seen.push({ task: u.searchParams.get('task'), cookie: req.headers.cookie || '' });
    res.setHeader('content-type', 'text/html');
    // A visit without the cookie "signs in".
    if (!req.headers.cookie) res.setHeader('set-cookie', 'session=signed-in; Path=/; Max-Age=3600');
    res.end(`<!doctype html><body style="margin:0"><button style="position:absolute;left:40px;top:40px;width:480px;height:260px"
      onclick="fetch('/clicked?task=${u.searchParams.get('task')}')">Confirm</button></body>`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = (task) => `http://127.0.0.1:${server.address().port}/?task=${task}`;
  const d = await startDaemon();
  const home = await mkdtemp(join(tmpdir(), 'op-profile-'));
  const agent = await d.client('agent', 'agent-host');
  const owner = await d.client('owner', 'owner');
  const plan = (tag) => [
    { name: 'open', input: { target: url(tag) } },
    { name: 'left_click', input: { coordinate: [200, 140] }, computer: true },
    { name: 'task_complete', input: { summary: `Confirmed ${tag}`, evidence: 'The Confirm button was clicked on the page.' } },
  ];
  const model = computerModel({ P1: plan('P1'), P2: plan('P2'), P3: plan('P3'), P4: plan('P4') });
  const { router } = checkerRouter(agent);
  const profiles = join(home, 'profiles');
  const worker = await browserWorker(agent, { anthropic: model.client, router, home, profiles, capacity: 2 }).start();
  t.after(async () => { await worker.stop({ graceMs: 1000 }); await d.stop(); server.closeAllConnections(); server.close(); await rm(home, { recursive: true, force: true }); });
  const run = async (tag, input) => {
    const task = await owner.call('task.create', { kind: 'browser', goal: `[${tag}] Press Confirm on page ${tag}`, input });
    return (await owner.call('task.wait', { ids: [task.id], wait_ms: 60000 })).tasks[0];
  };

  // P1 signs in within the profile; P2, a later task in the same profile, arrives signed in.
  assert.equal((await run('P1', { profile: 'work' })).status, 'completed');
  assert.equal((await run('P2', { profile: 'work' })).status, 'completed');
  // A task without a profile gets a fresh context and arrives signed out.
  assert.equal((await run('P3', { isolated: true })).status, 'completed');
  const cookie = (tag) => seen.find((c) => c.task === tag)?.cookie;
  assert.equal(cookie('P1'), '', 'the profile starts signed out');
  assert.equal(cookie('P2'), 'session=signed-in', 'the sign-in survived into the next task');
  assert.equal(cookie('P3'), '', 'a task without a profile is isolated from it');

  // While someone else holds the profile (the owner signing in), its tasks wait for it.
  const held = await owner.call('lock.acquire', { resource: 'browser-profile:work', holder: 'owner:profile:work', ttl_ms: 60000, wait_ms: 1000 });
  assert.ok(held.acquired);
  const p4 = await owner.call('task.create', { kind: 'browser', goal: '[P4] Press Confirm on page P4', input: { profile: 'work' } });
  await sleep(2500);
  assert.equal(cookie('P4'), undefined, 'did not open the profile while it was held');
  await owner.call('lock.release', { resource: 'browser-profile:work', holder: 'owner:profile:work', token: held.token });
  const done = (await owner.call('task.wait', { ids: [p4.id], wait_ms: 60000 })).tasks[0];
  assert.equal(done.status, 'completed', done.error);
  assert.equal(cookie('P4'), 'session=signed-in');

  // An unsafe profile name fails the task without retrying.
  const bad = await run('P1', { profile: '../escape' });
  assert.equal(bad.status, 'failed');
  assert.match(bad.error, /profile name/);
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
