import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
const { chromium } = createRequire(import.meta.url)(process.env.OPERATOR_PLAYWRIGHT || 'playwright-core');

test('Mac task reviews one simulated click and checks a new frame', { timeout:35000 }, async t=>{
  const temp=await mkdtemp(join(tmpdir(),'operator-mac-'));
  const ext=resolve('apps/extension');
  const browser=await chromium.launchPersistentContext(join(temp,'profile'),{executablePath:process.env.OPERATOR_CHROMIUM || undefined,
    channel:process.env.OPERATOR_CHROMIUM ? undefined:'chromium',headless:true,args:['--disable-extensions-except='+ext,'--load-extension='+ext]});
  t.after(async()=>{ await browser.close(); await rm(temp,{recursive:true,force:true}); });
  const worker=browser.serviceWorkers()[0]||await browser.waitForEvent('serviceworker');
  const page=await browser.newPage();
  const {desktopBridge}=await import('../../apps/desktop/bridge.js');
  const url=new URL('/sidepanel/sidepanel.html',worker.url()).href;
  const actions=[];
  let frames=0;
  await page.exposeBinding('operatorMac',desktopBridge(page,url,async input=>{
    if(input.action==='capture'){frames++;return {pid:123,app:'Fixture',image:'data:image/jpeg;base64,YQ=='};}
    actions.push(input.step);return {ok:true};
  }));
  await page.route('https://model.invalid/**',route=>route.fulfill({json:{choices:[{message:{content:JSON.stringify(frames===1?{action:'click',x:200,y:300}:frames===2?{action:'done',evidence:'Planner claim'}:{complete:true,evidence:'Fixture selected'})}}]}}));
  await worker.evaluate(()=>chrome.storage.local.set({operator_settings:{onboardingCompleted:true}}));
  await page.goto(url);
  await page.evaluate(async()=>{
    const {defaultStore}=await import('/shared/storage.js');
    await defaultStore.saveSettings({...await defaultStore.getSettings(),provider:'custom',apiBaseUrl:'https://model.invalid/v1',apiModel:'fixture'});
  });
  page.on('dialog',d=>d.accept());
  await page.locator('#prompt-input').fill('Select the fixture');
  await page.locator('#mac-start').click();
  try{await page.waitForFunction(()=>document.querySelector('#mac-status').textContent.includes('Fixture selected'),null,{timeout:14000});}
  catch{throw Error(await page.locator('#mac-status').innerText());}
  assert.equal(frames,3);
  await page.reload();
  await page.locator('#mac-history').click();
  assert.match(await page.locator('#mac-jobs').innerText(),/Verified.*Fixture selected/);
  await page.getByText('Forget',{exact:true}).click();
  await page.getByText('No Mac tasks yet.').waitFor();
  await page.locator('#mac-close').click();
  await page.locator('#desk-open').click();
  await page.locator('#lead-name').fill('Design project');
  await page.locator('#lead-due').fill('2025-01-01');
  await page.locator('#desk-add button').click();
  await page.locator('#attention').getByText('Design project').waitFor();
  await page.locator('#leads select').selectOption('Paid');
  await page.locator('#attention').getByText('Design project').waitFor({state:'detached'});
  await page.reload();
  await page.locator('#desk-open').click();
  await page.locator('#leads select').waitFor();
  assert.equal(await page.locator('#leads select').inputValue(),'Paid');
  assert.deepEqual(actions,[{action:'click',x:200,y:300}]);
});
