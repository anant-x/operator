// The intelligence engine resolving a problem by acting in an application, under a real operatord:
// a calendar conflict is fixed by moving the owner's own event. The owner's policy decides about
// the real action (asked once, or covered by a standing rule), the journal records it once even
// when the application's answer is lost, the change is read back from the calendar, and only the
// conflict being gone counts as resolved. The calendar is a fake Google server; everything else
// is real.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeGoogle } from '../helpers/fake-apps.js';
import { ActionRunner, Credentials } from '../../apps/core/actions/index.js';
import { IntelligenceEngine } from '../../apps/core/intelligence/engine.js';
import { startDaemon, skipWithoutDaemon, until } from '../helpers/daemon.js';

const DAY = 86400000, HOUR = 3600000;

async function setup(t) {
  const d = await startDaemon();
  const home = await mkdtemp(join(tmpdir(), 'op-engine-actions-'));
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

/** Tomorrow at a whole hour, so the times are easy to read in failures. */
const at = (h) => { const x = new Date(Date.now() + DAY); x.setUTCHours(h, 0, 0, 0); return x.getTime(); };
const iso = (ms) => new Date(ms).toISOString();

/**
 * A detector that reads the calendar the way a module would: the owner's study block overlapping
 * an appointment someone else organized. Its plan moves the study block to the first free hour.
 */
function conflicts(g) {
  const overlap = (a, b) => Date.parse(a.start.dateTime) < Date.parse(b.end.dateTime) && Date.parse(b.start.dateTime) < Date.parse(a.end.dateTime);
  return {
    name: 'life', area: 'life', intervalMs: 3600000, monitorMs: 7 * DAY,
    async detect() {
      const study = g.state.events.get('study'), dentist = g.state.events.get('dentist');
      if (!overlap(study, dentist)) return [];
      return [{ fingerprint: 'life:conflict:study', title: `"${study.summary}" overlaps "${dentist.summary}"`, importance: 0.8, urgency: 0.8,
        evidence: { event_id: study.id, start: iso(at(14)), end: iso(at(15)) } }];
    },
    async plan() {
      return [{ id: 'move', title: 'Move the study block to a free hour', category: 'calendar.change', confidence: 0.9, risk: 0.1, value_minutes: 10, steps: [],
        actions: [{ action: 'calendar.move_event', input: { event_id: '{{evidence.event_id}}', start: '{{evidence.start}}', end: '{{evidence.end}}', notify_attendees: false } }],
        verify: [{ type: 'calendar' }, { type: 'gone' }], skill: { id: 'life.move_study', name: 'Move a study block' } }];
    },
  };
}

function seed(g) {
  g.state.addEvent({ id: 'study', summary: 'Study: algorithms', start: at(10), end: at(11) });
  g.state.addEvent({ id: 'dentist', summary: 'Dentist', start: at(10) + HOUR / 2, end: at(11) + HOUR / 2, organizer: { email: 'desk@clinic.example' },
    attendees: [{ email: 'owner@example.com', self: true }, { email: 'desk@clinic.example' }] });
}

async function engineFor(ctx, module) {
  const e = await new IntelligenceEngine({ client: ctx.agent, router: null, home: ctx.home, modules: [module], tickMs: 300, actions: ctx.actions,
    config: { worldMinutes: 0, pollSeconds: 1, executedRecheckMinutes: 0.01, preparedRecheckMinutes: 0.01 } }).start();
  ctx.stops.push(() => e.stop());
  return e;
}

const problem = (owner, status, filter = () => true) =>
  until(async () => (await owner.call('problem.list', { status: [status], limit: 50 })).find(filter), { timeoutMs: 30000, everyMs: 100, message: `a problem to be ${status}` });
const moves = async (owner, pb) => (await owner.call('journal.list', { key_prefix: `problem:${pb.id}:`, limit: 50 })).filter((a) => a.kind === 'action.calendar.move_event');
const patches = (g) => g.state.calls.filter((c) => c === 'PATCH /calendar/v3/calendars/primary/events/study').length;

test('a calendar conflict is resolved by moving the event: the owner is asked about the exact change, then it is made once, read back, and the conflict is gone', { timeout: 60000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const ctx = await setup(t);
  const { owner, g } = ctx;
  seed(g);
  await engineFor(ctx, conflicts(g));

  // No rule covers calendar changes: the policy asks about this move, with its real times.
  const waiting = await problem(owner, 'awaiting_owner', (p) => p.plan?.waiting === 'action');
  const ask = await owner.call('approval.get', { id: waiting.plan.approval_id });
  assert.equal(ask.category, 'calendar.change');
  assert.match(ask.summary, new RegExp(`Move "Study: algorithms" from ${iso(at(10))} to ${iso(at(14))}`));
  assert.equal(patches(g), 0, 'nothing changed before the owner answered');
  assert.equal((await moves(owner, waiting)).length, 0);

  await owner.call('approval.decide', { id: ask.id, approved: true });
  const pb = await problem(owner, 'resolved', (p) => p.id === waiting.id);
  assert.deepEqual(pb.verification.results.map((r) => [r.check, r.ok]), [['calendar', true], ['gone', true]]);
  assert.match(pb.verification.results[0].detail, /"Study: algorithms" is at/);
  assert.equal(g.state.events.get('study').start.dateTime, iso(at(14)), 'moved in the calendar itself');
  assert.equal(g.state.events.get('study').sendUpdates, 'none');
  assert.equal(patches(g), 1);
  const [move] = await moves(owner, pb);
  assert.equal(move.status, 'verified', 'confirmed by reading the event back');
  assert.equal(pb.plan.autonomous, false, 'the owner made the call');

  const s = (await owner.call('outcomes.summary', { since: Date.now() - DAY })).current;
  assert.equal(s.problems_resolved, 1);
  assert.equal(s.stages.executed, 1);
  assert.equal(s.stages.prepared, 0, 'nothing was merely prepared');
  assert.equal(s.interruptions, 1);
  assert.equal(s.interruptions_avoided, 0);
  assert.deepEqual(s.autonomous_executions, { attempted: 0, verified: 0, rate: null });
});

test('under a standing rule the move runs without asking; a lost answer from the calendar is settled from the calendar, never by moving twice', { timeout: 60000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const ctx = await setup(t);
  const { owner, g } = ctx;
  seed(g);
  await owner.call('authz.rules.add', { effect: 'allow', match: { categories: ['calendar.change'], domains: ['calendar.google.com'] }, note: 'fix my calendar' });
  // The calendar applies the move and the connection drops before its answer arrives.
  g.state.loseAnswer = (method) => method === 'PATCH';
  await engineFor(ctx, conflicts(g));

  const pb = await problem(owner, 'resolved');
  assert.equal(g.state.loseAnswer, null, 'the answer really was lost');
  assert.equal(patches(g), 1, 'moved once: the second look read the event instead of moving it again');
  assert.equal(g.state.events.get('study').start.dateTime, iso(at(14)));
  const [move, ...more] = await moves(owner, pb);
  assert.equal(more.length, 0);
  assert.equal(move.status, 'verified', 'settled from the calendar as happened, then confirmed there');
  assert.match(move.verification.evidence.detail, /"Study: algorithms" is at/);
  assert.equal(pb.plan.autonomous, true);
  assert.ok(pb.plan.rule, 'done under the owner\'s rule');
  const approvals = (await Promise.all(['pending', 'approved', 'denied'].map((status) => owner.call('approval.list', { status })))).flat();
  assert.equal(approvals.length, 0, 'nobody was asked');

  const s = (await owner.call('outcomes.summary', { since: Date.now() - DAY })).current;
  assert.equal(s.problems_resolved, 1);
  assert.equal(s.interruptions, 0);
  assert.equal(s.interruptions_avoided, 1);
  assert.deepEqual(s.autonomous_executions, { attempted: 1, verified: 1, rate: 1 });
  assert.deepEqual(s.autonomous, { attempted: 1, succeeded: 1, rate: 1 });
});

test('an action the calendar refuses up front (someone else organizes the event) is never attempted, and the problem is not called resolved', { timeout: 60000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const ctx = await setup(t);
  const { owner, g } = ctx;
  seed(g);
  // This time the study block belongs to a study group someone else runs.
  Object.assign(g.state.events.get('study'), { organizer: { email: 'lead@group.example' }, attendees: [{ email: 'owner@example.com', self: true }, { email: 'lead@group.example' }] });
  await owner.call('authz.rules.add', { effect: 'allow', match: { categories: ['calendar.change'] }, note: 'fix my calendar' });
  await engineFor(ctx, conflicts(g));

  const pb = await problem(owner, 'failed');
  assert.match(pb.plan.failures.at(-1).detail, /organized by lead@group\.example/);
  assert.equal(patches(g), 0);
  assert.equal((await moves(owner, pb)).length, 0, 'nothing was journaled: it was refused before acting');
  const s = (await owner.call('outcomes.summary', { since: Date.now() - DAY })).current;
  assert.equal(s.problems_resolved, 0);
  assert.equal(s.stages.executed, 0);
});
