// Application actions against fake GitHub (with a real git remote), Google Calendar, Gmail and a
// generated connector's API: what each action refuses before asking anyone, what it asks the
// owner's policy, that it runs once under the journal, and that its success is read back from the
// other system rather than assumed. Interrupted attempts are settled from the system's records.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActionRunner, Credentials, engineEnv, NotAuthorizedError, stable, validate } from '../../apps/core/actions/index.js';
import { testConnector } from '../../apps/core/actions/declarative.js';
import { ToolAgent } from '../../apps/core/toolAgent.js';
import { fakeGitHub, fakeGoogle, memoryEnv } from '../helpers/fake-apps.js';

const HOUR = 3600000;

function githubRunner(gh, extra = {}) {
  const credentials = new Credentials({ read: async (a) => (a === 'github' ? gh.token : null) });
  return new ActionRunner({ credentials, config: { github: gh.config }, home: tmpdir(), ...extra });
}

function googleRunner(g) {
  const credentials = new Credentials({ read: async (a) => (a === 'google' ? g.credential : null), googleTokenUrl: g.tokenUrl });
  return new ActionRunner({ credentials, config: { google: g.config } });
}

const workspace = () => mkdtempSync(join(tmpdir(), 'op-ws-'));

test('action inputs are checked against their schema before anything else happens', () => {
  const s = { type: 'object', properties: { repo: { type: 'string', pattern: '^[\\w.-]+/[\\w.-]+$' }, n: { type: 'integer', minimum: 1 }, tags: { type: 'array', items: { type: 'string' }, maxItems: 2 } }, required: ['repo'], additionalProperties: false };
  assert.deepEqual(validate(s, { repo: 'a/b', n: 2, tags: ['x'] }), []);
  assert.deepEqual(validate(s, {}), ['input.repo is required']);
  assert.match(validate(s, { repo: 'a/b c' })[0], /wrong format/);
  const repo = new ActionRunner({ credentials: new Credentials({ read: async () => null }) }).def('github.pull').input;
  for (const bad of ['../etc', 'a/..', 'a/.', '-x/y', 'a/b/c']) assert.match(validate(repo, { repo: bad, number: 1 }).join(), /wrong format/, bad);
  assert.deepEqual(validate(repo, { repo: 'anant-x/operator.js', number: 1 }), []);
  assert.match(validate(s, { repo: 'a/b', n: 1.5 })[0], /integer/);
  assert.match(validate(s, { repo: 'a/b', extra: 1 })[0], /not allowed/);
  assert.match(validate(s, { repo: 'a/b', tags: ['1', '2', '3'] })[0], /more than 2/);
  assert.equal(stable({ b: 1, a: [2, { d: 1, c: 2 }] }), stable({ a: [2, { c: 2, d: 1 }], b: 1 }));
});

test('GitHub: a fix pushed to the owner\'s failing pull request is verified on GitHub, and CI then passes', { timeout: 60000 }, async (t) => {
  const gh = await fakeGitHub();
  t.after(() => gh.close());
  const runner = githubRunner(gh);
  const ws = workspace();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const env = memoryEnv({ key: 'task-1', workspace: ws });

  const pr = (await runner.run('github.pull', { repo: 'owner/app', number: 7 }, env)).result;
  assert.equal(pr.mine, true);
  const before = (await runner.run('github.ci_status', { repo: 'owner/app', ref: pr.head.sha }, env)).result;
  assert.equal(before.state, 'failure');
  const logs = (await runner.run('github.failed_logs', { repo: 'owner/app', ref: pr.head.sha }, env)).result;
  assert.match(logs.failing[0].log_tail, /sum\(2, 3\) should be 5/);
  assert.equal(env.asked.length, 0, 'reading never asks the owner');

  const wc = (await runner.run('github.working_copy', { repo: 'owner/app', base: 'feature', branch: 'feature' }, env)).result;
  assert.equal(wc.base_sha, pr.head.sha);
  // The development agent edits and tests in its working copy (run_command does this in a task).
  writeFileSync(join(ws, 'repo', 'sum.js'), 'export const sum = (a, b) => a + b;\n');
  assert.match(execFileSync(process.execPath, ['test.js'], { cwd: join(ws, 'repo'), encoding: 'utf8' }), /ok/);
  assert.match(execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: join(ws, 'repo'), encoding: 'utf8' }), /owner\/app\.git/);

  const pushed = await runner.run('github.push_branch', { repo: 'owner/app', branch: 'feature', message: 'Fix sum' }, env);
  assert.equal(pushed.ok, true);
  assert.equal(pushed.verification.ok, true, pushed.verification.detail);
  assert.equal(gh.sha('feature'), pushed.result.sha, 'the remote branch is at the pushed commit');
  assert.equal(env.asked.length, 1);
  assert.equal(env.asked[0].category, 'code.push');
  assert.match(env.asked[0].summary, /owner's pull request #7/);
  const after = (await runner.run('github.ci_status', { repo: 'owner/app', ref: 'feature' }, env)).result;
  assert.equal(after.state, 'success');

  // The same push again is a journal duplicate: not repeated, re-checked against GitHub.
  const again = await runner.run('github.push_branch', { repo: 'owner/app', branch: 'feature', message: 'Fix sum' }, env);
  assert.equal(again.duplicate, true);
  assert.equal(again.verification.ok, true);
  const log = execFileSync('git', ['log', '--oneline', 'feature'], { cwd: gh.bare, encoding: 'utf8' }).trim().split('\n');
  assert.equal(log.length, 3, 'one fix commit on top of the feature branch');
});

test('GitHub: Operator pushes only to its own branches and to pull requests the owner wrote, and opens pull requests only from its own branches', { timeout: 60000 }, async (t) => {
  const gh = await fakeGitHub();
  t.after(() => gh.close());
  gh.state.pulls.push({ number: 8, title: 'Theirs', head: 'theirs', base: 'main', author: 'someone-else', state: 'open' });
  execFileSync('git', ['branch', 'theirs', 'main'], { cwd: gh.bare });
  const runner = githubRunner(gh);
  const ws = workspace();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const env = memoryEnv({ key: 'task-2', workspace: ws });
  await runner.run('github.working_copy', { repo: 'owner/app', base: 'main', branch: 'work' }, env);
  writeFileSync(join(ws, 'repo', 'sum.js'), 'export const sum = (a, b) => a + b;\n');

  await assert.rejects(runner.run('github.push_branch', { repo: 'owner/app', branch: 'main', message: 'x' }, env), /does not push to main/);
  await assert.rejects(runner.run('github.push_branch', { repo: 'owner/app', branch: 'theirs', message: 'x' }, env), /written by someone-else/);
  await assert.rejects(runner.run('github.push_branch', { repo: 'owner/app', branch: '--force', message: 'x' }, env), /wrong format/);
  await assert.rejects(runner.run('github.working_copy', { repo: 'owner/app', base: 'main', branch: 'w', dir: '..' }, env), /inside the task workspace|wrong format/);
  assert.equal(env.asked.length, 0, 'refused before asking the owner');
  assert.equal(env.journal.size, 0, 'and before anything was journaled');

  const pushed = await runner.run('github.push_branch', { repo: 'owner/app', branch: 'operator/fix-sum', message: 'Fix sum' }, env);
  assert.equal(pushed.verification.ok, true);
  await assert.rejects(runner.run('github.create_pull_request', { repo: 'owner/app', head: 'theirs', base: 'main', title: 't', body: 'b' }, env), /Operator's own operator/);
  const opened = await runner.run('github.create_pull_request', { repo: 'owner/app', head: 'operator/fix-sum', base: 'main', title: 'Fix sum', body: 'sum subtracted' }, env);
  assert.equal(opened.verification.ok, true, opened.verification.detail);
  assert.equal(opened.result.head_sha, pushed.result.sha);
  assert.equal(gh.state.pulls.filter((p) => p.head === 'operator/fix-sum').length, 1);
  assert.match(gh.state.pulls.at(-1).body, /Opened by Operator/);

  // With pushes to owner pull requests turned off, only operator/* remains.
  const strict = githubRunner(gh, { config: { github: { ...gh.config, pushToOwnPullRequests: false } } });
  await assert.rejects(strict.run('github.push_branch', { repo: 'owner/app', branch: 'feature', message: 'x' }, env), /pushToOwnPullRequests is off/);
});

test('GitHub: a refused authorization changes nothing; an interrupted push is settled from the remote branch, not repeated or lost', { timeout: 60000 }, async (t) => {
  const gh = await fakeGitHub();
  t.after(() => gh.close());
  const runner = githubRunner(gh);
  const ws = workspace();
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  const deny = memoryEnv({ key: 'task-3', workspace: ws, decide: () => 'deny' });
  await runner.run('github.working_copy', { repo: 'owner/app', base: 'main', branch: 'w' }, deny);
  writeFileSync(join(ws, 'repo', 'sum.js'), 'export const sum = (a, b) => a + b;\n');
  await assert.rejects(runner.run('github.push_branch', { repo: 'owner/app', branch: 'operator/a', message: 'Fix' }, deny), /not authorized/);
  assert.equal(gh.sha('operator/a'), null, 'nothing was pushed');

  // An attempt that crashed mid-push: the journal holds it as executing. The branch did reach GitHub.
  const env = memoryEnv({ key: 'task-3', workspace: ws });
  const first = await runner.run('github.push_branch', { repo: 'owner/app', branch: 'operator/a', message: 'Fix' }, env);
  const [key, rec] = [...env.journal.entries()][0];
  rec.status = 'executing';
  const settled = await runner.run('github.push_branch', { repo: 'owner/app', branch: 'operator/a', message: 'Fix' }, env);
  assert.equal(settled.reconciled, 'happened');
  assert.equal(settled.verification.ok, true);
  assert.equal(settled.result.sha, first.result.sha);
  assert.equal(env.reconciled[0].outcome, 'happened');
  assert.ok(env.journal.has(key));
  assert.equal(env.journal.get(key).status, 'verified', 'the confirmation after settling is recorded, not only that it happened');

  // One that crashed before reaching GitHub: settled as not happened, then done once.
  const env2 = memoryEnv({ key: 'task-4', workspace: ws });
  env2.journal.set(`task-4:github.push_branch:${(await import('node:crypto')).createHash('sha256').update(stable({ repo: 'owner/app', branch: 'operator/b', message: 'Fix b' })).digest('hex').slice(0, 20)}`,
    { id: 'act-crashed', kind: 'action.github.push_branch', status: 'executing', attempts: 1 });
  const done = await runner.run('github.push_branch', { repo: 'owner/app', branch: 'operator/b', message: 'Fix b' }, env2);
  assert.equal(env2.reconciled[0].outcome, 'not_happened');
  assert.equal(done.verification.ok, true);
  assert.equal(gh.sha('operator/b'), done.result.sha);

  // settle() does the same for a journal record alone (what a restarted task starts with).
  const s = await runner.settle({ kind: 'action.github.push_branch', intent: { action: 'github.push_branch', input: { repo: 'owner/app', branch: 'operator/b', message: 'Fix b' } } });
  assert.equal(s.outcome, 'happened');
});

test('GitHub: the token reaches git only through its environment and never appears in errors', async () => {
  const seen = [];
  const exec = async (cmd, args, opts) => { seen.push({ args, env: opts.env }); const e = new Error('fatal'); e.stderr = `fatal: could not read from https://github.com: AUTHORIZATION: basic ${Buffer.from('x-access-token:secret-token').toString('base64')}`; throw e; };
  const runner = new ActionRunner({ credentials: new Credentials({ read: async () => 'secret-token' }), exec, config: { github: { api: 'http://127.0.0.1:9' } } });
  const ws = workspace();
  try {
    const err = await runner.run('github.working_copy', { repo: 'owner/app', base: 'main', branch: 'w' }, memoryEnv({ workspace: ws })).catch((e) => e);
    assert.match(err.message, /git clone failed/);
    assert.doesNotMatch(err.message, /secret-token|eC1hY2Nlc3MtdG9rZW46c2VjcmV0LXRva2Vu/);
    assert.ok(seen[0].args.every((a) => !a.includes('secret-token')), 'not on the command line');
    assert.equal(seen[0].env.GIT_CONFIG_KEY_0, 'http.extraHeader');
    assert.match(seen[0].env.GIT_CONFIG_VALUE_0, /^AUTHORIZATION: basic /);
    assert.equal(seen[0].env.GITHUB_TOKEN, undefined);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('Calendar: an event is moved only if the owner organizes it and the new time is free, and the move is read back', { timeout: 30000 }, async (t) => {
  const g = await fakeGoogle();
  t.after(() => g.close());
  const runner = googleRunner(g);
  const base = Date.parse('2026-12-14T10:00:00Z');
  g.state.addEvent({ id: 'gym', summary: 'Gym', start: base, end: base + HOUR });
  g.state.addEvent({ id: 'standup', summary: 'Standup', start: base + 0.5 * HOUR, end: base + 1.5 * HOUR, organizer: { email: 'boss@corp.example' }, attendees: [{ email: 'boss@corp.example' }, { email: g.email, self: true }] });
  g.state.addEvent({ id: 'lunch', summary: 'Lunch', start: base + 3 * HOUR, end: base + 4 * HOUR });
  const env = memoryEnv({ key: 'p-1' });
  const iso = (ms) => new Date(ms).toISOString();

  await assert.rejects(runner.run('calendar.move_event', { event_id: 'standup', start: iso(base + 5 * HOUR), end: iso(base + 6 * HOUR) }, env), /organized by boss@corp.example/);
  await assert.rejects(runner.run('calendar.move_event', { event_id: 'gym', start: iso(base + 3 * HOUR), end: iso(base + 4 * HOUR) }, env), /overlaps "Lunch"/);
  assert.equal(env.asked.length, 0);

  const slots = (await runner.run('calendar.free_slots', { from: iso(base), to: iso(base + 8 * HOUR), minutes: 60, day_start_hour: 0, day_end_hour: 24 }, env)).result;
  assert.ok(slots.length && slots.every((s) => !(Date.parse(s.start) < base + 4 * HOUR && Date.parse(s.end) > base + 3 * HOUR)), 'free slots skip lunch');
  const moved = await runner.run('calendar.move_event', { event_id: 'gym', start: iso(base + 5 * HOUR), end: iso(base + 6 * HOUR) }, env);
  assert.equal(moved.verification.ok, true, moved.verification.detail);
  assert.equal(env.asked[0].category, 'calendar.change');
  assert.equal(Date.parse(g.state.events.get('gym').start.dateTime), base + 5 * HOUR);
  assert.equal(g.state.events.get('gym').sendUpdates, 'all');

  // The answer is lost after Google applied the change: the action is uncertain, then settled from the calendar.
  const env2 = memoryEnv({ key: 'p-2' });
  g.state.loseAnswer = (method, path) => method === 'PATCH' && path.includes('/lunch');
  await assert.rejects(runner.run('calendar.move_event', { event_id: 'lunch', start: iso(base + 6 * HOUR), end: iso(base + 7 * HOUR) }, env2), /could not be reached/);
  assert.equal([...env2.journal.values()][0].status, 'uncertain');
  const settled = await runner.run('calendar.move_event', { event_id: 'lunch', start: iso(base + 6 * HOUR), end: iso(base + 7 * HOUR) }, env2);
  assert.equal(settled.reconciled, 'happened');
  assert.equal(settled.verification.ok, true);
  assert.equal(g.state.calls.filter((c) => c.startsWith('PATCH') && c.includes('/lunch')).length, 1, 'the move was not repeated');
});

test('Calendar: a created event is found again by its private marker after an interruption', { timeout: 30000 }, async (t) => {
  const g = await fakeGoogle();
  t.after(() => g.close());
  const runner = googleRunner(g);
  const start = '2026-12-15T15:00:00.000Z', end = '2026-12-15T17:00:00.000Z';
  const env = memoryEnv({ key: 'study' });
  const made = await runner.run('calendar.create_event', { summary: 'Study: algorithms', start, end }, env);
  assert.equal(made.verification.ok, true);
  const rec = [...env.journal.values()][0];
  rec.status = 'executing';
  const again = await runner.run('calendar.create_event', { summary: 'Study: algorithms', start, end }, env);
  assert.equal(again.reconciled, 'happened');
  assert.equal(again.result.event_id, made.result.event_id);
  assert.equal([...g.state.events.values()].filter((e) => e.summary === 'Study: algorithms').length, 1);
  await assert.rejects(runner.run('calendar.create_event', { summary: 'Clash', start, end }, memoryEnv({ key: 'x' })), /overlaps "Study: algorithms"/);
});

test('Gmail: a reply goes only to someone already in the conversation and is confirmed in Sent, in the same thread', { timeout: 30000 }, async (t) => {
  const g = await fakeGoogle();
  t.after(() => g.close());
  const runner = googleRunner(g);
  g.state.addThread({ id: 't1', messages: [{ from: 'Prof. Ada <ada@uni.example>', subject: 'Office hours', text: 'Can you come Thursday at 3?', messageId: '<q1@uni.example>' }] });
  const env = memoryEnv({ key: 'reply-1' });

  await assert.rejects(runner.run('gmail.send_reply', { thread_id: 't1', body: 'Yes', to: 'stranger@evil.example' }, env), /not in this conversation/);
  const r = await runner.run('gmail.send_reply', { thread_id: 't1', body: 'Yes, Thursday at 3 works. See you then.' }, env);
  assert.equal(r.verification.ok, true, r.verification.detail);
  assert.equal(r.verification.evidence.thread_id, 't1');
  assert.equal(env.asked[0].category, 'send');
  assert.equal(env.asked[0].domain, 'uni.example');
  const sent = [...g.state.messages.values()].find((m) => m.labelIds.includes('SENT'));
  assert.equal(sent.sentHeaders['in-reply-to'], '<q1@uni.example>');
  assert.equal(sent.sentHeaders.subject, 'Re: Office hours');
  assert.equal(sent.sentHeaders.to, 'Prof. Ada <ada@uni.example>');

  // Lost answer after Gmail sent it: settled from the conversation, never sent twice.
  const env2 = memoryEnv({ key: 'reply-2' });
  g.state.addThread({ id: 't2', messages: [{ from: 'hr@company.example', subject: 'Interview', text: 'Does Monday suit you?' }] });
  g.state.loseAnswer = (method, path) => method === 'POST' && path.endsWith('/messages/send');
  await assert.rejects(runner.run('gmail.send_reply', { thread_id: 't2', body: 'Monday suits me, thank you.' }, env2));
  const settled = await runner.run('gmail.send_reply', { thread_id: 't2', body: 'Monday suits me, thank you.' }, env2);
  assert.equal(settled.reconciled, 'happened');
  assert.equal([...g.state.messages.values()].filter((m) => m.threadId === 't2' && m.labelIds.includes('SENT')).length, 1);
  assert.equal(env2.asked.length, 1, 'the owner approved it once; settling whether it went out asks nothing again');

  // Refused before anything happened: running it again is a new action, and the owner is asked again.
  const env3 = memoryEnv({ key: 'reply-3' });
  g.state.addThread({ id: 't3', messages: [{ from: 'lab@uni.example', subject: 'Samples', text: 'Can you bring them Friday?' }] });
  g.state.failNext = { method: 'POST', path: '/messages/send', status: 500 };
  await assert.rejects(runner.run('gmail.send_reply', { thread_id: 't3', body: 'Yes, Friday.' }, env3));
  await runner.run('gmail.send_reply', { thread_id: 't3', body: 'Yes, Friday.' }, env3);
  assert.equal(env3.asked.length, 2);
  assert.equal([...g.state.messages.values()].filter((m) => m.threadId === 't3' && m.labelIds.includes('SENT')).length, 1);
});

test('Google sign-in: the access token is refreshed from the stored refresh token, cached in memory, and dropped on a 401', async (t) => {
  const g = await fakeGoogle();
  t.after(() => g.close());
  let now = 1_000_000;
  const creds = new Credentials({ read: async (a) => (a === 'google' ? g.credential : null), googleTokenUrl: g.tokenUrl, now: () => now });
  const a = await creds.google();
  assert.equal(await creds.google(), a);
  assert.equal(g.state.tokens, 1);
  now += 3600 * 1000;
  assert.notEqual(await creds.google(), a, 'refreshed near expiry');
  const none = new Credentials({ read: async () => null, env: {} });
  await assert.rejects(none.google(), /No Google credential/);
  await assert.rejects(none.github(), /No GitHub token/);
  await assert.rejects(new Credentials({ read: async () => 'not json' }).google(), /must be JSON/);
  await assert.rejects(creds.secret('../etc/passwd'), /invalid credential name/);
});

async function fakeApi() {
  const state = { items: [{ id: 'sub1', plan: 'premium' }], calls: [], keys: [] };
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    state.calls.push(`${req.method} ${req.url}`);
    state.keys.push(req.headers['x-api-key']);
    const url = new URL(req.url, 'http://x');
    const m = url.pathname.match(/^\/v1\/subscriptions\/(\w+)$/);
    const send = (s, d) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(d)); };
    if (req.headers['x-api-key'] !== 'conn-key') return send(401, { error: 'no' });
    if (url.pathname === '/v1/subscriptions' && req.method === 'GET') return send(200, { items: state.items });
    if (m && req.method === 'GET') { const it = state.items.find((x) => x.id === m[1]); return it ? send(200, it) : send(404, {}); }
    if (m && req.method === 'PATCH') { const it = state.items.find((x) => x.id === m[1]); Object.assign(it, JSON.parse(Buffer.concat(chunks).toString())); return send(200, it); }
    return send(404, {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { state, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

test('generated connectors run with their own credential and policy category, verify changes with their read operation, and are tested without changing anything', async (t) => {
  const api = await fakeApi();
  t.after(() => api.close());
  const spec = { id: 'subs', name: 'Subscriptions', base_url: `${api.url}/v1`, auth: { type: 'header', header: 'x-api-key' }, credential: 'connector.subs',
    operations: [
      { id: 'list', method: 'GET', path: '/subscriptions', category: 'read', description: 'List subscriptions' },
      { id: 'get', method: 'GET', path: '/subscriptions/{id}', category: 'read', params: { path: { id: { example: 'sub1' } } }, expect: { status: 200 } },
      { id: 'change_plan', method: 'PATCH', path: '/subscriptions/{id}', category: 'send', verify_with: 'get', expect: { contains: '{{input.body.plan}}' } },
    ] };
  const credentials = new Credentials({ read: async (a) => (a === 'connector.subs' ? 'conn-key' : null) });
  const runner = new ActionRunner({ credentials, connectors: [{ id: 'subs', status: 'enabled', spec }] });
  assert.ok(runner.has('connector.subs.change_plan'));
  assert.equal(runner.changes('connector.subs.list'), false);

  const tests = await testConnector(spec, { credentials, fetch: globalThis.fetch });
  assert.deepEqual(tests.map((x) => [x.operation, x.ok, Boolean(x.dry_run)]), [['list', true, false], ['get', true, false], ['change_plan', true, true]]);
  assert.ok(!api.state.calls.some((c) => c.startsWith('PATCH')), 'testing changed nothing');

  const env = memoryEnv({ key: 'downgrade' });
  const r = await runner.run('connector.subs.change_plan', { path: { id: 'sub1' }, body: { plan: 'basic' } }, env);
  assert.equal(r.verification.ok, true, r.verification.detail);
  assert.equal(env.asked[0].category, 'send');
  assert.equal(env.asked[0].domain, '127.0.0.1');
  assert.equal(api.state.items[0].plan, 'basic');
  assert.ok(api.state.keys.every((k) => k === 'conn-key'));

  // A path value cannot climb out of the base URL.
  const err = await runner.run('connector.subs.get', { path: { id: '../../admin' } }, env).catch((e) => e);
  assert.ok(err instanceof Error);
  assert.ok(!api.state.calls.some((c) => c.includes('/admin')));
  runner.setConnectors([]);
  assert.equal(runner.has('connector.subs.list'), false, 'a disabled connector disappears');
});

test('engine-run actions wait for the owner instead of blocking, and record verification in the daemon journal', async () => {
  const calls = [];
  let decision = 'ask';
  const client = { async call(m, p) {
    calls.push([m, p]);
    if (m === 'authz.check') return decision === 'allow' ? { decision: 'allow' } : decision === 'deny' ? { decision: 'deny', reason: 'no rule' } : { decision: 'ask', approval_id: 'ap1' };
    if (m === 'journal.begin') return { action: { id: 'a1' } };
    return {};
  } };
  const env = engineEnv(client, { key: 'problem:p1:1', problemId: 'p1', kind: 'development', summary: 'fix CI' });
  const err = await env.authorize({ category: 'code.push', summary: 'push' }).catch((e) => e);
  assert.ok(err instanceof NotAuthorizedError);
  assert.equal(err.pending, 'ap1');
  assert.equal(calls[0][1].create_approval, true);
  assert.equal(calls[0][1].problem_id, 'p1');
  decision = 'deny';
  assert.equal((await env.authorize({ category: 'send', summary: 's' }).catch((e) => e)).denied, true);
  decision = 'allow';
  await env.authorize({ category: 'send', summary: 's' });
  const done = await env.act('action.x', { describe: 'x' }, async () => ({ id: 1 }), { key: 'k', verify: async () => ({ verified: true, evidence: { sha: 'abc' } }) });
  assert.deepEqual(done.result, { id: 1 });
  const verify = calls.find(([m]) => m === 'journal.verify')[1];
  assert.equal(verify.verified, true);
  assert.equal(verify.evidence.sha, 'abc');
});

test('a restarted agent task settles its interrupted application actions from the application, and changes nothing else while another outcome is unknown', { timeout: 60000 }, async (t) => {
  const gh = await fakeGitHub();
  t.after(() => gh.close());
  const home = mkdtempSync(join(tmpdir(), 'op-agent-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const runner = githubRunner(gh);
  execFileSync('git', ['branch', 'operator/done', 'main'], { cwd: gh.bare });
  const env = memoryEnv({ key: 'task-9' });
  const reconciled = [];
  const ctx = { id: 'task-9', task: { kind: 'development', goal: 'g', input: {} }, signal: new AbortController().signal,
    client: { call: async () => [] }, authorize: async () => ({ approved: true }), act: env.act, uncertainActions: async () => [],
    reconcile: async (id, outcome, evidence) => { reconciled.push({ id, outcome, evidence }); }, throwIfCancelled() {} };
  const agent = new ToolAgent(ctx, { router: null, home, sandbox: null, memory: false, actions: runner });
  agent.uncertain = [
    { id: 'a1', kind: 'action.github.push_branch', intent: { action: 'github.push_branch', describe: 'push', input: { repo: 'owner/app', branch: 'operator/done', message: 'm' } } },
    { id: 'a2', kind: 'action.github.push_branch', intent: { action: 'github.push_branch', describe: 'push', input: { repo: 'owner/app', branch: 'operator/never', message: 'm' } } },
    { id: 'a3', kind: 'http.post', intent: { describe: 'POST https://hooks.example/x' } },
  ];
  await agent.settleActions();
  assert.deepEqual(reconciled.map((r) => [r.id, r.outcome]), [['a1', 'happened'], ['a2', 'not_happened']]);
  assert.deepEqual(agent.openUncertain.map((u) => u.id), ['a3'], 'only the one no application can answer is left to the model');
  assert.ok(agent.toolsNow().some((x) => x.name === 'reconcile_action'));
  const tool = agent.toolsNow().find((x) => x.name === 'app_action');
  assert.ok(tool.input_schema.properties.action.enum.includes('github.push_branch'));
  assert.match(tool.description, /github\.push_branch \[changes something\]/);

  // While a3 is unknown: reading is fine, changing is not.
  assert.match(await agent.execute('app_action', { action: 'github.pull', input: { repo: 'owner/app', number: 7 } }), /"mine":true/);
  await assert.rejects(agent.execute('app_action', { action: 'github.comment', input: { repo: 'owner/app', number: 7, body: 'hi' } }), /First settle/);
  await assert.rejects(agent.execute('run_command', { command: 'node', args: ['-v'], cwd: '../..' }), /First settle|inside the task workspace/);
  agent.uncertain[2].settled = true;
  assert.match(await agent.execute('app_action', { action: 'github.comment', input: { repo: 'owner/app', number: 7, body: 'Fixed in operator/done' } }), /Done and confirmed/);
  assert.equal(agent.actionResults[0].verified, true);
  await assert.rejects(agent.execute('run_command', { command: 'node', args: ['-v'], cwd: '../..' }), /inside the task workspace/);
});

test('plans see which applications can run: an action whose connector has no credential stored is not usable', async () => {
  const stored = new Map([['github', 'ghp_x']]);
  const runner = new ActionRunner({ credentials: new Credentials({ read: async (a) => stored.get(a) ?? null, env: {} }), refreshMs: 0 });
  assert.equal(runner.usable('gmail.send'), true, 'nothing is known before the first look');
  await runner.refresh({ force: true });
  assert.deepEqual([runner.usable('github.push_branch'), runner.usable('gmail.send'), runner.usable('calendar.move_event'), runner.usable('nope')], [true, false, false, false]);
  assert.equal(runner.has('gmail.send'), true, 'still a known action');
  stored.set('google', JSON.stringify({ client_id: 'c', refresh_token: 'r' }));
  await runner.refresh();
  assert.equal(runner.usable('gmail.send'), true, 'connected since');
  assert.equal(await new Credentials({ read: async () => null, env: { GOOGLE_REFRESH_TOKEN: 'r' } }).has('google'), true);
  assert.equal(await new Credentials({ read: async () => null, env: {} }).has('connector.subs', { credential: 'connector.subs' }), false);
  assert.equal(await new Credentials({ read: async () => null, env: {} }).has('connector.open', {}), true, 'a connector that needs no key');
});
