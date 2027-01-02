// v18 provider reliability: failure classification, the model registry, retired-model
// replacement without silent cost increases, spending limits, routing modes, the daemon's
// versioned configuration, and Gemini thought signatures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Router, HttpError, ModelRegistry, classifyError, normalizeModel, pickDefault, createRouter, geminiAdapter,
  assistantMessage, toolResults, fromLegacy, normalizeConfig, toRouterConfig, exhaustedError,
} from '../../packages/providers/index.js';

// The exact error a new account got from Google for gemini-2.5-pro.
const RETIRED = 'models/gemini-2.5-pro is no longer available to new users. Please update your code to use models/gemini-3.8-flash';

const scripted = (name, answers, { trust = 'personal', prices = {} } = {}) => {
  const calls = [];
  return {
    calls, trust, prices,
    adapter: {
      name, models: {},
      async chat(req) {
        calls.push(req);
        const next = typeof answers === 'function' ? answers(req) : answers.shift();
        if (next instanceof Error) throw next;
        return { text: 'ok', toolCalls: [], stopReason: 'end', usage: { inputTokens: 10, outputTokens: 5 }, model: req.model, ...next };
      },
    },
  };
};
const fakeDaemon = (extra = {}) => {
  const events = [];
  const metrics = [];
  return {
    events, metrics,
    async call(method, params) {
      if (method === 'event.publish') { events.push(params); return {}; }
      if (method === 'metrics.record') { metrics.push(params); return {}; }
      if (extra[method]) return extra[method](params);
      return {};
    },
  };
};
const ask = (r) => r.chat({ messages: [{ role: 'user', content: 'hi' }] });

test('failures are classified by what they mean, not just their status', () => {
  const retired = classifyError(new HttpError(404, RETIRED, 'gemini', { code: 'NOT_FOUND' }));
  assert.equal(retired.kind, 'model_unavailable');
  assert.equal(retired.replacement, 'gemini-3.8-flash');
  assert.equal(retired.permanent, true);
  assert.equal(classifyError(new HttpError(400, 'API key not valid. Please pass a valid API key.', 'gemini')).kind, 'auth');
  assert.equal(classifyError(new HttpError(429, 'You exceeded your current quota', 'openai', { code: 'insufficient_quota' })).kind, 'quota');
  const limited = classifyError(new HttpError(429, 'Too many requests', 'anthropic', { retryAfterMs: 7000 }));
  assert.equal(limited.kind, 'rate_limit');
  assert.equal(limited.cooldownMs, 7000);
  assert.equal(classifyError(new HttpError(400, 'prompt is too long: 250000 tokens > 200000 maximum', 'anthropic')).kind, 'context_length');
  assert.equal(classifyError(new HttpError(404, 'model "llama9" not found, try pulling it first', 'local')).kind, 'model_unavailable');
  assert.equal(classifyError(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })).kind, 'timeout');
  assert.equal(classifyError(new TypeError('fetch failed')).kind, 'network');
  assert.equal(normalizeModel('models/gemini-3.8-flash'), 'gemini-3.8-flash');
});

test('a retired model is replaced by the model the provider names when it costs no more, and the owner is told once', async () => {
  const gemini = scripted('gemini', (req) => (req.model === 'gemini-2.5-pro' ? new HttpError(404, RETIRED, 'gemini') : { text: `answer from ${req.model}` }));
  const daemon = fakeDaemon();
  const registry = new ModelRegistry({ file: null });
  const router = new Router({ providers: { gemini }, routes: { reasoning: [['gemini', 'gemini-2.5-pro']] }, daemon, registry });

  const first = await ask(router);
  assert.equal(first.model, 'gemini-3.8-flash');
  assert.equal(first.replacedFrom, 'gemini-2.5-pro');
  assert.equal(first.text, 'answer from gemini-3.8-flash');
  assert.deepEqual(gemini.calls.map((c) => c.model), ['gemini-2.5-pro', 'gemini-3.8-flash']);

  // Never retried: the next task goes straight to the replacement.
  await ask(router);
  assert.deepEqual(gemini.calls.map((c) => c.model).slice(2), ['gemini-3.8-flash']);
  const notices = daemon.events.filter((e) => e.type === 'provider.model_unavailable');
  assert.equal(notices.length, 1, 'one notice, not one per call');
  assert.equal(notices[0].data.replacement, 'gemini-3.8-flash');
  assert.equal(notices[0].data.used, true);
  assert.equal(registry.describe('gemini', 'gemini-2.5-pro').deprecated.replacement, 'gemini-3.8-flash');
});

test('a replacement that costs more is not used silently: the owner is asked, and another configured model answers', async () => {
  const anthropic = scripted('anthropic', (req) => (req.model === 'claude-haiku-4-5' ? new HttpError(404, 'model claude-haiku-4-5 is deprecated, use claude-opus-5-5 instead', 'anthropic') : {}));
  const local = scripted('local', [{ text: 'local answer' }], { trust: 'local' });
  const daemon = fakeDaemon();
  const router = new Router({ providers: { anthropic, local }, routes: { reasoning: [['anthropic', 'claude-haiku-4-5'], ['local', 'llama']] }, daemon });
  const r = await ask(router);
  assert.equal(r.provider, 'local');
  assert.deepEqual(anthropic.calls.map((c) => c.model), ['claude-haiku-4-5'], 'the pricier model was never called');
  const notice = daemon.events.find((e) => e.type === 'provider.model_unavailable');
  assert.equal(notice.data.used, false);
  assert.equal(notice.data.ask, true);
  assert.match(notice.data.reason, /costs more/);

  // With paid fallbacks allowed by the owner, the same replacement is used.
  const anthropic2 = scripted('anthropic', (req) => (req.model === 'claude-haiku-4-5' ? new HttpError(404, 'model claude-haiku-4-5 is deprecated, use claude-opus-5-5 instead', 'anthropic') : {}));
  const allowed = new Router({ providers: { anthropic: anthropic2 }, routes: { reasoning: [['anthropic', 'claude-haiku-4-5']] }, limits: { paid_fallback: 'allow' } });
  assert.equal((await ask(allowed)).model, 'claude-opus-5-5');
});

test('published prices decide a replacement before name tiers do', () => {
  const p = { adapter: { models: { old: { input: 1, output: 4 }, cheap: { input: 0.5, output: 2 }, dear: { input: 3, output: 15 } } } };
  const router = new Router({ providers: { x: p }, routes: { reasoning: [['x', 'old']] } });
  assert.equal(router.replacementFor('x', 'old', 'cheap').use, true);
  const dear = router.replacementFor('x', 'old', 'dear');
  assert.equal(dear.use, false);
  assert.equal(dear.ask, true);
  const never = new Router({ providers: { x: p }, routes: { reasoning: [['x', 'old']] }, limits: { paid_fallback: 'never' } });
  assert.equal(never.replacementFor('x', 'old', 'dear').ask, false);
});

test('a refused key blocks only that provider until the key changes, and the final error says what to do', async () => {
  const openai = scripted('openai', [new HttpError(401, 'Incorrect API key provided', 'openai'), { text: 'after new key' }]);
  const gemini = scripted('gemini', [{ text: 'gemini answer' }, { text: 'gemini again' }]);
  const registry = new ModelRegistry({ file: null });
  const router = new Router({ providers: { openai, gemini }, routes: { reasoning: [['openai', 'gpt-5'], ['gemini', 'gemini-3.8-flash']] }, registry });
  assert.equal((await ask(router)).provider, 'gemini');
  assert.equal(registry.provider('openai').authenticated, 'failed');
  assert.equal((await ask(router)).provider, 'gemini');
  assert.equal(openai.calls.length, 1, 'the refused key is not retried');
  registry.clearProvider('openai');
  assert.equal((await ask(router)).text, 'after new key');

  const only = new Router({ providers: { openai: scripted('openai', [new HttpError(401, 'Incorrect API key provided', 'openai')]) }, routes: { reasoning: [['openai', 'gpt-5']] } });
  const err = await ask(only).catch((e) => e);
  assert.equal(err.kind, 'auth');
  assert.match(err.actionable.owner_action, /key/i);
  assert.equal(err.actionable.automatic, false);
  assert.ok(err.actionable.evidence[0].includes('openai/gpt-5'));
});

test('a malformed request is not sent to every provider, and a context overflow moves on', async () => {
  const a = scripted('a', [new HttpError(400, 'Invalid value at contents[0]', 'a')]);
  const b = scripted('b', [{}]);
  const router = new Router({ providers: { a, b }, routes: { reasoning: [['a', 'm'], ['b', 'm']] } });
  await assert.rejects(ask(router), /Invalid value/);
  assert.equal(b.calls.length, 0);
  const c = scripted('c', [new HttpError(400, 'prompt is too long', 'c')]);
  const d = scripted('d', [{ text: 'bigger window' }]);
  const r2 = new Router({ providers: { c, d }, routes: { reasoning: [['c', 'm'], ['d', 'm']] } });
  assert.equal((await ask(r2)).text, 'bigger window');
});

test('over the monthly limit only models that cost nothing per call are used, and a paid-only setup stops with a budget error', async () => {
  const daemon = fakeDaemon({ 'metrics.summary': () => ({ providers: { 'openai/gpt-5': { cost_usd: 12.5 } } }) });
  const openai = scripted('openai', [{}]);
  const local = scripted('local', [{ text: 'free' }], { trust: 'local' });
  const router = new Router({ providers: { openai, local }, routes: { reasoning: [['openai', 'gpt-5'], ['local', 'llama']] }, daemon, limits: { monthly_usd: 10 } });
  assert.equal((await ask(router)).provider, 'local');
  assert.equal(openai.calls.length, 0);
  const paid = new Router({ providers: { openai }, routes: { reasoning: [['openai', 'gpt-5']] }, daemon, limits: { monthly_usd: 10 } });
  const err = await ask(paid).catch((e) => e);
  assert.equal(err.kind, 'budget');
  assert.match(err.message, /monthly limit/i);
});

test('the registry keeps retired models and refused keys across restarts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'op-registry-'));
  try {
    const file = join(dir, 'registry.json');
    const a = new ModelRegistry({ file });
    await a.load();
    a.noteFailure('gemini', 'gemini-2.5-pro', new HttpError(404, RETIRED, 'gemini'));
    await a.saving;
    const b = new ModelRegistry({ file });
    await b.load();
    assert.equal(b.blocked('gemini', 'gemini-2.5-pro').replacement, 'gemini-3.8-flash');
    assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 1);
    // A provider that lists the model again un-retires it only after a success.
    b.noteSuccess('gemini', 'gemini-2.5-pro');
    assert.equal(b.blocked('gemini', 'gemini-2.5-pro'), null);
    await b.saving; // the folder is removed next
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('discovery records reachability and authentication separately', async () => {
  const registry = new ModelRegistry({ file: null });
  await registry.discover('gemini', async () => { throw new HttpError(400, 'API key not valid', 'gemini'); });
  assert.deepEqual([registry.provider('gemini').reachable, registry.provider('gemini').authenticated], ['ok', 'failed']);
  await registry.discover('openai', async () => { throw new TypeError('fetch failed'); });
  assert.equal(registry.provider('openai').reachable, 'failed');
  await registry.discover('local', async () => [{ id: 'llama3.2', chat: true, capabilities: { text: true } }]);
  assert.deepEqual(registry.listed('local'), ['llama3.2']);
  assert.equal(registry.stale('local'), false);
});

test('default models come from what the provider lists: the newest generation, stable first, never a blocked one', () => {
  const listed = ['gemini-2.5-pro', 'gemini-3.8-flash', 'gemini-3.8-pro-preview', 'gemini-3.8-flash-lite', 'text-embedding-004', 'gemini-3.8-flash-image']
    .map((id) => ({ id, chat: !id.includes('embedding') }));
  assert.equal(pickDefault('gemini', listed, 'reasoning'), 'gemini-3.8-flash');
  assert.equal(pickDefault('gemini', listed, 'fast'), 'gemini-3.8-flash');
  assert.equal(pickDefault('gemini', listed, 'reasoning', (id) => id === 'gemini-3.8-flash'), 'gemini-3.8-pro-preview');
  assert.equal(pickDefault('anthropic', [{ id: 'claude-sonnet-5-5' }, { id: 'claude-opus-5-5' }, { id: 'claude-opus-4-8' }]), 'claude-opus-5-5');
  assert.equal(pickDefault('gemini', [{ id: 'text-embedding-004', chat: false }]), null);
});

test('createRouter takes models from discovery, not a hard-coded gemini-2.5-pro, and falls back to the retirement notice when offline', async () => {
  const fetchImpl = async (url) => {
    assert.match(String(url), /generativelanguage\.googleapis\.com\/v1beta\/models\?pageSize=/);
    return new Response(JSON.stringify({ models: [
      { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1048576 },
    ] }), { status: 200 });
  };
  const registry = new ModelRegistry({ file: null });
  const r = await createRouter({ config: {}, env: {}, keys: { gemini: 'k' }, registry, fetchImpl, discover: true });
  assert.deepEqual(r.routes.reasoning, [['gemini', 'gemini-3.8-flash']]);
  assert.equal(registry.entry('gemini', 'gemini-3.8-flash').context_window, 1048576);

  const offline = await createRouter({ config: {}, env: {}, keys: { gemini: 'k' }, registry: new ModelRegistry({ file: null }), fetchImpl: async () => { throw new TypeError('fetch failed'); }, discover: true });
  assert.deepEqual(offline.routes.reasoning, [['gemini', 'gemini-3.8-flash']]);
  // The owner's own choice always wins, with the models/ prefix removed.
  const own = await createRouter({ config: { gemini: { model: 'models/gemini-3.8-pro-preview' } }, env: {}, keys: { gemini: 'k' }, discover: false });
  assert.deepEqual(own.routes.reasoning, [['gemini', 'gemini-3.8-pro-preview']]);
});

test('createRouter reads the daemon\'s versioned configuration: revision, mode, preferred model and limits', async () => {
  const daemon = fakeDaemon({
    'config.get': () => ({ revision: 7, updated_at: 1, config: {
      providers: { gemini: { model: 'gemini-3.8-flash' }, local: { baseURL: 'http://127.0.0.1:9/v1', model: 'llama3.2' } },
      routing: { mode: 'local_first' }, limits: { monthly_usd: 20, paid_fallback: 'never' },
    } }),
  });
  const r = await createRouter({ daemon, env: { OPERATOR_HOME: '/nonexistent-operator-home', OPERATOR_DISCOVERY: '0' }, keys: { gemini: 'k', anthropic: null, openai: null }, registry: new ModelRegistry({ file: null }) });
  assert.equal(r.revision, 7);
  assert.equal(r.mode, 'local_first');
  assert.deepEqual(r.routes.reasoning[0], ['local', 'llama3.2']);
  assert.deepEqual(r.routes.fast[0], ['local', 'llama3.2']);
  assert.equal(r.limits.monthly_usd, 20);
  assert.equal(r.limits.paid_fallback, 'never');

  const preferred = fakeDaemon({ 'config.get': () => ({ revision: 2, config: { providers: {}, routing: { mode: 'preferred', preferred: { provider: 'gemini', model: 'models/gemini-3.8-pro-preview' } } } }) });
  const p = await createRouter({ daemon: preferred, env: { OPERATOR_HOME: '/nonexistent-operator-home', OPERATOR_DISCOVERY: '0' }, keys: { gemini: 'k', anthropic: null, openai: null }, registry: new ModelRegistry({ file: null }) });
  assert.deepEqual(p.routes.reasoning[0], ['gemini', 'gemini-3.8-pro-preview']);
  assert.deepEqual(p.routes.code[0], ['gemini', 'gemini-3.8-pro-preview']);
});

test('configuration documents: v17 providers.json migrates, unknown values normalise, modes map to router policies', () => {
  const migrated = fromLegacy({ policy: 'fast', gemini: { model: 'models/gemini-2.5-pro', apiKey: 'AIzaSECRET' }, local: { baseURL: 'http://x/v1' } });
  assert.equal(migrated.providers.gemini.model, 'gemini-2.5-pro');
  assert.equal(migrated.providers.gemini.apiKey, undefined, 'a key in the old file is never copied');
  assert.equal(migrated.routing.mode, 'fastest');
  const n = normalizeConfig({ routing: { mode: 'nonsense' }, limits: { monthly_usd: '-3', paid_fallback: 'sure' } });
  assert.equal(n.routing.mode, 'max_intelligence', 'an unknown mode falls back to v17\'s default (best model first)');
  assert.equal(n.limits.monthly_usd, null);
  assert.equal(n.limits.paid_fallback, 'ask');
  const flat = toRouterConfig({ providers: { openai: { model: 'gpt-5' } }, routing: { mode: 'max_intelligence' }, limits: { per_task_usd: 0.5 } });
  assert.equal(flat.openai.model, 'gpt-5');
  assert.equal(flat.policy, 'quality');
  assert.equal(flat.limits.per_task_usd, 0.5);
  assert.equal(toRouterConfig({ routing: { mode: 'lowest_cost' } }).policy, 'cheap');
});

test('a live configuration change applies to new tasks while a running task keeps its revision', async () => {
  const a = scripted('a', () => ({ text: 'from a' }));
  const b = scripted('b', () => ({ text: 'from b' }));
  const router = new Router({ providers: { a }, routes: { reasoning: [['a', 'm']] }, revision: 1 });
  const running = router.pin();
  router.adopt(new Router({ providers: { b }, routes: { reasoning: [['b', 'm']] }, revision: 2 }));
  assert.equal((await ask(router)).text, 'from b');
  assert.equal((await ask(router)).revision, 2);
  const kept = await ask(running);
  assert.equal(kept.text, 'from a');
  assert.equal(kept.revision, 1);
});

test('exhaustedError ranks the most useful explanation first', () => {
  const e = exhaustedError([{ provider: 'a', model: 'm', kind: 'rate_limit' }, { provider: 'b', model: 'n', kind: 'auth', status: 401 }], new Error('x'));
  assert.equal(e.kind, 'auth');
  assert.equal(e.actionable.evidence.length, 2);
});

test('Gemini: thought signatures and provider ids go back exactly; foreign tool calls become text; models/ prefix is normalised', async () => {
  const calls = [];
  const replies = [
    { candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [
      { functionCall: { id: 'fc-1', name: 'lookup', args: { q: 'a' } }, thoughtSignature: 'SIG-A' },
      { functionCall: { name: 'second', args: {} } },
    ] } }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 } },
    { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'done' }] } }], usageMetadata: {} },
    { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'done' }] } }], usageMetadata: {} },
  ];
  const fetchImpl = async (url, init) => { calls.push({ url: String(url), body: JSON.parse(init.body) }); return new Response(JSON.stringify(replies.shift()), { status: 200 }); };
  const g = geminiAdapter({ apiKey: 'k', fetchImpl });
  const tools = [{ name: 'lookup', description: 'd', input_schema: { type: 'object', properties: {} } }, { name: 'second', description: 'd', input_schema: { type: 'object', properties: {} } }];
  const r1 = await g.chat({ model: 'models/gemini-3.8-flash', messages: [{ role: 'user', content: 'go' }], tools });
  assert.match(calls[0].url, /\/models\/gemini-3\.8-flash:generateContent$/);
  assert.equal(r1.toolCalls[0].signature, 'SIG-A');
  assert.equal(r1.toolCalls[0].id, 'fc-1');
  assert.equal(r1.toolCalls[0].providerId, true);
  assert.equal(r1.toolCalls[1].providerId, undefined);

  const assistant = assistantMessage(r1);
  const results = toolResults([{ id: 'fc-1', name: 'lookup', content: 'A' }, { id: r1.toolCalls[1].id, name: 'second', content: 'B' }]);
  // With the native parts (same task, same provider).
  await g.chat({ model: 'gemini-3.8-flash', messages: [{ role: 'user', content: 'go' }, assistant, results], tools });
  const sent = calls[1].body.contents;
  assert.equal(sent[1].parts[0].thoughtSignature, 'SIG-A');
  assert.equal(sent[1].parts[0].functionCall.id, 'fc-1');
  assert.equal(sent[2].parts[0].functionResponse.id, 'fc-1');
  assert.equal(sent[2].parts[1].functionResponse.id, undefined, 'no invented id for a call Gemini gave none');

  // From storage (no native parts), plus a tool call another provider made earlier.
  const stored = { role: 'assistant', content: assistant.content };
  const foreign = { role: 'assistant', content: [{ type: 'tool_call', id: 'toolu_1', name: 'lookup', input: { q: 'z' }, origin: 'anthropic' }] };
  await g.chat({ model: 'gemini-3.8-flash', tools, messages: [
    { role: 'user', content: 'go' }, foreign, toolResults([{ id: 'toolu_1', name: 'lookup', content: 'Z' }]), stored, results,
  ] });
  const c3 = calls[2].body.contents;
  assert.match(c3[1].parts[0].text, /Called tool lookup/);
  assert.match(c3[2].parts[0].text, /Result of lookup: Z/);
  assert.equal(c3[2].parts[0].functionResponse, undefined);
  const call = c3[3].parts.find((p) => p.functionCall?.name === 'lookup');
  assert.equal(call.thoughtSignature, 'SIG-A');
  assert.equal(call.functionCall.id, 'fc-1');
});

test('Gemini errors carry the API status and Retry-After for classification', async () => {
  const g = geminiAdapter({ apiKey: 'k', fetchImpl: async () => new Response(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Resource has been exhausted' } }), { status: 429, headers: { 'retry-after': '12' } }) });
  const err = await g.chat({ model: 'gemini-3.8-flash', messages: [{ role: 'user', content: 'x' }] }).catch((e) => e);
  assert.equal(err.code, 'RESOURCE_EXHAUSTED');
  assert.equal(err.retryAfterMs, 12000);
  assert.equal(classifyError(err).cooldownMs, 12000);
});

test('price tiers come from whole name parts ("gemini" is not a "mini" model)', async () => {
  const { tierOf } = await import('../../packages/providers/registry.js');
  const cases = { 'gemini-3.8-flash': 2, 'gemini-3.8-flash-lite': 1, 'gemini-2.5-pro': 3, 'models/gemini-4-pro-preview': 3, 'gemini-2.5-flash-8b': 1,
    'gpt-4o-mini': 1, 'o3': 3, 'o4-mini': 1, 'gpt-5': null, 'claude-haiku-5-5': 1, 'claude-sonnet-5-5': 2, 'claude-opus-5-5': 3,
    'deepseek-reasoner': 3, 'deepseek-chat': 2, 'grok-4': 3, 'mistral-large-latest': 3, 'llama-3.1-8b-instant': 1 };
  for (const [m, t] of Object.entries(cases)) assert.equal(tierOf(m), t, m);
});

// A captive portal, a corporate proxy or a cut-off connection can answer 200 with something that is
// not the provider's answer. v17 read such a body as {} and returned an empty "successful" answer,
// and discovery took it as "this account offers no models".
test('an unreadable 200 is a provider failure: the router moves on, and discovery keeps the models it knew', async () => {
  const { createServer } = await import('node:http');
  const { openaiAdapter, listCompatible } = await import('../../packages/providers/index.js');
  const bodies = {
    '/html/chat/completions': ['text/html', '<html><body>Sign in to the hotel Wi-Fi</body></html>'],
    '/cut/chat/completions': ['application/json', '{"id":"chatcmpl-1","choices":[{"index":0,"message":{"role":"assis'],
    '/empty/chat/completions': ['application/json', '{"id":"chatcmpl-2","object":"chat.completion"}'],
    '/gemini/models/gemini-3.8-flash:generateContent': ['text/html', '<html>Proxy error</html>'],
    '/html/models': ['text/html', '<html><body>Sign in to the hotel Wi-Fi</body></html>'],
    '/ollama/models': ['application/json', '{"object":"list","data":null}'],
    '/ok/models': ['application/json', JSON.stringify({ object: 'list', data: [{ id: 'gpt-5.2' }, { id: 'gpt-5.2-mini' }] })],
  };
  const server = createServer((req, res) => {
    const [type, body] = bodies[req.url.split('?')[0]] || ['application/json', '{}'];
    res.writeHead(200, { 'content-type': type });
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const key = ['test', 'key', 'unreadable'].join('-');
    for (const path of ['html', 'cut', 'empty']) {
      const a = openaiAdapter({ apiKey: key, baseURL: `${base}/${path}`, name: 'openai' });
      const err = await a.chat({ model: 'gpt-5.2', messages: [{ role: 'user', content: 'hi' }] }).then(() => null, (e) => e);
      assert.ok(err, `${path}: an unreadable answer must not succeed`);
      assert.equal(err.code, 'malformed_response', path);
      const c = classifyError(err);
      assert.deepEqual([c.kind, c.scope, c.retry], ['server', 'provider', 'other'], path);
    }
    const g = geminiAdapter({ apiKey: key, baseURL: `${base}/gemini`, fetchImpl: fetch });
    const gerr = await g.chat({ model: 'gemini-3.8-flash', messages: [{ role: 'user', content: 'hi' }] }).then(() => null, (e) => e);
    assert.equal(gerr?.code, 'malformed_response');

    // Through the router: the proxy page is not the answer; the next provider gives it.
    const broken = { trust: 'personal', prices: {}, adapter: openaiAdapter({ apiKey: key, baseURL: `${base}/html`, name: 'openai' }) };
    const good = scripted('anthropic', [{ text: 'the real answer' }]);
    const registry = new ModelRegistry({ file: null });
    const r = new Router({ providers: { openai: broken, anthropic: good }, routes: { reasoning: [['openai', 'gpt-5.2'], ['anthropic', 'claude-sonnet-5-5']] }, registry, daemon: fakeDaemon() });
    const out = await ask(r);
    assert.equal(out.text, 'the real answer');
    assert.equal(good.calls.length, 1);

    // Discovery: a portal page leaves the known list alone; Ollama with nothing pulled is an empty list, not a failure.
    await registry.discover('openai', () => listCompatible({ key, baseURL: `${base}/ok`, provider: 'openai' }));
    assert.deepEqual(registry.listed('openai'), ['gpt-5.2', 'gpt-5.2-mini']);
    const res = await registry.discover('openai', () => listCompatible({ key, baseURL: `${base}/html`, provider: 'openai' }));
    assert.equal(res.ok, false);
    assert.equal(registry.provider('openai').error.kind, 'server');
    assert.match(registry.provider('openai').error.message, /could not read/);
    assert.deepEqual(registry.listed('openai'), ['gpt-5.2', 'gpt-5.2-mini']);
    assert.equal(registry.entry('openai', 'gpt-5.2').listed, true);
    const none = await registry.discover('local', () => listCompatible({ baseURL: `${base}/ollama`, provider: 'local' }));
    assert.deepEqual([none.ok, none.count], [true, 0]);
  } finally { server.close(); }
});

// Real adapter, real HTTP: a model the provider no longer has (404) and a rate limit with Retry-After
// (429). The resulting state is what matters: which servers were asked again, and when.
test('404 model-not-found and 429 Retry-After through a real adapter: the gone model is not asked again, the limited one waits its time', async () => {
  const { createServer } = await import('node:http');
  const { openaiAdapter } = await import('../../packages/providers/index.js');
  const hits = { gone: 0, busy: 0 };
  let busyRecovered = false;
  const server = createServer((req, res) => {
    const which = req.url.split('/')[1];
    hits[which] = (hits[which] || 0) + 1;
    if (which === 'gone') {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'The model `gpt-4-old` does not exist or you do not have access to it.', type: 'invalid_request_error', code: 'model_not_found' } }));
    }
    if (!busyRecovered) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '30' });
      return res.end(JSON.stringify({ error: { message: 'Rate limit reached for requests', type: 'requests', code: 'rate_limit_exceeded' } }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'from the limited provider' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 4 }, model: 'gpt-5.2' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let t = 1_800_000_000_000;
    const now = () => t;
    const key = ['test', 'key', 'limits'].join('-');
    const daemon = fakeDaemon();
    const fallback = scripted('anthropic', () => ({ text: 'from the fallback' }));
    const registry = new ModelRegistry({ file: null, now });
    const r = new Router({
      now, registry, daemon,
      providers: {
        openai: { trust: 'personal', prices: {}, adapter: openaiAdapter({ apiKey: key, baseURL: `${base}/gone`, name: 'openai' }) },
        openrouter: { trust: 'personal', prices: {}, adapter: openaiAdapter({ apiKey: key, baseURL: `${base}/busy`, name: 'openrouter' }) },
        anthropic: fallback,
      },
      routes: { reasoning: [['openai', 'gpt-4-old'], ['openrouter', 'gpt-5.2'], ['anthropic', 'claude-sonnet-5-5']] },
    });

    assert.equal((await ask(r)).text, 'from the fallback');
    assert.deepEqual(hits, { gone: 1, busy: 1 });
    assert.equal(registry.blocked('openai', 'gpt-4-old')?.kind, 'model_unavailable');
    const limited = registry.blocked('openrouter', 'gpt-5.2');
    assert.equal(limited?.kind, 'rate_limit');
    assert.equal(limited.until, t + 30000, 'the cooldown is the provider\'s Retry-After');
    assert.ok(daemon.events.some((e) => e.type === 'provider.model_unavailable' && e.data.provider === 'openai' && e.data.model === 'gpt-4-old'), 'the owner is told');

    // Ten seconds later: the gone model is skipped without a request; the limited one is not asked yet.
    t += 10_000;
    busyRecovered = true;
    assert.equal((await ask(r)).text, 'from the fallback');
    assert.deepEqual(hits, { gone: 1, busy: 1 });

    // After Retry-After the limited provider is first again; the gone model is still never asked.
    t += 25_000;
    assert.equal((await ask(r)).text, 'from the limited provider');
    assert.deepEqual(hits, { gone: 1, busy: 2 });
    assert.equal(registry.blocked('openrouter', 'gpt-5.2'), null);
  } finally { server.close(); }
});

// API keys are not in the app bundle or Operator's files: they are OS keychain entries. An update
// keeps them as long as it reads them under the names 17.1 wrote: service "operator", account =
// the provider's id. This pins that contract.
test('credentials survive an upgrade: keys are read from the keychain entries 17.1 wrote', async () => {
  const { readSecret, resolveKey } = await import('../../packages/providers/index.js');
  const calls = [];
  const exec = async (cmd, args) => { calls.push([cmd, ...args]); return { stdout: 'stored-value\n' }; };
  assert.equal(await readSecret('gemini', { platform: 'darwin', exec }), 'stored-value');
  assert.equal(await readSecret('openai', { platform: 'linux', exec }), 'stored-value');
  assert.deepEqual(calls, [
    ['/usr/bin/security', 'find-generic-password', '-s', 'operator', '-a', 'gemini', '-w'],
    ['secret-tool', 'lookup', 'service', 'operator', 'account', 'openai'],
  ]);
  // The environment still wins, then the keychain entry named after the provider.
  const asked = [];
  assert.equal(await resolveKey('anthropic', { env: {}, read: async (a) => { asked.push(a); return 'k'; } }), 'k');
  assert.deepEqual(asked, ['anthropic']);
});
