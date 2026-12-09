import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { createServer } from 'node:http';
const { chromium } = createRequire(import.meta.url)(process.env.OPERATOR_PLAYWRIGHT || 'playwright-core');

test('background chess research leaves the user’s selected tab active across observations', {timeout:25000}, async t => {
  const temp=await mkdtemp(join(tmpdir(),'operator-parallel-'));
  let browser, turns=0;
  const server=createServer(async (req,res)=>{
    res.setHeader('content-type','application/json');
    if(req.url==='/health') return res.end('{"ok":true}');
    let body=''; for await(const c of req) body+=c;
    const state=JSON.parse(body);

    if(state.goal.startsWith('You are a strict completion checker')) return res.end(JSON.stringify({extractedDataJson:'{"complete":true}'}));
    turns++;
    const action=turns<5?{type:'wait',waitMs:950}:{type:'done'};
    res.end(JSON.stringify({action,finalAnswer:'Checked fixture'}));
  });
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
  t.after(async()=>{ await browser?.close();server.closeAllConnections();server.close();await rm(temp,{recursive:true,force:true}); });
  const ext=resolve('apps/extension');
  browser=await chromium.launchPersistentContext(join(temp,'profile'),{executablePath:process.env.OPERATOR_CHROMIUM || undefined,
    channel:process.env.OPERATOR_CHROMIUM ? undefined:'chromium',headless:true,args:['--disable-extensions-except='+ext,'--load-extension='+ext]});
  await browser.route('https://research.example/**',r=>r.fulfill({contentType:'text/html',body:'<title>Opening study</title><p>Chess openings</p>'}));
  const worker=browser.serviceWorkers()[0]||await browser.waitForEvent('serviceworker');
  await worker.evaluate(async port=>chrome.storage.local.set({operator_settings:{provider:'backend',backendUrl:'http://127.0.0.1:'+port,onboardingCompleted:true,stepDelayMs:0}}),server.address().port);
  const panel=await browser.newPage();await panel.goto(new URL('/sidepanel/sidepanel.html',worker.url()).href);
  const research=await browser.newPage();await research.goto('https://research.example/');

  const result=await panel.evaluate(()=>chrome.runtime.sendMessage({type:'OPERATOR_START_TASK',goal:'Research chess openings on this page',options:{noRoute:true}}));
  assert.equal(result.ok,true,result.error);
  const until=Date.now()+14000;
  while(turns<1&&Date.now()<until)await new Promise(r=>setTimeout(r,100));
  assert.ok(turns>0);
  const selected=await worker.evaluate(async()=>{
    const user=await chrome.tabs.create({url:'about:blank',active:true});
    globalThis.unexpected=[];
    chrome.tabs.onActivated.addListener(info=>{if(info.tabId!==user.id)globalThis.unexpected.push(info.tabId)});
    return user.id;
  });
  const start=Date.now();
  while((turns<4||Date.now()-start<3700)&&Date.now()<until)await new Promise(r=>setTimeout(r,100));
  assert.ok(turns>=4,'background observations continued');
  const actual=await worker.evaluate(async()=>({active:(await chrome.tabs.query({active:true,lastFocusedWindow:true}))[0].id,unexpected:globalThis.unexpected}));
  assert.deepEqual(actual,{active:selected,unexpected:[]});
});
