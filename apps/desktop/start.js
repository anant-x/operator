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
import { createAppUpdater, EXIT_FOR_UPDATE } from './update/app.js';

const headless = process.argv.includes('--headless');
const profile = resolve(process.env.OPERATOR_PROFILE || join(homedir(),'.operator','browser'));
// Automatic updates (when running from the signed app). First, settle what a previous update
// left: this launch may be the new version, which has to pass its health checks.
const coreRef = { current: null };
let autopilot = null, browser = null, exitCode = 0;
const updates = await createAppUpdater({
  core: coreRef, profile, log: (m) => console.log(m),
  autopilot: { busy: () => Boolean(autopilot?.busy()), suspend: (r) => autopilot?.suspend(r) },
  onRestart: () => { exitCode = EXIT_FOR_UPDATE; console.log('Restarting to install the update.'); browser?.close().catch(() => {}); if (!browser) process.exit(exitCode); },
});
if (updates.settle.rollingBack) process.exit(EXIT_FOR_UPDATE); // the installer restores the previous version
const verify = updates.settle.verify || null;
try {
// The persistent core (operatord + agent host) outlives this window. Without a daemon binary,
// Operator runs as before with the in-process Autopilot.
const core = coreRef.current = await startCore({ log: (m) => console.log(m) }).catch((e) => ({ available: false, reason: e.message }));
if (!core.available) console.log('Operator core not started: ' + core.reason);
const extension = fileURLToPath(new URL('../extension/',import.meta.url));
await mkdir(profile,{recursive:true,mode:0o700});
browser = await chromium.launchPersistentContext(profile,{
  channel:process.env.OPERATOR_CHROMIUM ? undefined : 'chromium',
  executablePath:process.env.OPERATOR_CHROMIUM || undefined,
  headless,args:['--disable-extensions-except=' + extension,'--load-extension=' + extension],
});
try {
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker',{timeout:15000});
  if (!worker.url().endsWith('/background/serviceWorker.js')) throw new Error('The dedicated profile did not load Operator.');
  const url = new URL('/sidepanel/sidepanel.html',worker.url()).href;
  // An unpacked extension's id comes from its path: the same app location keeps the same id,
  // and with it the extension's settings and sessions. The update checks compare it.
  updates.updater.extensionId = new URL(worker.url()).host;
  const panel = browser.pages().find(p => p.url() === url) || await browser.newPage();
  let macInvoke;
  if (!headless && process.platform === "darwin") macInvoke = await connectMac(panel,url,profile);
  if (!headless) {
    const win = await windowControl(panel).catch(() => null);
    await panel.exposeBinding('operatorAutopilot', autopilot = autopilotBridge(panel, url, {
      window: win,
      makeDriver: () => {
        if (process.platform === 'darwin') return macDriver(macInvoke);
        if (process.platform === 'linux') return linuxDriver();
        throw Error('Autopilot currently supports macOS and Linux.');
      },
    }));
  }
  await panel.exposeBinding('operatorCore', coreBridge(panel, url, core, { importMemory: importBrowserMemory }));
  await panel.exposeBinding('operatorUpdate', updates.bridge(panel, url));
  await panel.goto(url);
  if (verify) {
    const result = await updates.updater.verifyLaunch(verify, { extensionId: updates.updater.extensionId });
    if (!result.ok) { console.log('This version failed its update checks; going back to the previous one.'); await new Promise(() => {}); }
  }
  updates.updater.start();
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
      if(command.startsWith('update.')){updates.command(command);return;}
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
} finally { updates.updater.stop(); await browser.close().catch(() => {}); core.close?.(); }
} catch (e) {
  // The new version could not start: let the installer roll back now instead of at its timeout.
  if (verify) await updates.updater.failLaunch(verify, e);
  throw e;
}
if (exitCode) process.exit(exitCode);
