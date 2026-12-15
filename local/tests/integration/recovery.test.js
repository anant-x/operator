import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApi } from '../../services/api/server.js';
import { DeviceWorker } from '../../apps/extension/background/sync/deviceWorker.js';
import { SyncManager } from '../../apps/extension/background/sync/syncManager.js';

test('workspace recovery preserves paired device, pending research and its finished result', async t => {
  const temp = await mkdtemp(join(tmpdir(),'operator-recovery-'));
  const original = join(temp,'workspace.db');
  const snapshot = join(temp,'restored.db');
  const adminKey = 'fixture';
  let api = createApi({dbPath:original,adminKey});
  let port = await api.listen(0);
  t.after(async () => { await api.close(); await rm(temp,{recursive:true,force:true}); });
  const base = () => 'http://127.0.0.1:' + port;
  const device = await (await fetch(base() + '/admin/devices',{method:'POST',
    headers:{'x-admin-key':adminKey},body:JSON.stringify({name:'Test runtime'})})).json();
  const headers = {authorization:'Bearer ' + device.token};
  const submitted = await (await fetch(base() + '/api/v1/jobs',{method:'POST',headers,
    body:JSON.stringify({deviceId:device.deviceId,goal:'Review deadlines'})})).json();
  execFileSync(process.execPath,['scripts/backup-workspace.js',original,snapshot]);
  assert.throws(() => execFileSync(process.execPath,['scripts/backup-workspace.js',original,snapshot],{stdio:'pipe'}));
  await api.close();
  api = createApi({dbPath:snapshot,adminKey});
  port = await api.listen(0);
  const local = {};
  const storage = { get:async k => ({[k]:local[k]}), set:async obj => Object.assign(local,obj) };
  const sync = new SyncManager({storage});
  await sync.configure({url:base(),token:device.token,acceptJobs:true,verify:true});
  const started = [];
  const pool = {agents:new Map(),recover:async()=>{},start:async(goal,opts)=>started.push({goal,opts})};
  const store = {getSettings:async()=>({}),getQueue:async()=>[],getChat:async()=>null};
  const worker = new DeviceWorker(sync,pool,store);
  await Promise.all([worker.poll(),worker.poll()]);
  await worker.poll();
  assert.equal(started.length,1);
  assert.equal(started[0].opts.dotPermissions,'read_only');
  assert.equal(started[0].opts.remoteTaskId,'remote_' + submitted.id);
  await sync.enqueueTask({id:started[0].opts.remoteTaskId,goal:started[0].goal,status:'completed',finalAnswer:'Due tomorrow.'});
  assert.equal((await sync.flush()).remaining,0);
  const tasks = await (await fetch(base() + '/agents',{headers})).json();
  assert.equal(tasks.tasks[0].result,'Due tomorrow.');
  const html = await (await fetch(base())).text();
  assert.match(html,/Operator workspace/);
});
