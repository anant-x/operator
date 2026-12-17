// operatord's endpoint relay with a real daemon: a client (the Chrome bridge) serves calls that the
// owner's app and the agents make through the daemon. Covers answers and errors, the owner's stop
// (calls that act are refused, reads still pass), a newer registration replacing an older one,
// an endpoint going away mid-call, re-registration after the daemon restarts, and forged events.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startDaemon, skipWithoutDaemon, until } from '../helpers/daemon.js';

test('the daemon relays calls to a connected endpoint and applies the owner\'s stop', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(() => d.stop());
  const owner = await d.client('owner', 'app');
  const agent = await d.client('agent', 'agent-host');
  const bridge = await d.client('agent', 'chrome-bridge');

  await assert.rejects(agent.callEndpoint('chrome', 'tabs.list', {}, { effect: 'read' }), (e) => e.code === 'unavailable' && /Google Chrome is not connected/.test(e.message));

  const seen = [];
  const events = [];
  await owner.subscribe({ types: ['endpoint.'] }, (e) => events.push(e));
  await bridge.serveEndpoint('chrome', { browser: 'Chromium', version: '17.1.0' }, async (method, params, meta) => {
    seen.push({ method, params, meta });
    if (method === 'tabs.list') return { tabs: [{ id: 1, url: 'https://example.test/' }] };
    if (method === 'page.act') { const e = Error('Operator is not allowed on this site.'); e.code = 'not_authorized'; throw e; }
    if (method === 'slow') await new Promise((r) => setTimeout(r, 2000));
    return { ok: true };
  });
  await until(() => events.some((e) => e.type === 'endpoint.connected'), { message: 'endpoint.connected' });

  const list = await owner.call('endpoint.list');
  assert.equal(list.length, 1);
  assert.deepEqual([list[0].name, list[0].info.browser], ['chrome', 'Chromium']);
  assert.deepEqual((await owner.call('health')).endpoints.map((e) => e.name), ['chrome']);

  assert.deepEqual(await agent.callEndpoint('chrome', 'tabs.list', {}, { effect: 'read' }), { tabs: [{ id: 1, url: 'https://example.test/' }] });
  assert.deepEqual(seen[0].meta.role, 'agent');
  assert.equal(seen[0].meta.source, 'agent-host');
  assert.equal(seen[0].meta.effect, 'read');
  await owner.callEndpoint('chrome', 'sites.grant', { origin: 'https://example.test' });
  assert.equal(seen.at(-1).meta.role, 'owner', 'the endpoint learns the caller is the owner');
  await assert.rejects(agent.callEndpoint('chrome', 'page.act', {}), (e) => e.code === 'not_authorized' && /not allowed/.test(e.message));
  await assert.rejects(agent.call('endpoint.call', { name: 'chrome', method: 'bad method' }), (e) => e.code === 'bad_request');

  // The owner's stop: anything that may act is refused before it reaches the browser.
  const before = seen.length;
  await owner.call('control.halt', { reason: 'test' });
  await assert.rejects(agent.callEndpoint('chrome', 'page.act', { tab_id: 1 }), (e) => e.code === 'halted');
  await assert.rejects(agent.callEndpoint('chrome', 'tabs.open', { url: 'https://example.test/' }), (e) => e.code === 'halted', 'act is the default effect');
  assert.equal(seen.length, before, 'the browser never saw the refused calls');
  assert.deepEqual(await agent.callEndpoint('chrome', 'tabs.list', {}, { effect: 'read' }), { tabs: [{ id: 1, url: 'https://example.test/' }] });
  await owner.call('control.resume');
  assert.deepEqual(await agent.callEndpoint('chrome', 'noop'), { ok: true });

  // Agents cannot forge the daemon's endpoint or control events.
  await assert.rejects(agent.call('event.publish', { type: 'endpoint.connected', data: {} }), (e) => e.code === 'forbidden');
  await assert.rejects(agent.call('event.publish', { type: 'control.resumed', data: {} }), (e) => e.code === 'forbidden');

  // A call in flight fails at once when the endpoint's connection drops; the caller is told that
  // it reached the browser (interrupted: its outcome is unknown), not that it never got there.
  const pending = agent.callEndpoint('chrome', 'slow', {}, { timeoutMs: 10000 });
  await until(() => seen.some((s) => s.method === 'slow'), { message: 'slow call delivered' });
  bridge.close();
  await assert.rejects(pending, (e) => e.code === 'interrupted');
  await until(() => events.some((e) => e.type === 'endpoint.disconnected'), { message: 'endpoint.disconnected' });
  assert.deepEqual(await owner.call('endpoint.list'), []);
});

test('a newer registration replaces an older one, and an endpoint re-registers after the daemon restarts', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(() => d.stop());
  const first = await d.client('agent', 'chrome-bridge-a');
  const second = await d.client('agent', 'chrome-bridge-b');
  const notices = [];
  first.on('endpoint-notice', (n) => notices.push(n));
  await first.serveEndpoint('chrome', { profile: 'a' }, async () => 'a');
  await second.serveEndpoint('chrome', { profile: 'b' }, async () => 'b');
  await until(() => notices.length === 1, { message: 'the older connection told it was replaced' });
  assert.deepEqual(notices[0], { name: 'chrome', state: 'replaced' });
  const agent = await d.client('agent', 'agent-host');
  assert.equal(await agent.callEndpoint('chrome', 'who'), 'b');
  first.close();
  assert.equal(await agent.callEndpoint('chrome', 'who'), 'b', 'the older connection closing does not remove the newer one');

  // The daemon restarts: the endpoint's client reconnects and registers again by itself.
  await d.kill();
  await d.restart();
  await until(async () => (await agent.call('endpoint.list', {}, { retry: true }).catch(() => [])).length === 1, { timeoutMs: 15000, everyMs: 200, message: 'the endpoint back after the restart' });
  assert.equal(await agent.callEndpoint('chrome', 'who'), 'b');
});
