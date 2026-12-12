import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Autopilot, estimateCost } from '../../apps/desktop/autopilot/agent.js';
import { autopilotBridge, pickModel, runSettings, stateStore } from '../../apps/desktop/autopilot/bridge.js';
import { fakeDriver } from '../../apps/desktop/autopilot/drivers.js';
import { ExecutionPolicy, normalizePolicy, containsCardNumber, luhn } from '../../apps/desktop/autopilot/policy.js';
import { ChangeWatcher, compareGrids, toGrid, gridOf, describeChange } from '../../apps/desktop/autopilot/change.js';
import { MemoryStore } from '../../apps/desktop/autopilot/memory.js';
import { VERDICT_SCHEMA } from '../../apps/desktop/autopilot/verify.js';

const jpeg = createRequire(import.meta.url)('playwright-core/lib/utilsBundle').jpegjs;

const use = (name, input = {}, id = name + Math.random().toString(36).slice(2, 7)) => ({ type: 'tool_use', id, name, input, toolset_name: 'computer' });
const tool = (name, input = {}, id = name + Math.random().toString(36).slice(2, 7)) => ({ type: 'tool_use', id, name, input });
const reply = (content, stop_reason = content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn') =>
  ({ model: 'claude-opus-5-5', content, stop_reason, usage: { input_tokens: 1000, output_tokens: 100 } });
const complete = (summary, evidence = 'shown on screen') => reply([tool('task_complete', { summary, evidence })]);
const verdict = (verified, reason = verified ? 'Confirmation is visible.' : 'The draft is still unsent.') => reply([{ type: 'text', text: JSON.stringify({ verified, reason }) }]);

function scripted(responses) {
  const requests = [];
  return {
    requests,
    beta: { messages: { create: async (body, opts) => {
      requests.push(structuredClone(body));
      if (opts?.signal?.aborted) throw Object.assign(Error('aborted'), { name: 'AbortError' });
      const next = responses.shift();
      if (!next) throw Error('script exhausted');
      return typeof next === 'function' ? next(body, opts) : next;
    } } },
  };
}

async function harness(responses, { agent = {}, answer } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'autopilot-safety-'));
  const driver = fakeDriver();
  const client = scripted(responses);
  const asks = [];
  const a = new Autopilot({ client, driver, home, settleMs: 0, opener: async (t) => driver.log.push({ op: 'open', t }),
    ask: async (q) => { asks.push(q); return answer ? answer(q) : { approved: true }; }, ...agent });
  const events = [];
  for (const t of ['action', 'done', 'stopped', 'file', 'checkpoint']) a.on(t, (d) => events.push({ t, ...d }));
  return { home, driver, client, agent: a, asks, events, cleanup: () => rm(home, { recursive: true, force: true }) };
}

/* ------------------------------------------------------------ verified completion */

test('a model that just stops talking is not reported as success', async () => {
  const h = await harness([reply([{ type: 'text', text: 'Email sent!' }]), reply([{ type: 'text', text: 'All done.' }])]);
  try {
    const r = await h.agent.run('email Sam the report');
    assert.equal(r.ok, false);
    assert.equal(r.status, 'needs_owner');
    assert.ok(!h.events.some((e) => e.t === 'done'), 'no done event without proof');
    assert.equal(h.events.find((e) => e.t === 'stopped').error, false);
    assert.match(String(h.client.requests[1].messages.at(-1).content), /task_complete/, 'one nudge to prove completion');
  } finally { await h.cleanup(); }
});

test('task_complete goes to an independent verifier with a fresh screenshot and a JSON schema', async () => {
  const h = await harness([complete('Sent the report to Sam', 'Gmail shows "Message sent"'), verdict(true, 'Message sent banner visible.')]);
  try {
    const r = await h.agent.run('email Sam the report');
    assert.equal(r.ok, true);
    assert.equal(r.verified, true);
    const check = h.client.requests[1];
    assert.deepEqual(check.output_config.format, { type: 'json_schema', schema: VERDICT_SCHEMA });
    assert.equal(check.tools, undefined, 'the verifier has no tools');
    assert.equal(check.messages.length, 1, 'the verifier never sees the agent conversation');
    const content = check.messages[0].content;
    assert.match(content[0].text, /email Sam the report/);
    assert.match(content[0].text, /Message sent/);
    assert.equal(content[1].type, 'image', 'judged on a fresh screenshot');
    const done = h.events.find((e) => e.t === 'done');
    assert.equal(done.verified, true);
    assert.match(done.check, /banner visible/);
    assert.ok(done.cost > estimateCost('claude-opus-5-5', { input_tokens: 1000, output_tokens: 100 }), 'verifier cost counts toward the cap');
  } finally { await h.cleanup(); }
});

test('rejected claims send the agent back to work, and repeated rejections end as unverified', async () => {
  const h = await harness([complete('Sent'), verdict(false), complete('Sent, really'), verdict(false, 'Still a draft.')]);
  try {
    const r = await h.agent.run('send the email');
    assert.equal(r.ok, false);
    assert.equal(r.status, 'unverified');
    const feedback = h.client.requests[2].messages.at(-1).content[0];
    assert.equal(feedback.is_error, true);
    assert.match(feedback.content[0].text, /Not accepted: The draft is still unsent/);
    assert.match(h.events.find((e) => e.t === 'stopped').reason, /Not confirmed as done: Still a draft/);
  } finally { await h.cleanup(); }
});

test('task_complete batched with actions is refused without spending a verifier call', async () => {
  const h = await harness([
    reply([use('left_click', { coordinate: [5, 5] }), tool('task_complete', { summary: 'Sent', evidence: 'clicked send' })]),
    complete('Sent'), verdict(true),
  ]);
  try {
    const r = await h.agent.run('send it');
    assert.equal(r.ok, true);
    const second = h.client.requests[1].messages.at(-1).content;
    assert.match(JSON.stringify(second), /must be called on its own/);
    assert.ok(h.driver.log.some((l) => l.op === 'click'), 'the batched action still ran');
    assert.equal(h.client.requests.length, 3, 'only one verifier call, for the lone claim');
  } finally { await h.cleanup(); }
});

test('a refusing verifier or a failing verifier call never counts as success', async () => {
  const h = await harness([complete('Done'), { ...reply([]), stop_reason: 'refusal' }, complete('Done'), () => { throw Error('network down'); }]);
  try {
    const r = await h.agent.run('do it');
    assert.equal(r.ok, false);
    assert.equal(r.status, 'unverified');
    assert.match(r.reason, /completion check failed: network down/);
  } finally { await h.cleanup(); }
});

/* ------------------------------------------------------------ downloads + artifact evidence */

async function server(handler) {
  const s = createServer(handler);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${s.address().port}`, close: () => new Promise((r) => s.close(r)) };
}

test('downloads stream to disk, stop at the size limit and leave no partial file', async () => {
  const big = Buffer.alloc(3 * 1024 * 1024, 7);
  const srv = await server((req, res) => {
    if (req.url === '/small.txt') { res.end('hello'); return; }
    if (req.url === '/declared') { res.setHeader('content-length', String(big.length)); res.end(big); return; }
    res.write(big.subarray(0, 1024 * 1024)); setTimeout(() => res.end(big.subarray(1024 * 1024)), 20); // chunked, no length
  });
  const policy = new ExecutionPolicy(normalizePolicy({ maxDownloadMb: 1 }));
  const h = await harness([
    reply([tool('download_file', { url: srv.url + '/small.txt', filename: 'a.txt' }), tool('download_file', { url: srv.url + '/declared', filename: 'b.bin' }), tool('download_file', { url: srv.url + '/stream', filename: 'c.bin' })]),
    complete('Downloaded a.txt'), verdict(true),
  ], { agent: { policy } });
  try {
    await h.agent.run('get the files');
    const [a, b, c] = h.client.requests[1].messages.at(-1).content;
    assert.match(a.content, /Saved 5 bytes/);
    assert.equal(b.is_error, true); assert.match(b.content, /larger than 1 MB/);
    assert.equal(c.is_error, true); assert.match(c.content, /larger than 1 MB/);
    const files = await readdir(join(h.home, 'Downloads', 'Operator'));
    assert.deepEqual(files, ['a.txt'], 'no .part leftovers');
    assert.equal(h.agent.artifacts[0].size, 5);
    assert.match(JSON.stringify(h.client.requests[2].messages[0].content[0]), /a\.txt \(5 bytes.*present and unchanged/);
  } finally { await h.cleanup(); await srv.close(); }
});

test('a downloaded file that disappears before completion fails verification without a model call', async () => {
  const srv = await server((req, res) => res.end('report body'));
  const h = await harness([
    reply([tool('download_file', { url: srv.url + '/r.pdf', filename: 'report.pdf' })]),
    async () => { await rm(join(h.home, 'Downloads', 'Operator', 'report.pdf')); return complete('Saved report.pdf'); },
    complete('Saved report.pdf'),
  ]);
  try {
    const r = await h.agent.run('download the report');
    assert.equal(r.status, 'unverified');
    assert.match(r.reason, /missing or changed/);
    assert.equal(h.client.requests.length, 3, 'no verifier call was needed');
  } finally { await h.cleanup(); await srv.close(); }
});

/* ------------------------------------------------------------ execution-layer policy */

test('card numbers, secrets and destructive commands go to the owner even in full autonomy', async () => {
  const h = await harness([
    reply([use('type', { text: '4242 4242 4242 4242' }), use('type', { text: 'export KEY=sk-ant-abcdefghijklmnopqrstuvwx' }), use('type', { text: 'sudo rm -rf / --no-preserve-root' }), use('type', { text: 'Order 1234 5678 9012 3456 shipped' })]),
    complete('x'), verdict(true),
  ], { agent: { autonomy: 'full' }, answer: () => ({ approved: false }) });
  try {
    await h.agent.run('fill the form');
    assert.deepEqual(h.asks.map((a) => a.category), ['credentials', 'credentials', 'system'], 'the model never asked; the executor did');
    const typed = h.driver.log.filter((l) => l.op === 'type').map((l) => l.text);
    assert.deepEqual(typed, ['Order 1234 5678 9012 3456 shipped'], 'only the harmless, non-Luhn number was typed');
  } finally { await h.cleanup(); }
});

test('an approved policy prompt is not asked twice in supervised mode', async () => {
  const h = await harness([reply([use('type', { text: '4242424242424242' })]), complete('x'), verdict(true)], { agent: { autonomy: 'supervised' } });
  try {
    await h.agent.run('pay');
    assert.equal(h.asks.length, 1);
    assert.equal(h.driver.log.filter((l) => l.op === 'type').length, 1);
  } finally { await h.cleanup(); }
});

test('standing policy: auto-approvals are configurable, but purchases and credentials never are', async () => {
  const p = new ExecutionPolicy(normalizePolicy({ autoApprove: ['send', 'purchase', 'credentials'] }));
  assert.equal(p.evaluate({ kind: 'approval', category: 'send', autonomy: 'full' }).decision, 'allow');
  assert.equal(p.evaluate({ kind: 'approval', category: 'delete', autonomy: 'full' }).decision, 'ask', 'not pre-authorized');
  assert.equal(p.evaluate({ kind: 'approval', category: 'purchase', autonomy: 'full' }).decision, 'ask', 'floor');
  assert.equal(p.evaluate({ kind: 'approval', category: 'credentials', autonomy: 'full' }).decision, 'ask', 'floor');
  assert.equal(p.evaluate({ kind: 'approval', category: 'send', autonomy: 'balanced' }).decision, 'ask');
});

test('policy covers apps, domains, system shortcuts and runaway input', async () => {
  let now = 0;
  const p = new ExecutionPolicy(normalizePolicy({ blockedDomains: ['evil.example'], allowedDomains: [], maxActionsPerMinute: 10 }), { now: () => now });
  assert.equal(p.evaluate({ kind: 'open', target: 'Terminal' }).decision, 'ask');
  assert.equal(p.evaluate({ kind: 'open', target: 'Spotify' }).decision, 'allow');
  assert.equal(p.evaluate({ kind: 'open', target: 'https://cdn.evil.example/x' }).decision, 'deny');
  assert.equal(p.evaluate({ kind: 'download', url: 'https://evil.example/a.exe' }).decision, 'deny');
  assert.equal(p.evaluate({ kind: 'input', name: 'key', input: { text: 'cmd+alt+Escape' } }).decision, 'ask');
  assert.equal(p.evaluate({ kind: 'input', name: 'key', input: { text: 'cmd+c' } }).decision, 'allow');
  // The two key checks above were input actions too: 2 + 8 = the 10-per-minute budget.
  for (let i = 0; i < 8; i++) assert.equal(p.evaluate({ kind: 'input', name: 'left_click', input: {} }).decision, 'allow');
  assert.equal(p.evaluate({ kind: 'input', name: 'left_click', input: {} }).decision, 'deny', 'rate limit');
  now += 61000;
  assert.equal(p.evaluate({ kind: 'input', name: 'left_click', input: {} }).decision, 'allow', 'window slides');
  const allow = new ExecutionPolicy(normalizePolicy({ allowedDomains: ['canvas.example.edu'] }));
  assert.equal(allow.evaluate({ kind: 'open', target: 'https://canvas.example.edu/courses' }).decision, 'allow');
  assert.equal(allow.evaluate({ kind: 'open', target: 'https://other.example' }).decision, 'ask');
  assert.ok(luhn('4242424242424242') && !luhn('4242424242424241'));
  assert.equal(containsCardNumber('call 852 1234 5678'), false);
});

test('the owner policy file is read from ~/.operator and bad values fall back safely', async () => {
  const h = await harness([reply([tool('open', { target: 'https://blocked.example' })]), complete('x'), verdict(true)]);
  try {
    await mkdir(join(h.home, '.operator'), { recursive: true });
    await writeFile(join(h.home, '.operator', 'autopilot-policy.json'), JSON.stringify({ blockedDomains: ['blocked.example'], maxActionsPerMinute: 'lots' }));
    await h.agent.run('open it');
    const r = h.client.requests[1].messages.at(-1).content[0];
    assert.equal(r.is_error, true);
    assert.match(r.content, /Refused by Operator policy/);
    assert.equal(h.agent.policy.policy.maxActionsPerMinute, 120);
  } finally { await h.cleanup(); }
});

/* ------------------------------------------------------------ screen change detection */

function image(width, height, paint) {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const v = paint(x, y), i = (y * width + x) * 4;
    data[i] = data[i + 1] = data[i + 2] = v; data[i + 3] = 255;
  }
  return { data: jpeg.encode({ width, height, data }, 85).data.toString('base64'), mediaType: 'image/jpeg', width, height };
}

test('a blinking caret or ticking clock is not a change; a dialog or page load is, with its location', () => {
  const W = 1280, H = 800;
  const base = image(W, H, () => 240);
  const caret = image(W, H, (x, y) => (x >= 600 && x < 602 && y >= 400 && y < 418 ? 0 : 240));
  const clock = image(W, H, (x, y) => (x > 1180 && x < 1240 && y < 18 && (x + y) % 3 === 0 ? 30 : 240));
  const dialog = image(W, H, (x, y) => (x > 900 && x < 1260 && y > 40 && y < 160 ? 60 : 240));
  const g = gridOf(base);
  assert.ok(g, 'JPEG decodes through the bundled decoder');
  assert.ok(compareGrids(g, gridOf(caret)).fraction < 0.004, 'caret ignored');
  assert.ok(compareGrids(g, gridOf(clock)).fraction < 0.004, 'clock ignored');
  const d = compareGrids(g, gridOf(dialog));
  assert.ok(d.fraction > 0.02, 'notification-sized change counts');
  assert.match(describeChange(d), /top-right/);
});

test('ChangeWatcher waits for a change to settle and falls back to exact comparison for other formats', () => {
  const grid = (v) => ({ w: 4, h: 4, px: new Uint8Array(16).fill(v) });
  const w = new ChangeWatcher({ grid: grid(0) });
  assert.equal(w.sample({ grid: grid(5) }).significant, false, 'below threshold');
  const first = w.sample({ grid: grid(200) });
  assert.deepEqual([first.significant, first.settled], [true, false]);
  assert.equal(w.sample({ grid: grid(200) }).settled, true);
  const exact = new ChangeWatcher({ data: 'A', mediaType: 'image/png' });
  assert.equal(exact.sample({ data: 'A', mediaType: 'image/png' }).significant, false);
  const changed = exact.sample({ data: 'B', mediaType: 'image/png' });
  assert.deepEqual([changed.significant, changed.exact], [true, true]);
  assert.equal(toGrid({ width: 4, height: 4, data: new Uint8Array(64).fill(255) }, 2, 2).px[3], 255);
});

test('watch_screen ignores small flicker and reports where the screen changed', async () => {
  const W = 1280, H = 800;
  const shots = [image(W, H, () => 240), image(W, H, (x, y) => (x >= 600 && x < 602 && y >= 400 && y < 418 ? 0 : 240))];
  const loaded = image(W, H, (x, y) => (y > 100 && y < 700 ? 40 : 240));
  const h = await harness([reply([tool('watch_screen', { timeout_seconds: 30 }, 'w')]), complete('ok'), verdict(true)], { agent: { pollMs: 5 } });
  let n = 0;
  const frame = (s) => ({ ...s, originX: 0, originY: 0, physicalWidth: W, physicalHeight: H });
  h.driver.screenshot = async () => frame(++n <= 1 ? shots[0] : n <= 6 ? shots[n % 2] : loaded);
  try {
    await h.agent.run('wait for the page');
    const r = h.client.requests[1].messages.at(-1).content.find((b) => b.tool_use_id === 'w');
    const m = r.content[0].text.match(/changed after (\d+) checks.*\d+% of the screen changed, around the middle/);
    assert.ok(m, r.content[0].text);
    assert.ok(Number(m[1]) >= 6, 'the five caret-blink frames did not end the wait');
  } finally { await h.cleanup(); }
});

/* ------------------------------------------------------------ memory */

test('memory keeps far more than 60 facts and puts the relevant ones in the prompt', async () => {
  const home = await mkdtemp(join(tmpdir(), 'autopilot-mem-'));
  try {
    const store = new MemoryStore(join(home, '.operator'));
    for (let i = 0; i < 300; i++) await store.remember(`Filler preference number ${i} about wallpaper colour ${i}`);
    await store.remember('PolyU Canvas lives at learn.polyu.edu.hk and lecture slides are under Modules');
    const fresh = new MemoryStore(join(home, '.operator'));
    assert.equal((await fresh.load()).length, 301);
    const ctx = await fresh.contextFor('download this week lecture slides from Canvas');
    assert.match(ctx[0].text, /learn\.polyu\.edu\.hk/);
    assert.ok(ctx.length <= 17, 'only a relevant slice goes into the prompt');
    await assert.rejects(fresh.remember('my card is 4242424242424242'), /Secrets/);
    const long = await fresh.remember('x'.repeat(5000));
    assert.equal(long.text.length, 2000);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('memory migrates the old file, survives a torn line, and recalls past runs', async () => {
  const home = await mkdtemp(join(tmpdir(), 'autopilot-mem-'));
  const dir = join(home, '.operator');
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'autopilot-memory.json'), JSON.stringify(['Prefers dark mode', 'Works at PolyU']));
    const h = await harness([reply([tool('recall', { query: 'dark mode' }, 'r')]), complete('Switched to dark mode'), verdict(true)], { agent: { home } });
    await h.agent.run('make the editor dark');
    const recalled = h.client.requests[1].messages.at(-1).content.find((b) => b.tool_use_id === 'r');
    assert.match(recalled.content, /Prefers dark mode/);
    await appendFile(join(dir, 'autopilot-memory.jsonl'), '{"id":"torn","text":"half');
    const again = new MemoryStore(dir);
    const hits = await again.search('editor dark', 5);
    assert.ok(hits.some((r) => r.source === 'run' && /Completed \(verified\): make the editor dark/.test(r.text)), 'the finished run became an episode');
    assert.ok(await again.forget(hits[0].id));
    assert.equal((await new MemoryStore(dir).load()).some((r) => r.id === hits[0].id), false, 'forget persists');
  } finally { await rm(home, { recursive: true, force: true }); }
});

/* ------------------------------------------------------------ models */

test('models are configurable, and unknown models are priced conservatively', () => {
  assert.equal(pickModel('claude-sonnet-5-5'), 'claude-sonnet-5-5');
  assert.equal(pickModel('claude-opus-6'), 'claude-opus-6', 'a future model id is accepted');
  assert.equal(pickModel('gpt-5; rm -rf'), 'claude-opus-5-5');
  assert.equal(pickModel('my-proxy-model', { OPERATOR_AUTOPILOT_MODELS: 'my-proxy-model' }), 'my-proxy-model');
  assert.equal(runSettings({ model: 'claude-sonnet-5-5', fast: true }).fast, false, 'fast only where supported');
  assert.equal(runSettings({ model: 'claude-fable-5-2', fast: true }).fast, true);
  const usage = { input_tokens: 1e6, output_tokens: 1e6 };
  assert.ok(estimateCost('claude-opus-6', usage) >= estimateCost('claude-fable-5-2', usage), 'never cheaper than the priciest known model');
});

/* ------------------------------------------------------------ bridge: queue + crash recovery */

function fakePanel(url = 'chrome-extension://x/sidepanel/sidepanel.html') {
  const handlers = {}, frame = { url: () => url }, events = [];
  return { on: (e, f) => { handlers[e] = f; }, mainFrame: () => frame, evaluate: async (_fn, [type, data]) => { events.push({ type, ...data }); }, events, frame };
}
const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };

test('goals sent while Autopilot runs are queued and run in order, not rejected', async () => {
  const home = await mkdtemp(join(tmpdir(), 'autopilot-bridge-'));
  const panel = fakePanel();
  const first = gate();
  const goals = [];
  const client = scripted([
    async (body) => { goals.push(body.messages[0].content[0].text); await first.p; return complete('A done'); }, verdict(true),
    (body) => { goals.push(body.messages[0].content[0].text); return complete('B done'); }, verdict(true),
  ]);
  // A slow disk: the panel must not hear "done" before the saved state says the task is over.
  const real = stateStore(join(home, '.operator'));
  const store = { ...real, write: async (state) => { await new Promise((r) => setTimeout(r, 30)); return real.write(state); } };
  const call = autopilotBridge(panel, panel.frame.url(), { makeDriver: () => fakeDriver(), makeClient: () => client, home, store, agentOptions: { settleMs: 0 } });
  const req = (r) => call({ page: panel, frame: panel.frame }, r);
  try {
    assert.equal((await req({ kind: 'start', goal: 'Task A', hide: false })).queued, undefined);
    const q = await req({ kind: 'start', goal: 'Task B', hide: false });
    assert.deepEqual([q.queued, q.position], [true, 1]);
    assert.deepEqual((await req({ kind: 'status' })).queue.map((x) => x.goal), ['Task B']);
    const saved = JSON.parse(await readFile(join(home, '.operator', 'autopilot-state.json'), 'utf8'));
    assert.equal(saved.active.goal, 'Task A');
    assert.doesNotMatch(JSON.stringify(saved), /sk-ant/, 'keys never written');
    first.open();
    await until(() => panel.events.filter((e) => e.type === 'done').length === 2);
    assert.match(goals[0], /Task A/); assert.match(goals[1], /Task B/);
    const after = JSON.parse(await readFile(join(home, '.operator', 'autopilot-state.json'), 'utf8'));
    assert.equal(after.active, null);
    assert.deepEqual(after.queue, []);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('stopping pauses the queue; queued goals can be removed or resumed', async () => {
  const home = await mkdtemp(join(tmpdir(), 'autopilot-bridge-'));
  const panel = fakePanel();
  const client = scripted([
    (_b, opts) => new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(Object.assign(Error('aborted'), { name: 'AbortError' })))),
    complete('C done'), verdict(true),
  ]);
  const call = autopilotBridge(panel, panel.frame.url(), { makeDriver: () => fakeDriver(), makeClient: () => client, home, agentOptions: { settleMs: 0 } });
  const req = (r) => call({ page: panel, frame: panel.frame }, r);
  try {
    await req({ kind: 'start', goal: 'Long task', hide: false });
    const b = await req({ kind: 'start', goal: 'Task B', hide: false, apiKey: 'sk-ant-secret' });
    await req({ kind: 'start', goal: 'Task C', hide: false });
    await req({ kind: 'cancel', id: b.id });
    await req({ kind: 'stop' });
    await until(() => panel.events.some((e) => e.type === 'stopped'));
    await until(async () => true);
    const status = await req({ kind: 'status' });
    assert.equal(status.running, false);
    assert.deepEqual(status.queue.map((x) => x.goal), ['Task C'], 'paused, not run, after an owner stop');
    await req({ kind: 'resume' });
    await until(() => panel.events.some((e) => e.type === 'done' && /C done/.test(e.summary)));
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('after a crash, the interrupted run is offered for resume with its transcript, never auto-started', async () => {
  const home = await mkdtemp(join(tmpdir(), 'autopilot-bridge-'));
  await mkdir(join(home, '.operator'), { recursive: true });
  await writeFile(join(home, '.operator', 'autopilot-state.json'), JSON.stringify({
    active: { id: 'x', goal: 'Reply to Ada on WhatsApp', settings: { autonomy: 'balanced', model: 'claude-opus-5-5' }, startedAt: 1,
      transcript: [{ role: 'user', text: 'Reply to Ada on WhatsApp' }, { role: 'assistant', text: 'Opened the chat with Ada.' }] },
    queue: [], transcript: [],
  }));
  const panel = fakePanel();
  const client = scripted([complete('Replied to Ada'), verdict(true)]);
  const call = autopilotBridge(panel, panel.frame.url(), { makeDriver: () => fakeDriver(), makeClient: () => client, home, agentOptions: { settleMs: 0 } });
  const req = (r) => call({ page: panel, frame: panel.frame }, r);
  try {
    const status = await req({ kind: 'status' });
    assert.equal(status.running, false, 'not auto-started');
    assert.match(status.interrupted.goal, /Reply to Ada/);
    await req({ kind: 'resume' });
    await until(() => panel.events.some((e) => e.type === 'done'));
    const first = client.requests[0].messages[0].content[0].text;
    assert.match(first, /EARLIER IN THIS CONVERSATION[\s\S]*Opened the chat with Ada/);
    assert.match(first, /interrupted[\s\S]*Never repeat an action that may already have happened/);
    assert.equal((await req({ kind: 'status' })).interrupted, null);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('an update pauses the open run as interrupted, keeps the queue and starts nothing new', async () => {
  const home = await mkdtemp(join(tmpdir(), 'autopilot-bridge-'));
  const panel = fakePanel();
  const client = scripted([
    (_b, opts) => new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(Object.assign(Error('aborted'), { name: 'AbortError' })))),
  ]);
  const call = autopilotBridge(panel, panel.frame.url(), { makeDriver: () => fakeDriver(), makeClient: () => client, home, agentOptions: { settleMs: 0 } });
  const req = (r) => call({ page: panel, frame: panel.frame }, r);
  try {
    assert.equal(call.busy(), false);
    await req({ kind: 'start', goal: 'Book the dentist', hide: false });
    await req({ kind: 'start', goal: 'Then file the receipt', hide: false });
    assert.equal(call.busy(), true);
    await call.suspend('Operator is installing an update.');
    assert.equal(call.busy(), false);
    const saved = JSON.parse(await readFile(join(home, '.operator', 'autopilot-state.json'), 'utf8'));
    assert.equal(saved.active, null);
    assert.match(saved.interrupted.goal, /Book the dentist/);
    assert.deepEqual(saved.queue.map((q) => q.goal), ['Then file the receipt'], 'the queue is kept, not started');
    assert.equal(client.requests.length, 1, 'the queued goal did not start');
    // After the restart (a new bridge over the same state) the run is offered for resume.
    const p2 = fakePanel();
    const status = await autopilotBridge(p2, p2.frame.url(), { makeDriver: () => fakeDriver(), makeClient: () => client, home })({ page: p2, frame: p2.frame }, { kind: 'status' });
    assert.match(status.interrupted.goal, /Book the dentist/);
    assert.equal(status.running, false);
  } finally { await rm(home, { recursive: true, force: true }); }
});
