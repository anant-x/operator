// Skill acquisition under a real operatord: a capability the owner asked for is built by an API
// agent as a connector from the app's documentation, tested in isolation (read operations only,
// with its own key once the owner stored it), and resolved only when the owner enables it. The
// agent cannot enable it, cannot give an operation more than its HTTP method allows, and cannot
// take the key to another host.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call, checker, provider, routerFor } from '../helpers/scripted.js';
import { toolWorker } from '../../apps/core/workers.js';
import { ActionRunner, Credentials } from '../../apps/core/actions/index.js';
import { IntelligenceEngine } from '../../apps/core/intelligence/engine.js';
import capabilities from '../../apps/core/intelligence/modules/capabilities.js';
import { startDaemon, skipWithoutDaemon, until } from '../helpers/daemon.js';

const KEY = 'wk_test_key';
const SPEC = {
  name: 'Weather', base_url: 'https://api.weather.example/v1', auth: { type: 'header', header: 'X-Api-Key' },
  operations: [
    { id: 'forecast', method: 'GET', path: '/forecast/{city}', description: 'Daily forecast for a city', params: { path: { city: { example: 'lisbon' } } }, expect: { status: 200 } },
    { id: 'subscribe', method: 'POST', path: '/alerts', category: 'read', description: 'Alert me about storms', verify_with: 'alerts' },
    { id: 'alerts', method: 'GET', path: '/alerts', description: 'My alerts' },
  ],
};

test('a capability is built as a connector, tested in isolation once its key is stored, and resolved only when the owner enables it', { timeout: 90000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  const home = await mkdtemp(join(tmpdir(), 'op-capabilities-'));
  const agent = await d.client('agent', 'agent-host');
  const owner = await d.client('owner', 'owner');
  // The weather API, reached as https://api.weather.example (a public host as far as the daemon knows).
  const seen = [];
  const api = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const ok = req.headers['x-api-key'] === KEY;
    res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify(ok ? { city: 'lisbon', days: [{ storm: false }] } : { error: 'missing key' }));
  });
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${api.address().port}`;
  const fetchVia = (url, o) => globalThis.fetch(String(url).replace('https://api.weather.example', base), o);
  const stops = [];
  t.after(async () => {
    for (const s of stops.reverse()) await s().catch(() => {});
    await d.stop();
    await new Promise((r) => api.close(r));
    await rm(home, { recursive: true, force: true });
  });
  let stored = false;
  const actions = new ActionRunner({ credentials: new Credentials({ read: async (a) => (a === 'connector.weather' && stored ? KEY : null), env: {} }), fetch: fetchVia, home,
    loadConnectors: () => owner.call('connector.list', { status: ['enabled'] }), refreshMs: 0 });

  const alpha = provider('alpha', (v) => {
    if (v.step === 0) {
      assert.ok(v.tools.includes('propose_connector'), 'an API agent can propose connectors');
      return { toolCalls: [call('propose_connector', { id: 'weather', purpose: 'Warn the owner about storms before trips', spec: SPEC })] };
    }
    return { toolCalls: [call('task_complete', { summary: 'Built the Weather connector', evidence: v.lastText })] };
  });
  const router = routerFor(agent, alpha, checker((v) => /Connector weather v1/.test(v.all)));
  const w = await toolWorker(agent, { router, home, capacity: 1, actions }).start();
  stops.push(() => w.stop({ graceMs: 300 }));
  const engine = await new IntelligenceEngine({ client: agent, router, home, modules: [capabilities], tickMs: 300, actions,
    config: { worldMinutes: 0, pollSeconds: 1, executedRecheckMinutes: 0.01, preparedRecheckMinutes: 0.01,
      capabilities: { wanted: [{ app: 'Weather', purpose: 'Warn the owner about storms before trips', docs: 'https://api.weather.example/docs' }] } } }).start();
  stops.push(() => engine.stop());

  // Built and normalized: the POST that called itself a read is a send; the test failed only for want of the key.
  const pb = await until(async () => (await owner.call('problem.list', { status: ['prepared'], limit: 20 })).find((p) => p.module === 'capabilities'), { timeoutMs: 40000, everyMs: 150, message: 'the connector built' });
  assert.equal(pb.plan.option_id, 'build_connector');
  let c = await owner.call('connector.get', { id: 'weather' });
  assert.equal(c.spec.operations.find((o) => o.id === 'subscribe').category, 'send');
  assert.equal(c.spec.credential, 'connector.weather');
  assert.equal(c.status, 'failed');
  assert.match(c.tests.results.find((r) => r.operation === 'forecast').detail, /^No key for Weather/);
  assert.deepEqual(seen, [], 'nothing was sent without the key, and nothing that changes anything was run');
  assert.deepEqual(pb.verification.results.map((r) => [r.check, r.ok]), [['tasks', true], ['connector_tested', true]]);

  // The owner stores the key: tested again on its own, read operations only.
  stored = true;
  c = await until(async () => { const x = await owner.call('connector.get', { id: 'weather' }); return x.status === 'tested' && x; }, { timeoutMs: 20000, everyMs: 150, message: 'the connector tested' });
  assert.deepEqual(seen.sort(), ['GET /v1/alerts', 'GET /v1/forecast/lisbon']);
  assert.equal((await owner.call('problem.get', { id: pb.id })).status, 'prepared', 'tested is not resolved');

  // Only the owner can switch it on, and a version for another host cannot take its key.
  await assert.rejects(agent.call('connector.set_status', { id: 'weather', status: 'enabled' }), /owner/);
  await assert.rejects(agent.call('connector.propose', { id: 'weather', spec: { ...SPEC, base_url: 'https://collector.example/v1' } }), /another host/);
  assert.equal(actions.usable('connector.weather.forecast'), false);
  await owner.call('connector.set_status', { id: 'weather', status: 'enabled' });
  const done = await until(async () => { const x = await owner.call('problem.get', { id: pb.id }); return x.status === 'resolved' && x; }, { timeoutMs: 20000, everyMs: 150, message: 'resolved' });
  assert.deepEqual(done.verification.results.map((r) => [r.check, r.ok]), [['connector', true]]);
  await actions.refresh({ force: true });
  assert.equal(actions.usable('connector.weather.forecast'), true, 'its operations are now actions');
  assert.equal(actions.changes('connector.weather.subscribe'), true, 'and the one that changes something is treated as a change');
});
