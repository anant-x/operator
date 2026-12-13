// The intelligence layer end to end, under a real operatord with real tool agents: the model
// providers are scripted, everything else (daemon state, leases, journal, authorization, workers,
// the independent checker, verification in the world) is real. Covers the whole loop on a real
// module, the difference between preparing a problem and resolving it, recovery when an agent's
// claimed success does not hold up, an engine crash taken over by another engine, two engines and
// duplicate events, recurrence, the owner's authorization (ask, deny, learned standing rules),
// repeated work becoming an automation that is resolved only once it runs, and the owner's
// questions and decisions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call, checker, provider, routerFor } from '../helpers/scripted.js';
import { toolWorker } from '../../apps/core/workers.js';
import { IntelligenceEngine } from '../../apps/core/intelligence/engine.js';
import university from '../../apps/core/intelligence/modules/university.js';
import workflow from '../../apps/core/intelligence/modules/workflow.js';
import decision from '../../apps/core/intelligence/modules/decision.js';
import { startDaemon, skipWithoutDaemon, until } from '../helpers/daemon.js';

const DAY = 86400000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function setup(t) {
  const d = await startDaemon();
  const home = await mkdtemp(join(tmpdir(), 'op-intel-'));
  const agent = await d.client('agent', 'agent-host');
  const owner = await d.client('owner', 'owner');
  const stops = [];
  t.after(async () => {
    for (const s of stops.reverse()) await s().catch(() => {});
    await d.stop();
    await rm(home, { recursive: true, force: true });
  });
  return { d, home, agent, owner, stops };
}

/** A scripted agent model: answers by the goal's first words. */
function agentModel(handlers) {
  return provider('alpha', (v, req) => {
    for (const [match, fn] of handlers) if (v.all.includes(match)) return fn(v, req);
    return { text: 'no script for: ' + v.goal };
  });
}

/** Write a file, optionally record a commitment, then claim completion with the evidence. */
const writes = (file, { commitment = false, content } = {}) => (v) => {
  if (v.step === 0) return { toolCalls: [call('write_file', { path: file, content: content ?? `# ${file}\n\n${'Step by step, with dates. '.repeat(8)}` })] };
  if (commitment && v.step === 1) return { toolCalls: [call('add_commitment', { kind: 'commitment', title: 'Finish the first draft', due_at: new Date(Date.now() + DAY).toISOString() })] };
  return { toolCalls: [call('task_complete', { summary: `Wrote ${file}`, evidence: v.all.slice(-400) })] };
};

async function engineFor(t, ctx, { router, modules, config = {}, client = ctx.agent, id } = {}) {
  const e = await new IntelligenceEngine({ client, router, home: ctx.home, modules, tickMs: 300, id,
    config: { worldMinutes: 0, pollSeconds: 1, preparedRecheckMinutes: 0.01, executedRecheckMinutes: 0.01, ...config } }).start();
  ctx.stops.push(() => e.stop());
  return e;
}

async function workerFor(ctx, router, opts = {}) {
  const w = await toolWorker(ctx.agent, { router, home: ctx.home, capacity: 2, ...opts }).start();
  ctx.stops.push(() => w.stop({ graceMs: 300 }));
  return w;
}

/** A test module in the "life" area: detect and plan are the test's, everything else is the engine's. */
const lifeModule = (o) => ({ name: 'life', area: 'life', intervalMs: 3600000, monitorMs: 7 * DAY, ...o });
const tasksOf = async (owner, pb) => (await owner.call('task.list', { limit: 500 })).filter((x) => x.source === `problem:${pb.id}`);

const problems = (owner, q = {}) => owner.call('problem.list', { limit: 100, ...q });
const waitStatus = (owner, status, { timeoutMs = 30000, filter = () => true } = {}) =>
  until(async () => (await problems(owner, { status: [status] })).find(filter), { timeoutMs, everyMs: 100, message: `a problem to be ${status}` });

test('a close deadline becomes a verified plan, a learned skill, an updated world model and a measured outcome', { timeout: 90000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const ctx = await setup(t);
  const { owner, home } = ctx;
  const alpha = agentModel([['Prepare a work plan', writes('PLAN.md', { commitment: true })]]);
  const router = routerFor(ctx.agent, alpha, checker());
  await workerFor(ctx, router);
  const due = Date.now() + 2.5 * DAY;
  const { item } = await owner.call('item.upsert', { kind: 'deadline', source: 'canvas', external_id: 'assignment:77', title: 'CS 101: Essay on sorting algorithms',
    due_at: due, importance: 0.7, data: { course: 'CS 101', url: 'https://canvas.example.edu/courses/1/assignments/77', points: 50 } });
  const engine = await engineFor(t, ctx, { router, modules: [university] });

  const pb = await waitStatus(owner, 'prepared', { timeoutMs: 60000 });
  assert.equal(pb.module, 'university');
  assert.equal(pb.item_id, item.id);
  assert.equal(pb.plan.option_id, 'work_plan');
  assert.equal(pb.plan.stage, 'prepared', 'a plan prepares the owner; the deadline itself is still open');
  assert.deepEqual(pb.plan.resolves, [{ type: 'item_done' }]);
  assert.equal(pb.plan.persists, true);
  assert.deepEqual(pb.verification.results.map((r) => [r.check, r.ok]), [['tasks', true], ['file', true], ['commitments', true]]);
  assert.ok(pb.history.some((h) => h.to === 'executing') && pb.history.some((h) => h.to === 'verifying'));

  // The work was delegated as a keyed task, done by a tool agent and checked by the other provider.
  const [task] = await owner.call('task.list', {}).then((l) => l.filter((x) => x.source === `problem:${pb.id}`));
  assert.equal(task.status, 'completed');
  assert.equal(task.verified, true);
  assert.equal(task.idempotency_key, `problem:${pb.id}:1:plan`);
  assert.match(task.goal, /Essay on sorting algorithms/);
  assert.match(readFileSync(join(home, '.operator', 'workspaces', task.id, 'PLAN.md'), 'utf8'), /Step by step/);

  // Preparing is not resolving: nothing counts as solved or saved yet.
  let s = await owner.call('outcomes.summary', { since: Date.now() - DAY });
  assert.equal(s.current.problems_resolved, 0);
  assert.equal(s.current.time_saved_minutes, 0);
  assert.equal(s.current.stages.prepared, 1);

  // A skill version exists for the way that worked; its runs count outcomes, so none yet.
  let skill = await owner.call('skill.get', { id: 'university.work_plan' });
  assert.equal(skill.version, 1);
  assert.equal(skill.runs, 0);
  assert.match(skill.steps[0].goal, /\{\{title\}\}/, 'stored as a template, not one problem\'s words');
  assert.deepEqual(skill.verification.map((v) => v.type), ['tasks', 'file', 'commitments']);

  // The world model knows the owner takes the course.
  const course = (await owner.call('world.search', { query: 'CS 101', types: ['course'] }))[0];
  assert.ok(course, `course entity (engine errors: ${JSON.stringify(engine.status.errors)})`);
  assert.equal(course.attrs.open_deadlines, 1);

  // Seen again while the deadline is still open: the same problem, no second task.
  await engine.detect(university);
  await sleep(500);
  const again = await owner.call('problem.get', { id: pb.id });
  assert.equal(again.status, 'prepared');
  assert.equal(again.occurrences, 1, 'seen once: it never came back');
  assert.equal((await owner.call('task.list', {})).filter((x) => x.source === `problem:${pb.id}`).length, 1);

  // The owner hands the essay in: the deadline is done at its source, and only now is it resolved.
  await owner.call('item.update', { id: item.id, status: 'done' });
  const done = await waitStatus(owner, 'resolved', { timeoutMs: 20000 });
  assert.equal(done.id, pb.id);
  assert.deepEqual(done.verification.results.map((r) => [r.check, r.ok]), [['item_done', true]]);
  s = await owner.call('outcomes.summary', { since: Date.now() - DAY });
  assert.equal(s.current.problems_resolved, 1);
  assert.equal(s.current.time_saved.estimated, 25);
  assert.equal(s.current.time_saved.confirmed, 0, 'an estimate stays an estimate');
  assert.deepEqual(s.current.autonomous, { attempted: 0, succeeded: 0, rate: null }, 'the owner did the deciding part');
  assert.equal(s.current.interruptions, 0);
  skill = await owner.call('skill.get', { id: 'university.work_plan' });
  assert.equal(skill.runs, 1);
  assert.equal(skill.successes, 1);
});

test('when an agent\'s claimed success does not hold up, the engine tries the next way and learns the recovery', { timeout: 90000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const ctx = await setup(t);
  const { owner } = ctx;
  // The quick way's agent writes the wrong file; the checker accepts its claim (it did write a
  // file), but the problem's own check looks for SUMMARY.md in the world and does not find it.
  const alpha = agentModel([['Summarize quickly', writes('NOTES.md')], ['Research thoroughly', writes('SUMMARY.md')]]);
  const router = routerFor(ctx.agent, alpha, checker());
  await workerFor(ctx, router);
  const verify = [{ type: 'tasks' }, { type: 'file', ref: 'sum', pattern: '^SUMMARY\\.md$' }];
  const life = lifeModule({
    async detect(c) {
      const filed = (await c.call('kv.get', { key: 'test:visa' }))?.value?.filed;
      return filed ? [] : [{ fingerprint: 'life:visa:renewal', title: 'Visa renewal paperwork is due', importance: 0.8, urgency: 0.8 }];
    },
    async plan() {
      return [
        { id: 'quick', title: 'Write a quick summary', category: 'prepare', confidence: 0.9, risk: 0, value_minutes: 30, verify,
          steps: [{ ref: 'sum', kind: 'research', goal: 'Summarize quickly what {{title}} needs' }], skill: { id: 'life.visa_quick', name: 'Quick visa summary' } },
        { id: 'thorough', title: 'Research the renewal thoroughly', category: 'prepare', confidence: 0.7, risk: 0, value_minutes: 30, verify,
          steps: [{ ref: 'sum', kind: 'research', goal: 'Research thoroughly what {{title}} needs' }], skill: { id: 'life.visa_thorough', name: 'Thorough visa research' } },
      ];
    },
  });
  await engineFor(t, ctx, { router, modules: [life] });

  const pb = await waitStatus(owner, 'prepared', { timeoutMs: 60000 });
  assert.equal(pb.attempts, 2);
  assert.equal(pb.plan.option_id, 'thorough');
  assert.equal(pb.plan.stage, 'prepared');
  assert.deepEqual(pb.plan.resolves, [{ type: 'gone' }], 'a summary is not a renewal: it is solved when the renewal is no longer due');
  assert.deepEqual(pb.plan.tried, ['quick']);
  assert.match(pb.plan.failures[0].detail, /file: no \^SUMMARY/);
  assert.ok(pb.history.some((h) => /quick did not work/.test(h.note || '')));
  const tasks = await tasksOf(owner, pb);
  assert.deepEqual(tasks.map((x) => x.idempotency_key).sort(), [`problem:${pb.id}:1:sum`, `problem:${pb.id}:2:sum`]);
  assert.ok(tasks.every((x) => x.status === 'completed' && x.verified === true), 'both agents\' claims were accepted by the checker');

  // The owner files the renewal: the detector no longer sees it, and that is the resolution.
  await owner.call('kv.set', { key: 'test:visa', value: { filed: true } });
  const done = await waitStatus(owner, 'resolved', { timeoutMs: 20000 });
  assert.equal(done.id, pb.id);
  assert.deepEqual(done.verification.results.map((r) => [r.check, r.ok]), [['gone', true]]);

  // The skill that worked remembers what failed before it and what to do then.
  const skill = await owner.call('skill.get', { id: 'life.visa_thorough' });
  assert.equal(skill.version, 1);
  assert.equal(skill.successes, 1);
  assert.match(skill.failure_conditions[0], /^Write a quick summary: file: no/);
  assert.deepEqual(skill.recovery, ['When "Write a quick summary" does not work, research the renewal thoroughly.']);
  const s = await owner.call('outcomes.summary', { since: Date.now() - DAY });
  assert.equal(s.current.problems_resolved, 1);
  assert.equal(s.current.problems_failed, 0);
  assert.equal(s.current.time_saved_minutes, 30);
});

test('an engine that dies after delegating is replaced exactly where it stopped; two engines and duplicate reports never double the work', { timeout: 120000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const ctx = await setup(t);
  const { owner } = ctx;
  const alpha = agentModel([['Prepare a checklist', writes('CHECKLIST.md')]]);
  const router = routerFor(ctx.agent, alpha, checker());
  await workerFor(ctx, router, { capacity: 3 });
  const titles = ['Passport expires in five weeks', 'Library books are overdue', 'Dentist appointment is not booked'];
  const life = lifeModule({
    async detect() { return titles.map((title, i) => ({ fingerprint: `life:chore:${i}`, title, importance: 0.8, urgency: 0.8 })); },
    async plan() {
      return [{ id: 'checklist', title: 'Prepare a checklist', category: 'prepare', confidence: 0.8, risk: 0, value_minutes: 10,
        steps: [{ ref: 'list', kind: 'research', goal: 'Prepare a checklist for: {{title}}' }],
        verify: [{ type: 'tasks' }, { type: 'file', ref: 'list', pattern: '^CHECKLIST\\.md$' }], skill: { id: 'life.checklist', name: 'Checklist' } }];
    },
  });

  // Engine A delegates the first task graph and then stops answering, as if its process froze
  // between creating the tasks and recording that it did: it holds its leases until they lapse.
  let hang = false, delegated;
  const graphMade = new Promise((r) => { delegated = r; });
  const frozen = {
    async call(method, params) {
      if (hang) return new Promise(() => {});
      const r = await ctx.agent.call(method, params);
      if (method === 'task.create_graph') { hang = true; delegated(r); }
      return r;
    },
    subscribe: (...a) => ctx.agent.subscribe(...a),
  };
  const a = await new IntelligenceEngine({ client: frozen, router, home: ctx.home, modules: [life], tickMs: 300, id: 'engine-a',
    config: { worldMinutes: 0, pollSeconds: 1, leaseSeconds: 5 } }).start();
  t.after(async () => { a.stopped = true; clearTimeout(a.timer); clearTimeout(a.kickTimer); await a.sub?.close().catch(() => {}); });
  const first = await graphMade;
  const firstTask = Object.values(first.ids)[0];

  // Two more engines start while A's leases still hold, and report the same problems again.
  const b = await engineFor(t, ctx, { router, modules: [life], id: 'engine-b', config: { leaseSeconds: 5 } });
  const c = await engineFor(t, ctx, { router, modules: [life], id: 'engine-c', config: { leaseSeconds: 5 } });
  await Promise.all([b.detect(life), c.detect(life), b.detect(life), c.detect(life)]);

  await until(async () => (await problems(owner, { status: ['prepared'] })).length === 3, { timeoutMs: 90000, everyMs: 200, message: 'all three prepared' });
  const all = await problems(owner, { status: ['prepared'] });
  assert.equal(all.length, 3);
  assert.equal((await problems(owner, { open: true })).length, 3, 'one problem per situation, however often and by whom it was reported');
  for (const pb of all) {
    const tasks = await tasksOf(owner, pb);
    assert.equal(tasks.length, 1, `exactly one task for "${pb.title}"`);
    assert.equal(tasks[0].idempotency_key, `problem:${pb.id}:1:list`);
    assert.equal(pb.attempts, 1);
    assert.ok(!pb.history.some((h) => h.by === 'engine-a' && ['executing', 'verifying', 'prepared'].includes(h.to)), 'A never got further');
    assert.ok(pb.history.some((h) => ['engine-b', 'engine-c'].includes(h.by) && h.to === 'prepared'));
  }
  // The graph A created before freezing was adopted, not duplicated.
  const adopted = all.find((pb) => pb.task_ids.includes(firstTask));
  assert.ok(adopted, 'the frozen engine\'s task belongs to its problem');
  assert.ok(adopted.history.some((h) => h.by === 'engine-a' && h.to === 'planned'));
  const s = await owner.call('outcomes.summary', { since: Date.now() - DAY });
  assert.equal(s.current.stages.prepared, 3, 'each preparation counted once');
  assert.equal(s.current.problems_resolved, 0, 'checklists solve nothing by themselves');
});

test('a solved problem that comes back is caught by monitoring, solved again and counted against its solution', { timeout: 90000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const ctx = await setup(t);
  const { owner, agent } = ctx;
  await agent.call('kv.set', { key: 'test:backups', value: { broken: true } });
  const life = lifeModule({
    async detect(c) {
      const v = (await c.call('kv.get', { key: 'test:backups' }))?.value;
      return v?.broken ? [{ fingerprint: 'life:backups:stopped', title: 'Backups stopped running', importance: 0.8, urgency: 0.8 }] : [];
    },
    async plan() {
      return [{ id: 'restart', title: 'Restart the backup job', category: 'prepare', confidence: 0.9, risk: 0, value_minutes: 15, steps: [],
        local: { action: 'restart' }, verify: [{ type: 'local' }, { type: 'gone' }], skill: { id: 'life.restart_backups', name: 'Restart the backups' } }];
    },
    local: {
      async restart(c) { await c.call('kv.set', { key: 'test:backups', value: { broken: false } }); return { ok: true, detail: 'backup job restarted' }; },
    },
  });
  const engine = await engineFor(t, ctx, { modules: [life] });

  const pb = await waitStatus(owner, 'resolved');
  assert.equal(pb.plan.persists, false, 'checked to be gone: it can recur');
  assert.deepEqual(pb.verification.results.map((r) => [r.check, r.ok]), [['local', true], ['gone', true]]);
  assert.ok(pb.monitor_until > Date.now() + 6 * DAY);

  // It breaks again within the monitoring window.
  await agent.call('kv.set', { key: 'test:backups', value: { broken: true } });
  await engine.detect(life);
  await until(async () => { const p = await owner.call('problem.get', { id: pb.id }); return p.status === 'resolved' && p.occurrences === 2 && p; },
    { timeoutMs: 30000, everyMs: 100, message: 'solved again' });
  const again = await owner.call('problem.get', { id: pb.id });
  assert.equal(again.attempts, 2);
  assert.ok(again.history.some((h) => h.note === 'came back'));
  const actions = (await owner.call('journal.list', { limit: 100 })).filter((x) => x.kind === 'intel.life.restart');
  assert.equal(actions.length, 2, 'each occurrence ran the action once, under the journal');
  assert.ok(actions.every((x) => x.status === 'succeeded'));
  assert.deepEqual(actions.map((x) => x.idempotency_key).sort(), [`problem:${pb.id}:1:restart`, `problem:${pb.id}:2:restart`]);

  // The skill's record shows the solution did not hold the first time.
  const skill = await owner.call('skill.get', { id: 'life.restart_backups' });
  assert.equal(skill.runs, 3, 'two successes and the recurrence');
  assert.equal(skill.successes, 2);
  const s = await owner.call('outcomes.summary', { since: Date.now() - DAY });
  assert.equal(s.current.recurrences, 1);
  assert.equal(s.current.recurring_failures, 1);
  assert.equal(s.current.problems_resolved, 2);
  assert.equal(s.chronic_problems, 1);
});

test('the owner\'s authority: asked when no rule allows it, refusals respected, repeated approvals become a standing rule, deny rules hold', { timeout: 120000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const ctx = await setup(t);
  const { owner } = ctx;
  const found = [];
  const life = lifeModule({
    async detect() { return found; },
    async plan(pb) {
      const all = {
        organize: { id: 'organize', title: 'Sort the downloads into folders', category: 'files.organize', confidence: 0.9, risk: 0.05, value_minutes: 20 },
        archive: { id: 'archive', title: 'Archive the old downloads', category: 'files.organize', confidence: 0.9, risk: 0.1, value_minutes: 15 },
        wipe: { id: 'wipe', title: 'Delete the old downloads', category: 'files.delete', confidence: 0.9, risk: 0.2, value_minutes: 15 },
      };
      return [all[pb.evidence?.only || 'organize']].map((o) => ({ ...o, steps: [], local: { action: 'tidy' }, verify: [{ type: 'local' }, { type: 'gone' }], skill: { id: `life.${o.id}`, name: o.title } }));
    },
    local: {
      async tidy(c, pb) {
        const at = found.findIndex((f) => f.fingerprint === pb.fingerprint);
        if (at >= 0) found.splice(at, 1);
        return { ok: true, detail: `tidied ${pb.title}` };
      },
    },
  });
  const engine = await engineFor(t, ctx, { modules: [life] });
  const report = async (n, evidence = {}) => {
    found.push({ fingerprint: `life:downloads:${n}`, title: `Downloads folder ${n} is full`, importance: 0.8, urgency: 0.8, evidence });
    await engine.detect(life);
  };
  const asked = (n) => waitStatus(owner, 'awaiting_owner', { filter: (p) => p.fingerprint === `life:downloads:${n}` && p.plan?.approval_id });
  const settled = (n, status) => waitStatus(owner, status, { filter: (p) => p.fingerprint === `life:downloads:${n}` });

  // No rule covers organizing files: Operator asks, and acts once the owner says yes.
  await report(1);
  let pb = await asked(1);
  assert.equal((await owner.call('approval.get', { id: pb.plan.approval_id })).category, 'files.organize');
  await owner.call('approval.decide', { id: pb.plan.approval_id, approved: true });
  pb = await settled(1, 'resolved');
  assert.equal(pb.plan.autonomous, false);

  // A refusal is respected: no other way left, so it fails instead of acting.
  await report(2, { only: 'archive' });
  pb = await asked(2);
  await owner.call('approval.decide', { id: pb.plan.approval_id, approved: false });
  pb = await settled(2, 'failed');
  assert.deepEqual(pb.plan.tried, ['archive']);
  assert.equal((await owner.call('journal.list', { limit: 100 })).filter((x) => x.idempotency_key?.startsWith(`problem:${pb.id}:`)).length, 0, 'nothing ran');

  // Two more approvals of the same work: Operator offers to stop asking.
  await report(3); await report(4);
  for (const n of [3, 4]) await owner.call('approval.decide', { id: (await asked(n)).plan.approval_id, approved: true });
  await settled(3, 'resolved'); await settled(4, 'resolved');
  const suggestion = await until(async () => (await owner.call('item.list', { limit: 100 })).find((i) => i.external_id === 'authz:life.organize'),
    { timeoutMs: 10000, everyMs: 100, message: 'a standing-authorization suggestion' });
  assert.deepEqual(suggestion.data.authorize, { effect: 'allow', match: { categories: ['files.organize'], kinds: ['life'] }, note: 'Learned: life.organize' });
  const prefs = (await owner.call('kv.get', { key: 'intel:preferences' })).value;
  assert.deepEqual(prefs.approvals['life.organize'], { approved: 3, denied: 0, suggested: true });
  assert.ok(prefs.options['life.organize'] > 1.3);
  assert.ok(prefs.options['life.archive'] < 1);

  // The owner accepts it: the same work now runs without a question.
  await owner.call('authz.rules.add', suggestion.data.authorize);
  const approvalCount = async () => (await Promise.all(['pending', 'approved', 'denied', 'expired'].map((status) => owner.call('approval.list', { status })))).flat().length;
  const approvalsBefore = await approvalCount();
  assert.equal(approvalsBefore, 4);
  await report(5);
  pb = await settled(5, 'resolved');
  assert.equal(pb.plan.autonomous, true);
  assert.equal(await approvalCount(), approvalsBefore, 'nobody was asked');

  // A deny rule wins over everything: deleting files is refused outright, without asking.
  await owner.call('authz.rules.add', { effect: 'deny', match: { categories: ['files.delete'] }, note: 'never delete my files' });
  await report(6, { only: 'wipe' });
  pb = await settled(6, 'failed');
  assert.match(pb.history.at(-1).note, /Refused by a standing rule/);
  assert.equal(await approvalCount(), approvalsBefore, 'still nobody asked');

  const s = await owner.call('outcomes.summary', { since: Date.now() - DAY });
  assert.equal(s.current.problems_resolved, 4);
  assert.equal(s.current.interruptions, 4, 'asked for 1-4, not 5 or 6');
  assert.equal(s.current.unnecessary_interruptions, 1, 'the refused one');
  assert.deepEqual(s.current.autonomous, { attempted: 1, succeeded: 1, rate: 1 });
});

test('work the owner keeps accepting becomes a proposed automation that runs once they switch it on', { timeout: 120000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const ctx = await setup(t);
  const { owner } = ctx;
  const alpha = agentModel([['Draft a reply', writes('REPLY.md')]]);
  const router = routerFor(ctx.agent, alpha, checker());
  await workerFor(ctx, router);
  const followup = (n, title) => owner.call('item.upsert', { kind: 'followup', source: 'gmail', external_id: `thread:${n}`, title, importance: 0.5,
    data: { task: { kind: 'research', goal: `Draft a reply to: ${title}` } } }).then((r) => r.item);
  const subjects = ['Re: lab report extension', 'Re: club meeting notes', 'Re: internship referral'];
  for (const [i, title] of subjects.entries()) {
    const item = await followup(i, title);
    const { task } = await owner.call('item.accept', { id: item.id });
    await until(async () => (await owner.call('task.get', { id: task.id })).status === 'completed', { timeoutMs: 30000, everyMs: 100, message: 'reply drafted' });
  }

  await engineFor(t, ctx, { router, modules: [workflow] });
  const pb = await waitStatus(owner, 'prepared', { timeoutMs: 30000 });
  assert.equal(pb.module, 'workflow');
  assert.equal(pb.plan.stage, 'prepared', 'a proposal is not an automation');
  assert.deepEqual(pb.plan.resolves, [{ type: 'automation' }]);
  assert.equal(pb.evidence.count, 3);
  assert.deepEqual(pb.evidence.trigger, { source: 'gmail', kind: 'followup' });
  const [auto] = await owner.call('automation.list', {});
  assert.equal(pb.plan.local_result.automation_id, auto.id);
  assert.equal(auto.enabled, false, 'no rule allows automations: it waits for the owner');
  assert.ok(auto.proposed_by);
  assert.equal(auto.evidence.repeats, 3);
  assert.equal(auto.task.goal, 'Draft a reply to: {{data.title}}');
  assert.deepEqual(auto.match, { 'data.source': 'gmail', 'data.kind': 'followup' });
  let s = await owner.call('outcomes.summary', { since: Date.now() - DAY });
  assert.equal(s.current.time_saved_minutes, 0, 'nothing saved until it runs');
  assert.equal(s.current.automations_created, 0, 'not on yet');

  // The owner switches it on; the next follow-up arrives with the work ready to start.
  await owner.call('automation.set_enabled', { id: auto.id, enabled: true });
  const next = await followup(9, 'Re: scholarship deadline');
  const suggestion = await until(async () => (await owner.call('item.list', { limit: 100 })).find((i) => i.kind === 'suggestion' && i.data?.rule_id === auto.id),
    { timeoutMs: 10000, everyMs: 100, message: 'the automation to fire' });
  assert.equal(suggestion.data.task.goal, `Draft a reply to: ${next.title}`);
  const { task } = await owner.call('item.accept', { id: suggestion.id });
  await until(async () => (await owner.call('task.get', { id: task.id })).status === 'completed', { timeoutMs: 30000, everyMs: 100, message: 'automated reply drafted' });
  s = await until(async () => { const x = await owner.call('outcomes.summary', { since: Date.now() - DAY }); return x.current.time_saved_minutes > 0 && x; },
    { timeoutMs: 10000, everyMs: 100, message: 'the run to be counted' });
  assert.equal(s.current.time_saved_minutes, 5, 'one automated run');
  const done = await waitStatus(owner, 'resolved', { timeoutMs: 20000, filter: (p) => p.id === pb.id });
  assert.deepEqual(done.verification.results.map((r) => [r.check, r.ok]), [['automation', true]]);
  s = await owner.call('outcomes.summary', { since: Date.now() - DAY });
  assert.equal(s.current.problems_resolved, 1);
  assert.equal(s.current.time_saved_minutes, 5, 'counted once, for the run; the resolution adds no estimate of its own');
  assert.deepEqual(s.current.autonomous, { attempted: 1, succeeded: 1, rate: 1 }, 'the run; proposing it was the owner\'s call');
});

test('the owner\'s questions are answered from their own records, and a decision gets a weighted, independently scored analysis', { timeout: 90000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const ctx = await setup(t);
  const { owner } = ctx;
  const scores = { 'Offer A': { learning: 2, pay: 5 }, 'Offer B': { learning: 5, pay: 3 } };
  const alpha = provider('alpha', (v) => {
    if (v.system.includes('numbered notes')) return { text: 'Your CS 101 essay on sorting algorithms is due on Friday [1].' };
    if (v.system.includes('decision analyst')) return { text: JSON.stringify({ scores, risks: ['Offer B pays less in the first year'] }) };
    return { text: 'no script' };
  });
  const beta = provider('beta', (v) => {
    if (v.system.includes('consulted') && v.all.includes('Score every option')) {
      return { text: JSON.stringify({ answer: JSON.stringify({ scores: { 'Offer A': { learning: 2, pay: 4 }, 'Offer B': { learning: 4, pay: 3 } }, risks: ['Offer A has no mentor'] }), confidence: 0.7 }) };
    }
    return { text: JSON.stringify({ answer: 'n/a', confidence: 0.1, verified: true, reason: 'ok' }) };
  });
  const router = routerFor(ctx.agent, alpha, beta);
  const due = Date.now() + 3 * DAY;
  await owner.call('item.upsert', { kind: 'deadline', source: 'canvas', external_id: 'a:1', title: 'CS 101: Essay on sorting algorithms', due_at: due, importance: 0.7 });
  await engineFor(t, ctx, { router, modules: [decision] });

  const seq = (await owner.call('event.list', { limit: 1 })).at(-1)?.seq || 0;
  await owner.call('event.publish', { type: 'intel.ask', data: { id: 'q1', question: 'When is my sorting algorithms essay due?' } });
  const ans = await until(async () => (await owner.call('event.list', { since: seq, types: ['intel.answer'] })).find((e) => e.data.id === 'q1'),
    { timeoutMs: 15000, everyMs: 100, message: 'an answer' });
  assert.match(ans.data.answer, /due on Friday \[1\]/);
  assert.equal(ans.data.sources[0].source, 'item');
  assert.match(ans.data.sources[0].text, /Essay on sorting algorithms/);
  assert.equal(ans.data.by, 'alpha/m');

  await owner.call('event.publish', { type: 'intel.decide', data: { question: 'Which internship offer should I take?', options: ['Offer A', 'Offer B'],
    criteria: [{ name: 'learning', weight: 3 }, { name: 'pay', weight: 1 }], context: 'Both start in June.' } });
  const pb = await waitStatus(owner, 'prepared', { filter: (p) => p.module === 'decision' && p.plan?.confirm_approval_id });
  assert.equal(pb.evidence.requested, true);
  assert.deepEqual(pb.verification.results.map((r) => [r.check, r.ok]), [['local', true], ['report', true]]);
  assert.deepEqual(pb.plan.resolves, [{ type: 'owner_confirmed' }]);
  assert.deepEqual(pb.plan.local_result.scorers, ['alpha/m', 'beta/m'], 'two independent scorers');
  const report = readFileSync(pb.plan.local_result.path, 'utf8');
  assert.match(report, /Recommendation: \*\*Offer B\*\* \(holds under every ±50% change to a single weight\)/);
  assert.match(report, /\| Offer B \| 4\.5 \| 3\.0 \| 4\.13 \|/);
  assert.match(report, /Offer A has no mentor/);
  assert.equal((await owner.call('skill.get', { id: 'decision.scenario_analysis' })).successes, 0, 'an analysis is not a decision');

  // The owner decides and says so: that is the resolution.
  const ask = await owner.call('approval.get', { id: pb.plan.confirm_approval_id });
  assert.equal(ask.category, 'question');
  await owner.call('approval.decide', { id: ask.id, approved: true });
  const done = await waitStatus(owner, 'resolved', { filter: (p) => p.id === pb.id });
  assert.deepEqual(done.verification.results.map((r) => [r.check, r.ok]), [['owner_confirmed', true]]);
  assert.equal((await owner.call('skill.get', { id: 'decision.scenario_analysis' })).successes, 1);
});
