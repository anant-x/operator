// Starts Operator's core from the desktop launcher: operatord (when it is built or bundled),
// supervising the agent host. Both keep running after the browser panel closes; the next launch
// reconnects to them. Without a daemon binary the launcher keeps its in-process Autopilot.
import { readFile, rename, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { connect, daemonPaths, describeBinary, ensureDaemon, findDaemonBinary, stopDaemon } from '../../packages/daemon-client/index.js';
import { ingestRecords } from './ingest.js';

export const HOST_NAME = 'agent-host';
const HOST = fileURLToPath(new URL('./host.js', import.meta.url));

// Settings passed to the supervised host. Never keys: those come from the OS credential store
// (or the daemon's own environment) and are not written to workers.json.
const PASS = ['OPERATOR_HOME', 'OPERATOR_DAEMON_DIR', 'OPERATOR_PROFILE', 'OPERATOR_CHROMIUM', 'OPERATOR_BUNDLED_HELPER', 'OPERATOR_VIRTUAL_DISPLAYS',
  'OPERATOR_BROWSER_AGENTS', 'OPERATOR_TOOL_AGENTS', 'OPERATOR_LOCAL_MODEL_URL', 'OPERATOR_LOCAL_MODEL', 'OPERATOR_OPENAI_MODEL',
  'OPERATOR_GEMINI_MODEL', 'OPERATOR_MONITOR_SECONDS', 'OPERATOR_MONITOR_DISPLAY', 'OPERATOR_PROACTIVE', 'DISPLAY', 'PATH', 'HOME', 'LANG', 'TZ',
  // v17: notifications through the app, and the OpenAI-compatible providers' settings.
  'OPERATOR_NOTIFY_VIA', 'OPERATOR_PROVIDERS', 'OLLAMA_HOST',
  // v17.1: what browser tasks do while Chrome is not connected.
  'OPERATOR_BROWSER_FALLBACK',
  // Desktop notifications on Linux go over the session bus.
  'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR'];

export function hostSpec({ env = process.env, node = process.execPath } = {}) {
  const passEnv = {};
  for (const k of PASS) if (env[k]) passEnv[k] = env[k];
  // stop_timeout_ms: on shutdown the host hands running tasks back with their checkpoints first.
  return { name: HOST_NAME, command: node, args: [HOST], env: passEnv, restart: 'always', max_restarts: 10, enabled: true, stop_timeout_ms: 20000 };
}

/** Puts the agent host into workers.json (keeping other entries). Returns true when the file changed. */
export async function ensureWorkersFile(paths, spec) {
  const file = `${paths.dir}/workers.json`;
  let list = [];
  try { list = JSON.parse(await readFile(file, 'utf8')); } catch { /* new file */ }
  if (!Array.isArray(list)) list = [];
  const i = list.findIndex((w) => w?.name === spec.name);
  if (i >= 0 && list[i].enabled === false) return false; // the owner turned it off
  if (i >= 0 && JSON.stringify(list[i]) === JSON.stringify(spec)) return false;
  if (i >= 0) list[i] = spec; else list.push(spec);
  await mkdir(paths.dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(list, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, file);
  return true;
}

/**
 * @returns {Promise<{available:false, reason:string} | {available:true, owner:any, started:boolean, close:()=>void}>}
 */
export async function startCore({ env = process.env, spec = hostSpec({ env }), log = () => {} } = {}) {
  const paths = daemonPaths(env);
  const binary = findDaemonBinary(env);
  if (!binary) return { available: false, reason: 'operatord is not built (cargo build --release in native/operatord).' };
  const changed = await ensureWorkersFile(paths, spec);
  let { started } = await ensureDaemon({ env, paths, binary });
  let owner = await connect({ role: 'owner', client: { name: 'launcher', pid: process.pid }, env, paths });
  // A daemon left running by an earlier version of the app is replaced by this one's, after it
  // hands its running tasks back (they resume from their checkpoints).
  const want = await describeBinary(binary);
  const health = await owner.call('health');
  if (!started && want && (health.version !== want.version || (want.build !== null && String(health.build ?? '0') !== want.build))) {
    log(`Operator core ${health.version} (${health.build ?? '?'}) is not this app's ${want.version} (${want.build ?? '?'}); restarting it.`);
    await stopDaemon({ env, paths, client: owner });
    owner.close();
    ({ started } = await ensureDaemon({ env, paths, binary }));
    owner = await connect({ role: 'owner', client: { name: 'launcher', pid: process.pid }, env, paths });
  }
  // A daemon that was already running reads the new entry now; a host that had given up retries.
  const host = (await owner.call('process.list')).find((p) => p.name === HOST_NAME);
  if (!started && (changed || !host || ['failed', 'exited'].includes(host.status))) await owner.call('process.reload');
  log(`Operator core ${started ? 'started' : 'connected'} (${paths.socket}).`);
  return { available: true, owner, started, close: () => owner.close() };
}

// What the side panel may do with the owner's credentials. Everything else (shutdown, rule
// removal by agents, raw memory merges…) stays out of the page's reach.
export const PANEL_METHODS = new Set([
  'health', 'process.list', 'metrics.summary', 'briefing',
  'task.create', 'task.create_graph', 'task.list', 'task.get', 'task.cancel',
  'approval.list', 'approval.get', 'approval.decide',
  'authz.rules.list', 'authz.rules.add', 'authz.rules.remove',
  'automation.list', 'automation.add', 'automation.remove', 'automation.set_enabled',
  'item.list', 'item.accept', 'item.update', 'item.upsert',
  'memory.search', 'memory.get', 'memory.stats', 'memory.correct', 'memory.forget', 'memory.import',
  'journal.list', 'event.list', 'conversation.list', 'conversation.get', 'awareness.dom',
  'connector.ingest', 'briefing.request', 'kv.get',
  // Life: the world model, objectives, problems, skills and outcomes (the owner's view and controls).
  'world.overview', 'world.search', 'world.get', 'world.upsert', 'world.forget',
  'objective.list', 'objective.upsert', 'objective.remove',
  'problem.list', 'problem.get', 'problem.dismiss', 'problem.reopen',
  'skill.list', 'skill.get', 'skill.set_status', 'outcomes.summary',
  // Connectors Operator built: the owner sees what each operation may do and alone enables one.
  'connector.list', 'connector.get', 'connector.set_status',
  'intel.ask', 'intel.decide',
]);
// The only stored values the panel reads.
const PANEL_KV = new Set(['briefing:latest', 'proactive:status', 'intel:status', 'intel:calibration']);

// The native workspace (v17) sees what the panel sees, plus the owner's global stop, the
// journal and event history for execution receipts, workers, and automation proposals.
export const WORKSPACE_METHODS = new Set([...PANEL_METHODS,
  'control.status', 'control.halt', 'control.resume', 'worker.list', 'task.wait', 'automation.propose', 'approval.get', 'metrics.for_task',
]);
const WORKSPACE_KV = new Set([...PANEL_KV, 'schedules']);

/**
 * One call from the owner's interface to the daemon. `allow` is the interface's method list.
 * Values the interface sends are bounded here; the daemon checks them again.
 */
export async function coreCall(core, method, params = {}, { importMemory, allow = PANEL_METHODS, kv = PANEL_KV } = {}) {
  if (!core?.available) throw Error(core?.reason || 'Operator core is not running.');
  if (!allow.has(method)) throw Error(`${method} is not available here.`);
  params = params && typeof params === 'object' ? params : {};
  if (method === 'memory.import') return importMemory ? importMemory(core.owner, params.records || []) : { imported: 0 };
  if (method === 'awareness.dom') {
    // The active browser tab, fused with what the desktop monitor sees. Address and title only.
    const url = String(params.url || '').slice(0, 500);
    if (!/^https?:\/\//i.test(url)) return { ok: false };
    return core.owner.call('event.publish', { type: 'screen.dom', data: { url, title: String(params.title || '').slice(0, 200) } });
  }
  if (method === 'connector.ingest') return ingestRecords(core.owner, String(params.source || ''), params.records);
  if (method === 'briefing.request') return core.owner.call('event.publish', { type: 'briefing.requested', data: {} });
  // Questions and decisions go to the intelligence engine; its answer arrives as an intel.answer event.
  if (method === 'intel.ask') {
    return core.owner.call('event.publish', { type: 'intel.ask', data: { id: String(params.id || '').slice(0, 64), question: String(params.question || '').slice(0, 2000) } });
  }
  if (method === 'intel.decide') {
    const list = (v, n) => (Array.isArray(v) ? v.slice(0, n).map((x) => String(x).slice(0, 200)) : []);
    return core.owner.call('event.publish', { type: 'intel.decide', data: { question: String(params.question || '').slice(0, 500), options: list(params.options, 8),
      criteria: list(params.criteria, 8), context: String(params.context || '').slice(0, 1500) } });
  }
  if (method === 'world.upsert') return core.owner.call('world.upsert', { ...params, source: 'owner' });
  if (method === 'kv.get') {
    if (!kv.has(params.key)) throw Error('That value is not available here.');
    return core.owner.call('kv.get', { key: params.key });
  }
  return core.owner.call(method, params);
}

/**
 * The page binding `operatorCore(method, params)` for the dedicated side panel only. Browser
 * memory sent through `memory.import` is merged into the daemon's knowledge base.
 */
export function coreBridge(panel, url, core, { importMemory } = {}) {
  return async ({ page, frame }, method, params = {}) => {
    if (page !== panel || frame !== panel.mainFrame() || frame.url() !== url) throw Error('Dedicated Operator panel only.');
    if (core?.available && !PANEL_METHODS.has(method)) throw Error(`${method} is not available to the panel.`);
    if (core?.available && method === 'kv.get' && !PANEL_KV.has(params?.key)) throw Error('That value is not available to the panel.');
    return coreCall(core, method, params, { importMemory });
  };
}

/** The native workspace's calls (v17): the same rules with the workspace's wider list. */
export function workspaceCall(core, method, params, { importMemory } = {}) {
  return coreCall(core, method, params, { importMemory, allow: WORKSPACE_METHODS, kv: WORKSPACE_KV });
}
