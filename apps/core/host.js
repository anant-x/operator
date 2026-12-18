#!/usr/bin/env node
// Operator agent host: connects to operatord and runs the agent workers.
//
// Runs on its own (launched by Operator or supervised by operatord through workers.json) and
// keeps working when the browser panel is closed. Tasks come from the daemon; results, events,
// approvals and memory go back to it.
//
//   node apps/core/host.js            start operatord if needed, then serve tasks until stopped
//
// Environment: OPERATOR_VIRTUAL_DISPLAYS (Linux: number of Xvfb displays for parallel desktop
// agents), OPERATOR_BROWSER_AGENTS / OPERATOR_TOOL_AGENTS (concurrency), OPERATOR_HOME.
import Anthropic from '@anthropic-ai/sdk';
import { homedir } from 'node:os';
import { isMain } from './entry.js';
import { connect, ensureDaemon } from '../../packages/daemon-client/index.js';
import { createRouter, redactText, resolveKey, resolveKeys, discoverModels, readDaemonConfig, toRouterConfig } from '../../packages/providers/index.js';
import { canRunVirtualDisplays, DisplayPool } from './displays.js';
import { migrateDesktopMemory } from './knowledge.js';
import { browserWorker, desktopWorker, physicalDisplay, toolWorker } from './workers.js';
import { AwarenessMonitor, linuxObserver, macObserver } from './awareness.js';
import { buildConnectors, loadProactiveConfig, ProactiveEngine } from './proactive.js';
import { KnowledgeSync } from './sync.js';
import { IntelligenceEngine } from './intelligence/engine.js';
import { ActionRunner, Credentials } from './actions/index.js';
import { appNotifier } from './notify.js';
import { Scheduler } from './scheduler.js';
import { MODELS_ENDPOINT, modelHandler } from './modelEndpoint.js';

const int = (v, d) => (Number.isFinite(Number(v)) && v !== undefined && v !== '' ? Number(v) : d);

/**
 * Calls `onGone` once when `parent` (the daemon that started this process) is no longer its
 * parent. A daemon killed outright (SIGKILL, a crash) cannot stop its children, and the daemon that
 * replaces it starts its own agent host: a leftover one would keep taking tasks, unmanaged, with
 * whatever code it started with. macOS has no parent-death signal, so the parent is polled
 * (process.ppid is read fresh each time). It is also checked straight away: the daemon may already
 * be gone by the time this process runs.
 */
export function watchParent(onGone, { parent, everyMs = 2000, ppid = () => process.ppid } = {}) {
  let done = false;
  const check = () => {
    if (done || ppid() === parent) return;
    done = true;
    clearInterval(timer);
    onGone(parent);
  };
  const timer = setInterval(check, everyMs);
  timer.unref();
  queueMicrotask(check);
  return () => { done = true; clearInterval(timer); };
}

/**
 * @param {object} o
 * @param {Record<string,string|undefined>} [o.env]
 * @param {string} [o.home]
 * @param {boolean} [o.browser] @param {boolean} [o.desktop] @param {boolean} [o.tool]
 * @param {number} [o.virtualDisplays] @param {number} [o.browserCapacity] @param {number} [o.toolCapacity]
 * @param {Function} [o.invoke]  the macOS helper (desktop agents on the physical display)
 * @param {any} [o.anthropic]    Anthropic client for computer-use agents (null disables them)
 * @param {any} [o.router]       provider router (built from configured keys when omitted)
 * @param {object} [o.physical]  explicit physical display {driver, opener}, or null for none
 * @param {boolean} [o.models]   serve the app's models to the Chrome extension (endpoint "models")
 */
export async function startHost({ env = process.env, home = env.HOME || homedir(), browser = true, desktop = true, tool = true,
  virtualDisplays = int(env.OPERATOR_VIRTUAL_DISPLAYS, 0), browserCapacity = int(env.OPERATOR_BROWSER_AGENTS, 3),
  toolCapacity = int(env.OPERATOR_TOOL_AGENTS, 4), invoke, anthropic, router, physical, launch, settings = {},
  monitorSeconds = int(env.OPERATOR_MONITOR_SECONDS, 5), observer, proactive = env.OPERATOR_PROACTIVE !== '0', proactiveConfig, notify, fetch: fetchImpl,
  intelligence = env.OPERATOR_INTELLIGENCE !== '0', actions, schedules = env.OPERATOR_SCHEDULES !== '0', models = env.OPERATOR_MODELS_ENDPOINT !== '0',
  log = (m) => console.error(m) } = {}) {
  settings = { browserFallback: env.OPERATOR_BROWSER_FALLBACK === 'isolated' ? 'isolated' : 'wait', ...settings };
  const client = await connect({ role: 'agent', client: { name: 'agent-host', pid: process.pid }, env });
  if (notify === undefined && env.OPERATOR_NOTIFY_VIA === 'app') notify = appNotifier(client);

  // The desktop memory file becomes part of the daemon's knowledge base, once.
  try {
    const owner = await connect({ role: 'owner', client: { name: 'agent-host-migration' }, env, reconnect: false });
    try {
      const m = await migrateDesktopMemory(owner, { home });
      if (m.imported) log(`Imported ${m.imported} memories from the desktop memory file.`);
    } finally { owner.close(); }
  } catch (e) { log('Memory migration skipped: ' + e.message); }

  const ownRouter = !router;
  router ??= await createRouter({ daemon: client, env });
  if (anthropic === undefined) {
    const key = await resolveKey('anthropic', { env });
    anthropic = key || env.ANTHROPIC_AUTH_TOKEN ? new Anthropic(key ? { apiKey: key } : {}) : null;
  }

  const notes = [];
  let engine = null, syncOwner = null, intel = null, config = proactiveConfig ?? null;
  try { config ??= await loadProactiveConfig({ home, env }); }
  catch (e) { notes.push('connectors.json: ' + e.message); config = {}; }

  // Application actions (GitHub, Google Calendar and Gmail, and generated connectors the owner
  // enabled): credentials come from the environment or the OS credential store, never a model.
  if (actions === undefined) {
    actions = new ActionRunner({ home, config: config?.actions || {}, log, ...(fetchImpl ? { fetch: fetchImpl } : {}),
      credentials: new Credentials({ env, ...(fetchImpl ? { fetch: fetchImpl } : {}) }),
      loadConnectors: () => client.call('connector.list', { status: ['enabled'] }) });
    await actions.refresh({ force: true });
  }

  const workers = [];
  let pool = null;
  if (tool) {
    if (Object.keys(router.providers).length) workers.push(toolWorker(client, { router, home, capacity: toolCapacity, actions }));
    else notes.push('Tool agents (api, research, communication, development) need a model provider key.');
  }
  // Browser tasks run in the owner's Chrome with any model provider (or scripted steps with none);
  // the isolated browser and desktop agents use computer use, which needs an Anthropic key.
  if (browser && browserCapacity > 0) workers.push(browserWorker(client, { anthropic, router, home, capacity: browserCapacity, launch, settings }));
  if (anthropic) {
    if (desktop) {
      if (virtualDisplays > 0) {
        if (canRunVirtualDisplays()) pool = await DisplayPool.start(virtualDisplays);
        else notes.push('Virtual displays need Linux with Xvfb and xdotool.');
      }
      const phys = physical !== undefined ? physical : physicalDisplay({ env, invoke });
      if (pool || phys) workers.push(desktopWorker(client, { anthropic, router, home, pool, physical: phys, settings }));
      else notes.push('No display available for desktop agents.');
    }
  } else if (desktop) {
    notes.push('Desktop agents and the isolated browser use computer use, which needs an Anthropic key.');
  }

  // Desktop awareness: local-only monitoring of the selected display (observer null disables it).
  let monitor = null;
  if (monitorSeconds > 0 && observer !== null) {
    const display = env.OPERATOR_MONITOR_DISPLAY;
    const obs = observer
      ?? (process.platform === 'darwin' && invoke ? macObserver(invoke, { display: display ? Number(display) : undefined })
        : process.platform === 'linux' && (display || env.DISPLAY) ? await linuxObserver({ display: display || env.DISPLAY }) : null);
    if (obs) monitor = await new AwarenessMonitor({ client, observer: obs, intervalMs: monitorSeconds * 1000, log }).start();
    else notes.push('Desktop awareness needs a display (macOS, or Linux with DISPLAY).');
  }

  // Proactive intelligence: connectors, suggestions, notifications and the daily briefing.
  if (proactive) {
    try {
      const built = await buildConnectors(config, { resolveKey: (p) => resolveKey(p, { env }), home, redact: (t) => redactText(t).text });
      notes.push(...built.notes);
      const jobs = [];
      if (config.sync?.url) {
        // Knowledge sync across devices; merging is an owner operation in the daemon.
        try {
          syncOwner = await connect({ role: 'owner', client: { name: 'agent-host-sync' }, env });
          jobs.push(new KnowledgeSync({ owner: syncOwner, url: config.sync.url, token: await resolveKey('sync', { env }), types: config.sync.types,
            ...(fetchImpl ? { fetch: fetchImpl } : {}) }));
        } catch (e) { syncOwner?.close(); syncOwner = null; notes.push('Sync: ' + e.message); }
      }
      engine = await new ProactiveEngine({ client, connectors: built.connectors, jobs, router, config, log, ...(notify !== undefined ? { notify } : {}), ...(fetchImpl ? { fetch: fetchImpl } : {}) }).start();
    } catch (e) { notes.push('Proactive engine: ' + e.message); }
  }

  for (const w of workers) await w.start();

  // Personal intelligence: the world model, permanent objectives and the problem-solving loop.
  if (intelligence && config?.intelligence?.enabled !== false) {
    try {
      intel = await new IntelligenceEngine({ client, router, config: config?.intelligence || {}, home, log, actions }).start();
    } catch (e) { notes.push('Intelligence: ' + e.message); }
  }
  // Scheduled automations (one-time, recurring, cron): due schedules fire automation rules.
  const scheduler = schedules ? await new Scheduler({ client, log }).start() : null;

  // The owner's global stop (enforced by operatord): background engines pause with it, so no
  // model calls are spent and nothing new is proposed until the owner resumes.
  const setPaused = (v) => { for (const x of [monitor, engine, intel, scheduler]) if (x) x.paused = v; };
  setPaused(Boolean((await client.call('control.status').catch(() => null))?.halted));
  const controlSub = await client.subscribe({ types: ['control.'] }, (e) => setPaused(e.type === 'control.halted')).catch(() => null);

  // Live configuration: a changed model, routing mode, limit or key applies to the next task
  // without restarting anything. Rebuilt from the daemon's configuration (the same source the app
  // and the Chrome extension use); model state (retired models, refused keys) carries over.
  let reloading = null, again = false;
  const reload = (why) => {
    if (reloading) { again = true; return reloading; }
    reloading = (async () => {
      do {
        again = false;
        try {
          const next = await createRouter({ daemon: client, env, registry: router.registry });
          router.adopt(next);
          if (tool && !workers.some((w) => w.name === 'tool-agents') && Object.keys(router.providers).length) {
            const w = toolWorker(client, { router, home, capacity: toolCapacity, actions });
            workers.push(w);
            await w.start();
          }
          await client.call('event.publish', { type: 'host.config_applied', data: { why, revision: router.revision, mode: router.mode, providers: Object.keys(router.providers) } }).catch(() => {});
          log(`Configuration applied (${why}${router.revision != null ? `, revision ${router.revision}` : ''}).`);
        } catch (e) {
          log('Configuration reload failed: ' + e.message);
          const attempted = await client.call('config.get', {}).then((d) => d?.revision ?? null).catch(() => null);
          await client.call('event.publish', { type: 'host.config_failed', data: { why, revision: attempted, error: String(e.message).slice(0, 300) } }).catch(() => {});
        }
      } while (again);
    })().finally(() => { reloading = null; });
    return reloading;
  };
  // The app asks for fresh model lists and reports probes here: this process owns the registry file.
  const discoverFor = async (data) => {
    const doc = await readDaemonConfig(client);
    const results = await discoverModels({ registry: router.registry, keys: await resolveKeys({ env }), cfg: doc ? toRouterConfig(doc.config) : {}, env, force: true, only: Array.isArray(data?.only) ? data.only : null, ...(fetchImpl ? { fetchImpl } : {}) });
    await client.call('event.publish', { type: 'providers.discovered', data: { id: data?.id || null, results } }).catch(() => {});
    reload('providers.discovered');
  };
  const onProviderEvent = (e) => {
    const d = e.data || {};
    if (e.type === 'config.changed') return reload(e.type);
    if (e.type === 'providers.keys_changed') { if (d.provider) router.registry.clearProvider(String(d.provider)); return reload(e.type); }
    if (e.type === 'providers.discover_requested') return discoverFor(d).catch((err) => log('Model discovery failed: ' + err.message));
    if (e.type === 'providers.probed' && d.provider && d.model) {
      if (d.ok) router.registry.noteSuccess(d.provider, d.model, d.latency_ms ?? null);
      else if (d.kind) router.registry.noteFailure(d.provider, d.model, { kind: d.kind, status: d.status ?? null, message: String(d.message || ''), replacement: d.replacement || null,
        scope: d.kind === 'model_unavailable' ? 'model' : ['auth', 'quota'].includes(d.kind) ? 'provider' : 'request', cooldownMs: d.kind === 'auth' ? 6 * 3600000 : d.kind === 'quota' ? 3600000 : null });
    }
    return null;
  };
  const configSub = ownRouter && typeof router.adopt === 'function'
    ? await client.subscribe({ types: ['config.changed', 'providers.keys_changed', 'providers.discover_requested', 'providers.probed'] }, onProviderEvent).catch(() => null)
    : null;

  // The extension's browser engine plans with the app's models (one router for both interfaces).
  const modelsEndpoint = models
    ? await client.serveEndpoint(MODELS_ENDPOINT, { kind: 'models' }, modelHandler(router, { log })).catch((e) => { notes.push(`models endpoint: ${e.message}`); return null; })
    : null;

  const summary = workers.map((w) => ({ name: w.name, kinds: w.kinds, capacity: w.capacity, capabilities: w.capabilities }));
  await client.call('event.publish', { type: 'host.started', data: { pid: process.pid, workers: summary, providers: Object.keys(router.providers), notes, connectors: engine ? engine.connectors.map((c) => c.name) : null, intelligence: intel ? intel.modules.map((m) => m.name) : null, awareness: monitor ? { interval_ms: monitor.intervalMs, ...(monitor.observer.capabilities || {}) } : null } }).catch(() => {});

  let stopped = false;
  return {
    client, router, workers, pool, notes, anthropic, monitor, engine, intelligence: intel, actions, scheduler, reload,
    async stop({ graceMs = 10000 } = {}) {
      if (stopped) return;
      stopped = true;
      controlSub?.close().catch(() => {});
      configSub?.close().catch(() => {});
      await modelsEndpoint?.close().catch(() => {});
      await reloading?.catch(() => {});
      scheduler?.stop();
      monitor?.stop();
      await intel?.stop();
      await engine?.stop();
      syncOwner?.close();
      await Promise.all(workers.map((w) => w.stop({ graceMs }).catch(() => {})));
      pool?.stop();
      client.close();
    },
  };
}

async function main() {
  const env = process.env;
  // Supervised: this host's life is its daemon's. If the daemon dies, running tasks go back to the
  // queue (the daemon that replaces it takes them, or their leases expire) and this host exits;
  // during start-up there is nothing to hand back yet.
  let shutdown = null;
  if (env.OPERATOR_SUPERVISED) {
    watchParent((parent) => {
      console.log(`Operator agent host: the core that started it (pid ${parent}) is gone; ${shutdown ? 'handing tasks back and exiting' : 'exiting'}.`);
      if (shutdown) shutdown(); else process.exit(0);
    }, { parent: Number(env.OPERATOR_DAEMON_PID) || process.ppid, everyMs: int(env.OPERATOR_PARENT_CHECK_MS, 2000) });
  }
  if (!env.OPERATOR_SUPERVISED) await ensureDaemon({ env });
  let invoke;
  if (process.platform === 'darwin') {
    const { macInvoker } = await import('../desktop/bridge.js');
    const { join } = await import('node:path');
    // Same compiled helper as the panel's (it lives in the browser profile directory).
    invoke = macInvoker(env.OPERATOR_PROFILE || join(homedir(), '.operator', 'browser'));
  }
  const host = await startHost({ env, invoke });
  console.log(`Operator agent host ready: ${host.workers.map((w) => `${w.name}×${w.capacity}`).join(', ') || 'no workers'}`);
  for (const n of host.notes) console.log('  note: ' + n);
  const lost = () => process.exit(1);
  // Running tasks get a short grace period, then go back to the queue with their checkpoints
  // (inside the daemon's stop window for this process).
  let stopping = false;
  shutdown = async () => {
    if (stopping) return;
    stopping = true;
    host.client.off('closed', lost);
    await host.stop({ graceMs: int(env.OPERATOR_STOP_GRACE_MS, 3000) });
    process.exit(0);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  host.client.on('closed', lost);
}

if (isMain(import.meta.url)) {
  main().catch((e) => { console.error('Agent host failed: ' + (e.stack || e.message)); process.exit(1); });
}
