// v18 extension side of the Chrome connection: what each disconnect means, the launcher's own
// explanation, heartbeats that replace a stuck host, the app's shared model configuration, and
// retired models (followed only to a replacement that is not a more expensive tier).
import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeBridge, disconnectState, PROTOCOL } from '../../apps/extension/background/nativeBridge.js';
import { applyCoreModels, setRetiredModels, onModelRetired, resolveModel, replacementFrom, isRetirement, classifyIntent } from '../../apps/extension/background/apiClient.js';
import { API_PROVIDERS } from '../../apps/extension/shared/types.js';

test('Chrome\'s disconnect messages become states the owner can act on', () => {
  assert.equal(disconnectState('Specified native messaging host not found.'), 'host_missing');
  assert.equal(disconnectState('Access to the specified native messaging host is forbidden.'), 'host_forbidden');
  assert.equal(disconnectState('Native host has exited.'), 'host_failed');
  assert.equal(disconnectState('Failed to start native messaging host.'), 'host_failed');
  assert.equal(disconnectState('Error when communicating with the native messaging host.'), 'host_failed');
  assert.equal(disconnectState('Native host has exited.', { code: 'app_missing' }), 'app_missing', 'the launcher\'s own reason wins');
  assert.equal(disconnectState(''), 'disconnected');
});

/** A fake chrome with native ports the test drives. */
function fakeChrome() {
  const store = {};
  const ports = [];
  const chrome = {
    runtime: {
      id: 'kmecbignfhgdnjlcojlhbbjmhnnbaelj', lastError: null, getManifest: () => ({ version: '18.0.0' }), reload() {},
      connectNative() {
        const msg = [], dis = [], sent = [];
        const port = { sent, disconnected: false, onMessage: { addListener: (f) => msg.push(f) }, onDisconnect: { addListener: (f) => dis.push(f) },
          postMessage: (m) => sent.push(m), disconnect() { port.disconnected = true; },
          deliver: (m) => msg.forEach((f) => f(m)), drop: (error) => { chrome.runtime.lastError = error ? { message: error } : null; dis.forEach((f) => f()); chrome.runtime.lastError = null; } };
        ports.push(port);
        return port;
      },
    },
    storage: { local: { get: async (k) => ({ [k]: store[k] }), set: async (o) => Object.assign(store, o) } },
    tabs: { query: async () => [] },
  };
  return { chrome, ports };
}
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

test('the launcher\'s explanation and Chrome\'s errors set the state, with a slow retry for setup problems', async (t) => {
  const { chrome, ports } = fakeChrome();
  const b = new NativeBridge({ chrome, log: () => {} });
  t.after(() => clearTimeout(b.timer));
  b.connect();
  await tick();
  assert.equal(ports[0].sent[0].type, 'hello');
  assert.equal(ports[0].sent[0].protocol, PROTOCOL);
  ports[0].deliver({ type: 'launch_failed', code: 'app_missing', message: 'Operator is not installed where Chrome can start it. Open Operator and use Repair Chrome Connection.' });
  await tick();
  ports[0].drop('Native host has exited.');
  assert.equal(b.state, 'app_missing');
  assert.match(b.error, /Repair Chrome Connection/);
  assert.equal(b.delay, 30000, 'retries every 30 s, not in a tight loop');

  clearTimeout(b.timer);
  b.connect();
  assert.equal(b.launchFailure, null, 'a new attempt starts clean');
  ports[1].drop('Specified native messaging host not found.');
  assert.equal(b.state, 'host_missing');
});

test('a host that stops answering heartbeats is replaced, and the shared configuration reaches the extension', async (t) => {
  const { chrome, ports } = fakeChrome();
  const b = new NativeBridge({ chrome, log: () => {}, heartbeatMs: 40, pongTimeoutMs: 40 });
  const configs = [];
  b.onConfig = (c) => configs.push(c);
  t.after(() => { clearTimeout(b.timer); b.port?.disconnect(); });
  b.connect();
  await tick();
  ports[0].deliver({ type: 'welcome', protocol: 2, min_protocol: 1 });
  await tick();
  assert.equal(b.state, 'connected');
  ports[0].deliver({ type: 'config', revision: 4, mode: 'balanced', providers: { gemini: { model: 'gemini-3.8-flash', enabled: true } } });
  await tick();
  assert.deepEqual(configs[0], { revision: 4, mode: 'balanced', providers: { gemini: { model: 'gemini-3.8-flash', enabled: true } } });
  assert.equal(b.snapshot?.().config_revision ?? 4, 4);

  // Answered pings keep it connected.
  for (let i = 0; i < 4; i++) {
    await tick(40);
    const pings = ports[0].sent.filter((m) => m.type === 'ping');
    if (pings.length) ports[0].deliver({ type: 'pong', core: 'connected', t: pings.at(-1).t });
  }
  assert.equal(b.state, 'connected');
  assert.ok(ports[0].sent.some((m) => m.type === 'ping'));

  // Then silence: the bridge marks it stale, drops the port and reconnects.
  await until(() => ports[0].disconnected, 2000);
  assert.equal(b.state, 'stale');
  assert.equal(b.port, null);
  await until(() => ports.length === 2, 3000);
  assert.equal(b.state, 'connecting');
});

async function until(f, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (f()) return; await tick(10); }
  throw Error('condition not met');
}

test('a protocol 1 host gets no heartbeat (older app, still works)', async (t) => {
  const { chrome, ports } = fakeChrome();
  const b = new NativeBridge({ chrome, log: () => {}, heartbeatMs: 20, pongTimeoutMs: 20 });
  t.after(() => { clearTimeout(b.timer); b.port?.disconnect(); });
  b.connect();
  await tick();
  ports[0].deliver({ type: 'welcome' });
  await tick(120);
  assert.equal(b.state, 'connected');
  assert.equal(ports[0].sent.filter((m) => m.type === 'ping').length, 0);
  assert.equal(ports[0].disconnected, false);
});

test('models: the app\'s choice replaces built-in and old saved defaults, never the owner\'s own pick', () => {
  const g = API_PROVIDERS.gemini;
  setRetiredModels({});
  applyCoreModels({ providers: {} });
  assert.equal(resolveModel('gemini', 'gemini-2.5-flash'), g.defaultModel, 'a default an older version saved is not a choice');
  assert.equal(resolveModel('gemini', ''), g.defaultModel);
  applyCoreModels({ providers: { gemini: { model: 'models/gemini-3.9-flash' } } });
  assert.equal(resolveModel('gemini', g.defaultModel), 'gemini-3.9-flash');
  assert.equal(resolveModel('gemini', 'gemini-2.5-flash'), 'gemini-3.9-flash');
  assert.equal(resolveModel('gemini', 'gemini-custom-7b'), 'gemini-custom-7b', 'an explicit pick wins');
  applyCoreModels({ providers: {} });
});

test('retirement messages: recognised, replacement read', () => {
  const msg = 'models/gemini-2.5-pro is no longer available to new users. Please update your code to use models/gemini-3.8-flash.';
  assert.equal(isRetirement(404, msg), true);
  assert.equal(isRetirement(429, msg), false);
  assert.equal(replacementFrom(msg), 'gemini-3.8-flash');
  assert.equal(replacementFrom('model x is deprecated, use gemini-4-flash instead'), 'gemini-4-flash');
  assert.equal(replacementFrom('quota exceeded'), null);
});

function gemini(responses) {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(decodeURIComponent(url).replace(/^.*\/models\//, '').replace(/:generateContent$/, ''));
    const r = responses.shift();
    return { ok: r.status === 200, status: r.status, text: async () => JSON.stringify(r.body), json: async () => r.body };
  };
  return { urls, fetchImpl };
}
const answer = (text) => ({ status: 200, body: { candidates: [{ content: { parts: [{ text: 'thinking…', thought: true }, { text }] } }] } });
const retired = (model, repl) => ({ status: 404, body: { error: { code: 404, status: 'NOT_FOUND', message: `models/${model} is no longer available to new users. Please update your code to use models/${repl}.` } } });

test('a retired Gemini model is replaced once by the cheaper-or-equal model Google names, and remembered', async () => {
  setRetiredModels({});
  applyCoreModels({ providers: {} });
  const seen = [];
  onModelRetired((e) => seen.push(e));
  const { urls, fetchImpl } = gemini([retired('gemini-2.5-pro', 'gemini-3.8-flash'), answer('{"mode":"once","reason":"ok"}')]);
  const r = await classifyIntent({ provider: 'gemini', apiKey: 'k', apiModel: 'gemini-2.5-pro' }, { goal: 'x' }, fetchImpl);
  assert.equal(r.reason, 'ok', 'thought parts are not part of the answer');
  assert.deepEqual(urls, ['gemini-2.5-pro', 'gemini-3.8-flash']);
  assert.equal(seen[0].replacement, 'gemini-3.8-flash');
  assert.equal(resolveModel('gemini', 'gemini-2.5-pro'), 'gemini-3.8-flash', 'the next call goes straight to the replacement');

  // A more expensive replacement is never adopted silently.
  const second = gemini([retired('gemini-3.8-flash-lite', 'gemini-4-pro')]);
  const r2 = await classifyIntent({ provider: 'gemini', apiKey: 'k', apiModel: 'gemini-3.8-flash-lite' }, { goal: 'x' }, second.fetchImpl);
  assert.deepEqual(second.urls, ['gemini-3.8-flash-lite']);
  assert.match(r2.reason, /no longer available|may cost more/);
  assert.equal(resolveModel('gemini', 'gemini-3.8-flash-lite'), 'gemini-3.8-flash-lite');

  // A replacement that is itself retired is not chased in a loop.
  setRetiredModels({});
  const third = gemini([retired('gemini-2.5-pro', 'gemini-3.8-flash'), retired('gemini-3.8-flash', 'gemini-3.9-flash')]);
  await classifyIntent({ provider: 'gemini', apiKey: 'k', apiModel: 'gemini-2.5-pro' }, { goal: 'x' }, third.fetchImpl);
  assert.equal(third.urls.length, 2);
  onModelRetired(null);
  setRetiredModels({});
});
