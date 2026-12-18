// Agent workers. Each registers with operatord for some task kinds and runs leased tasks
// concurrently up to its capacity:
//   browser  – Chrome first: background tabs of the owner's own Google Chrome through the Chrome
//              bridge (parallel, their signed-in sessions); or, when asked for (a named profile,
//              isolated: true) or allowed as a fallback, computer use on an isolated Playwright
//              browser context per task;
//   desktop  – computer-use on a display: one of the Linux virtual displays (parallel, one agent
//              per display) or the owner's physical display (serialized by the input:physical lock);
//   tool     – api / research / communication / development tasks on any model provider (parallel).
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { Worker } from '../../packages/daemon-client/index.js';
import { linuxDriver, macDriver } from '../desktop/autopilot/drivers.js';
import { runAutopilotTask } from './autopilotTask.js';
import { pageDriver } from './pageDriver.js';
import { runToolTask } from './toolAgent.js';
import { chromeConnected, runChromeTask } from './chromeAgent.js';
import { runSharedBrowserTask, sharedEngine } from './sharedBrowser.js';

export const TOOL_KINDS = ['api', 'research', 'communication', 'development'];
export const PHYSICAL_INPUT = 'input:physical';

const BROWSER_NOTE = 'You control one isolated browser tab with no address bar on screen. To go to a site, use the open tool with its full URL. ' +
  'This browser has its own cookies: you are not signed in to the owner\'s accounts unless you sign in (ask the owner for anything you need).';

const PROFILE_NOTE = (name) => `You control one tab of the owner's "${name}" browser profile, with no address bar on screen. To go to a site, use the open tool with its full URL. ` +
  'This profile keeps its cookies between tasks, so sites the owner signed in to with it may already be signed in. Never change its passwords or security settings.';

/** Browser profile names: lowercase letters, digits and dashes, so they are safe as directory names. */
export const PROFILE_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const profilesRoot = (home, env = process.env) => join(env.OPERATOR_HOME || join(home, '.operator'), 'browser-profiles');

const launchOptions = (env = process.env) => ({
  headless: env.OPERATOR_HEADED !== '1',
  executablePath: env.OPERATOR_CHROMIUM || undefined, channel: env.OPERATOR_CHROMIUM ? undefined : 'chromium',
});

const CHROME_WAIT = 'Waiting for Google Chrome: open Chrome and the Operator extension connects by itself (Connections → Connect Chrome sets it up once).';

/**
 * Browser agents, Chrome first. A task runs in background tabs of the owner's own Google Chrome
 * when it is connected: on the extension's engine, the one the side panel runs (sharedBrowser.js),
 * or, for scripted steps, an extension from before 18.1, or engine: 'app', on the app's own
 * Chrome agent (chromeAgent.js). When Chrome is not connected, the task waits for it, unless the
 * owner allowed the isolated browser as a fallback (settings.browserFallback = 'isolated') and
 * the task did not ask for Chrome itself.
 *
 * Isolated browser: without a profile a task gets a fresh context (cookies, storage, downloads) in
 * one shared browser, so tasks run in parallel and never see each other's state. A task whose
 * input names a profile ({profile: "work"}) runs in that persistent profile instead; one task at a
 * time holds a profile, through a daemon lock. {isolated: true} asks for the isolated browser.
 */
// Each task runs on the configuration revision it started with: a settings change applies to the
// next task, never halfway through a running one.
const pinned = (router) => (typeof router?.pin === 'function' ? router.pin() : router);

export function browserWorker(client, { anthropic, router, home = homedir(), profiles = profilesRoot(home), capacity = 3, launch, launchPersistent, viewport = { width: 1280, height: 800 }, settings = {}, memory = true, chromePollMs = 3000, engine = 'auto' } = {}) {
  // One shared browser, launched once even when several tasks start at the same moment.
  let launching = null;
  const getBrowser = async () => {
    if (launching) {
      const b = await launching.catch(() => null);
      if (b?.isConnected()) return b;
    }
    // Same browser resolution as the launcher: OPERATOR_CHROMIUM, else Playwright's Chromium.
    const launcher = launch || (async () => (await import('playwright-core')).chromium.launch(launchOptions()));
    launching = launcher();
    return launching;
  };
  const persistent = launchPersistent || (async (dir, opts) => (await import('playwright-core')).chromium.launchPersistentContext(dir, { ...launchOptions(), ...opts }));
  const needsComputerUse = () => {
    if (!anthropic) throw Object.assign(Error('The isolated browser uses computer use, which needs an Anthropic key. Browser tasks in your Chrome work with any provider.'), { retryable: false });
  };
  const run = (ctx, page, systemExtra) => {
    const opener = async (target) => {
      if (!/^https?:\/\//i.test(target)) throw Error('Browser agents open web addresses (https://…) only. Delegate desktop apps to a desktop agent.');
      await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30000 });
    };
    return runAutopilotTask(ctx, { client: anthropic, driver: pageDriver(page), router: pinned(router), home, opener, settings, memory, systemExtra });
  };
  const worker = new Worker(client, {
    name: 'browser-agents', kinds: ['browser'], capabilities: ['browser', 'chrome', 'computer-use'], capacity,
    meta: { isolation: 'chrome-tabs, browser-context', profiles: true, chrome: true },
    handler: async (ctx) => {
      const input = ctx.task.input || {};
      const name = input.profile;
      const wantsChrome = (ctx.task.requirements?.capabilities || []).includes('chrome') || input.browser === 'chrome';
      const isolatedAsked = !wantsChrome && ((name != null && name !== '') || input.isolated === true);
      if (!isolatedAsked) {
        let up = await chromeConnected(ctx.client);
        if (!up && !wantsChrome && settings.browserFallback === 'isolated' && anthropic) return isolated(ctx);
        if (!up) {
          await ctx.whileBlocked(CHROME_WAIT, async () => {
            while (!up) { ctx.throwIfCancelled(); await new Promise((r) => setTimeout(r, chromePollMs)); up = await chromeConnected(ctx.client); }
          });
        }
        // One browser engine: the extension's (the side panel's agents), when it offers it. Scripted
        // steps, and extensions from before 18.1, use the app's own Chrome agent.
        if (engine !== 'app' && !Array.isArray(input.steps) && await sharedEngine(ctx.client)) return runSharedBrowserTask(ctx);
        return runChromeTask(ctx, { router: pinned(router), home, memory });
      }
      return isolated(ctx);
    },
  });
  async function isolated(ctx) {
    needsComputerUse();
    const name = ctx.task.input?.profile;
    if (name != null && name !== '') {
      if (typeof name !== 'string' || !PROFILE_RE.test(name)) throw Object.assign(Error('A browser profile name uses lowercase letters, digits and dashes.'), { retryable: false });
      // A profile directory can be open in one browser at a time, across every process.
      const held = await ctx.lock([`browser-profile:${name}`]);
      let context = null;
      try {
        const dir = join(profiles, name);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        context = await persistent(dir, { viewport, acceptDownloads: true });
        const page = context.pages()[0] || await context.newPage();
        return await run(ctx, page, PROFILE_NOTE(name));
      } finally {
        await context?.close().catch(() => {});
        await held.release();
      }
    }
    const context = await (await getBrowser()).newContext({ viewport, acceptDownloads: true });
    try {
      return await run(ctx, await context.newPage(), BROWSER_NOTE);
    } finally {
      await context.close().catch(() => {});
    }
  }
  const stop = worker.stop.bind(worker);
  worker.stop = async (o) => { await stop(o); const b = await launching?.catch(() => null); await b?.close().catch(() => {}); };
  return worker;
}

/** Opens an app or URL on a specific X display (virtual displays have no desktop environment). */
export function displayOpener(display) {
  return (target) => new Promise((resolve, reject) => {
    const env = { ...process.env, DISPLAY: display };
    const url = /^https?:\/\//i.test(target);
    const [cmd, args] = url ? ['xdg-open', [target]] : [String(target).trim().split(/\s+/)[0], String(target).trim().split(/\s+/).slice(1)];
    if (!url && !/^[\w./-]+$/.test(cmd)) return reject(Error('Give an application name or a URL.'));
    const child = spawn(cmd, args, { env, detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); setTimeout(resolve, 800); });
  });
}

/**
 * Desktop agents. With a DisplayPool (Linux + Xvfb) each task takes a free virtual display, so
 * as many run at once as there are displays. Tasks that need the owner's own screen (signed-in
 * apps) — input.display === 'physical', or no pool — take the input:physical lock, which
 * serializes the real mouse and keyboard across every agent and process.
 */
export function desktopWorker(client, { anthropic, router, home = homedir(), pool = null, physical = null, settings = {}, memory = true } = {}) {
  const capabilities = ['desktop', 'computer-use'];
  if (pool?.displays.length) capabilities.push('display:virtual');
  if (physical) capabilities.push('display:physical');
  const capacity = (pool?.displays.length || 0) + (physical ? 1 : 0);
  if (!capacity) throw Error('No display is available for desktop agents.');
  return new Worker(client, {
    name: 'desktop-agents', kinds: ['desktop'], capabilities, capacity,
    meta: { virtual_displays: pool?.displays.map((d) => d.display) || [], physical: Boolean(physical) },
    handler: async (ctx) => {
      const want = ctx.task.input?.display;
      const usePhysical = physical && (want === 'physical' || !pool?.displays.length);
      if (want === 'physical' && !physical) throw Object.assign(Error('This task needs the owner\'s physical display, which this host does not control.'), { retryable: false });
      if (usePhysical) {
        return runAutopilotTask(ctx, { client: anthropic, driver: physical.driver, opener: physical.opener, router: pinned(router), home, settings, memory, lock: PHYSICAL_INPUT,
          systemExtra: 'You are using the owner\'s own screen. Other agents wait while you hold the mouse and keyboard: work efficiently.' });
      }
      return runAutopilotTask(ctx, {
        client: anthropic, router: pinned(router), home, settings, memory, lock: pool.resources,
        makeDriver: (resource) => linuxDriver({ display: pool.byResource(resource).display }),
        openerFor: (resource) => displayOpener(pool.byResource(resource).display),
        systemExtra: 'You are on a private virtual display (not the owner\'s screen). Open apps with the open tool (an application name or a URL).',
      });
    },
  });
}

/** The physical display of this machine, if one can be driven. */
export function physicalDisplay({ platform = process.platform, env = process.env, invoke } = {}) {
  if (platform === 'darwin' && invoke) return { driver: macDriver(invoke) };
  if (platform === 'linux' && env.DISPLAY) return { driver: linuxDriver({ display: env.DISPLAY }) };
  return null;
}

/** Tool agents for API, research, communication and development tasks. */
export function toolWorker(client, { router, home = homedir(), capacity = 4, maxCostUsd, fetchImpl, kinds = TOOL_KINDS, memory = true, actions = null } = {}) {
  if (!router || !Object.keys(router.providers).length) throw Error('Tool agents need at least one model provider.');
  if (!kinds.length) throw Error('Tool agents need at least one task kind.');
  return new Worker(client, {
    name: 'tool-agents', kinds, capabilities: ['http', 'files', 'commands', ...(actions ? ['app-actions'] : []), ...Object.keys(router.providers).map((p) => 'model:' + p)], capacity,
    meta: { providers: Object.keys(router.providers), memory, actions: actions ? actions.describe().map((a) => a.name) : [] },
    handler: (ctx) => {
      // The owner's per-task limit from the current configuration, unless the caller set one.
      const cap = maxCostUsd ?? router.limits?.per_task_usd;
      return runToolTask(ctx, { router: pinned(router), home, memory, actions, ...(cap ? { maxCostUsd: cap } : {}), ...(fetchImpl ? { fetchImpl } : {}) });
    },
  });
}
