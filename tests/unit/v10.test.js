import test from 'node:test';
import assert from 'node:assert/strict';
import {desktopBridge} from '../../apps/desktop/bridge.js';
import {metrics,workflow} from '../../apps/extension/shared/workflows.js';
import {TaskGraph} from '../../apps/extension/shared/vendor/taskGraph.js';
import {AgentRunner} from '../../apps/extension/background/agentLoop.js';
import {StateStore} from '../../apps/extension/shared/storage.js';

function fixture(){
  const frame={url:()=> 'panel'},page={mainFrame:()=>frame};
  const calls=[];
  let pid=1;
  const bridge=desktopBridge(page,'panel',async input=>{
    calls.push(input);
    if(input.action==='sources')return {windows:[{pid:2,app:'Notes'},{pid:3,app:'Other'}]};
    if(input.action==='capture')return {pid,display:5,bounds:'test',image:'data:image/jpeg;base64,YQ=='};
    if(input.step?.action==='switchApp')pid=input.step.destination;
    return {ok:true};
  });
  return {calls,call:(kind,params={})=>bridge({page,frame},{kind,...params})};
}

test('handoffs bind the destination to a selected app, with a new observation after approval',async()=>{
  const {call,calls}=fixture();
  await call('sources');await call('start',{allowed:[2],display:5});
  await call('capture');await call('review',{step:{action:'switchApp',destination:2,name:'forged'}});
  assert.equal(calls.at(-1).step.name,'Notes');
  assert.equal(calls.at(-1).display,5);
  await call('capture');
  await assert.rejects(call('review',{step:{action:'switchApp',destination:3}}),/approved/);
});
test('window inspection is read-only, validates identifiers and cannot overlap an input session',async()=>{
  const {call,calls}=fixture();
  await assert.rejects(call('inspect',{id:'a'}));
  await call('inspect',{id:42,pid:8,step:{action:'click'}});
  assert.deepEqual(calls.at(-1),{action:'inspect',id:42,pid:8});
  await call('start');await assert.rejects(call('inspect',{id:42,pid:8}));
});
test('Mac session respects the selected observation budget',async()=>{
  const {call}=fixture();
  await call('start',{limit:15});
  for(let i=0;i<15;i++){
    await call('capture');await call('review',{step:{action:'key',key:'tab'}});
  }
  await assert.rejects(call('capture'),/limit/);
});
test('workflow branches must both finish before writing and review',()=>{
  for(const kind of ['business','content','study','communication']){
    const graph=new TaskGraph(workflow(kind,'example'));
    assert.equal(graph.ready().length,2);
    for(const id of ['stage0','stage1']){graph.start(id,'test');graph.complete(id,'source');}
    assert.deepEqual(graph.ready().map(n=>n.id),['stage2']);
    graph.start('stage2','writer');graph.complete('stage2','draft');
    assert.deepEqual(graph.ready().map(n=>n.id),['stage3']);
  }
});
test('metrics use only archived results in range and report no invented median',()=>{
  assert.equal(metrics([]).medianMs,null);
  const r=metrics([100,300,400,600].map(d=>({startedAt:1000-d,finishedAt:1000,status:'completed'})),1000);
  assert.equal(r.medianMs,350);assert.equal(r.daily.at(-1),4);
});
test('unknown external outcome waits for the owner instead of repeating a click',async()=>{
  const store=new StateStore();
  const runner=new AgentRunner({store,browser:{},planner:{}});
  const t={id:'delivery',status:'running',messages:[],logs:[],inFlightStep:{externalEffect:true,action:{type:'click'}}};
  await store.saveCurrentTask(t);
  assert.equal(await runner._uncertain(t,Error('channel closed')),true);
  assert.equal(t.status,'waiting_user_input');assert.equal(t.inFlightStep,null);
  assert.ok(t.lastActionResult.uncertainDelivery);
});
test('hold survives a new store instance and does not rewrite the saved settings',async()=>{
  const data=new Map();
  const backend={get:async k=>data.get(k),set:async(k,v)=>data.set(k,v)};
  await new StateStore(backend).saveSettings({provider:'custom'});
  data.set('operator_emergency_v10',true);
  assert.equal((await new StateStore(backend).getSettings()).emergencyStop,true);
  data.set('operator_emergency_v10',false);
  assert.equal((await new StateStore(backend).getSettings()).emergencyStop,false);
});
