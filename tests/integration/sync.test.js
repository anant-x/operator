import test from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../../services/api/server.js';
import { SyncManager } from '../../apps/extension/background/sync/syncManager.js';

const memStorage = () => { const d = {}; return { get: async (k) => ({ [k]: d[k] }), set: async (o) => Object.assign(d, o), remove: async (k) => { delete d[k]; }, d }; };

async function env() {
  const api = createApi({ adminKey: 'adm' });
  const port = await api.listen(0);
  const url = `http://127.0.0.1:${port}`;
  const dev = await (await fetch(url + '/admin/devices', { method: 'POST', headers: { 'x-admin-key': 'adm', 'content-type': 'application/json' }, body: JSON.stringify({ name: 'ext' }) })).json();
  const st = memStorage();
  return { api, url, dev, st };
}
const list = async (url, token) => (await (await fetch(url + '/agents', { headers: { authorization: 'Bearer ' + token } })).json()).tasks;

test('disabled by default: nothing queued, nothing sent', async () => {
  const { api, st } = await env();
  const s = new SyncManager({ storage: st });
  assert.equal(await s.enqueueTask({ id: 't1', goal: 'g', status: 'running' }), false);
  assert.equal((await s.flush()).disabled, true);
  await api.close();
});

test('task lifecycle syncs: create, then update to completed (no duplicate rows)', async () => {
  const { api, url, dev, st } = await env();
  const s = new SyncManager({ storage: st });
  await s.configure({ url, token: dev.token });
  await s.enqueueTask({ id: 't1', goal: 'research x', status: 'running' });
  assert.deepEqual(await s.flush(), { sent: 1, remaining: 0 });
  await s.enqueueTask({ id: 't1', goal: 'research x', status: 'completed', finalAnswer: 'the answer' });
  assert.deepEqual(await s.flush(), { sent: 1, remaining: 0 });
  const tasks = await list(url, dev.token);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].status, 'completed');
  assert.equal(tasks[0].result, 'the answer');
  await api.close();
});

test('offline: items stay queued and are delivered after reconnect; coalesced per task', async () => {
  const { api, url, dev, st } = await env();
  let online = false;
  const s = new SyncManager({ storage: st, fetchImpl: (...a) => (online ? fetch(...a) : Promise.reject(new Error('offline'))) });
  await s.configure({ url, token: dev.token });
  await s.enqueueTask({ id: 'a', goal: 'g', status: 'running' });
  await s.enqueueTask({ id: 'a', goal: 'g', status: 'failed', error: 'boom' });   // coalesces with the above
  await s.enqueueTask({ id: 'b', goal: 'g2', status: 'running' });
  assert.deepEqual(await s.flush(), { sent: 0, remaining: 2 });
  online = true;
  assert.deepEqual(await s.flush(), { sent: 2, remaining: 0 });
  const tasks = await list(url, dev.token);
  assert.equal(tasks.find((t) => t.id === 'a').status, 'failed');
  assert.equal(tasks.length, 2);
  await api.close();
});

test('bad token keeps the queue (so fixing the token loses nothing)', async () => {
  const { api, url, dev, st } = await env();
  const s = new SyncManager({ storage: st });
  await s.configure({ url, token: 'wrong' });
  await s.enqueueTask({ id: 'a', goal: 'g', status: 'running' });
  assert.deepEqual(await s.flush(), { sent: 0, remaining: 1 });
  await s.configure({ url, token: dev.token });
  assert.deepEqual(await s.flush(), { sent: 1, remaining: 0 });
  await api.close();
});

test('only task metadata leaves the device (no api keys / extra fields)', async () => {
  const { api, url, dev, st } = await env();
  const seen = [];
  const s = new SyncManager({ storage: st, fetchImpl: (u, o) => { seen.push(o.body || ''); return fetch(u, o); } });
  await s.configure({ url, token: dev.token });
  await s.enqueueTask({ id: 't', goal: 'g', status: 'running', apiKey: 'sk-SECRET', cookies: 'c=1', pageText: 'private' });
  await s.flush();
  assert.ok(seen.length && seen.every((b) => !/SECRET|cookies|private/.test(b)));
  await api.close();
});
