// Health checks: each turns facts Operator gathered (from the installation manager, operatord,
// the Chrome connector, the provider registry, the updater, the disk) into issues the owner can
// act on. Nothing here is estimated or simulated: a fact that could not be read makes the
// component `unknown`, never `ok`.
//
// An issue: { code, component, severity: error|warning|info, what, cause, evidence[],
//   automatic (Operator can repair it without asking), owner_action, ladder: [repair ids] }.
// The engine adds the diagnostic id, the next repair and the recovery history.

export const COMPONENTS = Object.freeze(['installation', 'core', 'agents', 'chrome', 'providers', 'config', 'updates', 'storage', 'permissions']);
export const COMPONENT_LABELS = Object.freeze({
  installation: 'Installation', core: 'Background service', agents: 'Agents', chrome: 'Chrome connection', providers: 'AI providers',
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
        cause: p.blocked?.reason || p.discovery_error || '', evidence: [`key ${p.key_source || p.key}`, `reachable ${p.reachable}`, `authenticated ${p.authenticated}`, p.model?.id ? `model ${p.model.id}: ${p.model.available}` : null, p.blocked ? `cooling down until ${new Date(p.blocked.until).toISOString()}` : null],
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
  if (st.error) {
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
