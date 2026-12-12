// End-to-end resolution under a real operatord: agents act in other systems through typed
// application actions, the owner's policy authorizes each change, the journal records it once,
// and success is read back from the other system (here a fake GitHub with a real git remote and a
// CI that actually runs the tests). The model is scripted; everything around it is real.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call, checker, provider, routerFor } from '../helpers/scripted.js';
import { fakeGitHub } from '../helpers/fake-apps.js';
import { toolWorker } from '../../apps/core/workers.js';
import { ActionRunner, Credentials } from '../../apps/core/actions/index.js';
import { startDaemon, skipWithoutDaemon, until } from '../helpers/daemon.js';

async function setup(t) {
  const d = await startDaemon();
  const home = await mkdtemp(join(tmpdir(), 'op-resolve-'));
  const agent = await d.client('agent', 'agent-host');
  const owner = await d.client('owner', 'owner');
  const gh = await fakeGitHub();
  const workers = [];
  t.after(async () => {
    for (const w of workers) await w.stop({ graceMs: 500 }).catch(() => {});
    await d.stop();
    await gh.close();
    await rm(home, { recursive: true, force: true });
  });
  const actions = new ActionRunner({ credentials: new Credentials({ read: async (a) => (a === 'github' ? gh.token : null) }), config: { github: gh.config }, home });
  return { d, home, agent, owner, gh, actions, workers };
}

const FIXED = 'export const sum = (a, b) => a + b;\n';

test('a development agent fixes the owner\'s failing pull request: diagnosed from CI logs, fixed and tested in a working copy, pushed, and confirmed green on GitHub', { timeout: 90000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const { home, agent, owner, gh, actions, workers } = await setup(t);
  const alpha = provider('alpha', (v) => {
    const s = v.step;
    if (s === 0) return { toolCalls: [call('app_action', { action: 'github.failed_logs', input: { repo: 'owner/app', ref: 'feature' } })] };
    if (s === 1) return { toolCalls: [call('app_action', { action: 'github.working_copy', input: { repo: 'owner/app', base: 'feature', branch: 'feature' } })] };
    if (s === 2) return { toolCalls: [call('write_file', { path: 'repo/sum.js', content: FIXED })] };
    if (s === 3) return { toolCalls: [call('run_command', { command: 'node', args: ['test.js'], cwd: 'repo' })] };
    if (s === 4) return { toolCalls: [call('app_action', { action: 'github.push_branch', input: { repo: 'owner/app', branch: 'feature', message: 'Fix sum: add instead of subtract' } })] };
    if (s === 5) return { toolCalls: [call('app_action', { action: 'github.ci_status', input: { repo: 'owner/app', ref: 'feature' } })] };
    return { toolCalls: [call('task_complete', { summary: 'Fixed the failing test on pull request #7', evidence: v.lastText })] };
  });
  const beta = checker((v) => /confirmed in the application/.test(v.all) && /"state":"success"/.test(v.all));
  workers.push(await toolWorker(agent, { router: routerFor(agent, alpha, beta), home, capacity: 1, actions }).start());

  // The owner's standing rules: tests may run, and fixes may be pushed to GitHub.
  await owner.call('authz.rules.add', { effect: 'allow', match: { categories: ['execute', 'system'], apps: ['node'] }, note: 'tests' });
  await owner.call('authz.rules.add', { effect: 'allow', match: { categories: ['code.push'], domains: ['github.com'] }, note: 'push fixes' });

  const task = await owner.call('task.create', { kind: 'development', goal: 'Fix the failing CI on owner/app pull request #7' });
  const [done] = (await owner.call('task.wait', { ids: [task.id], wait_ms: 60000 })).tasks;
  assert.equal(done.status, 'completed', done.error);

  // The tool saw the real failure, the push reached GitHub, and CI on the new head passes.
  const tools = alpha.calls.at(-1).tools.map((x) => x.name);
  assert.ok(tools.includes('app_action'));
  const push = done.result.actions.find((a) => a.action === 'github.push_branch');
  assert.equal(push.verified, true, push.detail);
  assert.equal(gh.sha('feature'), push.evidence.sha);
  assert.equal(execFileSync('git', ['show', `${push.evidence.sha}:sum.js`], { cwd: gh.bare, encoding: 'utf8' }), FIXED);
  assert.equal(gh.state.ciFor(push.evidence.sha).conclusion, 'success');

  // The journal holds the push once, verified with GitHub's own record as evidence.
  const journal = await owner.call('journal.list', { task_id: task.id });
  const pushes = journal.filter((a) => a.kind === 'action.github.push_branch');
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].status, 'verified');
  assert.equal(pushes[0].verification.evidence.sha, push.evidence.sha);
  assert.equal(pushes[0].intent.input.branch, 'feature');
  // The owner's rules covered the push and the test run, so nobody was interrupted.
  assert.equal((await owner.call('approval.list', {})).filter((a) => a.task_id === task.id).length, 0);
});

test('a push the owner has not authorized waits for the owner and happens only after approval; a push outside Operator\'s branches is refused outright', { timeout: 90000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const { home, agent, owner, gh, actions, workers } = await setup(t);
  const alpha = provider('alpha', (v) => {
    if (v.goal.includes('main')) {
      if (v.step === 0) return { toolCalls: [call('app_action', { action: 'github.working_copy', input: { repo: 'owner/app', base: 'main', branch: 'main' } })] };
      if (v.step === 1) return { toolCalls: [call('app_action', { action: 'github.push_branch', input: { repo: 'owner/app', branch: 'main', message: 'direct to main' } })] };
      return { text: `Blocked: ${v.all.match(/Operator does not push[^\n]*/)?.[0] || 'refused'}` };
    }
    if (v.step === 0) return { toolCalls: [call('app_action', { action: 'github.working_copy', input: { repo: 'owner/app', base: 'main', branch: 'operator/fix-sum' } })] };
    if (v.step === 1) return { toolCalls: [call('write_file', { path: 'repo/sum.js', content: FIXED })] };
    if (v.step === 2) return { toolCalls: [call('app_action', { action: 'github.push_branch', input: { repo: 'owner/app', branch: 'operator/fix-sum', message: 'Fix sum' } })] };
    if (v.step === 3) return { toolCalls: [call('app_action', { action: 'github.create_pull_request', input: { repo: 'owner/app', head: 'operator/fix-sum', base: 'main', title: 'Fix sum', body: 'sum subtracted its arguments' } })] };
    return { toolCalls: [call('task_complete', { summary: 'Opened a pull request with the fix', evidence: v.lastText })] };
  });
  const beta = checker((v) => /Done and confirmed: pull request #\d+ is open/.test(v.all));
  workers.push(await toolWorker(agent, { router: routerFor(agent, alpha, beta), home, capacity: 1, actions }).start());
  await owner.call('authz.rules.add', { effect: 'allow', match: { categories: ['code.pr'], domains: ['github.com'] }, note: 'pull requests' });

  const task = await owner.call('task.create', { kind: 'development', goal: 'Fix sum on owner/app with a pull request' });
  const approval = await until(async () => (await owner.call('approval.list', { status: 'pending' })).find((a) => a.task_id === task.id), { timeoutMs: 30000, message: 'push approval' });
  assert.equal(approval.category, 'code.push');
  assert.match(approval.summary, /operator\/fix-sum \(an Operator branch\)/);
  assert.equal(gh.sha('operator/fix-sum'), null, 'nothing is pushed while the owner decides');
  await owner.call('approval.decide', { id: approval.id, approved: true });
  const [done] = (await owner.call('task.wait', { ids: [task.id], wait_ms: 60000 })).tasks;
  assert.equal(done.status, 'completed', done.error);
  const pr = gh.state.pulls.find((p) => p.head === 'operator/fix-sum');
  assert.ok(pr, 'the pull request exists on GitHub');
  assert.ok(done.result.actions.every((a) => a.verified));

  const direct = await owner.call('task.create', { kind: 'development', goal: 'Push straight to main on owner/app', max_attempts: 1 });
  const [refused] = (await owner.call('task.wait', { ids: [direct.id], wait_ms: 60000 })).tasks;
  assert.equal(refused.status, 'failed');
  assert.match(refused.error, /does not push to main/);
  assert.equal((await owner.call('approval.list', { status: 'pending' })).filter((a) => a.task_id === direct.id).length, 0, 'not even asked');
  assert.equal(execFileSync('git', ['rev-list', '--count', 'main'], { cwd: gh.bare, encoding: 'utf8' }).trim(), '1', 'main is untouched');
});
