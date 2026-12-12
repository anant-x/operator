import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
const { chromium } = createRequire(import.meta.url)(process.env.OPERATOR_PLAYWRIGHT || 'playwright-core');

test('three incoming WhatsApp turns require three approved outgoing replies', { timeout:80000 }, async t => {
  const temp = await mkdtemp(join(tmpdir(),'operator-chat-'));
  const server = createServer(async (req,res) => {
    res.setHeader('content-type','application/json');
    if (req.url === '/health') return res.end('{"ok":true}');
    let body = '';
    for await (const chunk of req) body += chunk;
    const state = JSON.parse(body);
    const action = state.replyContext && !state.stepHistory?.some(s => s.action.type === 'type')
      ? {type:'type',operatorId:state.observation.elements.find(e => e.role === 'textbox')?.operatorId,
          text:'Reply to ' + state.replyContext.incoming.at(-1).text,pressEnter:true}
      : {type:'done'};
    res.end(JSON.stringify({action,finalAnswer:action.type === 'done' ? 'Sent.' : ''}));
  });
  await new Promise(ok => server.listen(0,'127.0.0.1',ok));
  const ext = resolve('apps/extension');
  let browser;
  t.after(async () => { await browser?.close(); server.closeAllConnections(); server.close(); await rm(temp,{recursive:true,force:true}); });
  browser = await chromium.launchPersistentContext(join(temp,'profile'),{
    executablePath:process.env.OPERATOR_CHROMIUM || undefined, channel:process.env.OPERATOR_CHROMIUM ? undefined : 'chromium',
    headless:true,args:['--disable-extensions-except='+ext,'--load-extension='+ext],
  });
  await browser.route('https://web.whatsapp.com/**',r => r.fulfill({ contentType:'text/html',body:`<title>WhatsApp fixture</title><div id="main">
    <header><span title="Ada">Ada</span></header><section></section>
    <footer><div contenteditable="true" role="textbox" aria-label="Type a message" style="min-height:32px"></div></footer></div>
    <script>
    let n=0;window.addMessage=(out,text)=>{
      const row=document.createElement('div');row.className=out?'message-out':'message-in';
      row.dataset.id=(out?'true_':'false_')+(++n);const span=document.createElement('span');
      span.className='selectable-text';span.textContent=text;row.append(span);document.querySelector('section').append(row);
    };addMessage(false,'History');
    const box=document.querySelector('[role=textbox]');box.onkeydown=e=>{
      if(e.key==='Enter'&&box.textContent.trim()){e.preventDefault();addMessage(true,box.textContent);box.textContent='';}
    };</script>` }));
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  await worker.evaluate(async port => chrome.storage.local.set({operator_settings:{
    provider:'backend',backendUrl:'http://127.0.0.1:'+port,stepDelayMs:0,onboardingCompleted:true,permissionMode:'ask',autonomyMigrated:true,
  }}),server.address().port);
  const panel = await browser.newPage();
  await panel.goto(new URL('/sidepanel/sidepanel.html',worker.url()).href);
  const chat = await browser.newPage(); await chat.goto('https://web.whatsapp.com/');
  const result = await panel.evaluate(() => chrome.runtime.sendMessage({type:'OPERATOR_START_TASK',goal:'Keep replying to Ada on my behalf.'}));
  assert.equal(result.routed,'chat_reply',result.error);
  for (const [i,text] of ['lunch?','meet at five?','bring tea?'].entries()) {
    await chat.evaluate(text => window.addMessage(false,text), text);
    const {id,taskId}=await panel.evaluate(async()=>{
      for(let n=0;n<200;n++){
        const {state}=await chrome.runtime.sendMessage({type:'OPERATOR_GET_STATE'});
        const agent=state.parallelState.agents.find(a=>a.status==='waiting_approval');
        if(agent)return agent;
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      throw Error('No approval appeared');
    });
    assert.equal(await chat.locator('.message-out').count(),i);
    const response=await panel.evaluate(({id,taskId})=>chrome.runtime.sendMessage({type:'OPERATOR_APPROVE_ACTION',agentId:id,taskId}),{id,taskId});
    assert.equal(response.task?.id,taskId,response.error);
    await chat.waitForFunction(count => document.querySelectorAll('.message-out').length >= count,i+1,{timeout:16000});
  }
  await chat.waitForTimeout(5100);
  assert.deepEqual(await chat.locator('.message-out').allTextContents(),['Reply to lunch?','Reply to meet at five?','Reply to bring tea?']);
  const state = await panel.evaluate(async()=> (await chrome.runtime.sendMessage({type:'OPERATOR_GET_STATE'})).state);
  assert.equal(state.watches[0].triggerCount,3);
  assert.equal(state.parallelState.agents.filter(a => a.goal.includes('open chat') && a.status==='completed').length,3);
});
