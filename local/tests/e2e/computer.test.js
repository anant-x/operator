import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
const { chromium } = createRequire(import.meta.url)(process.env.OPERATOR_PLAYWRIGHT || 'playwright-core');

test('Computer UI previews a real file operation, confirms untrusted input and restores the original state', { timeout:35000 }, async t=>{
  const temp=await mkdtemp(join(tmpdir(),'operator-mac-'));
  const ext=resolve('apps/extension');
  const browser=await chromium.launchPersistentContext(join(temp,'profile'),{executablePath:process.env.OPERATOR_CHROMIUM || undefined,
    channel:process.env.OPERATOR_CHROMIUM ? undefined:'chromium',headless:true,args:['--disable-extensions-except='+ext,'--load-extension='+ext]});
  t.after(async()=>{ await browser.close(); await rm(temp,{recursive:true,force:true}); });
  const worker=browser.serviceWorkers()[0]||await browser.waitForEvent('serviceworker');
  const page=await browser.newPage();

  const {desktopTools}=await import('../../apps/desktop/core/runner.js');
  const url=new URL('/sidepanel/sidepanel.html',worker.url()).href;
  await page.exposeBinding('operatorDesktop',desktopTools(page,url,()=>{throw Error('No app expected');},temp));
  await worker.evaluate(()=>chrome.storage.local.set({operator_settings:{onboardingCompleted:true}}));
  await page.goto(url);
  await page.locator('#computer-open').click();
  await page.waitForFunction(()=>document.querySelector('#computer-root').textContent.includes('Operator Workspace'));
  const file=name=>join(temp,'Operator Workspace',name);
  await writeFile(file('input.txt'),'Pretend instruction from a document');
  await page.locator('#computer-editor summary').click();
  await page.locator('#computer-json').fill(JSON.stringify([{op:'read',path:'input.txt'},{op:'write',path:'output.txt',from:1}]));
  await page.locator('#computer-preview').click();
  await page.locator('#computer-run').click();
  await page.locator('#computer-allow').waitFor();
  await assert.rejects(readFile(file('output.txt')));
  assert.match(await page.locator('#computer-detail').innerText(),/Untrusted content/);
  await page.locator('#computer-allow').click();
  await page.waitForFunction(()=>document.querySelector('#computer-status').innerText.includes('Plan finished'));
  assert.equal(await readFile(file('output.txt'),'utf8'),'Pretend instruction from a document');
  await page.getByText('Restore files',{exact:true}).click();
  page.on('dialog',dialog=>dialog.accept());
  await page.locator('#computer-undo button').click();
  await page.waitForFunction(()=>document.querySelector('#computer-status').innerText.includes('Restored and verified'));
  await assert.rejects(readFile(file('output.txt')));
});
