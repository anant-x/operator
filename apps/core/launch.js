// Starts Operator's core from the desktop launcher: operatord (when it is built or bundled),
// supervising the agent host. Both keep running after the browser panel closes; the next launch
// reconnects to them. Without a daemon binary the launcher keeps its in-process Autopilot.
import { readFile, rename, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, daemonPaths, describeBinary, ensureDaemon, findDaemonBinary, isNewer, isRunning, stopDaemon } from '../../packages/daemon-client/index.js';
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

/**
 * Reads workers.json and checks each entry against the disk: a worker whose program or script
 * no longer exists (an app copy that was moved, replaced or translocated) would only crash-loop.
 * A file that does not parse is kept as workers.json.corrupt-<time> rather than overwritten.
 * Returns {list, exists, corrupt, preserved?, problems: [{name, problem, path}]}.
 */
export async function checkWorkersFile(paths) {
  const file = `${paths.dir}/workers.json`;
  let text = null;
  try { text = await readFile(file, 'utf8'); } catch { return { list: [], exists: false, corrupt: false, problems: [] }; }
  let list;
  try { list = JSON.parse(text); } catch { list = null; }
  if (!Array.isArray(list)) {
    const preserved = `${file}.corrupt-${Date.now()}`;
    await copyFile(file, preserved).catch(() => {});
    return { list: [], exists: true, corrupt: true, preserved, problems: [{ name: null, problem: 'workers.json does not parse', path: file }] };
  }
  const problems = [];
  for (const w of list) {
    if (!w || typeof w !== 'object' || !w.name) { problems.push({ name: null, problem: 'entry without a name', path: file }); continue; }
    if (w.enabled === false) continue;
    if (typeof w.command === 'string' && isAbsolute(w.command) && !existsSync(w.command)) problems.push({ name: w.name, problem: 'program missing', path: w.command });
    const script = Array.isArray(w.args) ? w.args.find((a) => typeof a === 'string' && isAbsolute(a) && /\.(m?js|cjs)$/.test(a)) : null;
    if (script && !existsSync(script)) problems.push({ name: w.name, problem: 'script missing', path: script });
    if (/\/AppTranslocation\/|^\/Volumes\//.test(`${w.command} ${script || ''}`)) problems.push({ name: w.name, problem: 'points into a temporary copy of the app', path: w.command });
  }
  return { list, exists: true, corrupt: false, problems };
}

/** Puts the agent host into workers.json (keeping other entries). Returns true when the file changed. */
export async function ensureWorkersFile(paths, spec) {
  const file = `${paths.dir}/workers.json`;
  const { list } = await checkWorkersFile(paths); // a corrupt file is preserved before it is replaced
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
 * Starts or connects to Operator's core.
 *
 * Which daemon runs is decided by version, never by who launched last (v16 to v17.1 replaced any
 * daemon that differed from their own, so two installed copies kept replacing each other):
 *   - none running, or a hung / unreachable one: start this app's (a hung holder is verified and
 *     taken over by `operatord run --takeover`);
 *   - an older one: stop it gracefully (with verified escalation) and start this app's;
 *   - the same version: keep it;
 *   - a newer one: keep it, and leave its workers alone. This copy is outdated (`relation:
 *     'newer_running'`) and says so instead of downgrading the core.
 * `mayOwn: false` (a non-canonical copy while the canonical app exists) connects without
 * rewriting workers.json or registering as the owning app.
 * @returns {Promise<{available:false, reason:string, code?:string, inspect?:any} |
 *   {available:true, owner:any, started:boolean, relation:string, daemon:any, recovered?:any, close:()=>void}>}
 */
export async function startCore({ env = process.env, spec = hostSpec({ env }), log = () => {}, mayOwn = true } = {}) {
  const paths = daemonPaths(env);
  const binary = findDaemonBinary(env);
  if (!binary) return { available: false, reason: 'operatord is not built (cargo build --release in native/operatord).' };
  const want = await describeBinary(binary);
  const client = { name: 'launcher', pid: process.pid, ...(want?.version ? { version: want.version } : {}), ...(want?.build ? { build: want.build } : {}) };
  const integrity = await checkWorkersFile(paths);
  if (integrity.corrupt) log(`workers.json did not parse; kept a copy at ${integrity.preserved} and wrote a fresh one.`);
  for (const p of integrity.problems) if (p.name) log(`Worker ${p.name}: ${p.problem} (${p.path}).`);
  let changed = false;
  // Written before a start so the supervisor reads it at once.
  if (mayOwn && !(await isRunning({ paths, timeoutMs: 2000 }))) changed = await ensureWorkersFile(paths, spec);
  let ensured;
  try { ensured = await ensureDaemon({ env, paths, binary }); }
  catch (e) { return { available: false, reason: e.message, code: e.code, inspect: e.inspect }; }
  let { started } = ensured;
  if (ensured.recovered) log(`Operator core was ${ensured.recovered.from} (pid ${ensured.recovered.holder ?? '?'}); replaced it.`);
  let owner = await connect({ role: 'owner', client, env, paths });
  let daemon = await owner.call('health');
  let relation = 'same';
  if (want && isNewer(want.version, want.build, daemon.version, daemon.build)) relation = 'older_running';
  else if (want && isNewer(daemon.version, daemon.build, want.version, want.build)) relation = 'newer_running';
  if (relation === 'older_running' && !started && mayOwn) {
    log(`Operator core ${daemon.version} (build ${daemon.build ?? '?'}) is older than this app's ${want.version} (build ${want.build ?? '?'}); replacing it.`);
    try { await stopDaemon({ env, paths, client: owner, binary }); }
    catch (e) { owner.close(); return { available: false, reason: e.message, code: e.code }; }
    owner.close();
    changed = await ensureWorkersFile(paths, spec);
    try { ({ started } = await ensureDaemon({ env, paths, binary })); }
    catch (e) { return { available: false, reason: e.message, code: e.code, inspect: e.inspect }; }
    owner = await connect({ role: 'owner', client, env, paths });
    daemon = await owner.call('health');
    relation = 'replaced_older';
  }
  if (relation === 'newer_running') {
    log(`A newer Operator core ${daemon.version} (build ${daemon.build ?? '?'}) is running; this copy (${want.version}) is outdated and leaves it and its workers as they are.`);
    return { available: true, owner, started: false, relation, daemon, mayOwn: false, close: () => owner.close() };
  }
  if (mayOwn) {
    // Re-checked right before the reload, so a worker never restarts from a path that is gone.
    changed = (await ensureWorkersFile(paths, spec)) || changed;
    const host = (await owner.call('process.list')).find((p) => p.name === HOST_NAME);
    if (!started && (changed || !host || ['failed', 'exited'].includes(host.status))) await owner.call('process.reload');
    const register = () => owner.call('app.register', {
      version: want?.version, build: want?.build ?? undefined, pid: process.pid,
      ...(env.OPERATOR_APP_BUNDLE ? { path: env.OPERATOR_APP_BUNDLE } : {}), ...(env.OPERATOR_APP_EXECUTABLE ? { executable: env.OPERATOR_APP_EXECUTABLE } : {}),
      ...(env.OPERATOR_CHANNEL ? { channel: env.OPERATOR_CHANNEL } : {}),
    }).catch(() => null); // a daemon from before v18 does not know app.register
    await register();
    owner.on('connected', register); // the registration belongs to the connection: renew it after a reconnect
  }
  log(`Operator core ${started ? 'started' : 'connected'} (${paths.socket}).`);
  return { available: true, owner, started, relation, daemon, mayOwn, recovered: ensured.recovered, close: () => owner.close() };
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
