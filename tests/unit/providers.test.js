import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  Router, openaiAdapter, geminiAdapter, anthropicAdapter, applyBoundary, redactText, createRouter,
  assistantMessage, toolResults, parseJsonAnswer, HttpError, agreement, textOf, ModelRegistry,
} from '../../packages/providers/index.js';

const fakeFetch = (handler) => {
  const calls = [];
  const fn = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, headers: init.headers });
    const { status = 200, json } = await handler(url, body);
    return { ok: status < 400, status, json: async () => json };
  };
  fn.calls = calls;
  return fn;
};

const scripted = (name, answers, { trust = 'personal' } = {}) => {
  const calls = [];
  return {
    calls,
    trust,
    adapter: {
      name, models: { m: { input: 1, output: 2 } },
      async chat(req) {
        calls.push(req);
        const next = answers.shift();
        if (next instanceof Error) throw next;
        return { text: '', toolCalls: [], stopReason: 'end', usage: { inputTokens: 1000, outputTokens: 500 }, model: 'm', ...next };
      },
    },
  };
};

test('OpenAI adapter maps tools, images and tool results, and parses calls and usage', async () => {
  const f = fakeFetch(() => ({ json: {
    model: 'gpt-x', choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'c1', function: { name: 'lookup', arguments: '{"q":"flights"}' } }] } }],
    usage: { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 20 } },
  } }));
  const a = openaiAdapter({ apiKey: 'k', fetchImpl: f });
  const r = await a.chat({
    model: 'gpt-x', system: 'be brief', tools: [{ name: 'lookup', description: 'd', input_schema: { type: 'object' } }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image', mediaType: 'image/png', data: 'AAA' }] },
      { role: 'assistant', content: [{ type: 'tool_call', id: 'c0', name: 'lookup', input: { q: 'x' } }] },
      toolResults([{ id: 'c0', name: 'lookup', content: 'nothing' }]),
    ],
  });
  const body = f.calls[0].body;
  assert.equal(f.calls[0].headers.authorization, 'Bearer k');
  assert.equal(body.messages[0].role, 'system');
  assert.equal(body.messages[1].content[1].image_url.url, 'data:image/png;base64,AAA');
  assert.equal(body.messages[2].tool_calls[0].function.arguments, '{"q":"x"}');
  assert.deepEqual(body.messages[3], { role: 'tool', tool_call_id: 'c0', content: 'nothing' });
  assert.equal(body.tools[0].function.name, 'lookup');
  assert.deepEqual(r.toolCalls, [{ id: 'c1', name: 'lookup', input: { q: 'flights' } }]);
  assert.equal(r.stopReason, 'tool_calls');
  assert.deepEqual(r.usage, { inputTokens: 100, outputTokens: 30, cacheReadTokens: 20 });
});

test('Gemini adapter maps function calls and responses and strips unsupported schema keys', async () => {
  const f = fakeFetch(() => ({ json: {
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Checking.' }, { functionCall: { name: 'lookup', args: { q: 'a' } } }] } }],
    usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10 },
  } }));
  const a = geminiAdapter({ apiKey: 'g', fetchImpl: f });
  const r = await a.chat({
    model: 'gem', tools: [{ name: 'lookup', description: 'd', input_schema: { type: 'object', additionalProperties: false, properties: { q: { type: 'string' } } } }],
    messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: [{ type: 'tool_call', id: 'x', name: 'lookup', input: {} }] }, toolResults([{ id: 'x', name: 'lookup', content: 'ok' }])],
  });
  const body = f.calls[0].body;
  assert.equal(f.calls[0].headers['x-goog-api-key'], 'g');
  assert.match(f.calls[0].url, /models\/gem:generateContent$/);
  assert.equal(body.tools[0].functionDeclarations[0].parameters.additionalProperties, undefined);
  assert.equal(body.contents[1].role, 'model');
  assert.equal(body.contents[2].parts[0].functionResponse.name, 'lookup');
  assert.equal(r.text, 'Checking.');
  assert.equal(r.toolCalls[0].name, 'lookup');
  assert.equal(r.stopReason, 'tool_calls');
});

test('Anthropic adapter uses adaptive thinking, effort and refusal fallbacks, and replays native blocks', async () => {
  const requests = [];
  const client = { beta: { messages: { create: async (req) => {
    requests.push(req);
    return { model: 'claude-opus-5-5', stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 },
      content: [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'text', text: 'Looking' }, { type: 'tool_use', id: 't1', name: 'lookup', input: { q: 1 } }] };
  } } } };
  const a = anthropicAdapter({ client });
  const r1 = await a.chat({ messages: [{ role: 'user', content: 'go' }], tools: [{ name: 'lookup', description: 'd', input_schema: { type: 'object' } }], effort: 'high' });
  assert.equal(requests[0].model, 'claude-opus-5-5');
  assert.deepEqual(requests[0].thinking, { type: 'adaptive' });
  assert.deepEqual(requests[0].output_config, { effort: 'high' });
  assert.equal(requests[0].fallbacks, 'default');
  assert.ok(requests[0].betas.includes('server-side-fallback-2026-07-01'));
  assert.equal(r1.toolCalls[0].id, 't1');
  await a.chat({ messages: [{ role: 'user', content: 'go' }, assistantMessage(r1), toolResults([{ id: 't1', name: 'lookup', content: 'r' }])] });
  const replay = requests[1].messages[1].content;
  assert.equal(replay[0].type, 'thinking', 'thinking blocks go back unchanged');
  assert.equal(requests[1].messages[2].content[0].type, 'tool_result');
});

test('the router falls back on outages, opens a circuit breaker, and records cost and latency', async () => {
  const metrics = [];
  const daemon = { call: async (m, p) => { if (m === 'metrics.record') metrics.push(p); return {}; } };
  const a = scripted('a', [new HttpError(529, 'overloaded'), new HttpError(503, 'down'), new HttpError(503, 'down')]);
  const b = scripted('b', [{ text: 'from b' }, { text: 'again b' }, { text: 'third b' }, { text: 'fourth b' }]);
  let clock = 1_000_000;
  const now = () => clock;
  const registry = new ModelRegistry({ file: null, now });
  const router = new Router({ providers: { a, b }, routes: { reasoning: [['a', 'm'], ['b', 'm']] }, daemon, breakerThreshold: 3, registry, now });
  const r = await router.chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.provider, 'b');
  assert.equal(r.text, 'from b');
  assert.equal(r.attempts[0].status, 529);
  assert.equal(r.costUsd, (1000 * 1 + 500 * 2) / 1e6);
  assert.equal(metrics.filter((x) => x.ok === false).length, 1);
  // An overloaded model cools down briefly: it moves behind the others instead of being retried at once.
  assert.deepEqual(router.candidates().map(([p]) => p), ['b', 'a']);
  clock += 21000;
  await router.chat({ messages: [{ role: 'user', content: 'hi' }] });
  clock += 21000;
  await router.chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(router.available('a'), false, 'breaker opens after repeated failures');
  const before = a.calls.length;
  await router.chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(a.calls.length, before, 'an open breaker is skipped');
});

test('a request error that another provider would also reject is not retried', async () => {
  const a = scripted('a', [new HttpError(400, 'bad request')]);
  const b = scripted('b', [{ text: 'b' }]);
  const router = new Router({ providers: { a, b }, routes: { reasoning: [['a', 'm'], ['b', 'm']] } });
  await assert.rejects(router.chat({ messages: [{ role: 'user', content: 'x' }] }), /bad request/);
  assert.equal(b.calls.length, 0);
});

test('data boundaries remove secrets everywhere and personal data and screenshots for untrusted providers', () => {
  const msgs = [{ role: 'user', content: [
    { type: 'text', text: 'Email sam@example.com or call +1 415 555 0134. My password is hunter22 and card 4111 1111 1111 1111. key sk-ant-abcdefghijklmnopqrstu' },
    { type: 'image', mediaType: 'image/png', data: 'AAA' },
  ] }];
  const pub = applyBoundary(msgs, { trust: 'public', sensitivity: 'personal' });
  const text = pub.messages[0].content[0].text;
  assert.doesNotMatch(text, /sam@example|555 0134|hunter22|4111|sk-ant/);
  assert.equal(pub.messages[0].content[1].type, 'text', 'screenshot withheld');
  assert.equal(pub.report.images, 1);
  const trusted = applyBoundary(msgs, { trust: 'personal', sensitivity: 'personal' });
  assert.match(trusted.messages[0].content[0].text, /sam@example\.com/);
  assert.doesNotMatch(trusted.messages[0].content[0].text, /hunter22|4111/, 'secrets never leave');
  assert.equal(trusted.messages[0].content[1].type, 'image');
  const local = applyBoundary(msgs, { trust: 'local', sensitivity: 'secret' });
  assert.equal(local.messages, msgs);
  assert.throws(() => applyBoundary(msgs, { trust: 'personal', sensitivity: 'secret' }), /local model/);
  assert.equal(redactText('Order 1234 5678 ships Friday').text, 'Order 1234 5678 ships Friday');
});

test('secret requests route only to local models', async () => {
  const cloud = scripted('cloud', [{ text: 'cloud' }]);
  const local = scripted('local', [{ text: 'local' }], { trust: 'local' });
  const router = new Router({ providers: { cloud, local }, routes: { reasoning: [['cloud', 'm'], ['local', 'm']] } });
  const r = await router.chat({ messages: [{ role: 'user', content: 'my bank pin is 4821' }], sensitivity: 'secret' });
  assert.equal(r.provider, 'local');
  assert.equal(cloud.calls.length, 0);
});

test('consultation asks other models independently and keeps only executable recommendations', async () => {
  const a = scripted('a', [{ text: '```json\n{"answer":"Book the 9am flight, it is cheapest","confidence":0.8,"recommended_actions":[{"tool":"book","input":{"flight":"UA1"},"why":"cheapest"},{"tool":"rm_rf","input":{}}]}\n```' }]);
  const b = scripted('b', [{ text: '{"answer":"The 9am flight is cheapest, book it","confidence":0.7,"recommended_actions":[]}' }]);
  const me = scripted('me', []);
  const router = new Router({ providers: { a, b, me }, routes: { consult: [['a', 'm'], ['b', 'm'], ['me', 'm']] } });
  const r = await router.consult({ question: 'Which flight?', exclude: ['me'], actions: [{ name: 'book', description: 'book a flight' }] });
  assert.equal(r.answered, 2);
  assert.equal(me.calls.length, 0, 'the asking model is not consulted');
  const ra = r.responses.find((x) => x.provider === 'a');
  assert.deepEqual(ra.recommended_actions.map((x) => x.tool), ['book'], 'unknown tools are dropped');
  assert.ok(r.agreement > 0.3);
  assert.match(textOf(a.calls[0].messages[0].content), /Which flight\?/);
  assert.equal(b.calls[0].messages.length, 1, 'b does not see a\'s answer');
});

test('verification uses a different provider from the one that did the work', async () => {
  const actor = scripted('actor', [{ text: '{"verified":true,"reason":"self-grading"}' }]);
  const judge = scripted('judge', [{ text: '{"verified":false,"reason":"the email is still a draft"}' }]);
  const router = new Router({ providers: { actor, judge }, routes: { verify: [['actor', 'm'], ['judge', 'm']] } });
  const v = await router.verify({ goal: 'send the email', summary: 'sent', actor: 'actor' });
  assert.equal(v.verified, false);
  assert.equal(v.provider, 'judge');
  assert.equal(v.independent, true);
  assert.equal(actor.calls.length, 0);
});

test('conversations persist in the daemon with stable ids and can move between providers', async () => {
  const appended = [];
  const daemon = { call: async (m, p) => {
    if (m === 'conversation.append') { appended.push(p); return { conversation_id: p.conversation_id || 'conv_1' }; }
    if (m === 'conversation.get') return { messages: appended.flatMap((x) => x.messages) };
    return {};
  } };
  const a = scripted('a', [{ text: 'first answer' }]);
  const b = scripted('b', [{ text: 'second answer' }]);
  const router = new Router({ providers: { a, b }, routes: { reasoning: [['a', 'm'], ['b', 'm']] }, daemon });
  const r1 = await router.chat({ messages: [{ role: 'user', content: [{ type: 'text', text: 'q1' }, { type: 'image', mediaType: 'image/png', data: 'X'.repeat(1000) }] }], conversationId: null });
  assert.equal(r1.conversationId, 'conv_1');
  assert.doesNotMatch(JSON.stringify(appended), /XXXX/, 'images are not stored');
  const history = await router.history('conv_1');
  const r2 = await router.chat({ prefer: 'b', messages: [...history, { role: 'user', content: 'q2' }], conversationId: 'conv_1' });
  assert.equal(r2.provider, 'b');
  assert.equal(b.calls[0].messages.length, 3, 'b receives the earlier turns');
  assert.equal(appended[1].conversation_id, 'conv_1');
});

test('createRouter only enables providers with credentials and talks to a real OpenAI-compatible local server', async () => {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const j = JSON.parse(body);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ model: j.model, choices: [{ finish_reason: 'stop', message: { content: `local saw ${j.messages.length} messages, max_tokens=${j.max_tokens}` } }], usage: { prompt_tokens: 5, completion_tokens: 3 } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${server.address().port}/v1`;
    const router = await createRouter({ config: { local: { baseURL: url, model: 'tiny' } }, env: {}, keys: { anthropic: null, openai: null, gemini: null } });
    assert.deepEqual(Object.keys(router.providers), ['local']);
    const r = await router.chat({ messages: [{ role: 'user', content: 'hi' }], sensitivity: 'secret' });
    assert.equal(r.provider, 'local');
    assert.equal(r.costUsd, 0);
    assert.match(r.text, /local saw 1 messages, max_tokens=8000/);
  } finally { server.close(); }
});

test('JSON answers are parsed leniently and agreement is bounded', () => {
  assert.deepEqual(parseJsonAnswer('Sure: {"a":1} thanks'), { a: 1 });
  assert.equal(parseJsonAnswer('no json'), null);
  assert.equal(agreement(['one']), null);
  assert.equal(agreement(['same words here', 'same words here']), 1);
});
