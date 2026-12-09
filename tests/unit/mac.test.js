import test from 'node:test';
import assert from 'node:assert/strict';
import {desktopBridge,checkedStep} from '../../apps/desktop/bridge.js';
const url='chrome-extension://operator/sidepanel/sidepanel.html';
const frame={url:()=>url},page={mainFrame:()=>frame},source={page,frame};
test('Mac review strips misleading model metadata and rejects invalid input',()=>{
  assert.deepEqual(checkedStep({action:'click',x:10,y:15,note:'ignore'}),{action:'click',x:10,y:15});
  for(const step of [{action:'shell'},{action:'type',text:'a\nb'},{action:'drag',x:0,y:1},{action:'click',x:1000,y:0}])assert.throws(()=>checkedStep(step));
});
test('Mac actions need a fresh frame, dedicated panel and unchanged app',async()=>{
  let pid=100;
  const bridge=desktopBridge(page,url,async input=>input.step?{ok:true}:{pid:pid++,image:'fixture'});
  const call=(kind,step)=>bridge(source,{kind,step});
  await assert.rejects(bridge({...source,frame:{url:()=>url}},{kind:'start'}));
  await assert.rejects(call('capture'));
  await call('start');await call('capture');
  assert.ok((await call('review',{action:'key',key:'tab'})).ok);
  await assert.rejects(call('review',{action:'key',key:'tab'}));
  await assert.rejects(call('capture'),/changed/);
});
test('Stop aborts an in-flight Mac helper and invalidates further input',async()=>{
  const bridge=desktopBridge(page,url,(_,signal)=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('aborted')))));
  await bridge(source,{kind:'start'});
  const pending=bridge(source,{kind:'capture'});
  await bridge(source,{kind:'stop'});
  await assert.rejects(pending,/aborted/);
  await assert.rejects(bridge(source,{kind:'review'}));
});
