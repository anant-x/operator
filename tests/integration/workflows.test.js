// Real modules resolving real kinds of problems through the applications they concern, under a
// real operatord with real tool agents (scripted models) and a fake Google for Calendar and Gmail:
//   communication  a reply is written and sent in the conversation after the owner approves the
//                  exact message, confirmed in Sent, resolved once delivered, and the answer is
//                  then waited for and noticed
//   schedule       an overlap is fixed by moving the owner's own event to the nearest free time
//   university     study sessions are booked before a deadline, asked about once as one change;
//                  the deadline stays open until the work is handed in
//   finance        a duplicate charge gets a refund request the owner approves; it is resolved
//                  only when the refund appears on the statement, which is the confirmed saving
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call, checker, provider, routerFor } from '../helpers/scripted.js';
import { fakeGoogle } from '../helpers/fake-apps.js';
import { toolWorker } from '../../apps/core/workers.js';
import { ActionRunner, Credentials } from '../../apps/core/actions/index.js';
import { IntelligenceEngine } from '../../apps/core/intelligence/engine.js';
import communication from '../../apps/core/intelligence/modules/communication.js';
import schedule from '../../apps/core/intelligence/modules/schedule.js';
import university from '../../apps/core/intelligence/modules/university.js';
import finance from '../../apps/core/intelligence/modules/finance.js';
import { startDaemon, skipWithoutDaemon, until } from '../helpers/daemon.js';

const DAY = 86400000, HOUR = 3600000;

async function setup(t) {
  const d = await startDaemon();
  const home = await mkdtemp(join(tmpdir(), 'op-workflows-'));
  const agent = await d.client('agent', 'agent-host');
  const owner = await d.client('owner', 'owner');
  const g = await fakeGoogle();
  const stops = [];
  t.after(async () => {
    for (const s of stops.reverse()) await s().catch(() => {});
    await d.stop();
    await g.close();
    await rm(home, { recursive: true, force: true });
  });
  const actions = new ActionRunner({ credentials: new Credentials({ read: async (a) => (a === 'google' ? g.credential : null), googleTokenUrl: g.tokenUrl }), config: { google: g.config }, home });
  return { d, home, agent, owner, g, actions, stops };
}

async function engineFor(ctx, modules, { router = null, config = {} } = {}) {
  const e = await new IntelligenceEngine({ client: ctx.agent, router, home: ctx.home, modules, tickMs: 300, actions: ctx.actions,
    config: { worldMinutes: 0, pollSeconds: 1, executedRecheckMinutes: 0.01, preparedRecheckMinutes: 0.01, deliveryWaitMinutes: 0, ...config } }).start();
  ctx.stops.push(() => e.stop());
  return e;
}

const problem = (owner, status, filter = () => true, timeoutMs = 30000) =>
  until(async () => (await owner.call('problem.list', { status: [status], limit: 50 })).find(filter), { timeoutMs, everyMs: 150, message: `a problem to be ${status}` });

test('communication: the reply is sent in the conversation once the owner approves that exact message, confirmed in Sent, resolved when delivered, and the answer is noticed', { timeout: 90000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const ctx = await setup(t);
  const { owner, agent, g, actions, home } = ctx;
  g.state.addThread({ id: 't1', messages: [{ from: 'Prof. Lee <lee@uni.example>', subject: 'Lab report', text: 'Can you confirm you will hand in the lab report by Friday?', date: Date.now() - HOUR }] });
  const alpha = provider('alpha', (v) => {
    if (v.step === 0) return { toolCalls: [call('app_action', { action: 'gmail.thread', input: { thread_id: 't1' } })] };
    if (v.step === 1) return { toolCalls: [call('app_action', { action: 'gmail.send_reply', input: { thread_id: 't1', body: 'Yes, I will hand it in by Friday. Thank you!' } })] };
    return { toolCalls: [call('task_complete', { summary: 'Replied to Prof. Lee', evidence: v.lastText })] };
  });
  const router = routerFor(agent, alpha, checker((v) => /Done and confirmed: in Sent/.test(v.all)));
  ctx.stops.push(async () => w.stop({ graceMs: 300 }));
  const w = await toolWorker(agent, { router, home, capacity: 1, actions }).start();
  await owner.call('item.upsert', { kind: 'followup', source: 'gmail', external_id: 'gmail:m1', title: 'Reply to Prof. Lee: Lab report', due_at: Date.now() + 2 * HOUR, importance: 0.6,
    detail: 'Can you confirm you will hand in the lab report by Friday?', data: { from: 'Prof. Lee', thread: 't1' } });
  const engine = await engineFor(ctx, [communication]);

  // Nothing goes out until the owner has seen the message itself.
  const ask = await until(async () => (await owner.call('approval.list', { status: 'pending' })).find((a) => a.category === 'send'), { timeoutMs: 30000, message: 'the send approval' });
  assert.match(ask.summary, /Reply to lee@uni\.example about "Lab report": Yes, I will hand it in by Friday/);
  assert.equal([...g.state.messages.values()].filter((m) => m.labelIds.includes('SENT')).length, 0);
  await owner.call('approval.decide', { id: ask.id, approved: true });

  const pb = await problem(owner, 'resolved', (p) => p.module === 'communication', 60000);
  assert.equal(pb.plan.option_id, 'reply');
  assert.deepEqual(pb.verification.results.map((r) => [r.check, r.ok]), [['tasks', true], ['action', true], ['delivered', true]], 'delivered without a bounce');
  const sent = [...g.state.messages.values()].filter((m) => m.labelIds.includes('SENT'));
  assert.equal(sent.length, 1, 'sent once');
  assert.equal(sent[0].threadId, 't1', 'in the same conversation');
  const items = await owner.call('item.list', { status: ['open', 'done'], limit: 50 });
  assert.equal(items.find((i) => i.external_id === 'gmail:m1').status, 'done');
  const waiting = items.find((i) => i.external_id === 'awaiting:t1');
  assert.equal(waiting.status, 'open', 'Operator waits for the answer');

  // Prof. Lee answers, days before Operator would chase: the next look notices and the wait is over.
  g.state.addMessage({ threadId: 't1', from: 'Prof. Lee <lee@uni.example>', subject: 'Re: Lab report', text: 'Great, thanks.' });
  await until(async () => { await engine.detect(communication); return (await owner.call('item.list', { status: ['done'], limit: 50 })).find((i) => i.external_id === 'awaiting:t1'); }, { timeoutMs: 20000, message: 'the answer noticed' });
  assert.equal((await owner.call('problem.list', { limit: 50 })).filter((p) => p.fingerprint.includes('no_answer')).length, 0);
  const s = (await owner.call('outcomes.summary', { since: Date.now() - DAY })).current;
  assert.equal(s.problems_resolved, 1);
  assert.equal(s.interruptions, 1, 'the owner was asked once, about the exact message');
  assert.deepEqual(s.interruptions_by, { engine: 0, agents: 1 }, 'the agent asked under the owner\'s policy, not the engine');
  assert.equal(s.stages.executed, 1);
});

test('schedule: an overlap is fixed by moving the event the owner organizes, nobody else attends and matters less, to the nearest free time', { timeout: 60000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const ctx = await setup(t);
  const { owner, g } = ctx;
  const day = new Date(Date.now() + 2 * DAY); day.setHours(0, 0, 0, 0);
  const at = (h) => day.getTime() + h * HOUR;
  g.state.addEvent({ id: 'gym', summary: 'Gym', start: at(10), end: at(11) });
  g.state.addEvent({ id: 'advisor', summary: 'Advisor meeting', start: at(10.5), end: at(11.5), organizer: { email: 'advisor@uni.example' },
    attendees: [{ email: 'owner@example.com', self: true }, { email: 'advisor@uni.example' }] });
  // What the calendar connector imported.
  for (const [id, title, s, e, imp] of [['gym', 'Gym', at(10), at(11), 0.3], ['advisor', 'Advisor meeting', at(10.5), at(11.5), 0.8]]) {
    await owner.call('item.upsert', { kind: 'event', source: 'calendar', external_id: `ics:${id}`, title, due_at: s, importance: imp, data: { end: e } });
  }
  await owner.call('authz.rules.add', { effect: 'allow', match: { categories: ['calendar.change'] }, note: 'tidy my calendar' });
  await engineFor(ctx, [schedule]);

  const pb = await problem(owner, 'prepared', (p) => p.plan?.stage === 'executed');
  assert.equal(pb.plan.option_id, 'move');
  assert.equal(pb.plan.actions[0].input.event_id, 'gym', 'the owner\'s own, unattended, less important event');
  const moved = g.state.events.get('gym');
  assert.notEqual(moved.start.dateTime, new Date(at(10)).toISOString());
  assert.ok(Date.parse(moved.start.dateTime) >= at(11.5) || Date.parse(moved.end.dateTime) <= at(10.5), 'clear of the advisor meeting');
  assert.equal(g.state.events.get('advisor').start.dateTime, new Date(at(10.5)).toISOString(), 'the meeting someone else runs is untouched');
  assert.deepEqual(pb.verification.results.map((r) => [r.check, r.ok, Boolean(r.pending)]), [['calendar', true, false], ['gone', false, true]], 'moved, but the feed still shows the old time');

  // The calendar feed catches up: the overlap is gone, and only now it is resolved.
  await owner.call('item.upsert', { kind: 'event', source: 'calendar', external_id: 'ics:gym', title: 'Gym', due_at: Date.parse(moved.start.dateTime), importance: 0.3, data: { end: Date.parse(moved.end.dateTime) } });
  const done = await problem(owner, 'resolved', (p) => p.id === pb.id);
  assert.deepEqual(done.verification.results.map((r) => [r.check, r.ok]), [['calendar', true], ['gone', true]]);
});

test('university: study sessions are booked at free times before the deadline, asked about once as one change, and the deadline stays open until it is handed in', { timeout: 60000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const ctx = await setup(t);
  const { owner, g } = ctx;
  const due = Date.now() + 4 * DAY;
  const item = (await owner.call('item.upsert', { kind: 'deadline', source: 'canvas', external_id: 'a:42', title: 'CS 101: Essay on sorting algorithms', due_at: due, importance: 0.7,
    data: { course: 'CS 101', url: 'https://canvas.example/a/42' } })).item;
  await engineFor(ctx, [university]);

  const waiting = await problem(owner, 'awaiting_owner', (p) => p.plan?.waiting === 'action');
  assert.equal(waiting.plan.option_id, 'study_sessions');
  const n = waiting.plan.actions.length;
  assert.ok(n >= 2 && n <= 3, `${n} sessions`);
  const ask = await owner.call('approval.get', { id: waiting.plan.approval_id });
  assert.equal(ask.category, 'calendar.change');
  assert.match(ask.summary, new RegExp(`^${n} changes: 1\\) Add "Study: CS 101: Essay on sorting algorithms \\(1/${n}\\)"`));
  assert.equal((await owner.call('approval.list', { status: 'pending' })).length, 1, 'one question for all of them');
  await owner.call('approval.decide', { id: ask.id, approved: true });

  const pb = await problem(owner, 'prepared', (p) => p.id === waiting.id && p.plan?.stage === 'executed');
  const booked = [...g.state.events.values()].filter((e) => /^Study: /.test(e.summary));
  assert.equal(booked.length, n);
  assert.ok(booked.every((e) => Date.parse(e.end.dateTime) <= due - DAY), 'all finished a day before it is due');
  assert.equal(new Set(booked.map((e) => e.start.dateTime.slice(0, 10))).size, n, 'spread over different days');
  assert.deepEqual(pb.plan.resolves, [{ type: 'item_done' }]);
  assert.equal((await owner.call('approval.list', { status: 'pending' })).length, 0, 'no second question');

  await owner.call('item.update', { id: item.id, status: 'done' });
  const done = await problem(owner, 'resolved', (p) => p.id === pb.id);
  assert.deepEqual(done.verification.results.map((r) => [r.check, r.ok]), [['item_done', true]]);
  const s = (await owner.call('outcomes.summary', { since: Date.now() - DAY })).current;
  assert.equal(s.stages.executed, 1);
  assert.equal(s.problems_resolved, 1);
  assert.equal(s.interruptions, 1);
});

test('finance: a duplicate charge gets a refund request the owner approves; it is resolved only when the refund is on the statement, the confirmed saving', { timeout: 90000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const ctx = await setup(t);
  const { owner, agent, g, actions, home } = ctx;
  const day = (ago) => new Date(Date.now() - ago * DAY).toISOString().slice(0, 10);
  const csv = join(home, 'statements', 'card.csv');
  await mkdir(join(home, 'statements'));
  await writeFile(csv, ['Date,Description,Debit,Credit', `${day(6)},CAMPUS BOOKSTORE #123,45.50,`, `${day(5)},CAMPUS BOOKSTORE #123,45.50,`].join('\n'));
  const alpha = provider('alpha', (v) => {
    if (v.step === 0) return { toolCalls: [call('app_action', { action: 'gmail.send', input: { to: 'help@campusbooks.example', subject: 'Refund request: duplicate charge',
      body: `Hello, I was charged $45.50 twice (${day(6)} and ${day(5)}). Please refund the duplicate charge. Thank you.` } })] };
    return { toolCalls: [call('task_complete', { summary: 'Asked the bookstore for a refund', evidence: v.lastText })] };
  });
  const router = routerFor(agent, alpha, checker((v) => /Done and confirmed: in Sent/.test(v.all)));
  ctx.stops.push(async () => w.stop({ graceMs: 300 }));
  const w = await toolWorker(agent, { router, home, capacity: 1, actions }).start();
  await engineFor(ctx, [finance], { router, config: { finance: { statements: [join(home, 'statements')], refundWaitDays: 1 } } });

  // The message to the merchant is the owner's to approve, word for word.
  const ask = await until(async () => (await owner.call('approval.list', { status: 'pending' })).find((a) => a.category === 'send'), { timeoutMs: 30000, message: 'the send approval' });
  assert.match(ask.summary, /^Email help@campusbooks\.example: "Refund request: duplicate charge": Hello, I was charged \$45\.50 twice/);
  await owner.call('approval.decide', { id: ask.id, approved: true });

  // Sent and confirmed in Sent: done, not resolved. The money has not come back yet.
  const pb = await problem(owner, 'prepared', (p) => p.module === 'finance' && p.plan?.stage === 'executed', 60000);
  assert.equal(pb.plan.option_id, 'request_refund');
  assert.deepEqual(pb.plan.resolves, [{ type: 'transaction', kind: 'refund' }]);
  assert.deepEqual(pb.verification.results.map((r) => [r.check, r.ok]), [['tasks', true], ['action', true]]);
  assert.equal([...g.state.messages.values()].filter((m) => m.labelIds.includes('SENT')).length, 1);
  let s = (await owner.call('outcomes.summary', { since: Date.now() - DAY })).current;
  assert.deepEqual([s.problems_resolved, s.money.confirmed], [0, 0]);

  // The next statement shows the refund: resolved, and the refund is the saving, counted once.
  await appendFile(csv, `\n${day(0)},CAMPUS BOOKSTORE #123,,45.50`);
  const done = await problem(owner, 'resolved', (p) => p.id === pb.id, 30000);
  assert.deepEqual(done.verification.results.map((r) => [r.check, r.ok]), [['transaction', true]]);
  s = (await owner.call('outcomes.summary', { since: Date.now() - DAY })).current;
  assert.equal(s.problems_resolved, 1);
  assert.deepEqual(s.money, { estimated: 45.5, confirmed: 45.5 }, 'one saving, confirmed by the statement');
  assert.equal(s.stages.executed, 1);
});
