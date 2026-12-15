import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createServer} from 'node:http';
import {chromium} from 'playwright-core';

test('background launch leaves the selected page alone, yields on takeover and honors a persistent hold',{timeout:45000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'operator-background-'));
  let calls=0;
  const server=createServer(async(req,res)=>{
    res.setHeader('Content-Type','application/json');
    if(req.url==='/health')return res.end('{"ok":true}');
    calls++;
    res.end(JSON.stringify({action:{type:'wait',waitMs:800}}));
  });
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
  const ext=resolve('apps/extension');
  const b=await chromium.launchPersistentContext(dir,{headless:true,executablePath:process.env.OPERATOR_CHROMIUM||undefined,channel:process.env.OPERATOR_CHROMIUM?undefined:'chromium',args:['--disable-extensions-except='+ext,'--load-extension='+ext]});
  t.after(async()=>{await b.close();server.closeAllConnections();server.close();await rm(dir,{force:true,recursive:true});});
  const worker=b.serviceWorkers()[0]||await b.waitForEvent('serviceworker');
  await worker.evaluate(port=>chrome.storage.local.set({operator_settings:{provider:'backend',backendUrl:'http://127.0.0.1:'+port,onboardingCompleted:true}}),server.address().port);
  const page=await b.newPage();
  await page.goto(new URL('/sidepanel/sidepanel.html',worker.url()).href);
  await page.locator('#prompt-input').fill('Research fixture results');
  await page.locator('#btn-send').click();
  await page.waitForFunction(async()=>{const s=await chrome.runtime.sendMessage({type:'OPERATOR_GET_STATE'});return s.state.currentTask?.backgroundOnly&&s.state.currentTask.activeTabId;});
  const state=await page.evaluate(async()=>{
    const task=(await chrome.runtime.sendMessage({type:'OPERATOR_GET_STATE'})).state.currentTask;
    const tab=await chrome.tabs.get(task.activeTabId);
    return {active:tab.active,id:tab.id};
  });
  assert.equal(state.active,false);
  for(let i=0;i<80&&!calls;i++)await new Promise(ok=>setTimeout(ok,100));
  assert.ok(calls>0);
  await worker.evaluate(id=>chrome.tabs.update(id,{active:true}),state.id);
  await page.waitForFunction(async()=> (await chrome.runtime.sendMessage({type:'OPERATOR_GET_STATE'})).state.currentTask?.status==='paused');
  await page.bringToFront();
  await page.locator('#hold-all').click();
  await page.waitForFunction(()=>document.querySelector('#hold-all').textContent==='Unlock');
  await page.reload();
  const denied=await page.evaluate(()=>chrome.runtime.sendMessage({type:'OPERATOR_START_TASK',goal:'Play chess'}));
  assert.equal(denied.ok,false);
  assert.match(denied.error,/paused/);
  page.on('dialog',d=>d.accept());
  await page.locator('#hold-all').click();
  await page.waitForFunction(()=>document.querySelector('#hold-all').textContent==='Pause all');
});
