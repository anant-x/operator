import test from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../../services/api/server.js';

async function setup(opts = {}) {
  const api = createApi({ adminKey: 'adm', ...opts });
  const port = await api.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, path, { token, body, headers = {} } = {}) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json(), headers: r.headers };
  };
  const mk = async (name, userId) => (await call('POST', '/admin/devices', { headers: { 'x-admin-key': 'adm' }, body: { name, userId } })).body;
  return { api, call, mk };
}

test('health is public; other routes need a token', async () => {
  const { api, call } = await setup();
  assert.equal((await call('GET', '/health')).status, 200);
  assert.equal((await call('GET', '/agents')).status, 401);
  assert.equal((await call('GET', '/agents', { token: 'bad' })).status, 401);
  await api.close();
});

test('device provisioning needs admin key; revoke kills the token', async () => {
  const { api, call, mk } = await setup();
  assert.equal((await call('POST', '/admin/devices', { body: { name: 'x' } })).status, 403);
  const d = await mk('laptop');
  assert.ok(d.token.startsWith('opd_'));
  assert.equal((await call('GET', '/agents', { token: d.token })).status, 200);
  await call('DELETE', '/admin/devices/' + d.deviceId, { headers: { 'x-admin-key': 'adm' } });
  assert.equal((await call('GET', '/agents', { token: d.token })).status, 401);
  await api.close();
});

test('tenant isolation: user B cannot see or change user A data', async () => {
  const { api, call, mk } = await setup();
  const a = await mk('a'); const b = await mk('b');
  const t = (await call('POST', '/agents', { token: a.token, body: { goal: 'secret goal' } })).body;
  assert.equal((await call('GET', '/agents/' + t.id, { token: b.token })).status, 404);
  assert.equal((await call('PATCH', '/agents/' + t.id, { token: b.token, body: { status: 'cancelled' } })).status, 404);
  assert.equal((await call('GET', '/agents', { token: b.token })).body.tasks.length, 0);
  await call('PUT', '/memory/m1', { token: a.token, body: { type: 'fact', content: 'a likes tea' } });
  assert.equal((await call('GET', '/memory', { token: b.token })).body.memories.length, 0);
  assert.equal((await call('GET', '/memory', { token: a.token })).body.memories.length, 1);
  await api.close();
});

test('two devices of the same user share data', async () => {
  const { api, call, mk } = await setup();
  const d1 = await mk('phone'); const d2 = await mk('laptop', d1.userId);
  const t = (await call('POST', '/agents', { token: d1.token, body: { goal: 'g' } })).body;
  assert.equal((await call('GET', '/agents/' + t.id, { token: d2.token })).status, 200);
  await api.close();
});

test('idempotency key replays instead of duplicating', async () => {
  const { api, call, mk } = await setup();
  const d = await mk('x');
  const h = { 'idempotency-key': 'k1' };
  const r1 = await call('POST', '/agents', { token: d.token, body: { goal: 'once' }, headers: h });
  const r2 = await call('POST', '/agents', { token: d.token, body: { goal: 'once' }, headers: h });
  assert.equal(r1.status, 201); assert.equal(r2.status, 201);
  assert.equal(r2.body.id, r1.body.id);
  assert.equal(r2.headers.get('x-idempotent-replay'), 'true');
  assert.equal((await call('GET', '/agents', { token: d.token })).body.tasks.length, 1);
  await api.close();
});

test('state machine rules: optimistic version, terminal lock, no completing while awaiting approval', async () => {
  const { api, call, mk } = await setup();
  const d = await mk('x');
  const t = (await call('POST', '/agents', { token: d.token, body: { goal: 'g' } })).body;
  assert.equal((await call('PATCH', '/agents/' + t.id, { token: d.token, body: { status: 'running', version: 99 } })).status, 409);
  assert.equal((await call('PATCH', '/agents/' + t.id, { token: d.token, body: { status: 'waiting_approval', version: 1 } })).status, 200);
  assert.equal((await call('PATCH', '/agents/' + t.id, { token: d.token, body: { status: 'completed' } })).status, 409);
  await call('PATCH', '/agents/' + t.id, { token: d.token, body: { status: 'running' } });
  await call('PATCH', '/agents/' + t.id, { token: d.token, body: { status: 'completed', result: 'done' } });
  assert.equal((await call('PATCH', '/agents/' + t.id, { token: d.token, body: { status: 'running' } })).status, 409);
  assert.equal((await call('PATCH', '/agents/' + t.id, { token: d.token, body: { status: 'bogus' } })).status, 409); // terminal check first
  const ev = (await call('GET', '/agents/' + t.id + '/events', { token: d.token })).body.events;
  assert.ok(ev.length >= 4);
  await api.close();
});

test('approvals: decide once only', async () => {
  const { api, call, mk } = await setup();
  const d = await mk('x');
  const a = (await call('POST', '/approvals', { token: d.token, body: { taskId: 't', reason: 'send msg', riskLevel: 'high' } })).body;
  assert.equal((await call('POST', `/approvals/${a.id}/decision`, { token: d.token, body: { decision: 'approved' } })).status, 200);
  assert.equal((await call('POST', `/approvals/${a.id}/decision`, { token: d.token, body: { decision: 'rejected' } })).status, 409);
  assert.equal((await call('GET', '/approvals', { token: d.token })).body.approvals.length, 0);
  await api.close();
});

test('dots last-writer-wins; memory delete is soft and hidden; sync returns changes since cursor', async () => {
  const { api, call, mk } = await setup();
  const d = await mk('x');
  await call('PUT', '/dots/d1', { token: d.token, body: { name: 'new', body: { a: 1 }, updatedAt: 2000 } });
  const stale = await call('PUT', '/dots/d1', { token: d.token, body: { name: 'old', updatedAt: 1000 } });
  assert.equal(stale.body.ignored, 'stale');
  assert.equal((await call('GET', '/dots', { token: d.token })).body.dots[0].name, 'new');
  await call('PUT', '/memory/m1', { token: d.token, body: { type: 'fact', content: 'hello' } });
  const s1 = (await call('GET', '/sync?since=0', { token: d.token })).body;
  assert.equal(s1.dots.length, 1); assert.equal(s1.memories.length, 1);
  await call('DELETE', '/memory/m1', { token: d.token });
  assert.equal((await call('GET', '/memory', { token: d.token })).body.memories.length, 0);
  const s2 = (await call('GET', '/sync?since=' + s1.cursor, { token: d.token })).body;
  assert.equal(s2.memories[0].status, 'deleted');
  await api.close();
});

test('rate limit, bad json and oversize body are rejected cleanly', async () => {
  const { api, call, mk } = await setup({ rateLimit: { max: 5, windowMs: 60000 } });
  const d = await mk('x');
  let last; for (let i = 0; i < 8; i++) last = await call('GET', '/agents', { token: d.token });
  assert.equal(last.status, 429);
  await api.close();
  const s = await setup();
  const d2 = await s.mk('y');
  const bad = await fetch(`http://127.0.0.1:${s.api.server.address().port}/agents`, { method: 'POST', headers: { authorization: 'Bearer ' + d2.token }, body: '{nope' });
  assert.equal(bad.status, 400);
  const big = await fetch(`http://127.0.0.1:${s.api.server.address().port}/agents`, { method: 'POST', headers: { authorization: 'Bearer ' + d2.token }, body: JSON.stringify({ goal: 'x'.repeat(1_100_000) }) }).catch(() => ({ status: 413 }));
  assert.equal(big.status, 413);
  await s.api.close();
});

test('dashboard jobs stay with their selected device, recover expired claims and reject other tenants', async t => {
  const { api,call,mk } = await setup();
  t.after(() => api.close());
  const owner = await mk('workspace');
  const worker = await mk('dedicated worker',owner.userId);
  const other = await mk('other owner');
  const submit = token => call('POST','/api/v1/jobs',{token,body:{goal:'Review deadlines',deviceId:worker.deviceId},headers:{'idempotency-key':'research-1'}});
  assert.equal((await submit(other.token)).status,404);
  const job = (await submit(owner.token)).body;
  assert.equal((await submit(owner.token)).body.id,job.id);
  const claim = token => call('POST','/jobs/claim',{token,body:{}});
  assert.equal((await claim(owner.token)).body.job,null);
  assert.equal((await claim(worker.token)).body.job.attempts,1);
  assert.equal((await claim(worker.token)).body.job,null);
  api.db.prepare('UPDATE device_jobs SET lease_until=0 WHERE id=?').run(job.id);
  assert.equal((await claim(worker.token)).body.job.attempts,2);
  const ack = token => call('POST','/jobs/'+job.id+'/ack',{token,body:{status:'dispatched',taskId:'test-task'}});
  assert.equal((await ack(other.token)).status,404);
  assert.equal((await ack(worker.token)).status,200);
  assert.equal((await call('GET','/api/v1/jobs',{token:owner.token})).body.jobs[0].task_id,'test-task');
  assert.equal((await call('GET','/jobs',{token:other.token})).body.jobs.length,0);
});
