import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
const { chromium } = createRequire(import.meta.url)(process.env.OPERATOR_PLAYWRIGHT || 'playwright-core');

test('screen capture returns a JPEG only to the chosen task and stops on release', { timeout:35000 }, async t=>{
  const temp=await mkdtemp(join(tmpdir(),'operator-screen-'));
  const ext=resolve('apps/extension');
  const browser=await chromium.launchPersistentContext(join(temp,'profile'),{executablePath:process.env.OPERATOR_CHROMIUM || undefined,
    channel:process.env.OPERATOR_CHROMIUM ? undefined:'chromium',headless:true,args:['--disable-extensions-except='+ext,'--load-extension='+ext]});
  t.after(async()=>{ await browser.close(); await rm(temp,{recursive:true,force:true}); });
  const worker=browser.serviceWorkers()[0]||await browser.waitForEvent('serviceworker');
  const page=await browser.newPage();
  await page.addInitScript(()=>{
    Object.defineProperty(navigator.mediaDevices,'getDisplayMedia',{ value:async()=>{
      const c=document.createElement('canvas');c.width=320;c.height=200;
      const ctx=c.getContext('2d');
      const stream=c.captureStream(10);
      const paint=()=>{ctx.fillStyle='navy';ctx.fillRect(0,0,320,200);};
      const timer=setInterval(paint,100);
      stream.getTracks()[0].addEventListener('ended',()=>clearInterval(timer));
      return stream;
    }});
  });
  await page.goto(new URL('/media/screen.html',worker.url()).href);
  const taskId = await page.evaluate(async () => {
    const started = await chrome.runtime.sendMessage({type:'OPERATOR_START_TASK',goal:'Play chess',options:{useActiveTab:false}});
    if (!started.ok) throw Error(started.error);
    await chrome.runtime.sendMessage({type:'OPERATOR_PAUSE_TASK',agentId:started.agentId});
    return started.task.id;
  });
  await page.locator('#tasks').selectOption(taskId,{timeout:8000});
  await page.locator('#share').click();
  await page.waitForFunction(()=>!document.getElementById('stop').disabled);
  const frame=id=>worker.evaluate(async taskId=>(await chrome.runtime.sendMessage({type:'OPERATOR_SCREEN_FRAME',taskId}).catch(()=>null))?.frame || '',id);
  assert.match(await frame(taskId),/^data:image\/jpeg;base64,/);
  assert.equal(await frame('b'),'');
  await page.locator('#stop').click();
  assert.equal(await frame(taskId),'');
});
