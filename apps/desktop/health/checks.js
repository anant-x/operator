// Health checks: each turns facts Operator gathered (from the installation manager, operatord,
// the Chrome connector, the provider registry, the updater, the disk) into issues the owner can
// act on. Nothing here is estimated or simulated: a fact that could not be read makes the
// component `unknown`, never `ok`.
//
// An issue: { code, component, severity: error|warning|info, what, cause, evidence[],
//   automatic (Operator can repair it without asking), owner_action, ladder: [repair ids] }.
// The engine adds the diagnostic id, the next repair and the recovery history.

import { TASK_ADVICE } from '../../../packages/daemon-client/recovery.js';

export const COMPONENTS = Object.freeze(['installation', 'core', 'agents', 'tasks', 'chrome', 'providers', 'config', 'updates', 'storage', 'permissions']);
export const COMPONENT_LABELS = Object.freeze({
  installation: 'Installation', core: 'Background service', agents: 'Agents', tasks: 'Tasks', chrome: 'Chrome connection', providers: 'AI providers',
  config: 'Shared settings', updates: 'Updates', storage: 'Disk space', permissions: 'macOS permissions',
});

const issue = (component, code, severity, what, { cause = '', evidence = [], owner_action = '', ladder = [], automatic = null, data } = {}) => ({
  code: `${component}.${code}`, component, severity, what, cause, evidence: evidence.filter(Boolean).map((e) => String(e).slice(0, 400)),
  owner_action, ladder, automatic, ...(data ? { data } : {}),
});

// ---- installation -----------------------------------------------------------------------------

const INSTALL_CAUSES = {
  translocated: 'macOS runs apps opened straight from Downloads from a hidden temporary copy (App Translocation) until they are moved.',
  disk_image: 'The app was opened inside the disk image instead of being copied to Applications.',
  not_canonical: 'More than one copy of Operator is on this Mac; this one is not the installed copy.',
  newer_than_installed: 'A newer version was downloaded but not installed in Applications.',
  not_in_applications: 'Operator was opened from a folder other than Applications.',
  duplicate: 'An older copy of Operator is still on this Mac.',
  duplicate_running: 'Two copies of Operator are running at the same time.',
  other_instance: 'Two copies of Operator are running at the same time.',
  stale_record: 'The app was moved or replaced after Operator recorded where it is installed.',
  launch_agent: 'Open at login still points at a copy that was moved, replaced or deleted.',
  rosetta: 'The app was set to open using Rosetta, or an Intel build was installed.',
  integrity: 'Files inside the app are missing or its signature does not verify (an interrupted copy or a damaged download).',
};
const INSTALL_LADDER = { stale_record: ['install.record'], launch_agent: ['install.launch_agent'] };

export function checkInstallation(state) {
  if (state == null) return { status: 'unknown', summary: 'Not running from an app bundle (development checkout).', issues: [] };
  if (state.error) return { status: 'unknown', summary: `The installation could not be checked: ${state.error}`, issues: [] };
  const issues = (state.problems || []).map((p) => issue('installation', p.id, p.severity || 'warning', p.summary, {
    cause: INSTALL_CAUSES[p.id] || '', evidence: p.evidence || [], owner_action: p.owner_action || p.repair?.label || '',
    ladder: INSTALL_LADDER[p.id] || (p.repair ? [`install.${p.repair.id}`] : []), automatic: Boolean(p.repair?.automatic),
    data: p.repair ? { target: p.repair.target ?? null, consequential: Boolean(p.repair.consequential), label: p.repair.label } : undefined,
  }));
  return { status: statusOf(issues), summary: issues.length ? `${issues.length} installation problem${issues.length === 1 ? '' : 's'}` : `Installed at ${state.canonical || state.self?.path || 'this location'}`, issues };
}

// ---- core (operatord) ------------------------------------------------------------------------

const VERDICT = {
  not_running: ['Operator\'s background service is not running.', 'It was stopped, crashed, or never started on this login.', true],
  stale_socket: ['Operator\'s background service is not running.', 'An earlier run ended without cleaning up its socket file.', true],
  hung: ['Operator\'s background service is not answering.', 'A running operatord holds its lock but does not respond (it may be stuck or suspended).', true],
  unreachable: ['Operator\'s background service is not answering.', 'operatord is running but its socket does not answer.', true],
  unreachable_unverified: ['Operator\'s background service is not answering.', 'A socket exists but nothing answered, and this build cannot identify its owner.', true],
  starting: ['Operator\'s background service is starting.', 'It was just started.', false],
  stopping: ['Operator\'s background service is shutting down.', 'It was asked to stop (an update, or Quit).', true],
  foreign_holder: ['Another program holds Operator\'s background service folder.', 'A process that is not operatord holds the lock file; Operator never stops programs it cannot identify.', false],
  foreign_listener: ['Another program is listening on Operator\'s socket.', 'A process that is not operatord created the socket; Operator never stops programs it cannot identify.', false],
};

export function checkCore(core) {
  if (!core) return { status: 'unknown', summary: 'Not checked.', issues: [] };
  if (!core.available) {
    const v = core.inspect?.verdict || 'not_running';
    const [what, cause, auto] = VERDICT[v] || ['Operator\'s background service is unavailable.', core.reason || 'Unknown.', false];
    const foreign = v.startsWith('foreign');
    const i = issue('core', v === 'starting' ? 'starting' : 'unavailable', v === 'starting' ? 'info' : 'error', what, {
      cause, evidence: [core.reason, core.inspect?.summary, ...(core.inspect?.evidence || [])],
      owner_action: foreign ? 'Quit the program named in the evidence, or restart the Mac, then open Operator again.' : auto ? '' : 'Wait a few seconds; if it persists, export a diagnostic report.',
      ladder: auto && core.mayOwn !== false ? ['core.start'] : [], automatic: auto && core.mayOwn !== false, data: { verdict: v },
    });
    return { status: v === 'starting' ? 'degraded' : 'failed', summary: what, issues: [i] };
  }
  const h = core.health || {};
  const issues = [];
  if (core.relation === 'newer_running') {
    issues.push(issue('core', 'newer_running', 'warning', `A newer Operator core (${h.version}) is running; this copy is outdated.`, {
      cause: 'A newer copy of Operator started the background service.', evidence: [`core ${h.version} build ${h.build ?? '?'}`],
      owner_action: 'Use the newest installed Operator. This copy leaves the newer core alone.', ladder: ['install.open_canonical'], automatic: false,
    }));
  }
  if (h.safe_mode?.on) {
    issues.push(issue('core', 'safe_mode', 'error', 'Operator\'s background service started in safe mode: agents and automations are off.', {
      cause: h.safe_mode.reason || 'It was started with --safe-mode after repeated failures.', evidence: [JSON.stringify(h.safe_mode).slice(0, 300)],
      owner_action: 'Review recent failures in the Health Center, then leave safe mode.', ladder: ['core.leave_safe_mode'], automatic: false,
    }));
  }
  if (h.schema != null && h.schema_supported != null && h.schema !== h.schema_supported) {
    issues.push(issue('core', 'schema', 'error', 'The database version does not match this background service.', {
      cause: 'An update or downgrade did not finish migrating the database.', evidence: [`schema ${h.schema}, supported ${h.schema_supported}`],
      owner_action: 'Install the latest Operator; the database is backed up before every migration.', automatic: false,
    }));
  }
  if (h.halted) {
    issues.push(issue('core', 'halted', 'info', 'Operator is stopped: no task runs until you resume.', {
      cause: 'You (or an emergency stop) halted Operator.', owner_action: 'Press Resume when you want tasks to run again.', automatic: false,
    }));
  }
  return { status: statusOf(issues), summary: issues.find((x) => x.severity !== 'info')?.what || `Running ${h.version ?? ''}${h.build ? ` (build ${h.build})` : ''}`.trim(), issues };
}

// ---- agents (the agent host and its workers) -------------------------------------------------

export function checkAgents(core, { now = Date.now(), logTail = [] } = {}) {
  if (!core?.available) return { status: 'unknown', summary: 'Waiting for the background service.', issues: [] };
  const procs = core.health?.processes || [];
  const host = procs.find((p) => p.name === 'agent-host');
  const issues = [];
  const own = core.mayOwn !== false && core.relation !== 'newer_running';
  if (!host) {
    if (own) issues.push(issue('agents', 'missing', 'error', 'The agent host is not configured to run.', {
      cause: 'workers.json has no agent-host entry (it was removed, or written by another copy of Operator).', evidence: ['process.list has no agent-host'],
      ladder: ['agents.reload'], automatic: true,
    }));
  } else if (host.status === 'failed') {
    issues.push(issue('agents', 'failed', 'error', 'The agent host stopped and is not being restarted.', {
      cause: host.error === 'restarted too often' ? 'It crashed repeatedly within a minute of starting.' : host.error || 'It failed to start.',
      evidence: [`status ${host.status}${host.code != null ? `, exit ${host.code}` : ''}${host.signal ? `, signal ${host.signal}` : ''}, ${host.restarts ?? 0} restarts`, ...logTail.slice(-8)],
      owner_action: 'If restarting does not help, export a diagnostic report: the agent log shows why it exits.', ladder: own ? ['agents.reload', 'core.restart'] : [], automatic: own,
    }));
  } else if (['restarting', 'exited'].includes(host.status)) {
    issues.push(issue('agents', 'restarting', 'warning', 'The agent host exited and is restarting.', {
      cause: host.signal ? `It was stopped by signal ${host.signal}.` : `It exited with code ${host.code ?? '?'}.`, evidence: [`${host.restarts ?? 0} restarts`, ...logTail.slice(-4)],
      owner_action: '', automatic: false,
    }));
  } else if (host.status === 'stopped') {
    issues.push(issue('agents', 'stopped', 'warning', 'The agent host is stopped.', { cause: 'It was stopped or disabled.', ladder: own ? ['agents.reload'] : [], automatic: false, owner_action: 'Restart the agents.' }));
  }
  const running = host?.status === 'running';
  const uptime = running && host.started_at ? now - host.started_at : 0;
  return { status: statusOf(issues), summary: running ? `Agent host running${uptime ? ` for ${Math.round(uptime / 60000)} min` : ''}` : issues[0]?.what || 'Not running', issues };
}

// ---- tasks: failure knowledge and resources ---------------------------------------------------

// Failures a retry cannot fix, grouped by kind from the core's task.failed events (the worker
// classifies each one, packages/daemon-client/recovery.js). Transient kinds that end up here
// waited through every retry (about two hours) first.
const OWNER_KINDS = new Set(['auth', 'quota', 'model_unavailable', 'budget', 'no_model', 'uncertain_action', 'not_authorized', 'context_length', 'content_policy', 'bad_request']);
const WAIT_KINDS = new Set(['network', 'timeout', 'rate_limit', 'overloaded', 'server', 'sleep', 'chrome_disconnected', 'core_restarted']);

/**
 * @param {{events?: Array<{type:string, at:number, task_id:string, data:any}>, pressure?: {level:string, detail?:string}, windowMs?: number, error?: string}} facts
 */
export function checkTasks(facts, { now = Date.now() } = {}) {
  if (!facts || facts.error) return { status: 'unknown', summary: facts?.error ? `Task history unavailable: ${facts.error}` : 'Waiting for the background service.', issues: [] };
  const windowMs = facts.windowMs || 86400000;
  const recent = (facts.events || []).filter((e) => e.at >= now - windowMs);
  const issues = [];
  // The latest event of each task says where it stands.
  const latest = new Map();
  for (const e of recent) if (e.task_id) latest.set(e.task_id, e);
  const failed = [...latest.values()].filter((e) => e.type === 'task.failed');
  const completed = [...latest.values()].filter((e) => e.type === 'task.completed').length;
  const waiting = [...latest.values()].filter((e) => e.type === 'task.retry_scheduled' && e.data?.transient);
  const groups = new Map();
  for (const e of failed) {
    const kind = e.data?.failure_kind || 'unknown';
    const g = groups.get(kind) || { kind, tasks: [], last: e };
    g.tasks.push(e.task_id);
    if (e.at >= g.last.at) g.last = e;
    groups.set(kind, g);
  }
  const hours = Math.round(windowMs / 3600000);
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  for (const g of [...groups.values()].sort((a, b) => b.tasks.length - a.tasks.length)) {
    const advice = TASK_ADVICE[g.kind] || TASK_ADVICE.unknown;
    const evidence = [`${plural(g.tasks.length, 'task')} in the last ${hours} h: ${g.tasks.slice(0, 5).join(', ')}${g.tasks.length > 5 ? ', …' : ''}`, `latest: ${String(g.last.data?.error || '').slice(0, 240)}`];
    const data = { kind: g.kind, tasks: g.tasks.slice(0, 20) };
    if (OWNER_KINDS.has(g.kind)) {
      issues.push(issue('tasks', `failed_${g.kind}`, ['auth', 'quota', 'budget', 'no_model', 'uncertain_action'].includes(g.kind) ? 'warning' : 'info',
        `${plural(g.tasks.length, 'task')} failed: ${advice.what.replace(/\.$/, '')}.`, { cause: advice.what, evidence, owner_action: advice.action, automatic: false, data }));
    } else if (WAIT_KINDS.has(g.kind)) {
      const retries = g.last.data?.transient_retries;
      issues.push(issue('tasks', `gave_up_${g.kind}`, 'warning', `${plural(g.tasks.length, 'task')} gave up after waiting${retries ? ` through ${retries} retries` : ''}: ${advice.what.replace(/\.$/, '').toLowerCase()}.`, {
        cause: 'Operator retried automatically, waiting longer each time, and stopped at its limit so a task cannot wait forever.', evidence, owner_action: `${advice.action} Then retry the task${g.tasks.length === 1 ? '' : 's'} from Tasks.`, automatic: false, data,
      }));
    } else if (g.tasks.length >= 3) {
      issues.push(issue('tasks', `failed_${g.kind}`, 'info', `${plural(g.tasks.length, 'task')} failed with errors Operator could not classify.`, {
        cause: 'The same kind of failure repeated.', evidence, owner_action: TASK_ADVICE.unknown.action, automatic: false, data,
      }));
    }
  }
  if (waiting.length) {
    const kinds = [...new Set(waiting.map((e) => e.data?.kind).filter(Boolean))];
    issues.push(issue('tasks', 'waiting', 'info', `${plural(waiting.length, 'task')} waiting to retry automatically (${kinds.map((k) => (TASK_ADVICE[k]?.what || k).replace(/\.$/, '').toLowerCase()).join('; ')}).`, {
      cause: 'A temporary problem interrupted them; they do not use up their attempts while they wait.', evidence: waiting.slice(0, 5).map((e) => `${e.task_id}: retry ${e.data?.transient_retries ?? '?'} in ${Math.round((e.data?.retry_in_ms || 0) / 1000)} s`), owner_action: '', automatic: true,
      data: { tasks: waiting.map((e) => e.task_id).slice(0, 20), kinds },
    }));
  }
  const p = facts.pressure;
  if (p?.level === 'critical') {
    issues.push(issue('tasks', 'memory_critical', 'warning', 'The Mac is critically low on memory: agents start no new tasks until it eases.', {
      cause: 'macOS reports critical memory pressure. Running tasks continue.', evidence: [p.detail], owner_action: 'Quit apps or close Chrome tabs you do not need.', automatic: true,
    }));
  } else if (p?.level === 'warn') {
    issues.push(issue('tasks', 'memory_pressure', 'info', 'The Mac is under memory pressure: agents run one task at a time until it eases.', {
      cause: 'macOS reports memory pressure (yellow in Activity Monitor).', evidence: [p.detail], owner_action: '', automatic: true,
    }));
  }
  const summary = `${completed} completed, ${failed.length} failed${waiting.length ? `, ${waiting.length} waiting to retry` : ''} in the last ${hours} h`;
  return { status: statusOf(issues), summary, issues };
}

// ---- Chrome ----------------------------------------------------------------------------------

const CHROME = {
  not_set_up: ['info', 'Connect Chrome once: Operator works in your everyday Chrome through its extension.', ['chrome.connect'], false],
  manifest_missing: ['error', null, ['chrome.repair', 'chrome.repair_pair'], true],
  manifest_wrong: ['error', null, ['chrome.repair', 'chrome.repair_pair'], true],
  launcher_broken: ['error', null, ['chrome.repair', 'chrome.repair_pair'], true],
  extension_outdated: ['warning', null, ['chrome.repair'], true],
  waiting_for_extension: ['warning', null, ['chrome.repair_pair'], false],
  extension_disconnected: ['info', null, ['chrome.repair_pair'], false],
  stale: ['warning', null, ['chrome.repair_pair'], false],
  core_unreachable: ['error', null, ['core.start'], false],
};
const CHROME_CAUSE = {
  manifest_missing: 'Chrome\'s connection file for Operator is missing (removed by an uninstaller, a cleanup tool, or never written).',
  manifest_wrong: 'Chrome\'s connection file points at another copy of Operator or allows another extension.',
  launcher_broken: 'The program Chrome starts could not find a usable Operator app (moved, deleted or translocated).',
  extension_outdated: 'The extension Chrome loaded is older than this app.',
  waiting_for_extension: 'The extension has not connected since Chrome was connected: it may not be loaded, or Chrome is closed.',
  extension_disconnected: 'Chrome is closed, or the extension is turned off.',
  stale: 'The extension stopped answering heartbeats (Chrome suspended or the host is stuck).',
  core_unreachable: 'The Chrome host started but could not reach Operator\'s background service.',
};

export function checkChrome(state) {
  if (!state) return { status: 'unknown', summary: 'Not checked.', issues: [] };
  if (state.error) return { status: 'unknown', summary: `Chrome could not be checked: ${state.error}`, issues: [] };
  if (state.state === 'connected') return { status: 'ok', summary: state.what || 'Connected', issues: [] };
  const [severity, , ladder, automatic] = CHROME[state.state] || ['warning', null, ['chrome.repair_pair'], false];
  const probe = state.probe;
  const i = issue('chrome', state.state, severity, state.what || state.state, {
    cause: CHROME_CAUSE[state.state] || '', automatic,
    evidence: [...new Set([...(state.evidence || []), ...(state.manifests || []).filter((m) => !m.ok).map((m) => `${m.file}: ${m.problem}`)])],
    owner_action: state.action || '', ladder,
  });
  if (probe && !probe.ok) i.evidence.push(`launcher check: ${probe.code || probe.stage || 'failed'}: ${String(probe.message || '').slice(0, 200)}`);
  return { status: statusOf([i]), summary: i.what, issues: [i] };
}

// ---- providers -------------------------------------------------------------------------------

const PROVIDER_SEVERITY = { auth: 'error', quota: 'error', no_credit: 'error', model_unavailable: 'warning', network: 'warning', rate_limit: 'info', overloaded: 'info', server: 'info', timeout: 'info' };

// The registry keeps a failed model-list read as {kind, message, status, at}; issues carry text.
function errorText(e) {
  if (!e) return '';
  if (typeof e === 'string') return e;
  return `${e.message || e.kind || 'unknown error'}${e.status ? ` (HTTP ${e.status})` : ''}`;
}

export function checkProviders(status, { now = Date.now(), staleMs = 7 * 86400000 } = {}) {
  if (!status) return { status: 'unknown', summary: 'Not checked.', issues: [] };
  if (status.error) return { status: 'unknown', summary: `Providers could not be checked: ${status.error}`, issues: [] };
  const list = status.providers || [];
  const configured = list.filter((p) => p.key === 'configured' || (p.id === 'local' && p.enabled));
  const issues = [];
  if (!configured.length) {
    issues.push(issue('providers', 'none', 'error', 'No AI provider is set up.', {
      cause: 'No API key is stored in the keychain or environment.', owner_action: 'Add an API key for Gemini, OpenAI or Anthropic in Connections.', automatic: false,
    }));
  }
  for (const p of configured) {
    if (p.problem && p.problem.kind !== 'no_key') {
      issues.push(issue('providers', `${p.id}.${p.problem.kind}`, PROVIDER_SEVERITY[p.problem.kind] || 'warning', `${p.label}: ${p.problem.what || p.problem.kind}`, {
        cause: p.blocked?.reason || errorText(p.discovery_error), evidence: [`key ${p.key_source || p.key}`, `reachable ${p.reachable}`, `authenticated ${p.authenticated}`, p.model?.id ? `model ${p.model.id}: ${p.model.available}` : null, p.blocked ? `cooling down until ${new Date(p.blocked.until).toISOString()}` : null],
        owner_action: p.problem.action || '', automatic: ['rate_limit', 'overloaded', 'server', 'timeout'].includes(p.problem.kind), data: { provider: p.id },
      }));
    } else if (p.id !== 'local' && (!p.discovered_at || now - p.discovered_at > staleMs)) {
      issues.push(issue('providers', `${p.id}.not_discovered`, 'info', `${p.label}: the list of models has not been checked${p.discovered_at ? ' this week' : ' yet'}.`, {
        cause: 'Operator reads each provider\'s model list (a free request) to pick current models.', ladder: ['providers.discover'], automatic: true, data: { provider: p.id },
      }));
    }
  }
  const usable = configured.filter((p) => !p.problem || ['rate_limit', 'overloaded', 'server', 'timeout'].includes(p.problem.kind));
  if (configured.length && !usable.length) {
    issues.unshift(issue('providers', 'none_usable', 'error', 'None of the configured AI providers can be used right now.', {
      cause: 'Every configured provider has a key, quota or model problem.', evidence: configured.map((p) => `${p.id}: ${p.problem?.kind}`), owner_action: 'Fix one of the providers below.', automatic: false,
    }));
  }
  return { status: statusOf(issues), summary: usable.length ? `${usable.map((p) => p.label).join(', ')} ready${status.mode ? ` (${status.mode.replace(/_/g, ' ')})` : ''}` : issues[0]?.what || 'Not set up', issues };
}

// ---- shared configuration --------------------------------------------------------------------

export function checkConfig(cfg) {
  if (!cfg) return { status: 'unknown', summary: 'Waiting for the background service.', issues: [] };
  const issues = [];
  if (cfg.error) issues.push(issue('config', 'unreadable', 'error', 'The shared settings could not be read.', { cause: cfg.error, owner_action: 'Export a diagnostic report.', automatic: false }));
  else if (!cfg.revision && cfg.fileExists) issues.push(issue('config', 'not_migrated', 'warning', 'Model settings are still only in the old settings file.', {
    cause: 'Moving them into the shared settings did not finish.', evidence: ['providers.json present, shared revision 0'], ladder: ['config.migrate'], automatic: true,
  }));
  const failed = cfg.host?.type === 'host.config_failed' && cfg.host.revision >= (cfg.revision || 0);
  if (failed) issues.push(issue('config', 'not_applied', 'error', `The agents could not apply settings revision ${cfg.host.revision}.`, {
    cause: cfg.host.error || 'The agent host refused the settings.', evidence: [`revision ${cfg.revision}`, cfg.host.error], owner_action: 'Check the model settings in Connections.', ladder: ['agents.reload'], automatic: true,
  }));
  const applied = cfg.host?.type === 'host.config_applied' ? cfg.host.revision : null;
  return { status: statusOf(issues), summary: issues[0]?.what || `Revision ${cfg.revision || 0}${applied != null ? `, applied by the agents (${applied})` : ''}`, issues };
}

// ---- updates ---------------------------------------------------------------------------------

export function checkUpdates(st) {
  if (!st) return { status: 'unknown', summary: 'Not checked.', issues: [] };
  const issues = [];
  if (st.disabled) issues.push(issue('updates', 'disabled', 'info', `Automatic updates are off: ${st.disabled}`, { cause: String(st.disabled), automatic: false }));
  const b = st.blocked;
  if (st.state === 'blocked' && b) {
    // Never "up to date" while a newer release is blocked: say which, why, and what can be done.
    if (b.can_retry) {
      issues.push(issue('updates', 'blocked_temporary', 'warning', `Operator ${b.version} is available but could not be installed yet.`, {
        cause: `${String(b.reason)}${b.attempts ? ` (failed ${b.attempts} times; automatic retries have stopped)` : ''}`, evidence: [`${b.stage}: ${b.code}`],
        owner_action: 'Press Retry Update. If it fails again, Repair Updater clears leftovers and tries once more; export a diagnostic report if it still fails.',
        ladder: ['updates.retry', 'updates.repair'], automatic: false,
      }));
    } else {
      issues.push(issue('updates', 'blocked_permanent', 'warning', `Operator ${b.version} is available but blocked on this Mac.`, {
        cause: String(b.reason), evidence: [`${b.stage}: ${b.code}`],
        owner_action: b.code === 'owner_rollback' ? 'You went back from this version; Operator offers the next release when it is published.'
          : 'Operator keeps the current version and offers the next release. This release failed a security or integrity check, so it is not retried; export a diagnostic report if you think that is wrong.',
        automatic: false,
      }));
    }
  } else if (st.state === 'waiting' && st.waiting) {
    const disk = /disk space/i.test(st.waiting);
    issues.push(issue('updates', disk ? 'disk' : 'busy', disk ? 'warning' : 'info', disk ? `Operator ${st.available?.version || 'update'} is waiting for disk space.` : 'Another copy of Operator is working on this update.', {
      cause: String(st.waiting), evidence: [String(st.waiting)],
      owner_action: disk ? 'Free some disk space; the update continues when there is room (Operator never deletes your files to make room).' : 'Quit the other copy of Operator so only the installed one runs.',
      ladder: disk ? ['updates.check'] : ['updates.repair'], automatic: false,
    }));
  } else if (st.retry && st.error) {
    issues.push(issue('updates', 'retrying', 'warning', `Installing Operator ${st.available?.version || 'the update'} failed (attempt ${st.retry.attempt} of ${st.retry.max}); Operator tries again by itself.`, {
      cause: String(st.retry.reason), evidence: [String(st.error), `next attempt ${new Date(st.retry.at).toISOString()}`],
      owner_action: 'Nothing to do yet, or press Retry Update to try now.', ladder: ['updates.retry', 'updates.repair'], automatic: false,
    }));
  } else if (st.error) {
    const e = String(st.error);
    const kind = /signature|verif/i.test(e) ? 'signature' : /space|ENOSPC/i.test(e) ? 'disk' : /network|ENOTFOUND|ECONN|timed? ?out|fetch|offline/i.test(e) ? 'network' : 'failed';
    const text = {
      signature: ['An update was refused because its signature did not verify.', 'The download was damaged or did not come from Operator\'s release key. Nothing was installed.', 'Nothing to do; Operator keeps the current version. If it repeats, export a diagnostic report.'],
      disk: ['An update could not be downloaded: there is not enough disk space.', e, 'Free disk space, then check for updates (Operator never deletes your files to make room).'],
      network: ['Operator could not reach the update server.', 'The network was offline or the server did not answer.', 'Nothing to do; Operator checks again later.'],
      failed: ['The last update attempt failed.', e, 'Check for updates again; export a diagnostic report if it repeats.'],
    }[kind];
    issues.push(issue('updates', kind, kind === 'network' ? 'info' : 'warning', text[0], { cause: text[1], evidence: [e], owner_action: text[2], ladder: ['updates.check'], automatic: false }));
  }
  if (st.ready && /disk space/i.test(st.waiting || '')) {
    issues.push(issue('updates', 'disk', 'warning', `Operator ${st.ready.version} is waiting for disk space.`, { cause: String(st.waiting), evidence: [String(st.waiting)], owner_action: 'Free some disk space; the update installs when there is room (Operator never deletes your files to make room).', ladder: ['updates.check'], automatic: false }));
  } else if (st.ready && st.blocker) {
    issues.push(issue('updates', 'blocked', 'info', `Operator ${st.ready.version} is ready, but this copy does not install updates.`, { cause: String(st.blocker), owner_action: String(st.blocker), automatic: false }));
  } else if (st.ready) issues.push(issue('updates', 'ready', 'info', `Operator ${st.ready.version} is ready to install.`, { owner_action: 'Restart Operator to install it.', automatic: false }));
  return { status: statusOf(issues), summary: issues.find((x) => x.severity !== 'info')?.what || `${st.current?.version ?? ''} on ${st.settings?.channel || 'stable'}${st.state ? `, ${st.state}` : ''}`.trim(), issues };
}

// ---- disk ------------------------------------------------------------------------------------

export function checkStorage(disk) {
  if (!disk || disk.error) return { status: 'unknown', summary: disk?.error ? `Disk space unknown: ${disk.error}` : 'Not checked.', issues: [] };
  const gb = disk.free / 2 ** 30;
  const issues = [];
  if (gb < 1) issues.push(issue('storage', 'low', 'error', `Only ${gb.toFixed(2)} GB of disk space is free.`, { cause: 'The disk is nearly full; updates, downloads and the database need room.', evidence: [`${disk.path}: ${Math.round(disk.free / 2 ** 20)} MB free of ${Math.round(disk.total / 2 ** 30)} GB`], owner_action: 'Free at least 2 GB (Operator never deletes your files to make room).', automatic: false }));
  else if (gb < 5) issues.push(issue('storage', 'getting_low', 'warning', `${gb.toFixed(1)} GB of disk space is free.`, { cause: 'Updates need about 1 GB and large downloads more.', evidence: [`${disk.path}`], owner_action: 'Free some disk space soon.', automatic: false }));
  return { status: statusOf(issues), summary: issues[0]?.what || `${gb.toFixed(0)} GB free`, issues };
}

// ---- macOS permissions -----------------------------------------------------------------------

export function checkPermissions(list) {
  if (!Array.isArray(list) || !list.length) return { status: 'unknown', summary: 'Not applicable on this system.', issues: [] };
  const issues = list.filter((p) => p.granted === false && ['accessibility', 'screen', 'helper'].includes(p.id)).map((p) => issue('permissions', p.id, 'info', `${p.label} is not allowed: ${p.purpose}.`, {
    cause: 'macOS asks before an app may control or see other apps. Chrome tasks do not need it.', owner_action: `Allow Operator in System Settings → Privacy & Security → ${p.label}, if you use Autopilot.`,
    ladder: p.settings ? ['permissions.open'] : [], automatic: false, data: { target: p.settings || null },
  }));
  return { status: statusOf(issues), summary: issues.length ? `${issues.length} permission${issues.length === 1 ? '' : 's'} not granted (needed only for Autopilot)` : 'Granted', issues };
}

export function statusOf(issues) {
  if (issues.some((i) => i.severity === 'error')) return 'failed';
  if (issues.some((i) => i.severity === 'warning')) return 'degraded';
  return 'ok';
}
