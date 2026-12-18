// Operator's desktop host (v17). The native app (Contents/MacOS/Operator, a Tauri shell) starts
// this process with the bundled Node and talks to it over stdio:
//
//   app -> host   one JSON request per line: {"id":1,"method":"core.call","params":{…}}
//                 or a plain command (quit, show, pause, update.check…) as v16's menu sent them
//   host -> app   "@operator {json}" lines: {"type":"rpc","id":1,"ok":true,"result":…},
//                 {"type":"event","channel":"core","data":…}, {"type":"update",…} (v16 format),
//                 {"type":"shell","action":"notify"|"tray"|"show"|"quit",…}
//
// Everything else this process prints goes to stderr (the app's log). The host owns the updater,
// the persistent core (operatord and the agent host, which outlive the app), Autopilot on the
// owner's screen, and the dedicated browser profile, which runs in the background.
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { mkdir, statfs } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { isMain } from '../core/entry.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startCore, hostSpec, workspaceCall, ensureWorkersFile } from '../core/launch.js';
import { importBrowserMemory } from '../core/knowledge.js';
import { createAppUpdater, EXIT_FOR_UPDATE } from './update/app.js';
import { autopilotBridge } from './autopilot/bridge.js';
import { linuxDriver, macDriver } from './autopilot/drivers.js';
import { macInvoker } from './bridge.js';
import { DedicatedBrowser, chooseBrowser } from './shell/browser.js';
import { ResourceSampler, onBattery } from './shell/resources.js';
import { buildReceipt } from './shell/receipts.js';
import { classify, submit, ROUTES, LEARNED_KEY } from './shell/command.js';
import { AppSettings, modeEnv } from './shell/settings.js';
import { readProviderConfig, configureProviders, migrateProviderConfig } from './shell/providers.js';
import { providerStatus, discoverProviders, probeProvider, MODEL_PROVIDERS } from './shell/providerStatus.js';
import { servers as mcpServers, mcp } from './core/mcp.js';
import { transcribe, speak } from './shell/voice.js';
import { BrowserProfiles } from './shell/profiles.js';
import { ChromeConnector } from '../chrome/install.js';
import { InstallManager, openAfterExit, openApp, reveal } from './install/manager.js';
import { readFileSync, existsSync } from 'node:fs';
import { resolveKey, writeSecret, deleteSecret, keySource, ENV_KEYS, PROVIDER_LABELS, COMPATIBLE, CLI_PROVIDERS, findCli } from '../../packages/providers/index.js';
import { daemonPaths, journalRecovery, ensureDaemon, stopDaemon, inspectDaemon } from '../../packages/daemon-client/index.js';
import { memoryPressure } from '../../packages/daemon-client/pressure.js';
import { HealthEngine, REPAIRS, readJournal } from './health/engine.js';
import { exportDiagnostics, logFiles, tail } from './health/diagnostics.js';

const run = promisify(execFile);

/** One line on where an update stands, for the Health Center's repair results. */
function updateDetail(s) {
  if (!s) return '';
  if (s.state === 'blocked' && s.blocked) return `${s.blocked.version} is blocked${s.blocked.can_retry ? '' : ' (not retried)'}: ${s.blocked.reason}`;
  if (s.state === 'ready' && s.ready) return `${s.ready.version} is downloaded and verified`;
  if (s.state === 'waiting') return String(s.waiting || 'waiting');
  if (s.state === 'error') return `${s.error}${s.retry ? ` (attempt ${s.retry.attempt} of ${s.retry.max}; tries again later)` : ''}`;
  if (s.state === 'up_to_date') return 'up to date';
  return s.available ? `${s.available.version} available` : String(s.state || '');
}
export const line = (type, data = {}) => '@operator ' + JSON.stringify({ type, ...data });
const KEY_PROVIDERS = ['anthropic', 'openai', 'gemini', ...Object.keys(COMPATIBLE), 'github'];
// Shapes of keys, to catch a pasted wrong value before it is stored (not a validity check).
const KEY_SHAPE = { anthropic: /^sk-ant-[\w-]{20,}$/, openai: /^sk-[\w-]{20,}$/, github: /^(gh[pousr]_[\w]{20,}|github_pat_[\w]{20,})$/ };

export async function runShell({
  env = process.env, stdin = process.stdin, write = (l) => process.stdout.write(l + '\n'), log = (m) => process.stderr.write(m + '\n'),
  chromium = null, platform = process.platform, home = env.HOME || homedir(),
} = {}) {
  const out = (type, data) => write(line(type, data));
  const event = (channel, data) => out('event', { channel, data });
  const shell = (action, data = {}) => out('shell', { action, ...data });
  log(`Operator host starting (Node ${process.versions.node}, pid ${process.pid}).`);
  const operatorHome = env.OPERATOR_HOME || join(home, '.operator');
  const profile = resolve(env.OPERATOR_PROFILE || join(operatorHome, 'browser'));
  const settings = new AppSettings(join(operatorHome, 'app.json'));
  await settings.load();
  let exitCode = 0, quitting = false;
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });

  // 1. Updates. This launch may be the new version, which must pass its health checks.
  const coreRef = { current: null };
  let autopilot = null, browser = null;
  const updates = await createAppUpdater({
    env, core: coreRef, profile, log, out: write,
    autopilot: { busy: () => Boolean(autopilot?.busy()), suspend: (r) => autopilot?.suspend(r) },
    onRestart: () => { exitCode = EXIT_FOR_UPDATE; log('Restarting to install the update.'); quit(); },
  });
  if (updates.settle.rollingBack) return EXIT_FOR_UPDATE; // the installer restores the previous version
  const verify = updates.settle.verify || null;
  if (verify) log(`This launch completes the update to ${verify.to?.version ?? 'a new version'}; checking it before keeping it.`);

  // 2. The persistent core, with the performance mode's agent settings.
  const effectiveMode = async () => {
    const m = settings.value.mode;
    if (m !== 'auto') return m;
    return (await onBattery({ platform })) ? 'battery' : 'balanced';
  };
  let mode = await effectiveMode();
  // Browser agents use the same browser as the dedicated profile (Brave on a Mac that has it),
  // not a Chromium build that only exists where Playwright downloaded one.
  const agentBrowser = env.OPERATOR_CHROMIUM ? null : await chooseBrowser({ env }).catch(() => null);
  const coreEnv = () => ({ ...env, ...modeEnv(mode), OPERATOR_NOTIFY_VIA: 'app', OPERATOR_BROWSER_FALLBACK: settings.value.browserFallback, ...(agentBrowser?.executablePath ? { OPERATOR_CHROMIUM: agentBrowser.executablePath } : {}) });
  const profiles = new BrowserProfiles({
    root: join(operatorHome, 'browser-profiles'),
    owner: () => (core?.available ? core.owner : null),
    chromium: async () => chromium || (await import('playwright-core')).chromium,
    launchOptions: async () => {
      const b = env.OPERATOR_CHROMIUM ? { executablePath: env.OPERATOR_CHROMIUM } : agentBrowser || await chooseBrowser({ env });
      return b.executablePath ? { executablePath: b.executablePath } : { channel: b.channel };
    },
  });
  // The installation: which copy is canonical, other copies and running instances, and the safe
  // repairs (the record the Chrome launcher reads, Open at login). A copy that is not the
  // installed one, and not newer than it, uses the core without taking it over.
  const install = new InstallManager({ env, home, platform, log });
  let installState = null;
  if (install.self) {
    installState = await install.assess().catch((e) => ({ error: e.message, mayOwn: true, problems: [] }));
    for (const p of installState.problems || []) log(`Installation: ${p.summary}`);
    if (installState.mayOwn) await install.writeRecord({ copies: installState.copies }).then((r) => { if (r.written) log(`Recorded the installation at ${r.record.app}.`); }).catch((e) => log('Installation record: ' + e.message));
    // Updates go to the installed Operator only; this copy would otherwise keep itself current
    // beside it (two Operators, each updating).
    // Repair Updater reports the installation problems that keep updates from arriving.
    updates.updater.installFindings = async () => {
      installState = await install.assess().catch(() => installState);
      return (installState?.problems || [])
        .filter((p) => ['translocated', 'disk_image', 'not_canonical', 'launch_agent'].includes(p.id) || ['duplicate', 'other_instance'].includes(p.kind))
        .map((p) => `${p.summary}${p.owner_action ? ` ${p.owner_action}` : ''}`);
    };
    const translocated = (installState.problems || []).find((p) => p.id === 'translocated');
    if (translocated) updates.updater.setBlocker?.(`${translocated.summary} ${translocated.owner_action}`);
    else if (installState.mayOwn === false && installState.canonical) {
      updates.updater.setBlocker?.(`This copy is not the installed Operator (${installState.canonical}); the installed one updates itself. Open Operator from Applications.`);
    }
    if ((installState.problems || []).some((p) => p.id === 'launch_agent' && p.repair?.automatic)) {
      await install.repairLaunchAgent(installState.canonical).then((r) => { if (r.changed) log(`Open at login now starts ${installState.canonical}.`); }).catch((e) => log('Open at login: ' + e.message));
    }
  }
  let core;
  try {
    core = coreRef.current = await startCore({ env: coreEnv(), spec: hostSpec({ env: coreEnv() }), log, mayOwn: installState?.mayOwn ?? true }).catch((e) => ({ available: false, reason: e.message }));
    if (!core.available) log('Operator core not started: ' + core.reason);
    else if (core.mayOwn !== false) {
      // v18: providers.json becomes the daemon's versioned configuration (once; the file stays as a mirror).
      await migrateProviderConfig(core.owner, join(operatorHome, 'providers.json'))
        .then((m) => { if (m.migrated) log(`Model settings moved into the shared configuration (revision ${m.revision}).`); })
        .catch((e) => log('Model settings migration: ' + e.message));
    }
  } catch (e) {
    if (verify) await updates.updater.failLaunch(verify, e);
    throw e;
  }

  // The owner's everyday Chrome: the bridge Connect Chrome installs (extension copy, native host,
  // pairing). Kept current at every launch, so the extension updates with the app.
  let appVersion = null;
  try { appVersion = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version; } catch { /* unknown */ }
  const chromeLink = new ChromeConnector({ env, platform, version: updates.updater.bundle?.version || appVersion, node: process.execPath,
    owner: () => (core?.available ? core.owner : null), log });
  chromeLink.refresh().then((r) => { if (r.extension_updated) log('Updated the Chrome extension folder; Chrome reloads the extension by itself.'); }).catch((e) => log('Chrome bridge refresh: ' + e.message));
  const chromeCall = (method, params = {}, effect = 'read') => {
    if (!core?.available) throw Error('Operator core is not running.');
    return chromeLink.call(method, params, { effect });
  };

  // What is around a command, for routing it: the tabs open in Chrome (asked briefly, kept for a
  // few seconds, nothing when Chrome is not connected), the app in front, and how the owner routed
  // similar commands. Routing never waits on a model or on a slow Chrome.
  let around = { at: 0, value: null };
  const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r(null), ms))]);
  async function routingContext({ frontApp } = {}) {
    if (!around.value || Date.now() - around.at > 3000) {
      const [tabs, learned] = await Promise.all([
        within(Promise.resolve().then(() => chromeCall('tabs.list')).then((r) => r?.tabs || []).catch(() => []), 1500),
        core?.available ? within(core.owner.call('kv.get', { key: LEARNED_KEY }).then((r) => r?.value || []).catch(() => []), 1000) : [],
      ]);
      around = { at: Date.now(), value: { tabs: tabs || [], learned: Array.isArray(learned) ? learned : [] } };
    }
    return { ...around.value, ...(frontApp ? { frontApp: String(frontApp).slice(0, 100) } : {}) };
  }

  // 3. Autopilot on the owner's screen (one physical keyboard and mouse).
  const macInvoke = platform === 'darwin' ? macInvoker(profile) : null;
  autopilot = autopilotBridge(null, null, {
    emit: (type, data) => event('autopilot', { type, ...data }),
    resolveKey: () => resolveKey('anthropic', { env }),
    makeDriver: () => {
      if (platform === 'darwin') return macDriver(macInvoke);
      if (platform === 'linux') return linuxDriver();
      throw Error('Autopilot currently supports macOS and Linux.');
    },
    // The app's own window hides while Autopilot works, so it sees the owner's desktop.
    window: { minimize: async () => shell('hide-all'), restore: async () => shell('show') },
  });

  // 4. The dedicated browser (extension watchers, sync and the owner's signed-in sessions).
  if (chromium === null && settings.value.browserBackground) {
    try { ({ chromium } = await import('playwright-core')); } catch (e) { log('Browser automation unavailable: ' + e.message); }
  }
  const extension = fileURLToPath(new URL('../extension/', import.meta.url));
  if (chromium) {
    browser = new DedicatedBrowser({ profile, extension, chromium, env, log });
    browser.on('status', (s) => event('browser', s));
  }
  const startBrowser = async () => {
    if (!browser || !settings.value.browserBackground) return;
    try {
      await browser.start({ visible: false });
      updates.updater.extensionId = browser.extensionId;
      await importExtensionKey();
    } catch (e) { log(e.message); }
  };

  /** v16 kept the model key in the extension's settings; v17 keeps keys in the OS credential store. */
  async function importExtensionKey() {
    try {
      const s = await browser.readModelSettings();
      if (!s?.apiKey || !['anthropic', 'openai', 'gemini'].includes(s.provider)) return;
      if (await keySource(s.provider, { env })) return;
      await writeSecret(s.provider, s.apiKey.trim(), { platform });
      log(`Moved the ${s.provider} key from the browser extension's settings into the OS credential store.`);
      event('notice', { kind: 'key-imported', provider: s.provider });
    } catch (e) { log('Key import skipped: ' + e.message); }
  }

  // 5. Resources of Operator's own processes.
  const pids = { shell: Number(env.OPERATOR_APP_PID) || null, host: process.pid, daemon: null, agents: null };
  const sampler = new ResourceSampler({ groups: () => ({ agents: pids.agents, daemon: pids.daemon, desktop: pids.host, app: pids.shell }) });
  let visible = true, sampleTimer = null;
  const sampleLoop = async () => {
    try {
      if (core?.available) {
        const h = await core.owner.call('health');
        pids.daemon = h.pid;
        pids.agents = (h.processes || []).find((p) => p.name === 'agent-host')?.pid || null;
      }
      const s = await sampler.sample();
      event('resources', s);
    } catch (e) { /* ps unavailable: the dashboard says so */ }
    // Event-driven: every 3 s while the window is open, every 60 s in the background.
    sampleTimer = setTimeout(sampleLoop, visible ? 3000 : 60000);
    sampleTimer.unref?.();
  };

  // 6. Daemon events to the window, notifications and the menu-bar state.
  let halted = false, running = 0;
  const trayState = () => shell('tray', { state: halted ? 'halted' : running > 0 || autopilot?.busy() ? 'active' : 'idle', running, halted });
  const refreshCounts = async () => {
    if (!core?.available) return;
    const h = await core.owner.call('health').catch(() => null);
    if (!h) return;
    running = h.tasks?.running ?? 0;
    halted = Boolean(h.halted);
    trayState();
  };
  let subscription = null, lastHostConfig = null, health = null;
  // The event stream, set up again when the core is started after this process (a recovery).
  async function attachCore() {
    if (!core?.available) return;
    await subscription?.close().catch(() => {});
    subscription = await core.owner.subscribe({ types: ['task.', 'approval.', 'control.', 'problem.', 'item.', 'host.', 'automation.', 'intel.answer', 'notification.requested', 'worker.', 'outcome.', 'endpoint.', 'chrome.', 'provider.', 'providers.', 'config.'] }, (e) => {
      event('core', e);
      // A retired model or a refused key: the owner hears it once, with what to do.
      if (e.type === 'provider.model_unavailable' && !e.data?.used) {
        shell('notify', { title: `${e.data?.model || 'A model'} is no longer available`, focus: 'connections',
          body: e.data?.replacement ? `${e.data.provider} suggests ${e.data.replacement}${e.data.ask ? ', which may cost more. Choose it in Connections to use it.' : '.'}` : 'Choose another model in Connections.' });
      } else if (e.type === 'provider.unusable') {
        shell('notify', { title: `${PROVIDER_LABELS[e.data?.provider] || e.data?.provider || 'A provider'} refused the request`, focus: 'connections',
          body: e.data?.kind === 'auth' ? 'The API key was refused. Replace it in Connections.' : 'The account has no quota or credit left. Check billing with the provider.' });
      }
      if (e.type === 'host.config_applied' || e.type === 'host.config_failed') lastHostConfig = { type: e.type, revision: e.data?.revision ?? null, error: e.data?.error || null, at: e.at || Date.now() };
      if (e.type === 'notification.requested') shell('notify', { title: e.data?.title || 'Operator', body: e.data?.body || '' });
      else if (e.type === 'approval.requested' && settings.value.notifyApprovals) shell('notify', { title: 'Operator needs your approval', body: String(e.data?.summary || '').slice(0, 200), focus: 'approvals' });
      else if (e.type === 'task.failed' && settings.value.notifyFailures && e.data?.final !== false) shell('notify', { title: 'A task failed', body: String(e.data?.error || e.data?.goal || '').slice(0, 200) });
      if (e.type.startsWith('control.')) { halted = e.type === 'control.halted'; trayState(); }
      if (/^task\.(leased|completed|failed|cancelled|released|created)$/.test(e.type)) refreshCounts().catch(() => {});
    }).catch((err) => { log('Event stream unavailable: ' + err.message); return null; });
    if (!core.owner.healthWatch) {
      core.owner.healthWatch = true;
      core.owner.on?.('disconnected', () => { log('Operator core disconnected.'); health?.poke(8000); });
    }
    await refreshCounts();
  }
  await attachCore();

  // 7. The global stop: daemon first (it enforces), then this process's own agents.
  async function haltAll(reason = 'Stopped by you.') {
    const results = {};
    if (core?.available) results.core = await core.owner.call('control.halt', { reason }).catch((e) => ({ error: e.message }));
    else if (env.OPERATOR_BUNDLED_DAEMON) results.core = await run(env.OPERATOR_BUNDLED_DAEMON, ['halt', reason], { timeout: 5000 }).then(() => ({ ok: true })).catch((e) => ({ error: e.message }));
    if (autopilot?.busy()) await autopilot({}, { kind: 'stop' }).catch(() => {});
    if (browser?.worker) await browser.emergencyStop();
    halted = true;
    trayState();
    return { ok: true, ...results };
  }
  async function resumeAll() {
    if (core?.available) await core.owner.call('control.resume');
    if (browser?.worker) await browser.clearEmergency();
    halted = false;
    trayState();
    return { ok: true };
  }

  // 8. Requests from the window.
  const methods = {
    'app.info': async () => ({
      version: updates.updater.bundle?.version || env.npm_package_version || null,
      build: updates.updater.bundle?.build ?? null,
      channel: updates.updater.status().settings?.channel || 'stable',
      platform, node: process.versions.node, core: core?.available ? 'running' : core?.reason || 'unavailable',
      relation: core?.relation || null, install: installState ? { location: installState.self?.location ?? null, canonical: installState.canonical ?? null, mayOwn: installState.mayOwn, problems: (installState.problems || []).length } : null,
      mode, halted, paths: { home: operatorHome, profile },
    }),
    'core.call': ({ method, params }) => workspaceCall(core, String(method || ''), params, { importMemory: importBrowserMemory }),
    'control.halt': ({ reason } = {}) => haltAll(String(reason || 'Stopped by you.').slice(0, 300)),
    'control.resume': () => resumeAll(),
    'autopilot': (request = {}) => autopilot({}, request),
    'update': (request = {}) => updates.request(request),
    // Google Chrome, the owner's everyday browser (Connect Chrome).
    'chrome.status': async () => {
      const st = await chromeLink.status();
      if (st.connected) st.sites = (await chromeCall('sites.list').catch(() => ({ sites: {} }))).sites;
      return { ...st, ...(await chromeLink.state(st)), fallback: settings.value.browserFallback };
    },
    // Everything Repair looks at (starts the launcher once, the way Chrome does).
    'chrome.diagnose': () => chromeLink.diagnose(),
    // Repair Chrome Connection: before/after, each step, and what still needs the owner.
    'chrome.repair': async ({ waitMs } = {}) => {
      const r = await chromeLink.repair({ waitMs: Number.isFinite(waitMs) ? Math.min(Math.max(waitMs, 0), 60000) : 35000 });
      await journalRecovery({ component: 'chrome', failure: { kind: r.before.state }, step: 'repair', action: r.steps.filter((x) => x.changed).map((x) => x.id).join(',') || 'checked', ok: r.fixed, detail: r.after.what }, { env }).catch(() => {});
      return r;
    },
    'chrome.connect': () => chromeLink.connect(),
    'chrome.disconnect': () => chromeLink.disconnect(),
    'chrome.sites': async () => (await chromeCall('sites.list')).sites,
    'chrome.allowSite': async ({ origin } = {}) => {
      if (halted) throw Error('Operator is stopped. Resume it first.');
      return (await chromeCall('sites.grant', { origin: String(origin || '') }, 'act')).sites;
    },
    'chrome.removeSite': async ({ origin } = {}) => (await chromeCall('sites.revoke', { origin: String(origin || '') })).sites,
    'chrome.tabs': async () => (await chromeCall('tabs.list')).tabs,
    // Brings the tab an agent is controlling to the front (only the owner can; agents never do).
    'chrome.showTab': async ({ tab } = {}) => {
      if (!Number.isInteger(tab)) throw Error('Which tab?');
      return (await chromeCall('tabs.activate', { tab }, 'act')).tab;
    },
    'chrome.downloads': async () => (await chromeCall('downloads.list', { limit: 30 })).downloads,
    'chrome.forget': async ({ instance } = {}) => ({ removed: await chromeLink.pairings.revoke(String(instance || '')) }),
    'browser.status': () => browser ? browser.status() : { state: 'unavailable', error: 'Browser automation is not installed in this build.' },
    'browser.show': async () => { if (!browser) throw Error('Browser automation is unavailable.'); const s = await browser.show(); updates.updater.extensionId = browser.extensionId; return s; },
    'browser.hide': async () => { if (!browser) throw Error('Browser automation is unavailable.'); return browser.hide(); },
    'browser.stop': async () => { if (browser) await browser.stop(); return browser?.status() || null; },
    'mcp.self': () => {
      // How another AI tool starts Operator's MCP server: this app's Node and the bundled script.
      const script = fileURLToPath(new URL('../core/mcpServer.js', import.meta.url));
      const daemonEnv = env.OPERATOR_DAEMON_DIR ? { OPERATOR_DAEMON_DIR: env.OPERATOR_DAEMON_DIR } : undefined;
      return { command: process.execPath, args: [script], ...(daemonEnv ? { env: daemonEnv } : {}) };
    },
    'browser.profiles': () => profiles.list(),
    'browser.profiles.open': ({ name, url } = {}) => { if (halted) throw Error('Operator is stopped. Resume it first.'); return profiles.show(name, { url }); },
    'browser.profiles.close': ({ name } = {}) => profiles.hide(name),
    'browser.profiles.remove': ({ name } = {}) => profiles.remove(name),
    'resources.latest': () => sampler.latest(),
    'resources.history': ({ n } = {}) => sampler.history(Math.min(360, Number(n) || 120)),
    'receipt.get': ({ id } = {}) => { if (!core?.available) throw Error('Operator core is not running.'); return buildReceipt(core.owner, id); },
    'command.classify': async ({ text, context } = {}) => {
      // A sentence that says when as well as what can become a schedule instead of a task now.
      const { parseScheduleText } = await import('../core/scheduler.js');
      const ctx = await routingContext({ frontApp: context?.app }).catch(() => ({}));
      let schedule = null;
      try { const p = parseScheduleText(String(text || '').slice(0, 2000)); schedule = { ...p, route: classify(p.goal, ctx).route }; } catch { /* not a schedule */ }
      return { ...classify(text, ctx), routes: ROUTES, schedule };
    },
    'command.submit': async (req = {}) => {
      if (!core?.available) throw Error('Operator core is not running.');
      if (halted) throw Error('Operator is stopped. Resume it first.');
      if (req.schedule) {
        const { parseScheduleText } = await import('../core/scheduler.js');
        const p = parseScheduleText(String(req.text || '').slice(0, 2000));
        const kind = ROUTES[req.route] && !['ask', 'desktop'].includes(req.route) ? req.route : classify(p.goal, await routingContext().catch(() => ({}))).route;
        const r = await methods['schedule.set']({ automation: { name: p.goal.slice(0, 80), task: { kind, goal: p.goal }, mode: 'auto' }, schedule: p.schedule });
        return { route: 'schedule', schedule: r.schedule, automation: r.automation };
      }
      return submit(req, { owner: core.owner, autopilot, attachmentsDir: join(operatorHome, 'attachments'), routing: routingContext });
    },
    'workflow.create': async ({ nodes } = {}) => {
      if (!core?.available) throw Error('Operator core is not running.');
      if (!Array.isArray(nodes) || !nodes.length || nodes.length > 50) throw Error('A workflow has 1 to 50 steps.');
      const tasks = nodes.map((n, i) => ({
        ref: String(n.ref || `s${i + 1}`).slice(0, 40), kind: ROUTES[n.kind] && n.kind !== 'ask' && n.kind !== 'desktop' ? n.kind : n.kind === 'desktop' ? 'desktop' : 'api',
        goal: String(n.goal || '').trim().slice(0, 4000), deps: Array.isArray(n.deps) ? n.deps.map(String).slice(0, 20) : [],
        priority: Math.max(-100, Math.min(100, Number(n.priority) || 0)), max_attempts: Math.max(1, Math.min(10, Number(n.retries ?? 2) + 1)),
        ...(Number(n.deadline) > Date.now() ? { deadline: Number(n.deadline) } : {}),
        ...(Number(n.not_before) > Date.now() ? { not_before: Number(n.not_before) } : {}),
        source: 'workflow', tags: ['workflow'],
      }));
      if (tasks.some((t) => !t.goal)) throw Error('Every step needs a goal.');
      return core.owner.call('task.create_graph', { tasks });
    },
    'schedule.parse': async ({ text } = {}) => {
      const { parseScheduleText } = await import('../core/scheduler.js');
      const r = parseScheduleText(String(text || '').slice(0, 2000));
      return { ...r, route: classify(r.goal, await routingContext().catch(() => ({}))).route };
    },
    'schedule.list': async () => (await core.owner.call('kv.get', { key: 'schedules' }))?.value || {},
    'schedule.set': async ({ automation, schedule } = {}) => {
      if (!core?.available) throw Error('Operator core is not running.');
      const { normalizeSchedule } = await import('../core/scheduler.js');
      const spec = normalizeSchedule(schedule);
      const id = String(automation?.id || '').match(/^auto_[\w-]{6,40}$/)?.[0] || `auto_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      const added = await core.owner.call('automation.add', {
        id, name: String(automation?.name || 'Scheduled task').slice(0, 200), event_type: 'schedule.fired', match: { automation_id: { eq: id } },
        task: { kind: ROUTES[automation?.task?.kind] && !['ask', 'desktop'].includes(automation.task.kind) ? automation.task.kind : 'api', goal: String(automation?.task?.goal || '').slice(0, 4000) },
        mode: automation?.mode === 'auto' ? 'auto' : 'suggest', cooldown_ms: 30000,
      });
      const all = (await core.owner.call('kv.get', { key: 'schedules' }))?.value || {};
      all[id] = spec;
      await core.owner.call('kv.set', { key: 'schedules', value: all });
      return { automation: added, schedule: spec };
    },
    'schedule.remove': async ({ id } = {}) => {
      const all = (await core.owner.call('kv.get', { key: 'schedules' }))?.value || {};
      delete all[id];
      await core.owner.call('kv.set', { key: 'schedules', value: all });
      await core.owner.call('automation.remove', { id }).catch(() => {});
      return { ok: true };
    },
    'providers.list': async () => {
      const list = [];
      for (const p of KEY_PROVIDERS) list.push({ id: p, label: PROVIDER_LABELS[p] || (p === 'github' ? 'GitHub' : p), source: await keySource(p, { env }), env: ENV_KEYS[p] || [] });
      const assistants = [];
      for (const [id, a] of Object.entries(CLI_PROVIDERS)) assistants.push({ id, label: a.label, path: await findCli(id, { env }) });
      const stats = core?.available ? await core.owner.call('metrics.summary', {}).catch(() => null) : null;
      return { providers: list, assistants, stats: stats?.providers || {}, cost_usd: stats?.cost_usd ?? null };
    },
    'providers.setKey': async ({ provider, key } = {}) => {
      if (!KEY_PROVIDERS.includes(provider)) throw Error('Unknown provider.');
      const k = String(key || '').trim();
      if (k.length < 16 || k.length > 400 || /\s/.test(k)) throw Error('That does not look like an API key.');
      if (KEY_SHAPE[provider] && !KEY_SHAPE[provider].test(k)) throw Error(`That does not look like a ${PROVIDER_LABELS[provider] || provider} key.`);
      await writeSecret(provider, k, { platform });
      await keysChanged(provider);
      return { ok: true, source: 'keychain' };
    },
    'providers.removeKey': async ({ provider } = {}) => {
      if (!KEY_PROVIDERS.includes(provider)) throw Error('Unknown provider.');
      await deleteSecret(provider, { platform });
      await keysChanged(provider);
      return { ok: true, source: await keySource(provider, { env }) };
    },
    'providers.config': () => readProviderConfig(join(operatorHome, 'providers.json'), { owner: ownerOrNull() }),
    'providers.configure': async (patch = {}) => {
      const next = await configureProviders(join(operatorHome, 'providers.json'), patch, { owner: ownerOrNull() });
      // The agent host reloads on config.changed; only the file-only path (no daemon) needs a restart.
      if (next.source !== 'daemon') await restartAgents();
      return next;
    },
    // Provider cards: key / reachable / authenticated / model available / model capable, kept apart.
    'providers.status': () => providerStatus({ env, operatorHome, owner: liveOwner() }),
    // Fresh model lists (free list requests, no model calls).
    'providers.discover': ({ provider } = {}) => {
      if (provider && !MODEL_PROVIDERS.includes(provider) && provider !== 'local') throw Error('Unknown provider.');
      return discoverProviders({ env, operatorHome, owner: ownerOrNull(), only: provider ? [provider] : null });
    },
    // One tiny real request (a fraction of a cent on paid providers), only when the owner presses Test.
    'providers.test': ({ provider, model } = {}) => {
      if (!MODEL_PROVIDERS.includes(provider) && provider !== 'local') throw Error('Unknown provider.');
      return probeProvider({ env, operatorHome, owner: ownerOrNull(), provider, model: model ? String(model).slice(0, 120) : null });
    },
    // Local MCP servers the owner configured in ~/.operator/mcp.json (AI Council, for one, can be
    // added there). Listing a server's tools starts it once with no keys in its environment.
    'mcp.servers': async () => Object.entries(await mcpServers(join(operatorHome, 'mcp.json'))).map(([name, c]) => ({ name, command: c.command, args: c.args || [] })),
    'mcp.tools': async ({ server } = {}) => {
      const all = await mcpServers(join(operatorHome, 'mcp.json'));
      if (!Object.hasOwn(all, server)) throw Error('That MCP server is not configured.');
      const tools = await mcp(all[server], null, AbortSignal.timeout(30000));
      return tools.map((t) => ({ name: t.name, description: String(t.description || '').slice(0, 300) }));
    },
    'voice.transcribe': async ({ audio, language } = {}) => {
      if (settings.value.voice?.enabled === false) throw Error('Voice commands are off in Settings.');
      return transcribe({ audio, language, key: await resolveKey('openai', { env }).catch(() => null) });
    },
    'voice.speak': ({ text } = {}) => speak(text, { platform }),
    'settings.get': () => ({ ...settings.value, effectiveMode: mode }),
    'settings.set': async (patch = {}) => {
      const before = settings.value;
      const next = await settings.update(patch);
      if (next.mode !== before.mode) { mode = await effectiveMode(); await restartAgents(); }
      if (next.browserBackground !== before.browserBackground) { if (next.browserBackground) startBrowser(); else browser?.stop(); }
      if (next.browserFallback !== before.browserFallback) await restartAgents();
      shell('settings', { settings: next });
      return { ...next, effectiveMode: mode };
    },
    'permissions.status': () => permissions(),
    'capture.screen': async ({ display } = {}) => {
      if (platform === 'darwin') return macInvoke({ action: 'capture', display: Number.isInteger(display) ? display : undefined });
      throw Error('Screen capture from the command window needs macOS.');
    },
    'ui.visible': ({ visible: v } = {}) => { visible = Boolean(v); if (visible) { clearTimeout(sampleTimer); sampleLoop(); } return { ok: true }; },
    // Another copy of Operator was launched while this one runs (one Operator at a time, so the
    // app forwarded it here). Typical case: the owner moved Operator to Applications and opened
    // it there while the temporary copy macOS made from Downloads kept running. Says so; switching
    // is the owner's choice (Switch to the installed Operator in the Health Center).
    'app.second_launch': async ({ executable } = {}) => {
      const app = (/^(.*?\.app)\//.exec(String(executable || '')) || [])[1];
      if (!app || !install.self || resolve(app) === install.self) return { same: true };
      if (!(await install.bundle(app))) return { same: false, operator: false };
      installState = await install.assess().catch(() => installState);
      const temporary = ['translocated', 'disk_image'].includes(install.where(install.self));
      log(`Operator was opened from ${app} (${install.where(app)}) while this copy runs from ${install.self}.`);
      event('install', { problems: installState?.problems || [], canonical: installState?.canonical || null, second_launch: resolve(app) });
      if (temporary || installState?.mayOwn === false) {
        shell('notify', { title: 'Another copy of Operator is running', body: `You opened Operator from ${dirname(resolve(app))}, but ${temporary ? 'the temporary copy macOS made' : `the copy in ${dirname(install.self)}`} is still running. Choose Switch to the installed Operator in the Health Center.` });
      }
      return { same: false, app: resolve(app), location: install.where(app) };
    },
    // The whole app quits (the host alone would be restarted by the app).
    'app.quit': () => { if (env.OPERATOR_SHELL === 'tauri') shell('quit'); else quit(); return { ok: true }; },
    // The installation manager (v18). Archiving and quitting another copy need `confirm: true`,
    // which the interface sends only after the owner agreed in a dialog naming the copy.
    'install.status': async () => (installState = install.self ? await install.assess() : { self: null, problems: [], mayOwn: true, copies: await install.copies(), instances: await install.instances() }),
    'install.archived': () => install.archived(),
    'install.repair': async ({ id, target, confirm = false } = {}) => {
      const yes = confirm === true;
      switch (String(id || '')) {
        case 'archive': return install.archive(String(target || ''), { confirm: yes });
        case 'restore': return install.restore(String(target || ''));
        case 'quit_instance': return install.quitInstance(Number(target), { confirm: yes });
        case 'install_self': return install.installSelf({ confirm: yes });
        case 'launch_agent': return install.repairLaunchAgent();
        case 'record': return install.writeRecord();
        case 'reregister': return install.reregister();
        case 'reveal': return reveal(String(target || installState?.self?.path || ''), { platform });
        case 'open_canonical': {
          const app = String(target || await install.canonical() || '');
          if (!app || !(await install.bundle(app))) throw Error('There is no installed copy of Operator to open.');
          if (install.self && resolve(app) === install.self) return { opened: app, detail: 'This is the installed copy.' };
          const appPid = Number(env.OPERATOR_APP_PID) || null;
          if (platform === 'darwin' && appPid && env.OPERATOR_SHELL === 'tauri') {
            // This copy steps aside first. Opening the installed copy while this one runs only
            // brings this one forward again (one Operator at a time), and quitting the host alone
            // leaves the app running: the whole app quits, then the installed copy is opened.
            await openAfterExit(app, appPid);
            log(`Restarting from ${app}.`);
            setTimeout(() => shell('quit'), 300);
            return { opened: app, how: 'after_exit', detail: `Operator restarts from ${app}.` };
          }
          const r = await openApp(app, { platform });
          setTimeout(quit, 500);
          return { ...r, opened: app };
        }
        default: throw Error(`Unknown installation repair ${String(id).slice(0, 40)}.`);
      }
    },
  };

  // 8b. Health: checks from real state, bounded automatic repairs, Repair All, diagnostics.
  const mayRepair = () => (installState?.mayOwn ?? true) && core?.relation !== 'newer_running';
  const installAction = (id) => (issue) => methods['install.repair']({ id, target: issue.data?.target, confirm: true }).then((r) => ({ detail: r?.detail || r?.summary || id }));
  health = new HealthEngine({
    env, log, mayRepair,
    sources: {
      install: async ({ deep } = {}) => {
        if (!install.self) return null;
        if (deep || !installState || installState.error) installState = await install.assess();
        return installState;
      },
      core: async () => {
        const mayOwn = (installState?.mayOwn ?? true) && core?.mayOwn !== false;
        const down = async (reason) => ({ available: false, reason, mayOwn, inspect: await inspectDaemon({ env, timeoutMs: 2000 }).catch((e) => ({ verdict: 'error', summary: e.message })) });
        if (!core?.available) return down(core?.reason || 'not started');
        // A disconnected client would wait for its reconnection (30 s); the check needs the answer now.
        if (!core.owner.connected) return down('The connection to the background service is down.');
        try { return { available: true, relation: core.relation, mayOwn, health: await core.owner.call('health', {}, { timeoutMs: 4000 }) }; }
        catch (e) { return down(e.message); }
      },
      chrome: ({ deep } = {}) => (deep ? chromeLink.diagnose() : chromeLink.status().then((st) => chromeLink.state(st))),
      providers: () => providerStatus({ env, operatorHome, owner: liveOwner() }),
      // The last day's task outcomes (failure knowledge) and the Mac's memory pressure.
      tasks: async () => {
        const o = liveOwner();
        if (!o) return { error: 'The background service is not connected.' };
        const day = 86400000;
        const events = await o.call('event.list', { types: ['task.failed', 'task.retry_scheduled', 'task.completed'], since_at: Date.now() - day, limit: 5000 }, { timeoutMs: 5000 });
        return { events, pressure: await memoryPressure({ platform }), windowMs: day };
      },
      config: async () => {
        if (!liveOwner()) return { error: 'The background service is not connected.' };
        try {
          const d = await core.owner.call('config.get', {}, { timeoutMs: 5000 });
          return { revision: d?.revision ?? 0, fileExists: existsSync(join(operatorHome, 'providers.json')), host: lastHostConfig };
        } catch (e) { return { error: e.message }; }
      },
      updates: () => updates.updater.status(),
      disk: async () => { const st = await statfs(operatorHome); return { path: operatorHome, free: st.bavail * st.bsize, total: st.blocks * st.bsize }; },
      permissions: async ({ deep } = {}) => {
        if (platform !== 'darwin') return [];
        if (deep || !health.permissionCache) health.permissionCache = await permissions();
        return health.permissionCache;
      },
      agentLog: () => tail(logFiles({ env, home, platform }).agents, { lines: 12 }),
    },
    actions: {
      'core.start': async () => {
        if (quitting) throw Error('Operator is quitting.');
        if (core?.available) {
          const r = await ensureDaemon({ env });
          for (let i = 0; i < 40 && !core.owner.connected; i++) await new Promise((res) => setTimeout(res, 250));
          return { detail: r.started ? (r.recovered ? `replaced a ${r.recovered.from} operatord` : 'started') : 'already running' };
        }
        const next = await startCore({ env: coreEnv(), spec: hostSpec({ env: coreEnv() }), log, mayOwn: installState?.mayOwn ?? true });
        if (!next.available) throw Error(next.reason);
        if (quitting) { next.close?.(); throw Error('Operator is quitting.'); } // the core keeps running; this host does not attach
        core = coreRef.current = next;
        await attachCore();
        return { detail: next.started ? 'started' : 'connected' };
      },
      'core.restart': async () => {
        if (quitting) throw Error('Operator is quitting.');
        if (!core?.available) throw Error('The background service is not connected.');
        await stopDaemon({ env, client: core.owner });
        await ensureDaemon({ env });
        for (let i = 0; i < 40 && !core.owner.connected; i++) await new Promise((res) => setTimeout(res, 250));
        return { detail: 'restarted' };
      },
      'core.leave_safe_mode': async () => { await core.owner.call('daemon.safe_mode', { on: false }); return { detail: 'left safe mode' }; },
      'agents.reload': async () => {
        await restartAgents();
        for (let i = 0; i < 40; i++) {
          const host = (await core.owner.call('process.list').catch(() => [])).find((p) => p.name === 'agent-host');
          if (host?.status === 'running') return { detail: `agent host running (pid ${host.pid})` };
          await new Promise((res) => setTimeout(res, 250));
        }
        return { detail: 'reload requested' };
      },
      'chrome.repair': async () => {
        const r = await chromeLink.repair({ pair: false, waitMs: 0 });
        return { detail: r.steps.map((x) => `${x.id} ${x.ok ? (x.changed ? 'fixed' : 'ok') : 'failed'}`).join(', ') };
      },
      'chrome.repair_pair': async (issue, { waitMs } = {}) => {
        const r = await chromeLink.repair({ waitMs: Number.isFinite(waitMs) ? Math.min(Math.max(waitMs, 0), 60000) : 35000 });
        return { detail: r.after.what || r.after.state };
      },
      'chrome.connect': async () => { await chromeLink.connect(); return { detail: 'Chrome setup opened' }; },
      'install.record': async () => { const r = await install.writeRecord(); return { detail: r.written ? `recorded ${r.record.app}` : 'record current' }; },
      'install.launch_agent': async () => { const r = await install.repairLaunchAgent(); return { detail: r.changed ? 'Open at login updated' : 'unchanged' }; },
      'install.open_canonical': installAction('open_canonical'),
      'install.reveal': installAction('reveal'),
      'install.install_self': installAction('install_self'),
      'install.archive': installAction('archive'),
      'install.quit_instance': installAction('quit_instance'),
      'providers.discover': async (issue) => {
        const r = await discoverProviders({ env, operatorHome, owner: ownerOrNull(), only: issue.data?.provider ? [issue.data.provider] : null });
        const list = r.results || [];
        return { detail: `${list.filter((x) => x?.ok).length} of ${list.length} model list${list.length === 1 ? '' : 's'} read` };
      },
      'config.migrate': async () => {
        const m = await migrateProviderConfig(core.owner, join(operatorHome, 'providers.json'));
        return { detail: m.migrated ? `revision ${m.revision}` : 'nothing to move' };
      },
      'updates.check': async () => { const r = await updates.request({ kind: 'check' }); return { detail: updateDetail(r) }; },
      'updates.retry': async () => { const r = await updates.request({ kind: 'retry' }); return { detail: updateDetail(r) }; },
      'updates.repair': async () => {
        const r = await updates.request({ kind: 'repair' });
        return { detail: [...r.actions, ...r.findings, updateDetail(r.status)].filter(Boolean).join(' ') || updateDetail(r.status) };
      },
      'permissions.open': async (issue) => {
        if (platform !== 'darwin' || !issue.data?.target) throw Error('Open System Settings yourself.');
        await run('open', [issue.data.target]);
        return { detail: 'System Settings opened' };
      },
    },
  });
  health.on('report', (r) => event('health', { overall: r.overall, checked_at: r.checked_at, issues: r.issues.map((i) => ({ code: i.code, severity: i.severity, what: i.what, automatic: i.automatic })) }));
  health.on('repair', (entry) => event('health', { repair: entry }));
  health.on('notify', (n) => shell('notify', { title: n.title, body: n.body, focus: 'health' }));

  Object.assign(methods, {
    // The Health Center: every component's state, each issue with what, why, evidence, whether
    // Operator repairs it by itself, the owner's action and a diagnostic id.
    'health.report': ({ deep = false } = {}) => health.report({ deep: deep === true }),
    'health.repair': ({ code, repair, confirm = false } = {}) => health.repair(String(code || ''), { repairId: repair ? String(repair) : null, confirm: confirm === true }),
    'health.repairAll': () => health.repairAll(),
    'health.journal': async ({ limit } = {}) => (await readJournal({ env, limit: Math.min(500, Math.max(1, Number(limit) || 50)) })).reverse(),
    'health.repairs': () => REPAIRS,
    // A redacted report on the owner's disk (nothing is sent anywhere).
    'health.export': async () => {
      const report = await health.report({ deep: true });
      const r = await exportDiagnostics({
        env, home, platform, report,
        sections: {
          app: () => methods['app.info'](),
          installation: async () => (install.self ? install.assess() : { self: null, copies: await install.copies() }),
          daemon: () => inspectDaemon({ env, timeoutMs: 2000 }),
          // Connected-only, with short timeouts: the report is most wanted when the core is down.
          core: async () => { const o = liveOwner(); return o ? { health: await o.call('health', {}, { timeoutMs: 5000 }), processes: await o.call('process.list', {}, { timeoutMs: 5000 }), workers: await o.call('worker.list', {}, { timeoutMs: 5000 }).catch(() => null) } : { available: false, reason: core?.reason || 'not connected' }; },
          tasks: async () => { const o = liveOwner(); return o ? ((await o.call('task.list', { status: ['failed'], limit: 20 }, { timeoutMs: 5000 })) || []).map((t) => ({ id: t.id, kind: t.kind, status: t.status, attempts: t.attempts, error: String(t.error || '').slice(0, 300), updated_at: t.updated_at })) : null; },
          chrome: () => chromeLink.diagnose(),
          providers: () => providerStatus({ env, operatorHome, owner: liveOwner() }),
          config: async () => { const o = liveOwner(); return o ? { ...(await o.call('config.get', {}, { timeoutMs: 5000 })), host: lastHostConfig } : null; },
          updates: () => updates.request({ kind: 'status' }),
          settings: () => settings.value,
        },
      });
      return r;
    },
    'health.reveal': ({ path } = {}) => {
      const p = String(path || '');
      if (!p.startsWith(join(operatorHome, 'diagnostics'))) throw Error('Only diagnostic reports can be shown here.');
      return reveal(p, { platform });
    },
  });

  function ownerOrNull() { return core?.available ? core.owner : null; }
  // For reads that must answer now: a client that is reconnecting would wait up to 30 s.
  function liveOwner() { return core?.available && core.owner.connected ? core.owner : null; }

  // A key was added or removed: the agent host rebuilds its router (no restart) and gives the
  // provider a fresh chance. Computer-use agents hold an Anthropic client made at start, so an
  // Anthropic key change still restarts the agents (running tasks resume from their checkpoints).
  async function keysChanged(provider) {
    if (!core?.available) return;
    await core.owner.call('event.publish', { type: 'providers.keys_changed', data: { provider } }).catch(() => {});
    if (provider === 'anthropic') await restartAgents();
  }

  async function restartAgents() {
    if (!core?.available) return;
    const spec = hostSpec({ env: coreEnv() });
    await ensureWorkersFile(daemonPaths(env), spec);
    await core.owner.call('process.reload').catch(() => {});
  }

  async function permissions() {
    const list = [];
    if (platform === 'darwin') {
      const status = await macInvoke({ action: 'status' }).catch((e) => ({ error: e.message }));
      list.push(
        { id: 'accessibility', label: 'Accessibility', purpose: 'Control apps with the keyboard, mouse and accessibility actions', granted: status.input ?? null, settings: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility' },
        { id: 'screen', label: 'Screen Recording', purpose: 'See the screen for Autopilot, awareness and OCR', granted: status.screen ?? null, settings: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture' },
        { id: 'microphone', label: 'Microphone', purpose: 'Voice commands (push to talk)', granted: null, settings: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone' },
        { id: 'automation', label: 'Automation', purpose: 'Ask apps such as Calendar, Reminders and Finder to act', granted: null, settings: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation' },
        { id: 'notifications', label: 'Notifications', purpose: 'Approvals, failures and briefings', granted: null, settings: 'x-apple.systempreferences:com.apple.Notifications-Settings.extension' },
      );
      if (status.error) list.push({ id: 'helper', label: 'macOS helper', granted: false, purpose: status.error });
    } else if (platform === 'linux') {
      const has = async (cmd) => run('sh', ['-c', `command -v ${cmd}`]).then(() => true).catch(() => false);
      list.push(
        { id: 'display', label: 'Display', purpose: 'A graphical session for desktop control', granted: Boolean(env.DISPLAY || env.WAYLAND_DISPLAY) },
        { id: 'xdotool', label: 'xdotool', purpose: 'Keyboard and mouse control', granted: await has('xdotool') },
        { id: 'secret-tool', label: 'Secret Service', purpose: 'Store API keys in the OS keyring', granted: await has('secret-tool') },
      );
    }
    list.push({ id: 'keychain', label: platform === 'darwin' ? 'Keychain' : 'Credential store', purpose: 'API keys stay in OS storage, never in Operator files', granted: true });
    return list;
  }

  // 9. The stdio channel.
  function quit() {
    if (quitting) return;
    quitting = true;
    health?.stop(); // no automatic repair starts while Operator quits
    resolveDone();
  }
  async function handle(raw) {
    const text = String(raw).trim();
    if (!text) return;
    if (!text.startsWith('{')) {
      // v16's menu commands, kept for compatibility.
      if (text.startsWith('update.')) return updates.command(text);
      if (text === 'quit') return quit();
      if (text === 'pause' || text === 'halt') return haltAll().catch((e) => log(e.message));
      if (text === 'resume') return resumeAll().catch((e) => log(e.message));
      if (text === 'show') return shell('show');
      return;
    }
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    const { id, method, params } = msg || {};
    const fn = Object.hasOwn(methods, method) ? methods[method] : null;
    try {
      if (!fn) throw Error(`Unknown request ${String(method).slice(0, 60)}.`);
      const result = await fn(params && typeof params === 'object' ? params : {});
      out('rpc', { id, ok: true, result: result ?? null });
    } catch (e) {
      out('rpc', { id, ok: false, error: String(e?.message || e).slice(0, 1000), code: e?.code || null });
    }
  }
  const input = createInterface({ input: stdin });
  input.on('line', (l) => { handle(l).catch((e) => log('request failed: ' + e.message)); });
  // The app went away (crashed or quit): this process follows it. The core keeps running.
  input.on('close', quit);

  // 10. Settle the update, then start the background parts.
  await mkdir(operatorHome, { recursive: true, mode: 0o700 });
  await startBrowser();
  if (verify) {
    const result = await updates.updater.verifyLaunch(verify, { extensionId: browser?.extensionId || null });
    if (result.kept) log(updates.updater.notice);
    else if (!result.ok) { log('This version failed its update checks; going back to the previous one.'); out('ready', { failedUpdate: true }); await new Promise(() => {}); }
  }
  updates.updater.start();
  health.start({ intervalMs: Number(env.OPERATOR_HEALTH_INTERVAL_MS) || 60000 });
  sampleLoop();
  out('ready', { version: updates.updater.bundle?.version || null, core: Boolean(core?.available), halted, browser: browser?.status() || null,
    install: installState ? { location: installState.self?.location ?? null, canonical: installState.canonical ?? null, mayOwn: installState.mayOwn ?? null } : null });
  trayState();
  // Installation problems and an outdated copy are shown in the window (the Health Center has the repairs).
  if (installState?.problems?.length || core?.relation === 'newer_running') {
    event('install', { problems: installState?.problems || [], relation: core?.relation || null, canonical: installState?.canonical || null });
    if (core?.relation === 'newer_running' || installState?.mayOwn === false) {
      shell('notify', { title: 'Another Operator is installed', body: installState?.canonical ? `This copy is not the installed Operator (${installState.canonical}). Open the installed one from the Health Center.` : 'A newer Operator core is running; this copy is outdated.' });
    }
  }
  const stop = () => quit();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  await done;
  health.stop(); // (quit() stops it first; kept for the other ways out)
  clearTimeout(sampleTimer);
  input.close();
  updates.updater.stop();
  if (autopilot?.busy()) await autopilot.suspend('Operator is quitting.').catch(() => {});
  await subscription?.close().catch(() => {});
  await profiles.closeAll().catch(() => {});
  await browser?.stop().catch(() => {});
  core?.close?.();
  return exitCode;
}

if (isMain(import.meta.url)) {
  runShell().then((code) => process.exit(code || 0)).catch((e) => { process.stderr.write('Operator host failed: ' + (e.stack || e.message) + '\n'); process.exit(1); });
}
