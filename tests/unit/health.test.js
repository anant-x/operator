// The health engine: checks turn real state into actionable issues; automatic repairs are
// bounded, spaced, verified by a fresh check and journaled; consequential repairs need the
// owner; Repair All works in dependency order; diagnostic reports are redacted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, mkdir, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as C from '../../apps/desktop/health/checks.js';
import { HealthEngine, REPAIRS } from '../../apps/desktop/health/engine.js';
import { exportDiagnostics, tail } from '../../apps/desktop/health/diagnostics.js';
import { redact } from '../../apps/desktop/health/redact.js';

const ok = (version = '18.0.0') => ({ available: true, relation: 'same', mayOwn: true, health: { version, build: '100', schema: 30, schema_supported: 30, processes: [{ name: 'agent-host', status: 'running', pid: 7, started_at: Date.now() - 60000 }] } });

test('checks: the background service, by what inspect found', () => {
  const down = C.checkCore({ available: false, reason: 'connect ENOENT', inspect: { verdict: 'not_running', summary: 'operatord is not running.', evidence: ['no lock holder'] } });
  assert.equal(down.status, 'failed');
  const [i] = down.issues;
  assert.equal(i.code, 'core.unavailable');
  assert.deepEqual(i.ladder, ['core.start']);
  assert.equal(i.automatic, true);
  assert.ok(i.evidence.includes('no lock holder'));
  assert.ok(i.what && i.cause, 'what and why');

  const foreign = C.checkCore({ available: false, inspect: { verdict: 'foreign_holder', summary: 'pid 99 is not operatord' } }).issues[0];
  assert.equal(foreign.automatic, false, 'never touches a program it cannot identify');
  assert.deepEqual(foreign.ladder, []);
  assert.match(foreign.owner_action, /Quit the program/);

  const copy = C.checkCore({ available: false, mayOwn: false, inspect: { verdict: 'hung' } }).issues[0];
  assert.equal(copy.automatic, false, 'a copy that is not the installed one leaves the core alone');

  assert.equal(C.checkCore(ok()).status, 'ok');
  const safe = C.checkCore({ ...ok(), health: { ...ok().health, safe_mode: { on: true, reason: '3 crashes in 5 minutes' } } });
  assert.equal(safe.issues[0].code, 'core.safe_mode');
  assert.equal(safe.issues[0].cause, '3 crashes in 5 minutes');
  assert.equal(C.checkCore({ ...ok(), health: { ...ok().health, halted: true } }).status, 'ok', 'a stop the owner chose is information, not a failure');
});

test('checks: agents, Chrome, providers, config, updates, disk, permissions', () => {
  const failed = C.checkAgents({ ...ok(), health: { processes: [{ name: 'agent-host', status: 'failed', error: 'restarted too often', code: 1, restarts: 10 }] } }, { logTail: ['Error: Cannot find module x'] });
  assert.equal(failed.issues[0].code, 'agents.failed');
  assert.deepEqual(failed.issues[0].ladder, ['agents.reload', 'core.restart']);
  assert.ok(failed.issues[0].evidence.some((e) => e.includes('Cannot find module')));
  assert.equal(C.checkAgents({ available: false }).status, 'unknown', 'agents wait for the core');

  const chrome = C.checkChrome({ state: 'manifest_missing', what: 'Chrome cannot start Operator.', action: 'Press Repair Chrome Connection.', manifests: [{ file: 'a.json', ok: false, problem: 'missing' }] });
  assert.equal(chrome.issues[0].severity, 'error');
  assert.deepEqual(chrome.issues[0].ladder, ['chrome.repair', 'chrome.repair_pair']);
  assert.ok(chrome.issues[0].evidence.includes('a.json: missing'));
  assert.equal(C.checkChrome({ state: 'connected' }).status, 'ok');
  assert.equal(C.checkChrome({ state: 'extension_disconnected', what: 'x' }).issues[0].severity, 'info', 'Chrome being closed is not a failure');

  assert.equal(C.checkProviders({ providers: [{ id: 'gemini', label: 'Gemini', key: 'missing' }] }).issues[0].code, 'providers.none');
  const auth = C.checkProviders({ providers: [{ id: 'gemini', label: 'Gemini', key: 'configured', key_source: 'keychain', discovered_at: Date.now(), problem: { kind: 'auth', what: 'The key was refused.', action: 'Replace it.' } }] });
  assert.deepEqual(auth.issues.map((i) => i.code), ['providers.none_usable', 'providers.gemini.auth']);
  // A failed model-list read is an object in the registry; the issue's cause must be text (it showed "[object Object]").
  const unreachable = C.checkProviders({ providers: [{ id: 'openai', label: 'OpenAI', key: 'configured', reachable: 'failed', discovery_error: { kind: 'network', message: 'fetch failed', status: null, at: 1 }, problem: { kind: 'network', what: 'Operator could not reach the provider.' } }] });
  const net = unreachable.issues.find((i) => i.code === 'providers.openai.network');
  assert.equal(net.cause, 'fetch failed');
  const refused = C.checkProviders({ providers: [{ id: 'openai', label: 'OpenAI', key: 'configured', discovery_error: { kind: 'auth', message: 'invalid key', status: 401 }, problem: { kind: 'auth', what: 'The key was refused.' } }] });
  assert.equal(refused.issues.find((i) => i.code === 'providers.openai.auth').cause, 'invalid key (HTTP 401)');
  const fresh = C.checkProviders({ providers: [{ id: 'openai', label: 'OpenAI', key: 'configured', discovered_at: null }] });
  assert.equal(fresh.issues[0].code, 'providers.openai.not_discovered');
  assert.deepEqual(fresh.issues[0].ladder, ['providers.discover']);
  assert.equal(fresh.status, 'ok', 'an unread model list is information');

  assert.equal(C.checkConfig({ revision: 3, host: { type: 'host.config_failed', revision: 3, error: 'bad mode' } }).issues[0].code, 'config.not_applied');
  assert.equal(C.checkConfig({ revision: 4, host: { type: 'host.config_failed', revision: 3 } }).status, 'ok', 'a newer revision supersedes the failed one');
  assert.equal(C.checkConfig({ revision: 0, fileExists: true }).issues[0].code, 'config.not_migrated');

  assert.equal(C.checkUpdates({ error: 'manifest signature did not verify' }).issues[0].code, 'updates.signature');
  assert.equal(C.checkUpdates({ error: 'getaddrinfo ENOTFOUND github.com' }).issues[0].severity, 'info');
  assert.equal(C.checkStorage({ path: '/', free: 0.5 * 2 ** 30, total: 2 ** 38 }).issues[0].code, 'storage.low');
  assert.equal(C.checkStorage({ path: '/', free: 50 * 2 ** 30, total: 2 ** 38 }).status, 'ok');
  assert.equal(C.checkPermissions([{ id: 'accessibility', label: 'Accessibility', granted: false, purpose: 'control apps', settings: 'x-apple' }]).issues[0].severity, 'info');
  assert.equal(C.checkInstallation(null).status, 'unknown');
  const inst = C.checkInstallation({ problems: [{ id: 'translocated', severity: 'error', summary: 'temporary copy', owner_action: 'Move it', repair: { id: 'reveal', automatic: false } }] });
  assert.deepEqual(inst.issues[0].ladder, ['install.reveal']);
  assert.ok(inst.issues[0].cause.includes('Translocation'));
});

/** A world the fake sources read and the fake repairs change. */
function world(t, over = {}) {
  const w = { core: ok(), chrome: { state: 'connected' }, providers: { providers: [{ id: 'gemini', label: 'Gemini', key: 'configured', discovered_at: Date.now() }] }, ...over };
  const journal = [];
  let clock = 1_000_000_000_000;
  const calls = [];
  const actions = {};
  for (const id of Object.keys(REPAIRS)) actions[id] = async (issue) => { calls.push(id); const f = w.fix?.[id]; if (f === 'throw') throw Error(`${id} failed`); if (f) f(w); return { detail: `${id} ran` }; };
  const engine = new HealthEngine({
    sources: { core: async () => w.core, chrome: async () => w.chrome, providers: async () => w.providers, install: async () => w.install ?? null, disk: async () => ({ path: '/', free: 100 * 2 ** 30, total: 2 ** 40 }) },
    actions, now: () => clock, mayRepair: () => w.mayRepair !== false,
    journal: async (e) => { journal.push({ at: clock, ...e }); }, history: async () => journal,
  });
  t.after(() => engine.stop());
  return { w, engine, journal, calls, tick: (ms) => { clock += ms; }, now: () => clock };
}

test('checks: tasks — failures grouped by kind with the owner\'s fix, waiting tasks, memory pressure', () => {
  const now = Date.now();
  const ev = (type, task_id, data, ago = 60000) => ({ type, task_id, at: now - ago, data });
  const facts = {
    windowMs: 86400000,
    pressure: { level: 'warn', detail: 'macOS memory pressure level 2' },
    events: [
      ev('task.completed', 't1', {}),
      ev('task.failed', 't2', { failure_kind: 'auth', error: 'No model provider could answer: The provider rejected the API key.' }),
      ev('task.failed', 't3', { failure_kind: 'auth', error: 'API key not valid' }, 30000),
      ev('task.retry_scheduled', 't4', { kind: 'network', transient: true, transient_retries: 2, retry_in_ms: 60000 }),
      ev('task.failed', 't5', { failure_kind: 'network', error: 'fetch failed ENOTFOUND', transient_retries: 12 }),
      ev('task.retry_scheduled', 't6', { kind: 'network', transient: true, transient_retries: 1 }, 120000),
      ev('task.completed', 't6', {}, 1000), // retried and finished: no longer waiting
      ev('task.failed', 'old', { failure_kind: 'quota', error: 'quota' }, 3 * 86400000), // outside the window
      ev('task.failed', 'u1', { failure_kind: 'uncertain_action', error: 'Reconcile first' }),
    ],
  };
  const r = C.checkTasks(facts, { now });
  const by = Object.fromEntries(r.issues.map((i) => [i.code, i]));
  assert.ok(by['tasks.failed_auth'], JSON.stringify(r.issues.map((i) => i.code)));
  assert.match(by['tasks.failed_auth'].what, /^2 tasks failed: The provider rejected the API key\.$/);
  assert.match(by['tasks.failed_auth'].owner_action, /Connections/);
  assert.equal(by['tasks.failed_auth'].severity, 'warning');
  assert.deepEqual(by['tasks.failed_auth'].data.tasks.sort(), ['t2', 't3']);
  assert.match(by['tasks.gave_up_network'].what, /gave up after waiting through 12 retries/);
  assert.match(by['tasks.failed_uncertain_action'].owner_action, /Check the result in the application/);
  assert.match(by['tasks.waiting'].what, /^1 task waiting to retry automatically/);
  assert.deepEqual(by['tasks.waiting'].data.tasks, ['t4']);
  assert.equal(by['tasks.memory_pressure'].severity, 'info');
  assert.ok(!by['tasks.failed_quota'], 'a failure outside the window is not reported');
  assert.equal(r.summary, '2 completed, 4 failed, 1 waiting to retry in the last 24 h');
  assert.equal(r.status, 'degraded');

  assert.equal(C.checkTasks({ events: [], pressure: { level: 'critical', detail: 'x' } }, { now }).issues[0].code, 'tasks.memory_critical');
  const quiet = C.checkTasks({ events: [ev('task.completed', 'a', {})], pressure: { level: 'normal' } }, { now });
  assert.deepEqual([quiet.status, quiet.issues.length, quiet.summary], ['ok', 0, '1 completed, 0 failed in the last 24 h']);
  assert.equal(C.checkTasks({ error: 'not connected' }).status, 'unknown', 'unknown, never ok, when the history cannot be read');
  assert.equal(C.checkTasks(null).status, 'unknown');
});

test('engine: an issue carries a diagnostic id and its next repair; a repair is verified by a fresh check', async (t) => {
  const { w, engine, journal, calls } = world(t, { chrome: { state: 'manifest_missing', what: 'Chrome cannot start Operator.' } });
  w.fix = { 'chrome.repair': (x) => { x.chrome = { state: 'connected' }; } };
  const rep = await engine.report();
  assert.equal(rep.overall, 'failed');
  const i = rep.issues[0];
  assert.equal(i.diagnostic_id, `chrome.manifest_missing#${rep.run}`);
  assert.equal(i.repair.id, 'chrome.repair');
  assert.equal(i.automatic, true);
  const healed = await engine.heal(rep);
  assert.deepEqual(calls, ['chrome.repair']);
  assert.equal(healed[0].ok, true);
  assert.equal(journal[0].source, 'auto');
  assert.equal(journal[0].step, 'chrome.repair');
  assert.equal(journal[0].failure.kind, 'chrome.manifest_missing');
  assert.equal((await engine.report()).overall, 'ok');
});

test('engine: a repair that does not fix the issue is journaled as not fixed, even when it "succeeded"', async (t) => {
  const { engine, journal } = world(t, { chrome: { state: 'manifest_missing', what: 'x' } });
  const [r] = await engine.heal(await engine.report());
  assert.equal(r.ok, false);
  assert.match(journal[0].detail, /^still:/);
});

test('engine: automatic repairs are spaced out and stop after three an hour, then the ladder moves to the owner', async (t) => {
  const { w, engine, journal, calls, tick } = world(t, { core: { ...ok(), health: { ...ok().health, processes: [{ name: 'agent-host', status: 'failed', error: 'restarted too often' }] } } });
  const notes = [];
  engine.on('notify', (n) => notes.push(n));
  w.fix = { 'agents.reload': 'throw' };
  await engine.heal(await engine.report());
  assert.equal(calls.length, 1);
  await engine.heal(await engine.report());
  assert.equal(calls.length, 1, 'the second attempt waits two minutes');
  tick(121000);
  await engine.heal(await engine.report());
  assert.equal(calls.length, 2);
  tick(121000);
  await engine.heal(await engine.report());
  assert.equal(calls.length, 2, 'then four minutes');
  tick(120000);
  await engine.heal(await engine.report());
  assert.equal(calls.length, 3);
  assert.equal(notes.length, 1, 'the owner hears once, when automatic repair gives up');
  tick(10 * 60000);
  const rep = await engine.report();
  await engine.heal(rep);
  assert.equal(calls.length, 3, 'no fourth automatic attempt within the hour');
  const issue = rep.issues.find((i) => i.code === 'agents.failed');
  assert.equal(issue.automatic, false);
  assert.equal(issue.repair.id, 'core.restart', 'next rung: restarting the background service, which the owner confirms');
  assert.equal(issue.repair.consequential, true);
  assert.equal(issue.history.length, 3);
  assert.ok(journal.every((e) => e.ok === false && e.source === 'auto'));
  tick(3600000);
  assert.equal((await engine.report()).issues.find((i) => i.code === 'agents.failed').repair.id, 'agents.reload', 'the budget renews after an hour');
});

test('engine: consequential repairs need confirmation; a copy that is not the installed one does not repair the core', async (t) => {
  const { w, engine, calls } = world(t, { core: { ...ok(), health: { ...ok().health, safe_mode: { on: true, reason: 'crash loop' } } } });
  await assert.rejects(engine.repair('core.safe_mode'), (e) => e.code === 'confirm_required');
  assert.equal(calls.length, 0);
  w.fix = { 'core.leave_safe_mode': (x) => { x.core = ok(); } };
  const r = await engine.repair('core.safe_mode', { confirm: true });
  assert.equal(r.ok, true);
  assert.equal(r.source, 'owner');
  assert.deepEqual(calls, ['core.leave_safe_mode']);
  assert.equal((await engine.repair('core.safe_mode')).detail, 'Already resolved.');

  const other = world(t, { mayRepair: false, core: { available: false, inspect: { verdict: 'not_running' } } });
  const rep = await other.engine.report();
  assert.equal(rep.issues[0].automatic, false);
  assert.deepEqual(await other.engine.heal(rep), []);
  await assert.rejects(other.engine.repair('core.unavailable'), (e) => e.code === 'not_owner');
});

test('engine: once stopped (the app is quitting), no further automatic repair starts', async (t) => {
  const { w, engine, calls } = world(t, { core: { available: false, inspect: { verdict: 'not_running' } }, chrome: { state: 'manifest_missing', what: 'Chrome cannot start Operator.' } });
  engine.start({ intervalMs: 3600000, firstDelayMs: 3600000 });
  // The first repair is under way when the app quits.
  w.fix = { 'core.start': () => { engine.stop(); } };
  const rep = await engine.report();
  assert.equal(rep.issues.filter((i) => i.automatic).length, 2);
  await engine.heal(rep);
  assert.deepEqual(calls, ['core.start'], 'the Chrome repair did not start after stop()');
  assert.deepEqual(await engine.heal(await engine.report()), [], 'nothing heals after stop()');
});

test('Repair All: dependency order, skips what an earlier repair fixed, leaves decisions to the owner', async (t) => {
  const { w, engine, calls } = world(t, {
    core: { available: false, inspect: { verdict: 'hung', summary: 'pid 5 does not answer' } },
    chrome: { state: 'manifest_wrong', what: 'points elsewhere' },
    install: { problems: [{ id: 'duplicate', severity: 'warning', summary: 'An old copy in Downloads', repair: { id: 'archive', target: '/Users/x/Downloads/Operator.app', automatic: false, consequential: true } }] },
  });
  w.fix = {
    'core.start': (x) => { x.core = ok(); },
    'chrome.repair': (x) => { x.chrome = { state: 'connected' }; },
  };
  const r = await engine.repairAll();
  assert.equal(r.before.overall, 'failed');
  assert.equal(r.after.overall, 'degraded', 'only the decision remains');
  assert.deepEqual(calls, ['core.start', 'chrome.repair']);
  assert.deepEqual(r.actions.map((a) => [a.step, a.ok]), [['core.start', true], ['chrome.repair', true]]);
  assert.equal(r.decisions[0].code, 'installation.duplicate');
  assert.equal(r.decisions[0].repair.consequential, true);
});

test('the supervisor checks deeply after the Mac sleeps', async (t) => {
  const { engine, tick } = world(t);
  const deeps = [];
  const orig = engine.report.bind(engine);
  engine.report = (o = {}) => { deeps.push(Boolean(o.deep)); return orig(o); };
  engine.start({ intervalMs: 30, deepEveryMs: 1e9, firstDelayMs: 0 });
  await new Promise((r) => setTimeout(r, 50));
  tick(10 * 60000); // the clock jumps: the process was suspended
  await new Promise((r) => setTimeout(r, 80));
  engine.stop();
  assert.equal(deeps[0], true, 'the first check is deep');
  assert.ok(deeps.slice(1).includes(true), 'a deep check after the jump');
  assert.ok(deeps.includes(false), 'light checks in between');
});

// Built at run time so the repository holds no literal credential-shaped strings.
const FAKE_GOOGLE = ['AIza', 'SyA1234567890', 'abcdefghijklmnopqrstu'].join('');
const FAKE_ANTHROPIC = ['sk', 'ant', 'api03', 'abcdefghijklmnopqrstuvwxyz'].join('-');

test('redaction: keys, tokens, emails, phone numbers, URL secrets, user names and home paths', () => {
  const { value, counts } = redact({
    log: `GET https://generativelanguage.googleapis.com/v1beta/models?key=${FAKE_GOOGLE} x-goog-api-key: ${FAKE_GOOGLE}`,
    msg: 'sent to someone@example.com from +852 9123 4567 by /Users/mira/Library and /home/mira/x', bearer: 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz',
    apiKey: FAKE_ANTHROPIC, nested: { owner_token: 'deadbeefdeadbeefdeadbeefdeadbeef' }, key_source: 'keychain', count: 3,
  }, { home: '/Users/mira' });
  const s = JSON.stringify(value);
  for (const leaked of ['AIzaSy', 'someone@', '9123', 'mira', 'abcdefghijklmnopqrstuvwxyz', 'deadbeef']) assert.ok(!s.includes(leaked), `${leaked} leaked: ${s}`);
  assert.equal(value.key_source, 'keychain');
  assert.equal(value.count, 3);
  assert.ok(counts.api_key >= 1 && counts.email === 1 && counts.phone === 1 && counts.home_path >= 1 && counts.secret_field >= 1);
});

test('diagnostic export: redacted, private file, log tails, bounded history', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'op-diag-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { HOME: home, OPERATOR_HOME: join(home, '.operator') };
  await mkdir(join(home, '.operator/daemon/logs'), { recursive: true });
  await writeFile(join(home, '.operator/daemon/operatord.log'), Array.from({ length: 500 }, (_, i) => `line ${i} for owner@example.com in ${home}/x`).join('\n') + '\n');
  await mkdir(join(home, '.operator/health'), { recursive: true });
  await writeFile(join(home, '.operator/health/recoveries.jsonl'), JSON.stringify({ at: 1, component: 'core', step: 'core.start', ok: true }) + '\n{"torn":');
  const r = await exportDiagnostics({ env, home, platform: 'linux', report: { overall: 'ok' }, sections: { providers: async () => ({ gemini: { key: 'configured', apiKey: FAKE_GOOGLE } }), broken: async () => { throw Error('nope'); } } });
  const text = await readFile(r.path, 'utf8');
  assert.equal((await stat(r.path)).mode & 0o777, 0o600);
  assert.ok(!text.includes('AIzaSy') && !text.includes('owner@example.com') && !text.includes(home));
  const j = JSON.parse(text);
  assert.equal(j.format, 'operator-diagnostics/1');
  assert.equal(j.logs.daemon.lines.length, 300);
  assert.match(j.logs.daemon.lines.at(-1), /line 499 for <email> in ~\/x/);
  assert.equal(j.logs.app.missing, true);
  assert.equal(j.broken.error, 'nope');
  assert.equal(j.recoveries.length, 1, 'a torn journal line is skipped');
  assert.ok(r.redactions.email >= 300);
  for (let i = 0; i < 12; i++) await exportDiagnostics({ env, home, platform: 'linux', now: Date.now() + (i + 1) * 1000 });
  assert.equal((await readdir(join(home, '.operator/diagnostics'))).length, 10, 'the newest ten are kept');
  assert.deepEqual(await tail(join(home, 'nope')), null);
});
