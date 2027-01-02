// Command routing (v18.1): the router the desktop command center uses, the consequence rules both
// interfaces share, the task status both windows show, and the app's "models" endpoint that the
// Chrome extension's engine plans with.
import test from 'node:test';
import assert from 'node:assert/strict';
import { routeCommand, learn, siteFor, tokens, ROUTE_IDS } from '../../packages/routing/intent.js';
import { inferConsequence, stricter } from '../../packages/routing/consequence.js';
import { inferConsequence as viaChromeAgent } from '../../apps/core/chromeAgent.js';
import { taskStatus } from '../../apps/workspace/js/taskStatus.js';
import { modelHandler } from '../../apps/core/modelEndpoint.js';

test('the v18.0 production command goes to the browser, aimed at the game, not to the Tools agent', () => {
  const r = routeCommand('play krillion and beat high score');
  assert.equal(r.route, 'browser');
  assert.equal(r.confidence, 'high');
  assert.equal(r.target.host, 'krillion.io');
  assert.match(r.reason, /krillion/i);
  assert.notEqual(r.route, 'api');
});

test('a site open in Chrome is the target: the tab in front wins over others', () => {
  const tabs = [
    { id: 3, url: 'https://news.example/a', title: 'News', active: false },
    { id: 11, url: 'https://krillion.io/', title: 'Krillion', active: false },
    { id: 12, url: 'https://krillion.io/party', title: 'Puffer party', active: true },
  ];
  const r = routeCommand('play krillion and beat high score', { tabs });
  assert.equal(r.route, 'browser');
  assert.equal(r.target.tab, 12);
  assert.equal(r.target.host, 'krillion.io');
  assert.ok(r.signals.some((s) => /open in Chrome/.test(s.why)));

  // An open site the router has no name for is still recognised from its address.
  const docs = routeCommand('summarize the quarterly report on docs.acme.io', {});
  assert.equal(docs.route, 'browser');
  const open = routeCommand('reply to the latest ticket in zendesk', { tabs: [{ id: 5, url: 'https://acme.zendesk.com/agent', title: 'Tickets', active: true }] });
  assert.equal(open.route, 'browser');
  assert.equal(open.target.tab, 5);
});

test('"this page" means the tab in front when Chrome is the app in front', () => {
  const tabs = [{ id: 7, url: 'https://shop.example/item', title: 'Item', active: true }, { id: 8, url: 'https://mail.example/', title: 'Mail', active: false }];
  const r = routeCommand('summarize this page', { tabs, frontApp: 'Google Chrome' });
  assert.equal(r.route, 'browser');
  assert.equal(r.target.tab, 7);
  // With another app in front, "this page" is not taken to be Chrome's.
  const other = routeCommand('summarize this page', { tabs, frontApp: 'Preview' });
  assert.notEqual(other.target?.tab, 7);
});

test('the Mac, the web, code, mail and questions each go to their agent; ties keep the v18.0 order', () => {
  assert.equal(routeCommand('open Xcode and build the project').route, 'desktop');
  assert.equal(routeCommand('go to https://example.org/form and fill it in').route, 'browser');
  assert.equal(routeCommand('fix the failing test suite in my repo').route, 'development');
  assert.equal(routeCommand('send an email to mira about Friday').route, 'communication');
  assert.equal(routeCommand('research the best laptops under $1000').route, 'research');
  assert.equal(routeCommand('what is on my calendar tomorrow?').route, 'ask');
  // Equal evidence: the agent that can read mail, as in v18.0.
  const mail = routeCommand('summarize my unread email');
  assert.equal(mail.route, 'communication');
  assert.equal(mail.confidence, 'low');
  assert.deepEqual(mail.alternatives, ['research']);
  // Nothing points anywhere: the general agent, with low confidence and choices to teach it.
  const vague = routeCommand('sort it out');
  assert.equal(vague.route, 'api');
  assert.equal(vague.confidence, 'low');
  assert.ok(vague.alternatives.length > 0);
  assert.equal(routeCommand('   ').route, null);
});

test('a game with no browser game named or open goes to the Mac when another app is in front', () => {
  assert.equal(routeCommand('play a game', { frontApp: 'Chess' }).route, 'desktop');
  // A browser game named wins over the app in front.
  assert.equal(routeCommand('play krillion', { frontApp: 'Finder' }).route, 'browser');
});

test('the owner teaches the router: a route chosen for a wording is used for similar wordings', () => {
  const before = routeCommand('tidy the weekly standup notes');
  let learned = learn([], 'tidy the weekly standup notes', 'development');
  learned = learn(learned, 'tidy the weekly standup notes', 'development');
  assert.equal(learned.length, 1);
  assert.equal(learned[0].n, 2);
  const after = routeCommand('tidy weekly standup notes', { learned });
  assert.equal(after.route, 'development');
  assert.notEqual(before.route, 'development');
  assert.ok(after.signals.some((s) => /similar command/.test(s.why)));
  // A different route for the same wording replaces the old one; a bad route is ignored.
  learned = learn(learned, 'tidy the weekly standup notes', 'research');
  assert.equal(learned[0].route, 'research');
  assert.equal(learned[0].n, 1);
  assert.equal(learn(learned, 'anything', 'nowhere').length, learned.length);
  assert.equal(learn(Array.from({ length: 5 }, (_, i) => ({ tokens: [`w${i}`], route: 'ask' })), 'one more thing here', 'ask', { max: 3 }).length, 3);
  assert.ok(tokens('Play the Krillion game!').every((w) => w === w.toLowerCase()));
  assert.equal(siteFor('play krillion').host, 'krillion.io');
  assert.deepEqual(ROUTE_IDS.slice().sort(), ['api', 'ask', 'browser', 'communication', 'desktop', 'development', 'research']);
});

test('consequences: one set of rules for the app and the extension', () => {
  assert.equal(viaChromeAgent, inferConsequence, 'the app\'s Chrome agent uses the shared rules');
  assert.equal(inferConsequence('click', { tag: 'button', text: 'Send' }), 'send');
  assert.equal(inferConsequence('click', { tag: 'button', text: 'Place order' }), 'purchase');
  assert.equal(inferConsequence('click', { tag: 'button', text: 'Delete account' }), 'delete');
  assert.equal(inferConsequence('click', { tag: 'a', text: 'Next page' }), 'none');
  assert.equal(inferConsequence('type', { tag: 'input', label: 'Message' }, { pressEnter: true }), 'send');
  assert.equal(inferConsequence('scroll', {}), 'none');
  // An answer typed into a game's answer box sends nothing to anyone; a Submit button still counts.
  assert.equal(inferConsequence('type', { tag: 'input', label: 'Your answer' }, { pressEnter: true, game: true }), 'none');
  assert.equal(inferConsequence('type', { tag: 'input', label: 'Your answer' }, { pressEnter: true }), 'send');
  assert.equal(inferConsequence('click', { tag: 'button', text: 'Submit' }, { game: true }), 'send');
  assert.equal(stricter('send', 'purchase'), 'purchase');
  assert.equal(stricter('delete', 'none'), 'delete');
});

test('task status never hides a retry or a wait behind "In progress"', () => {
  const now = Date.UTC(2026, 11, 18, 12, 0, 0);
  const time = (ms) => new Date(ms).toISOString().slice(11, 19);
  // The core put the task back after an overload: Retrying, and when.
  const requeued = taskStatus({ status: 'queued', error: 'Gemini 3.8 Flash is overloaded (503)', not_before: now + 30000 }, { now, time });
  assert.equal(requeued.label, 'Retrying');
  assert.equal(requeued.retryAt, now + 30000);
  assert.match(requeued.detail, /Next try at 12:00:30.*overloaded/);
  // The engine is waiting out an overload in place.
  const inPlace = taskStatus({ status: 'running', progress: { engine: 'chrome', phase: 'retrying', step: 4, retry: { kind: 'overloaded', provider: 'gemini', model: 'gemini-3.8-flash', attempt: 2, of: 6, next_at: now + 5000 }, tab: { id: 12, title: 'Krillion', host: 'krillion.io' } } }, { now, time });
  assert.equal(inPlace.label, 'Retrying');
  assert.match(inPlace.detail, /gemini gemini-3.8-flash is overloaded\. Trying again at 12:00:05 \(2 of 6\)/);
  assert.deepEqual(inPlace.tab, { id: 12, title: 'Krillion', host: 'krillion.io', allowed: true });
  assert.equal(inPlace.step, 4);
  // Once the countdown has passed, it is working again, with the step and the tab.
  const working = taskStatus({ status: 'running', progress: { phase: 'acting', detail: 'Clicking Play', step: 5, tab: { id: 12, title: 'Krillion', host: 'krillion.io' } } }, { now, time });
  assert.equal(working.label, 'Working');
  assert.equal(working.detail, 'Step 5: Clicking Play');
  assert.equal(working.tab.id, 12);
  // Waiting for the owner, and for which site.
  const site = taskStatus({ status: 'waiting', waiting_reason: 'Allow krillion.io for Operator so the task can continue.', progress: { site: 'https://krillion.io' } }, { now, time });
  assert.equal(site.label, 'Needs a site');
  assert.equal(site.site, 'https://krillion.io');
  assert.equal(taskStatus({ status: 'waiting', waiting_reason: 'Approve the purchase' }, { now, time }).label, 'Needs you');
  assert.equal(taskStatus({ status: 'running', progress: { phase: 'waiting_chrome' } }, { now, time }).label, 'Waiting');
  assert.equal(taskStatus({ status: 'queued', not_before: now + 60000 }, { now, time }).label, 'Scheduled');
  assert.equal(taskStatus({ status: 'queued' }, { now, time }).label, 'Queued');
  assert.equal(taskStatus({ status: 'leased' }, { now, time }).label, 'Starting');
  assert.equal(taskStatus({ status: 'completed', verified: true, result: { summary: 'New high score: 4120' } }, { now, time }).label, 'Verified');
  assert.equal(taskStatus({ status: 'completed', verified: false }, { now, time }).label, 'Unverified');
  const failed = taskStatus({ status: 'failed', error: 'Gemini 3.8 Flash is overloaded after 7 tries' }, { now, time });
  assert.equal(failed.label, 'Failed');
  assert.match(failed.detail, /overloaded/);
  assert.equal(taskStatus({ status: 'cancelled' }, { now, time }).label, 'Cancelled');
});

test('the models endpoint serves only the Chrome bridge, and answers failures with their kind and advice', async () => {
  const calls = [];
  const router = {
    providers: { gemini: {}, anthropic: {} }, mode: 'balanced', revision: 4,
    async chat(req) {
      calls.push(req);
      if (req.system === 'overload') {
        throw Object.assign(new Error('All models failed: gemini overloaded (503)'), { kind: 'overloaded', attempts: [{ provider: 'gemini', model: 'gemini-3.8-flash', ok: false, kind: 'overloaded', retryAfterMs: 8000 }] });
      }
      return { text: '{"action":{"type":"scroll"}}', provider: 'anthropic', model: 'a-model', latencyMs: 12, attempts: [{ provider: 'gemini', model: 'gemini-3.8-flash', ok: false, kind: 'overloaded' }, { provider: 'anthropic', model: 'a-model', ok: true }], replacedFrom: 'gemini-3.8-flash' };
    },
  };
  const h = modelHandler(router);
  await assert.rejects(h('status', {}, { source: 'agent-host' }), (e) => e.code === 'forbidden');
  await assert.rejects(h('complete', { user: 'hi' }, {}), (e) => e.code === 'forbidden');
  assert.deepEqual(await h('status', {}, { source: 'chrome-bridge' }), { available: true, providers: ['gemini', 'anthropic'], mode: 'balanced', revision: 4 });
  await assert.rejects(h('delete', {}, { source: 'chrome-bridge' }), (e) => e.code === 'bad_request');

  const png = `data:image/png;base64,${Buffer.from('fake image bytes').toString('base64')}`;
  const ok = await h('complete', { system: 'plan', user: 'next step', image: png, route: 'vision', task_id: 'task-1', purpose: 'plan' }, { source: 'chrome-bridge' });
  assert.equal(ok.ok, true);
  assert.equal(ok.provider, 'anthropic');
  assert.equal(ok.replaced_from, 'gemini-3.8-flash');
  assert.equal(ok.attempts.length, 2);
  assert.equal(calls[0].route, 'vision');
  assert.equal(calls[0].taskId, 'task-1');
  assert.equal(calls[0].messages[0].content[1].type, 'image');
  assert.equal(calls[0].sensitivity, 'personal');

  // An image that is not one, a route that does not exist and a task id with odd characters are dropped.
  await h('complete', { system: 'plan', user: 'x', image: 'data:text/html;base64,AAAA', route: 'premium', task_id: '../etc' }, { source: 'chrome-bridge' });
  assert.equal(calls[1].messages[0].content.length, 1);
  assert.equal(calls[1].route, 'reasoning');
  assert.equal(calls[1].taskId, undefined);

  const bad = await h('complete', { system: 'overload', user: 'x' }, { source: 'chrome-bridge' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.kind, 'overloaded');
  assert.equal(bad.error.retry_in_ms, 8000);
  assert.equal(bad.error.attempts[0].kind, 'overloaded');
  assert.ok(bad.error.advice.what);
});

test('the extension runs the same routing, consequence and provider-error rules as the app (its copies are current)', async () => {
  const { readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const at = (p) => readFileSync(fileURLToPath(new URL(`../../${p}`, import.meta.url)), 'utf8');
  for (const [source, copy] of [['packages/routing/intent.js', 'intent.js'], ['packages/routing/consequence.js', 'consequence.js'], ['packages/routing/target.js', 'target.js'], ['packages/providers/errors.js', 'providerErrors.js']]) {
    const vendored = at(`apps/extension/shared/vendor/${copy}`).replace(/^\/\/ GENERATED by scripts\/sync-packages\.js[^\n]*\n/, '');
    assert.equal(vendored, at(source), `apps/extension/shared/vendor/${copy} is out of date: run npm run sync-packages`);
  }
});
