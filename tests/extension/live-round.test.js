// A round against the clock: no model turn for the obvious steps, and no long wait for a busy model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { gameAction, isLiveRound } from '../../apps/extension/background/gameActions.js';
import { providerRetryDelay, PROVIDER_RETRY_DELAYS } from '../../apps/extension/background/agent/runLoop.js';
import { modelHandler } from '../../apps/core/modelEndpoint.js';
import { Router } from '../../packages/providers/router.js';
import { geminiAdapter } from '../../packages/providers/gemini.js';

const task = (o = {}) => ({ goal: "Play today's Krillion daily dive", totalSteps: 1, lastActionResult: { ok: true }, stepHistory: [], ...o });
const page = (krillion, ...texts) => ({ url: 'https://krillion.io/', krillion: { mode: 'dive', category: '', accepting: false, feedback: [], ...krillion },
  elements: texts.map((text, i) => ({ operatorId: `op-${i + 1}`, tag: 'button', text })) });

test('the dive is started and continued without a model turn', () => {
  assert.deepEqual(gameAction(task(), page({}, 'Open menu', '▼ BEGIN DESCENT ▼', 'UNLIMITED ∞')).action, { type: 'click', operatorId: 'op-2' });
  assert.deepEqual(gameAction(task(), page({}, 'Open menu', 'DESCEND ▼')).action, { type: 'click', operatorId: 'op-2' });
});
test('a finished dive is not started again, and other games and goals are left to the model', () => {
  const begun = task({ stepHistory: [{ action: { type: 'click', label: 'begin' }, expectedOutcome: 'The dive begins.' }] });
  assert.equal(gameAction(begun, page({}, '▼ BEGIN DESCENT ▼')), null);
  assert.equal(gameAction(task(), page({ mode: 'party' }, 'DESCEND ▼')), null);
  assert.equal(gameAction(task({ goal: 'Review the Krillion website' }), page({}, '▼ BEGIN DESCENT ▼')), null);
});
test('during the countdown it waits briefly instead of asking a model', () => {
  const a = gameAction(task(), page({ category: 'Name something white' }, 'Open menu')).action;
  assert.equal(a.type, 'wait'); assert.ok(a.waitMs <= 500);
});
test('an open round goes to the model', () => {
  const o = page({ category: 'Name something white', accepting: true, answerId: 'op-9' });
  assert.equal(gameAction(task(), o), null);
  assert.equal(isLiveRound(o), true);
  assert.equal(isLiveRound(page({ category: 'Name something white' })), false);
  assert.equal(isLiveRound({ url: 'https://a.example/' }), false);
});
test('a busy model is asked again at once in a round, a few times, and waited for otherwise', () => {
  assert.equal(providerRetryDelay({ n: 1, live: true, liveTries: 0 }), 300);
  assert.equal(providerRetryDelay({ n: 1, live: true, liveTries: 4 }), PROVIDER_RETRY_DELAYS[0]);
  assert.equal(providerRetryDelay({ n: 3, live: false, liveTries: 0 }), PROVIDER_RETRY_DELAYS[2]);
  assert.equal(providerRetryDelay({ n: 1, live: true, liveTries: 0, retryInMs: 30000 }), 300);
  assert.equal(providerRetryDelay({ n: 1, live: false, liveTries: 0, retryInMs: 30000 }), 30000);
});
test('a model that hangs past the round\'s limit gives way to the next one', async () => {
  const hang = ({ signal }) => new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason)));
  const router = new Router({ providers: { a: { adapter: { chat: hang } }, b: { adapter: { chat: async () => ({ text: 'snow', usage: {} }) } } }, routes: { reasoning: [['a', 'm1'], ['b', 'm2']], fast: [['a', 'm1'], ['b', 'm2']] } });
  const started = Date.now();
  const r = await modelHandler(router)('complete', { system: 's', user: 'u', timeout_ms: 1000, effort: 'low' }, { source: 'chrome-bridge' });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.text, 'snow'); assert.equal(r.attempts[0].kind, 'timeout');
  assert.ok(Date.now() - started < 3000);
});
test('a quick answer asks Gemini for little thinking; other calls are as they were', async () => {
  const sent = [];
  const g = geminiAdapter({ apiKey: 'k', fetchImpl: async (_u, o) => { sent.push(JSON.parse(o.body).generationConfig); return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'x' }] } }] })); } });
  for (const [model, effort] of [['gemini-3.8-flash', 'low'], ['gemini-3.8-flash', undefined], ['gemini-2.5-flash', 'low']]) await g.chat({ model, messages: [{ role: 'user', content: 'hi' }], effort });
  assert.deepEqual(sent.map((c) => c.thinkingConfig), [{ thinkingLevel: 'low' }, undefined, undefined]);
});
