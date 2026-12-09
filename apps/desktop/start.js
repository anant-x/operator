import {connectMac} from './bridge.js';
import { chromium } from 'playwright-core';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const headless = process.argv.includes('--headless');
const extension = fileURLToPath(new URL('../extension/',import.meta.url));
const profile = resolve(process.env.OPERATOR_PROFILE || join(homedir(),'.operator','browser'));
await mkdir(profile,{recursive:true,mode:0o700});
const browser = await chromium.launchPersistentContext(profile,{
  channel:process.env.OPERATOR_CHROMIUM ? undefined : 'chromium',
  executablePath:process.env.OPERATOR_CHROMIUM || undefined,
  headless,args:['--disable-extensions-except=' + extension,'--load-extension=' + extension],
});
try {
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker',{timeout:15000});
  if (!worker.url().endsWith('/background/serviceWorker.js')) throw new Error('The dedicated profile did not load Operator.');
  const url = new URL('/sidepanel/sidepanel.html',worker.url()).href;
  const panel = browser.pages().find(p => p.url() === url) || await browser.newPage();
  if (!headless && process.platform === "darwin") await connectMac(panel,url,profile);
  await panel.goto(url);
  if (!headless) await panel.bringToFront();
  console.log(headless ? 'Dedicated browser is running with its saved pairing.' : 'Operator workspace opened. Configure the model and optional device pairing in Settings.');
  const close = () => { browser.close().catch(() => {}); };
  process.once('SIGINT',close); process.once('SIGTERM',close);
  await browser.waitForEvent('close',{timeout:0});
} finally { await browser.close().catch(() => {}); }
