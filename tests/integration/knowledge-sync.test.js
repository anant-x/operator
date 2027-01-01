// Cross-device knowledge: two daemons (two devices of one person) share memory through the sync
// API — new facts, owner corrections and deletions propagate, the newest edit wins, rounds that
// change nothing write nothing, secrets never travel, and synced facts are searchable.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../../services/api/server.js';
import { KnowledgeSync } from '../../apps/core/sync.js';
import { DaemonMemory } from '../../apps/core/knowledge.js';
import { ProactiveEngine } from '../../apps/core/proactive.js';
import { startDaemon, skipWithoutDaemon } from '../helpers/daemon.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('two devices keep one knowledge base through the sync API', { timeout: 60000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const api = createApi({ adminKey: 'adm' });
  const port = await api.listen(0);
  const url = `http://127.0.0.1:${port}`;
  const device = async (name, userId) => (await (await fetch(url + '/admin/devices', { method: 'POST', headers: { 'x-admin-key': 'adm', 'content-type': 'application/json' },
    body: JSON.stringify({ name, userId }) })).json());
  const laptop = await device('laptop');
  const desktop = await device('desktop', laptop.userId);
  const [a, b] = await Promise.all([startDaemon(), startDaemon()]);
  t.after(async () => { await a.stop(); await b.stop(); await api.close(); });
  const ownerA = await a.client('owner', 'owner'), ownerB = await b.client('owner', 'owner');
  const agentA = await a.client('agent', 'agent'), agentB = await b.client('agent', 'agent');
  const syncA = new KnowledgeSync({ owner: ownerA, url, token: laptop.token });
  const syncB = new KnowledgeSync({ owner: ownerB, url, token: desktop.token });
  const memA = new DaemonMemory(agentA, { deviceId: 'laptop' }), memB = new DaemonMemory(agentB, { deviceId: 'desktop' });
  const recall = async (mem, q) => (await mem.search(q)).map((m) => m.text);
  const serverChanges = () => api.db.prepare('SELECT COUNT(*) AS n FROM sync_changes').get().n;

  // A fact learned on the laptop reaches the desktop.
  const fact = await memA.remember('The owner prefers aisle seats on flights', { type: 'preference' });
  assert.deepEqual((await syncA.run()).pushed, 1);
  const pulled = await syncB.run();
  assert.equal(pulled.pulled.inserted, 1);
  assert.ok((await recall(memB, 'aisle seat preference')).some((x) => /aisle seats/.test(x)), 'searchable on the other device');
  const onB = await ownerB.call('memory.get', { id: fact.id });
  assert.equal(onB.device_id, 'laptop');
  assert.equal(onB.type, 'preference');

  // Rounds with nothing new write nothing on the server (no ping-pong between devices).
  await syncA.run(); await syncB.run();
  const quiet = serverChanges();
  for (let i = 0; i < 3; i++) { await syncA.run(); await syncB.run(); }
  assert.equal(serverChanges(), quiet);

  // The owner corrects it on the desktop: the laptop gets the correction and retires the old fact.
  await sleep(5);
  const fixed = await ownerB.call('memory.correct', { id: fact.id, content: 'The owner prefers window seats on long flights', device_id: 'desktop' });
  await syncB.run(); await syncA.run();
  assert.equal((await ownerA.call('memory.get', { id: fact.id })).status, 'superseded');
  assert.equal((await ownerA.call('memory.get', { id: fact.id })).superseded_by, fixed.memory.id);
  assert.equal((await ownerA.call('memory.get', { id: fixed.memory.id })).content, 'The owner prefers window seats on long flights');
  const laptopRecall = await recall(memA, 'seats on flights');
  assert.ok(laptopRecall.some((x) => /window seats/.test(x)) && !laptopRecall.some((x) => /aisle/.test(x)));

  // Concurrent edits of one record: the newer edit wins on both devices, whichever syncs first.
  const shared = await memA.remember('The owner’s gym is on 5th Street', { type: 'semantic' });
  await syncA.run(); await syncB.run();
  const older = await ownerA.call('memory.get', { id: shared.id });
  await ownerA.call('memory.merge', { records: [{ ...older, content: 'The owner’s gym is on 6th Street', updated_at: older.updated_at + 10, device_id: 'laptop' }] });
  await ownerB.call('memory.merge', { records: [{ ...older, content: 'The owner’s gym is on 7th Street', updated_at: older.updated_at + 20, device_id: 'desktop' }] });
  await syncA.run(); await syncB.run(); await syncA.run();
  assert.equal((await ownerA.call('memory.get', { id: shared.id })).content, 'The owner’s gym is on 7th Street');
  assert.equal((await ownerB.call('memory.get', { id: shared.id })).content, 'The owner’s gym is on 7th Street');

  // Forgetting on one device forgets everywhere (after the edits above, which are dated up to 20 ms ahead).
  await sleep(30);
  await ownerA.call('memory.forget', { id: shared.id });
  await syncA.run(); await syncB.run();
  assert.equal((await ownerB.call('memory.get', { id: shared.id })).status, 'deleted');

  // A secret written straight to the server by another client never enters the daemon.
  await fetch(`${url}/memory/mem_leak`, { method: 'PUT', headers: { authorization: `Bearer ${laptop.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'semantic', content: `api key sk-ant-api03-${'q'.repeat(40)}`, updatedAt: Date.now() }) });
  await syncB.run();
  await assert.rejects(ownerB.call('memory.get', { id: 'mem_leak' }));

  // Another account's device sees none of it.
  const stranger = await device('stranger');
  const { memories } = await (await fetch(`${url}/sync?since=0`, { headers: { authorization: `Bearer ${stranger.token}` } })).json();
  assert.equal(memories.length, 0);
});

test('sync runs as an engine job with status and backoff, and refuses plain http to remote hosts', { timeout: 30000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  assert.throws(() => new KnowledgeSync({ owner: {}, url: 'http://sync.example.com', token: 'x' }), /https/);
  assert.throws(() => new KnowledgeSync({ owner: {}, url: 'https://sync.example.com', token: null }), /token/);
  const api = createApi({ adminKey: 'adm' });
  const port = await api.listen(0);
  const d = await startDaemon();
  t.after(async () => { await d.stop(); await api.close(); });
  const owner = await d.client('owner', 'owner'), agent = await d.client('agent', 'agent');
  let clock = Date.now();
  const job = new KnowledgeSync({ owner, url: `http://127.0.0.1:${port}`, token: 'opd_wrong' });
  const engine = new ProactiveEngine({ client: agent, jobs: [job], notify: null, now: () => clock, tickMs: 3600000 });
  await engine.start();
  await engine.running;
  let status = (await owner.call('kv.get', { key: 'proactive:status' })).value.connectors.sync;
  assert.equal(status.state, 'auth', JSON.stringify(status));
  const dev = await (await fetch(`http://127.0.0.1:${port}/admin/devices`, { method: 'POST', headers: { 'x-admin-key': 'adm', 'content-type': 'application/json' }, body: '{"name":"d"}' })).json();
  job.token = dev.token;
  await new DaemonMemory(agent).remember('Operator syncs through the engine');
  clock += 7 * 3600000;
  await engine.tick();
  status = (await owner.call('kv.get', { key: 'proactive:status' })).value.connectors.sync;
  assert.equal(status.state, 'ok');
  assert.equal(status.result.pushed, 1);
  await engine.stop();
});
