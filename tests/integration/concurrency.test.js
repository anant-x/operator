// Two hosts on one operatord (say, the desktop app and a headless worker): two engines and two
// tool workers see the same problems at the same time. The daemon's leases and the journal must
// make each change happen once: one push to the pull request, one move of the calendar event,
// one task per attempt, one executed outcome per problem.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call, checker, provider, routerFor } from '../helpers/scripted.js';
import { fakeGitHub, fakeGoogle } from '../helpers/fake-apps.js';
import { toolWorker } from '../../apps/core/workers.js';
import { ActionRunner, Credentials } from '../../apps/core/actions/index.js';
import { IntelligenceEngine } from '../../apps/core/intelligence/engine.js';
import development from '../../apps/core/intelligence/modules/development.js';
import schedule from '../../apps/core/intelligence/modules/schedule.js';
import { startDaemon, skipWithoutDaemon, until } from '../helpers/daemon.js';

const DAY = 86400000, HOUR = 3600000;
const FIXED = 'export const sum = (a, b) => a + b;\n';

test('two hosts on one daemon fix a failing pull request and a calendar overlap once each: one push, one move, one task, one executed outcome', { timeout: 120000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  const gh = await fakeGitHub(), g = await fakeGoogle();
  const homes = [await mkdtemp(join(tmpdir(), 'op-host-a-')), await mkdtemp(join(tmpdir(), 'op-host-b-'))];
  const owner = await d.client('owner', 'owner');
  const stops = [];
  t.after(async () => {
    for (const s of stops.reverse()) await s().catch(() => {});
    await d.stop(); await gh.close(); await g.close();
    for (const h of homes) await rm(h, { recursive: true, force: true });
  });

  const alpha = provider('alpha', (v) => {
    const repo = /repository (\S+),/.exec(v.goal)?.[1], ref = /branch (\S+)\)/.exec(v.goal)?.[1];
    if (!repo) return { text: 'Blocked: unexpected task' };
    return [
      { toolCalls: [call('app_action', { action: 'github.failed_logs', input: { repo, ref } })] },
      { toolCalls: [call('app_action', { action: 'github.working_copy', input: { repo, base: ref, branch: ref } })] },
      { toolCalls: [call('write_file', { path: 'repo/sum.js', content: FIXED })] },
      { toolCalls: [call('run_command', { command: 'node', args: ['test.js'], cwd: 'repo' })] },
      { toolCalls: [call('app_action', { action: 'github.push_branch', input: { repo, branch: ref, message: 'Fix sum' } })] },
    ][v.step] || { toolCalls: [call('task_complete', { summary: 'Pushed a fix', evidence: v.lastText })] };
  });
  const engines = [];
  for (const [i, home] of homes.entries()) {
    const agent = await d.client('agent', `host-${i}`);
    const actions = new ActionRunner({ credentials: new Credentials({ read: async (a) => (a === 'github' ? gh.token : a === 'google' ? g.credential : null), googleTokenUrl: g.tokenUrl }),
      config: { github: gh.config, google: g.config }, home });
    const w = await toolWorker(agent, { router: routerFor(agent, alpha, checker((v) => /Done and confirmed/.test(v.all))), home, capacity: 2, actions }).start();
    stops.push(() => w.stop({ graceMs: 300 }));
    // Short ticks on both, so they really do look at the same problems at the same moments.
    const e = await new IntelligenceEngine({ client: agent, router: null, home, modules: [development, schedule], tickMs: 150, actions, id: `host-${i}`,
      config: { worldMinutes: 0, pollSeconds: 1, ciPollMinutes: 0.01, executedRecheckMinutes: 0.01, leaseSeconds: 60 } }).start();
    stops.push(() => e.stop());
    engines.push(e);
  }
  await owner.call('authz.rules.add', { effect: 'allow', match: { categories: ['execute', 'system'], apps: ['node'] }, note: 'tests' });
  await owner.call('authz.rules.add', { effect: 'allow', match: { categories: ['code.push'], domains: ['github.com'] }, note: 'push fixes' });
  await owner.call('authz.rules.add', { effect: 'allow', match: { categories: ['calendar.change'] }, note: 'tidy my calendar' });

  // Both problems arrive at once.
  const before = gh.sha('feature');
  const day = new Date(Date.now() + 2 * DAY); day.setHours(0, 0, 0, 0);
  const at = (h) => day.getTime() + h * HOUR;
  g.state.addEvent({ id: 'gym', summary: 'Gym', start: at(10), end: at(11) });
  g.state.addEvent({ id: 'advisor', summary: 'Advisor meeting', start: at(10.5), end: at(11.5), organizer: { email: 'advisor@uni.example' },
    attendees: [{ email: 'owner@example.com', self: true }, { email: 'advisor@uni.example' }] });
  await Promise.all([
    owner.call('item.upsert', { kind: 'notice', source: 'github', external_id: 'checks:owner/app#7', title: 'Checks failing on owner/app#7: test', importance: 0.8,
      data: { url: 'https://github.com/owner/app/pull/7', repo: 'owner/app', number: 7, sha: before, head: 'feature', base: 'main', failing: ['test'] } }),
    owner.call('item.upsert', { kind: 'event', source: 'calendar', external_id: 'ics:gym', title: 'Gym', due_at: at(10), importance: 0.3, data: { end: at(11) } }),
    owner.call('item.upsert', { kind: 'event', source: 'calendar', external_id: 'ics:advisor', title: 'Advisor meeting', due_at: at(10.5), importance: 0.8, data: { end: at(11.5) } }),
  ]);

  const dev = await until(async () => (await owner.call('problem.list', { status: ['resolved'], limit: 20 })).find((p) => p.module === 'development'), { timeoutMs: 90000, everyMs: 200, message: 'the fix resolved' });
  const moved = await until(async () => (await owner.call('problem.list', { status: ['prepared'], limit: 20 })).find((p) => p.module === 'schedule' && p.plan?.stage === 'executed'), { timeoutMs: 30000, everyMs: 200, message: 'the move' });
  const gym = g.state.events.get('gym');
  await owner.call('item.upsert', { kind: 'event', source: 'calendar', external_id: 'ics:gym', title: 'Gym', due_at: Date.parse(gym.start.dateTime), importance: 0.3, data: { end: Date.parse(gym.end.dateTime) } });
  await until(async () => (await owner.call('problem.get', { id: moved.id })).status === 'resolved', { timeoutMs: 30000, message: 'the move resolved' });
  // Let both engines run a few more passes over what is now resolved.
  await Promise.all(engines.map((e) => e.runTick()));
  await Promise.all(engines.map((e) => e.runTick()));

  assert.equal(execFileSync('git', ['rev-list', '--count', `${before}..feature`], { cwd: gh.bare, encoding: 'utf8' }).trim(), '1', 'one push to the pull request');
  assert.equal(g.state.calls.filter((c) => c.startsWith('PATCH ') && c.includes('/events/gym')).length, 1, 'one move of the event');
  const tasks = await owner.call('task.list', { limit: 100 });
  assert.equal(tasks.filter((x) => x.kind === 'development').length, 1, 'one task for the fix');
  const journal = await owner.call('journal.list', { limit: 500 });
  assert.equal(journal.filter((a) => a.kind === 'action.github.push_branch').length, 1);
  assert.equal(journal.filter((a) => a.kind === 'action.calendar.move_event').length, 1);
  const s = (await owner.call('outcomes.summary', { since: Date.now() - DAY })).current;
  assert.deepEqual([s.problems_resolved, s.stages.executed, s.recurrences], [2, 2, 0]);
  assert.equal((await owner.call('problem.list', { status: ['resolved'], limit: 20 })).length, 2, 'each problem once');
  assert.ok(dev.verification.results.some((r) => r.check === 'ci' && r.ok));
  // Neither host failed while contending with the other for the same problems.
  assert.deepEqual(engines.map((e) => e.status.errors.filter((x) => !/disconnected/.test(x.error))), [[], []]);
});
