import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Autopilot, estimateCost, safeName } from '../../apps/desktop/autopilot/agent.js';
import { MemoryStore } from '../../apps/desktop/autopilot/memory.js';
import { fakeDriver } from '../../apps/desktop/autopilot/drivers.js';
import { fitSize, parseCombo, parseMods, toPhysical, toShot, regionToPhysical } from '../../apps/desktop/autopilot/screen.js';

const use = (name, input = {}, id = name + Math.random().toString(36).slice(2, 7)) => ({ type: 'tool_use', id, name, input, toolset_name: 'computer' });
const tool = (name, input = {}, id = name + Math.random().toString(36).slice(2, 7)) => ({ type: 'tool_use', id, name, input });
const reply = (content, stop_reason = content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn') =>
  ({ model: 'claude-opus-5-5', content, stop_reason, usage: { input_tokens: 1000, output_tokens: 100 } });
// The model claims completion, then the independent verifier rules on it.
const complete = (summary, evidence = 'visible on screen', id = 'tc' + Math.random().toString(36).slice(2, 7)) =>
  reply([{ type: 'tool_use', id, name: 'task_complete', input: { summary, evidence } }]);
const verdict = (verified, reason = verified ? 'The screen shows it.' : 'Nothing on screen shows it.') =>
  reply([{ type: 'text', text: JSON.stringify({ verified, reason }) }]);

function scripted(responses) {
  const requests = [];
  return {
    requests,
    beta: { messages: { create: async (body, opts) => {
      requests.push(structuredClone({ ...body, signal: undefined }));
      if (opts?.signal?.aborted) throw Object.assign(Error('aborted'), { name: 'AbortError' });
      const next = responses.shift();
      if (!next) throw Error('script exhausted');
      return typeof next === 'function' ? next(body) : next;
    } } },
  };
}

async function harness(responses, opts = {}) {
  const home = await mkdtemp(join(tmpdir(), 'autopilot-'));
  const driver = fakeDriver();
  const client = scripted(responses);
  const asks = [];
  const agent = new Autopilot({ client, driver, home, settleMs: 0, opener: async (t) => driver.log.push({ op: 'open', t }),
    ask: async (q) => { asks.push(q); return opts.answer ? opts.answer(q) : { approved: true, answer: 'yes' }; }, ...opts.agent });
  const events = [];
  for (const t of ['action', 'done', 'stopped', 'file', 'say']) agent.on(t, (d) => events.push({ t, ...d }));
  return { home, driver, client, agent, asks, events, cleanup: () => rm(home, { recursive: true, force: true }) };
}

test('screen geometry maps downscaled screenshot coordinates back to the display', () => {
  const size = fitSize(3840, 2160);
  assert.deepEqual([size.width, size.height], [1920, 1080]);
  assert.deepEqual(fitSize(1280, 800), { width: 1280, height: 800, scale: 1 });
  const shot = { width: 1920, height: 1080, originX: 100, originY: 0, physicalWidth: 3840, physicalHeight: 2160 };
  assert.deepEqual(toPhysical([960, 540], shot), { x: 2020, y: 1080 });
  assert.deepEqual(toShot({ x: 2020, y: 1080 }, shot), [960, 540]);
  assert.deepEqual(toPhysical([99999, -5], shot), { x: 100 + Math.round(1919 * 2), y: 0 }, 'clamped to the screen');
  assert.deepEqual(regionToPhysical([0, 0, 100, 50], shot), { x: 100, y: 0, width: 200, height: 100 });
  assert.throws(() => regionToPhysical([10, 10, 5, 5], shot));
  assert.throws(() => toPhysical([1, 1], null));
});

test('key combos normalise model key names', () => {
  assert.deepEqual(parseCombo('ctrl+shift+t'), { mods: ['ctrl', 'shift'], key: 't' });
  assert.deepEqual(parseCombo('cmd+Return'), { mods: ['super'], key: 'Return' });
  assert.deepEqual(parseCombo('Enter'), { mods: [], key: 'Return' });
  assert.deepEqual(parseCombo('alt+Tab'), { mods: ['alt'], key: 'Tab' });
  assert.deepEqual(parseCombo('f5'), { mods: [], key: 'F5' });
  assert.deepEqual(parseMods('ctrl+shift'), ['ctrl', 'shift']);
  assert.deepEqual(parseMods(undefined), []);
  assert.throws(() => parseCombo('a+b'));
  assert.throws(() => parseCombo(''));
});

test('autopilot runs a batch of computer actions, echoes toolset_name and returns a fresh screenshot', async () => {
  const h = await harness([
    reply([{ type: 'thinking', thinking: 'Open the search box' }, use('left_click', { coordinate: [960, 540] }), use('type', { text: 'hello\nworld' }), use('key', { text: 'Return' })]),
    complete('Searched for hello.', 'Results for hello are listed'),
    verdict(true),
  ]);
  try {
    const result = await h.agent.run('search hello');
    assert.equal(result.ok, true);
    assert.equal(result.verified, true);
    assert.equal(result.summary, 'Searched for hello.');
    const click = h.driver.log.find((l) => l.op === 'click');
    assert.deepEqual(click.pt, { x: 1280, y: 720 }, '2560x1440 display mapped from 1920x1080 screenshot');
    assert.equal(h.driver.log.find((l) => l.op === 'type').text, 'hello\nworld');
    const second = h.client.requests[1];
    const results = second.messages.at(-1).content;
    assert.equal(results.length, 3);
    assert.ok(results.every((r) => r.type === 'tool_result' && r.toolset_name === 'computer'));
    assert.equal(results[0].content, 'OK');
    assert.ok(Array.isArray(results[2].content) && results[2].content.some((c) => c.type === 'image'), 'last action carries a screenshot');
    const first = h.client.requests[0];
    assert.equal(first.model, 'claude-opus-5-5');
    assert.deepEqual(first.tools[0], { type: 'computer_toolset_20260801' });
    assert.ok(!('temperature' in first));
    assert.deepEqual(first.thinking, { type: 'adaptive', display: 'summarized' });
    assert.ok(first.messages[0].content.some((c) => c.type === 'image'), 'starts from a screenshot');
    assert.equal(h.events.find((e) => e.t === 'done').actions, 3);
  } finally { await h.cleanup(); }
});

test('supervised mode asks before every input and honours a decline', async () => {
  const h = await harness([
    reply([use('left_click', { coordinate: [10, 10] })]),
    reply([{ type: 'text', text: 'Stopped as asked.' }]),
  ], { agent: { autonomy: 'supervised' }, answer: () => ({ approved: false }) });
  try {
    await h.agent.run('click');
    assert.equal(h.asks.length, 1);
    assert.equal(h.asks[0].kind, 'approval');
    assert.ok(!h.driver.log.some((l) => l.op === 'click'), 'declined input never reaches the driver');
    const r = h.client.requests[1].messages.at(-1).content[0];
    assert.equal(r.is_error, true);
    assert.match(String(r.content), /declined/);
  } finally { await h.cleanup(); }
});

test('full autonomy auto-approves sends but purchases always go to the owner', async () => {
  const h = await harness([
    reply([tool('request_approval', { category: 'send', action: 'Send email to Sam', details: '' }, 'a1'), tool('request_approval', { category: 'purchase', action: 'Buy headphones', details: '$80' }, 'a2')]),
    reply([{ type: 'text', text: 'Done' }]),
  ], { agent: { autonomy: 'full' }, answer: () => ({ approved: false, answer: 'too expensive' }) });
  try {
    await h.agent.run('email and buy');
    assert.equal(h.asks.length, 1);
    assert.equal(h.asks[0].category, 'purchase');
    const [send, buy] = h.client.requests[1].messages.at(-1).content;
    assert.match(send.content, /Approved/);
    assert.match(buy.content, /DECLINED.*too expensive/);
    assert.equal(send.toolset_name, undefined, 'custom tools do not carry toolset_name');
  } finally { await h.cleanup(); }
});

test('stop() aborts mid-run, cancels remaining actions and reports stopped', async () => {
  let agentRef;
  const h = await harness([
    reply([use('left_click', { coordinate: [1, 1] }), use('wait', { duration: 20 }), use('left_click', { coordinate: [2, 2] })]),
  ]);
  agentRef = h.agent;
  const origClick = h.driver.click.bind(h.driver);
  h.driver.click = async (...a) => { await origClick(...a); setTimeout(() => agentRef.stop(), 5); };
  try {
    const result = await h.agent.run('loop');
    assert.equal(result.ok, false);
    assert.equal(result.stopped, true);
    assert.equal(h.driver.log.filter((l) => l.op === 'click').length, 1, 'no input after stop');
    assert.equal(h.events.find((e) => e.t === 'stopped').error, false);
  } finally { await h.cleanup(); }
});

test('budgets, refusals and bad input end runs cleanly', async () => {
  const loop = () => reply([use('screenshot')]);
  const h = await harness([loop(), loop(), loop()], { agent: { maxTurns: 2 } });
  try {
    const r = await h.agent.run('forever');
    assert.equal(r.ok, false);
    assert.match(r.error, /Turn budget/);
  } finally { await h.cleanup(); }

  const h2 = await harness([{ ...reply([]), stop_reason: 'refusal', stop_details: { explanation: 'no' } }]);
  try { assert.match((await h2.agent.run('x')).error, /declined/); } finally { await h2.cleanup(); }

  const h3 = await harness([reply([use('zoom', { region: [5, 5, 1, 1] }), use('type', { text: '' })]), reply([{ type: 'text', text: 'ok' }])]);
  try {
    await h3.agent.run('x');
    const res = h3.client.requests[1].messages.at(-1).content;
    assert.ok(res.every((r) => r.is_error), 'invalid inputs become error results, not crashes');
  } finally { await h3.cleanup(); }

  assert.ok(estimateCost('claude-opus-5-5', { input_tokens: 1e6, output_tokens: 1e6 }) === 24);
  assert.ok(estimateCost('claude-opus-5-5', { input_tokens: 1e6, speed: 'fast' }) === 8);
});

test('remember, open and screenshots stay local and refuse secrets', async () => {
  const h = await harness([
    reply([tool('remember', { fact: 'Prefers dark mode' }), tool('remember', { fact: 'my password is hunter2' }), tool('open', { target: 'https://example.com' }), tool('open', { target: '-rf /' }), tool('save_screenshot', { filename: '../evil', region: [] })]),
    reply([{ type: 'text', text: 'ok' }]),
  ]);
  try {
    await h.agent.run('x');
    const res = h.client.requests[1].messages.at(-1).content;
    assert.match(res[0].content, /Saved/);
    assert.equal(res[1].is_error, true);
    assert.match(res[2].content, /Opened/);
    assert.equal(res[3].is_error, true);
    assert.match(res[4].content, /Downloads[\/\\]Operator[\/\\]_?\.?.*evil\.jpg/);
    const lines = (await readFile(join(h.home, '.operator', 'autopilot-memory.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(lines.some((r) => r.text === 'Prefers dark mode' && r.source === 'remember'));
    assert.ok(!lines.some((r) => /hunter2/.test(r.text)), 'secrets never reach disk');
    assert.ok(h.client.requests[0].system.length > 100);
    const h2 = await harness([reply([{ type: 'text', text: 'hi' }])], { agent: { memory: new MemoryStore(join(h.home, '.operator')) } });
    await h2.agent.run('switch the editor theme');
    assert.match(h2.client.requests[0].system, /Prefers dark mode/);
    await h2.cleanup();
  } finally { await h.cleanup(); }
  assert.equal(safeName('../../etc/passwd'), '_.._etc_passwd'.replace(/^_\.\./, '_..'));
  assert.equal(safeName('a/b', '.jpg'), 'a_b.jpg');
});

test('a follow-up run continues the earlier conversation instead of starting blank', async () => {
  const h = await harness([complete('Opened WhatsApp and sent Ada "hello".'), verdict(true)]);
  await h.agent.run('Send Ada hello on WhatsApp');
  const history = h.agent.transcript;
  assert.deepEqual(history.map((m) => m.role), ['user', 'assistant']);
  const next = await harness([complete('Told her you are on your way.'), verdict(true)], { agent: { history } });
  await next.agent.run("now tell her I'm on my way");
  const first = next.client.requests[0].messages[0].content[0].text;
  assert.match(first, /EARLIER IN THIS CONVERSATION/);
  assert.match(first, /Owner: Send Ada hello on WhatsApp/);
  assert.match(first, /You: Opened WhatsApp and sent Ada "hello"/);
  assert.equal(next.agent.transcript.length, 4);
  await h.cleanup(); await next.cleanup();
});

test('messages typed while Autopilot works reach the model on its next step', async () => {
  let h;
  h = await harness([
    () => { h.agent.addMessage('use the blue folder instead'); return reply([use('left_click', { coordinate: [10, 10] })]); },
    reply([{ type: 'text', text: 'Done with the blue folder.' }]),
  ]);
  await h.agent.run('Move the files');
  const second = h.client.requests[1].messages.at(-1).content;
  assert.ok(second.some((b) => b.type === 'text' && /NEW MESSAGE FROM THE OWNER.*blue folder/.test(b.text)));
  assert.ok(second.some((b) => b.type === 'tool_result'), 'tool results stay first');
  await h.cleanup();
});

test('watch_screen polls every 0.5 s and returns as soon as the screen changes', async () => {
  const h = await harness([
    reply([tool('watch_screen', { timeout_seconds: 30 }, 'w1')]),
    reply([{ type: 'text', text: 'Logged in.' }]),
  ], { agent: { pollMs: 20 } });
  let n = 0;
  const base = h.driver.screenshot.bind(h.driver);
  h.driver.screenshot = async () => ({ ...(await base()), data: ++n >= 4 ? 'CHANGED' : 'AAAA' });
  const started = Date.now();
  await h.agent.run('Wait for me to scan the QR code');
  assert.ok(Date.now() - started < 3000);
  const result = h.client.requests[1].messages.at(-1).content.find((b) => b.tool_use_id === 'w1');
  assert.match(result.content[0].text, /changed after \d+ checks/);
  assert.equal(result.content[1].source.data, 'CHANGED');
  await h.cleanup();
});

