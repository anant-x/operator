import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { createServer } from 'node:http';
const { chromium } = createRequire(import.meta.url)(process.env.OPERATOR_PLAYWRIGHT || 'playwright-core');

test('ordinary chat runs a survey and a chess match together and verifies the final submission', {timeout:90000}, async t => {
  const temp=await mkdtemp(join(tmpdir(),'operator-parallel-'));
  let browser, approved=false, sawParallel=false;
  const server=createServer(async (req,res)=>{
    res.setHeader('content-type','application/json');
    if(req.url==='/health') return res.end('{"ok":true}');
    let body=''; for await(const c of req) body+=c;
    const state=JSON.parse(body);
    if(state.goal.startsWith('You are a strict completion checker')) return res.end(JSON.stringify({
      extractedDataJson:JSON.stringify({complete:state.observation.visibleText.includes('Survey response recorded')})}));
    const obs=state.observation;
    const field=obs.elements.find(e=>e.tag==='input');
    const action=obs.visibleText.includes('Survey response recorded') ? {type:'done'} :
      !field?.value ? {type:'type',operatorId:field?.operatorId,text:'Ada'} :
      {type:'click',operatorId:obs.elements.find(e=>e.type==='submit')?.operatorId};
    res.end(JSON.stringify({action,finalAnswer:action.type==='done'?'Survey response recorded.':''}));
  });
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
  t.after(async()=>{ await browser?.close();server.closeAllConnections();server.close();await rm(temp,{recursive:true,force:true}); });
  const ext=resolve('apps/extension');
  browser=await chromium.launchPersistentContext(join(temp,'profile'),{executablePath:process.env.OPERATOR_CHROMIUM || undefined,
    channel:process.env.OPERATOR_CHROMIUM ? undefined:'chromium',headless:true,args:['--disable-extensions-except='+ext,'--load-extension='+ext]});
  await browser.route('https://survey.example/**',r=>r.fulfill({contentType:'text/html',body:`<title>Survey</title>
    <form><label>Name<input name="name" required></label><button type="submit">Submit survey</button></form>
    <script>document.querySelector('form').onsubmit=e=>{e.preventDefault();document.body.textContent='Survey response recorded';window.submissions=(window.submissions||0)+1;};</script>`}));
  const worker=browser.serviceWorkers()[0]||await browser.waitForEvent('serviceworker');
  await worker.evaluate(async port=>chrome.storage.local.set({operator_settings:{provider:'backend',backendUrl:'http://127.0.0.1:'+port,onboardingCompleted:true,permissionMode:'ask',autonomyMigrated:true,stepDelayMs:0}}),server.address().port);
  const panel=await browser.newPage();await panel.goto(new URL('/sidepanel/sidepanel.html',worker.url()).href);
  const survey=await browser.newPage();await survey.goto('https://survey.example/');
  const result=await panel.evaluate(()=>chrome.runtime.sendMessage({type:'OPERATOR_START_TASK',goal:'Fill my survey and play chess'}));
  assert.equal(result.split,2,result.error);
  const until=Date.now()+65000;
  let agents=[];
  while(Date.now()<until) {
    const state=await panel.evaluate(async()=>(await chrome.runtime.sendMessage({type:'OPERATOR_GET_STATE'})).state);
    agents=state.parallelState.agents;
    if(agents.filter(a=>['waiting_approval','running'].includes(a.status)).length===2) sawParallel=true;
    const pending=agents.find(a=>a.status==='waiting_approval');
    if(pending) {
      approved=true;
      await panel.evaluate(id=>chrome.runtime.sendMessage({type:'OPERATOR_APPROVE_ACTION',agentId:id}),pending.id);
    }
    if(agents.length===2&&agents.every(a=>a.status==='completed')) break;
    await new Promise(ok=>setTimeout(ok,250));
  }
  assert.ok(approved && sawParallel,JSON.stringify(agents));
  assert.equal(await survey.evaluate(()=>window.submissions),1);
  assert.equal(agents.filter(a=>a.status==='completed').length,2);
});
