// Core agents under a real operatord: tool agents with scripted model providers (the providers
// are fakes; the daemon, worker runtime, journal, authorization and router are real).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Router, textOf } from '../../packages/providers/index.js';
import { toolWorker } from '../../apps/core/workers.js';
import { startDaemon, skipWithoutDaemon, until } from '../helpers/daemon.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
const call = (name, input) => ({ id: `call_${++seq}`, name, input });
const toolText = (m) => m.content.map((c) => (typeof c.content === 'string' ? c.content : textOf(c.content))).join('\n');

/** What a scripted model sees: the task text, every tool result so far and the last one. */
function view(req) {
  const results = req.messages.filter((m) => m.role === 'tool');
  const last = req.messages.at(-1);
  return {
    goal: textOf(req.messages[0].content).split('\n')[0],
    all: req.messages.map((m) => (m.role === 'tool' ? toolText(m) : textOf(m.content))).join('\n---\n'),
    step: results.length,
    lastText: last.role === 'tool' ? toolText(last) : textOf(last.content),
    system: String(req.system || ''),
    tools: (req.tools || []).map((t) => t.name),
  };
}

/** A model provider scripted as a function of the conversation. */
function provider(name, decide) {
  const calls = [];
  return {
    calls, trust: 'personal',
    adapter: {
      name, models: { m: { input: 1, output: 5 } },
      async chat(req) {
        calls.push(req);
        const out = await decide(view(req), req);
        return { text: '', toolCalls: [], usage: { inputTokens: 300, outputTokens: 60 }, model: 'm', ...out, stopReason: out.toolCalls?.length ? 'tool_use' : 'end' };
      },
    },
  };
}

/** The independent checker: accepts only claims backed by real tool output. */
const checker = (accept = (v) => /HTTP 200|exit 0|Wrote /.test(v.all)) => provider('beta', (v) => {
  if (v.system.includes('consulted')) return { text: JSON.stringify({ answer: 'n/a', confidence: 0.1, recommended_actions: [] }) };
  const ok = accept(v);
  return { text: JSON.stringify({ verified: ok, reason: ok ? 'the tool log shows it' : 'no evidence in the tool log' }) };
});

const routerFor = (daemon, alpha, beta) => new Router({
  daemon,
  providers: { alpha, beta },
  routes: { reasoning: [['alpha', 'm']], code: [['alpha', 'm']], fast: [['alpha', 'm']], verify: [['beta', 'm'], ['alpha', 'm']], consult: [['beta', 'm']] },
});

async function setup(t) {
  const d = await startDaemon();
  const home = await mkdtemp(join(tmpdir(), 'op-agents-'));
  const agent = await d.client('agent', 'agent-host');
  const owner = await d.client('owner', 'owner');
  const workers = [];
  t.after(async () => {
    for (const w of workers) await w.stop({ graceMs: 500 }).catch(() => {});
    await d.stop();
    await rm(home, { recursive: true, force: true });
  });
  return { d, home, agent, owner, workers };
}

test('tool agents run a delegated dependency graph concurrently and every completion is checked by another provider', { timeout: 60000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const { home, agent, owner, workers } = await setup(t);
  const spans = {};
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    spans[path] = { start: Date.now() };
    await sleep(400);
    spans[path].end = Date.now();
    return new Response(`value of ${path}`, { status: 200, headers: { 'content-type': 'text/plain' } });
  };
  let summarizeStarted = 0;
  const alpha = provider('alpha', (v) => {
    if (v.goal.includes('Compare')) {
      if (v.step === 0) {
        return { toolCalls: [call('delegate', { tasks: [
          { ref: 'a', kind: 'api', goal: 'Fetch /a' },
          { ref: 'b', kind: 'research', goal: 'Fetch /b' },
          { ref: 'sum', kind: 'api', goal: 'Summarize a and b', deps: ['a', 'b'] },
        ] })] };
      }
      return { toolCalls: [call('task_complete', { summary: 'Compared /a and /b', evidence: v.lastText })] };
    }
    const path = v.goal.match(/Fetch (\/\w+)/)?.[1];
    if (path) {
      if (v.step === 0) return { toolCalls: [call('http_request', { method: 'GET', url: 'https://data.example.com' + path })] };
      return { toolCalls: [call('task_complete', { summary: 'Fetched ' + path, evidence: v.lastText })] };
    }
    if (v.goal.includes('Summarize')) {
      summarizeStarted ||= Date.now();
      if (v.step === 0) return { toolCalls: [call('write_file', { path: 'summary.md', content: 'a and b compared' })] };
      return { toolCalls: [call('task_complete', { summary: 'Summary written', evidence: v.lastText })] };
    }
    return { text: 'unexpected task' };
  });
  const beta = checker();
  const router = routerFor(agent, alpha, beta);
  workers.push(await toolWorker(agent, { router, home, capacity: 2, fetchImpl }).start());

  const task = await owner.call('task.create', { kind: 'research', goal: 'Compare /a and /b' });
  const done = await owner.call('task.wait', { ids: [task.id], wait_ms: 30000 });
  const parent = done.tasks[0];
  assert.equal(parent.status, 'completed', parent.error);
  assert.match(parent.result.summary, /Compared/);
  assert.match(parent.result.check, /tool log/);

  // Subtasks ran in parallel (capacity 2, the waiting parent does not hold a slot)…
  assert.ok(spans['/a'].start < spans['/b'].end && spans['/b'].start < spans['/a'].end, `fetches overlapped: ${JSON.stringify(spans)}`);
  // …and the dependent one only after both inputs were done.
  assert.ok(summarizeStarted >= Math.max(spans['/a'].end, spans['/b'].end), 'dependency order respected');
  const children = await owner.call('task.list', { parent_id: task.id });
  assert.equal(children.length, 3);
  assert.ok(children.every((c) => c.status === 'completed'));

  // Every claim went to the other provider; the actor never judged its own work.
  const metrics = await owner.call('metrics.summary', {});
  assert.equal(metrics.completion_claims.total, 4);
  assert.equal(metrics.completion_claims.rejected_by_verifier, 0);
  assert.ok(metrics.providers['alpha/m'].calls === 8 && metrics.providers['beta/m'].calls === 4, JSON.stringify(metrics.providers));
  assert.equal(beta.calls.length, 4, 'four completion checks (parent and three subtasks)');
  assert.ok(alpha.calls.every((c) => !String(c.system).includes('strict, independent verifier')));

  // Effects are journaled with their intent.
  const journal = await owner.call('journal.list', { task_id: children.find((c) => c.goal.startsWith('Summarize')).id });
  assert.deepEqual(journal.map((a) => [a.kind, a.status]), [['file.write', 'succeeded']]);
  const workspace = join(home, '.operator', 'workspaces', children.find((c) => c.goal.startsWith('Summarize')).id);
  assert.equal(await readFile(join(workspace, 'summary.md'), 'utf8'), 'a and b compared');
});

test('a claim without evidence is rejected and the task fails instead of reporting false success', { timeout: 30000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const { home, agent, owner, workers } = await setup(t);
  const alpha = provider('alpha', () => ({ toolCalls: [call('task_complete', { summary: 'All done!', evidence: 'trust me' })] }));
  const router = routerFor(agent, alpha, checker());
  workers.push(await toolWorker(agent, { router, home, capacity: 1 }).start());
  const task = await owner.call('task.create', { kind: 'api', goal: 'Book the meeting room', max_attempts: 1 });
  const [t1] = (await owner.call('task.wait', { ids: [task.id], wait_ms: 20000 })).tasks;
  assert.equal(t1.status, 'failed');
  assert.match(t1.error, /Not confirmed as done/);
  assert.equal(alpha.calls.length, 2, 'the agent was told to keep working once, then the run stopped');
});

test('commands wait for the owner while other agents keep working; refusals are enforced by the daemon, not the model', { timeout: 60000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const { home, agent, owner, workers } = await setup(t);
  const posted = [];
  const fetchImpl = async (url, init) => {
    if (init.method !== 'GET') posted.push(url.toString());
    return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
  };
  const alpha = provider('alpha', (v) => {
    if (v.goal.includes('Run the tests')) {
      if (v.step === 0) return { toolCalls: [call('write_file', { path: 'test.js', content: "console.log('tests passed')" })] };
      if (v.step === 1) return { toolCalls: [call('run_command', { command: 'node', args: ['test.js'] })] };
      return { toolCalls: [call('task_complete', { summary: 'Tests pass', evidence: v.lastText })] };
    }
    if (v.goal.includes('Ping')) {
      if (v.step === 0) return { toolCalls: [call('http_request', { method: 'GET', url: 'https://status.example.com/' })] };
      return { toolCalls: [call('task_complete', { summary: 'Pinged', evidence: v.lastText })] };
    }
    if (v.goal.includes('Notify')) {
      if (v.step === 0) return { toolCalls: [call('http_request', { method: 'POST', url: 'https://hooks.blocked.example/notify', body: 'hi' })] };
      return { text: `I could not notify: ${v.lastText}` };
    }
    return { text: '?' };
  });
  const router = routerFor(agent, alpha, checker());
  workers.push(await toolWorker(agent, { router, home, capacity: 1, fetchImpl }).start());

  // The owner's standing rule: never send to this domain, whatever any model says.
  await owner.call('authz.rules.add', { effect: 'deny', match: { categories: ['send'], domains: ['hooks.blocked.example'] }, note: 'test' });

  const dev = await owner.call('task.create', { kind: 'development', goal: 'Run the tests' });
  const approval = await until(async () => (await owner.call('approval.list', { status: 'pending' })).find((a) => a.task_id === dev.id), { message: 'approval request' });
  assert.match(approval.summary, /node test\.js/);
  assert.equal((await owner.call('task.get', { id: dev.id })).status, 'waiting', 'blocked on the owner, not holding a worker slot');

  // While the development task waits (capacity 1), another agent task runs to completion.
  const ping = await owner.call('task.create', { kind: 'api', goal: 'Ping the status page' });
  const [pingDone] = (await owner.call('task.wait', { ids: [ping.id], wait_ms: 15000 })).tasks;
  assert.equal(pingDone.status, 'completed', pingDone.error);

  // Agents cannot approve their own requests.
  await assert.rejects(agent.call('approval.decide', { id: approval.id, approved: true }), /forbidden|owner/i);
  await owner.call('approval.decide', { id: approval.id, approved: true });
  const [devDone] = (await owner.call('task.wait', { ids: [dev.id], wait_ms: 20000 })).tasks;
  assert.equal(devDone.status, 'completed', devDone.error);
  assert.match(devDone.result.evidence, /exit 0[\s\S]*tests passed/);
  const runs = (await owner.call('journal.list', { task_id: dev.id })).filter((a) => a.kind === 'command.run');
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'succeeded');

  const notify = await owner.call('task.create', { kind: 'communication', goal: 'Notify the team', max_attempts: 1 });
  const [notifyDone] = (await owner.call('task.wait', { ids: [notify.id], wait_ms: 15000 })).tasks;
  assert.equal(notifyDone.status, 'failed');
  assert.match(notifyDone.error, /could not notify/i);
  assert.deepEqual(posted, [], 'the refused request was never sent');
  assert.equal((await owner.call('journal.list', { task_id: notify.id })).length, 0);
});

test('another AI is consulted and its recommended action is executed through authorization and the journal', { timeout: 30000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const { home, agent, owner, workers } = await setup(t);
  const alpha = provider('alpha', (v) => {
    if (v.step === 0) return { toolCalls: [call('consult_ai', { question: 'What should the release notes say?', context: 'v14 adds a daemon', apply: true })] };
    return { toolCalls: [call('task_complete', { summary: 'Release notes drafted with advice', evidence: v.lastText })] };
  });
  const beta = provider('beta', (v) => {
    if (v.system.includes('consulted')) {
      assert.ok(v.tools.length === 0 && v.system.includes('write_file'), 'the consulted model sees the actions it may recommend');
      return { text: JSON.stringify({ answer: 'Lead with the daemon.', confidence: 0.9, caveats: [],
        recommended_actions: [
          { tool: 'write_file', input: { path: 'NOTES.md', content: '# v14\nA persistent daemon.' }, why: 'draft' },
          { tool: 'delete_everything', input: {}, why: 'not an allowed tool' },
        ] }) };
    }
    return { text: JSON.stringify({ verified: /Applied write_file: Wrote/.test(v.all), reason: 'file written per the log' }) };
  });
  const router = routerFor(agent, alpha, beta);
  workers.push(await toolWorker(agent, { router, home, capacity: 1 }).start());
  const task = await owner.call('task.create', { kind: 'communication', goal: 'Draft the release notes' });
  const [done] = (await owner.call('task.wait', { ids: [task.id], wait_ms: 20000 })).tasks;
  assert.equal(done.status, 'completed', done.error);
  assert.match(done.result.evidence, /beta\/m \(confidence 0\.9\): Lead with the daemon/);
  assert.doesNotMatch(done.result.evidence, /delete_everything/);
  assert.equal(await readFile(join(home, '.operator', 'workspaces', task.id, 'NOTES.md'), 'utf8'), '# v14\nA persistent daemon.');
  assert.deepEqual((await owner.call('journal.list', { task_id: task.id })).map((a) => a.kind), ['file.write']);
  // The working conversation is stored in the daemon under a persistent id.
  const convs = await owner.call('conversation.list', { task_id: task.id });
  assert.ok(convs.length >= 1);
  assert.equal(done.result.conversation_id, convs.find((c) => c.id === done.result.conversation_id)?.id);
});

test('after a crash mid-send the next attempt reconciles instead of sending twice', { timeout: 40000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const { d, home, owner, workers } = await setup(t);
  const sent = [];
  let hang = true;
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    if (init.method === 'POST') {
      sent.push(init.body);
      if (hang) await new Promise(() => {}); // the crash happens while this request is in flight
    }
    if (u.pathname === '/sent') return new Response(JSON.stringify({ sent: sent.length ? ['hello team'] : [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const alpha = provider('alpha', (v) => {
    const pending = v.all.match(/action_id (\S+): POST/);
    const reconciled = /Recorded: POST/.test(v.all);
    if (pending && !reconciled) {
      if (!/"sent":/.test(v.lastText)) return { toolCalls: [call('http_request', { method: 'GET', url: 'https://chat.example.com/sent' })] };
      return { toolCalls: [call('reconcile_action', { action_id: pending[1], outcome: /hello team/.test(v.lastText) ? 'happened' : 'not_happened', evidence: v.lastText })] };
    }
    if (reconciled) return { toolCalls: [call('task_complete', { summary: 'Message delivered once', evidence: v.lastText + ' HTTP 200' })] };
    return { toolCalls: [call('http_request', { method: 'POST', url: 'https://chat.example.com/send', body: 'hello team' })] };
  });
  const beta = checker();

  // First host: allowed to send to this domain by a standing rule, then it "crashes".
  await owner.call('authz.rules.add', { effect: 'allow', match: { categories: ['send'], domains: ['chat.example.com'] }, note: 'test' });
  const host1 = await d.client('agent', 'host-1');
  const w1 = await toolWorker(host1, { router: routerFor(host1, alpha, beta), home, capacity: 1, fetchImpl }).start();
  const task = await owner.call('task.create', { kind: 'communication', goal: 'Tell the team hello' });
  await until(() => sent.length === 1, { message: 'first send in flight' });
  const crashedAt = Date.now();
  // The process is gone: no goodbye, no result, no more heartbeats.
  w1.stopping = true;
  clearInterval(w1.beat);
  host1.close();

  await until(async () => (await owner.call('journal.list', { task_id: task.id, status: 'uncertain' })).length === 1, { timeoutMs: 15000, message: 'action marked uncertain' });
  hang = false;
  const host2 = await d.client('agent', 'host-2');
  workers.push(await toolWorker(host2, { router: routerFor(host2, alpha, beta), home, capacity: 1, fetchImpl }).start());
  const [done] = (await owner.call('task.wait', { ids: [task.id], wait_ms: 30000 })).tasks;
  assert.equal(done.status, 'completed', done.error);
  assert.equal(sent.length, 1, 'the message was sent exactly once');
  const [action] = await owner.call('journal.list', { task_id: task.id });
  assert.equal(action.kind, 'http.post');
  assert.equal(action.status, 'succeeded');
  assert.equal(action.verification.reconciled, 'happened');
  t.diagnostic(`recovered ${Date.now() - crashedAt} ms after the crash`);
});
