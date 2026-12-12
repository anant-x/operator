import {createInterface} from 'node:readline';
import {desktopTools} from './core/runner.js';
import {connectMac} from './bridge.js';
import {autopilotBridge,windowControl} from './autopilot/bridge.js';
import {linuxDriver,macDriver} from './autopilot/drivers.js';
import { chromium } from 'playwright-core';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { startCore, coreBridge } from '../core/launch.js';
import { importBrowserMemory } from '../core/knowledge.js';

const headless = process.argv.includes('--headless');
// The persistent core (operatord + agent host) outlives this window. Without a daemon binary,
// Operator runs as before with the in-process Autopilot.
const core = await startCore({ log: (m) => console.log(m) }).catch((e) => ({ available: false, reason: e.message }));
if (!core.available) console.log('Operator core not started: ' + core.reason);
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
  let macInvoke;
  if (!headless && process.platform === "darwin") macInvoke = await connectMac(panel,url,profile);
  if (!headless) {
    const win = await windowControl(panel).catch(() => null);
    await panel.exposeBinding('operatorAutopilot', autopilotBridge(panel, url, {
      window: win,
      makeDriver: () => {
        if (process.platform === 'darwin') return macDriver(macInvoke);
        if (process.platform === 'linux') return linuxDriver();
        throw Error('Autopilot currently supports macOS and Linux.');
      },
    }));
  }
  await panel.exposeBinding('operatorCore', coreBridge(panel, url, core, { importMemory: importBrowserMemory }));
  await panel.goto(url);
  if (!headless && process.platform !== 'darwin') {
    await panel.exposeBinding('operatorDesktop',desktopTools(panel,url,async()=>{
      throw Error('This step requires the macOS adapter.');
    }));
  }
  if (!headless) await panel.bringToFront();
  console.log(headless ? 'Dedicated browser is running with its saved pairing.' : 'Operator workspace opened. Configure the model and optional device pairing in Settings.');
  const close = () => { browser.close().catch(() => {}); };
  process.once('SIGINT',close); process.once('SIGTERM',close);
  let input;
  if(process.env.OPERATOR_MENU==='1'&&!headless){
    input=createInterface({input:process.stdin});
    input.on('line',command=>{
      if(command==='quit')close();
      if(command==='show')panel.bringToFront().catch(()=>{});
      if(command==='pause'){
        const active=browser.serviceWorkers().find(w=>w.url()===worker.url());
        const hold=()=>chrome.storage.local.set({operator_emergency_v10:true});
        (active||panel).evaluate(hold).catch(()=>panel.evaluate(hold)).catch(close);
      }
    });
    input.on('close',close);
  }
  await browser.waitForEvent('close',{timeout:0});
  input?.close();
} finally { await browser.close().catch(() => {}); core.close?.(); }
