// The intelligence layer's pure parts and every module's detection, run through the real Context
// against an in-memory stand-in for operatord: what each module notices in the owner's data,
// what it ignores, and the arithmetic behind priorities, choices and analyses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context, DAY, fingerprint, generalize, HOUR, relevance, render, renderSteps } from '../../apps/core/intelligence/common.js';
import { expectedValue, IntelligenceEngine, taskGraph } from '../../apps/core/intelligence/engine.js';
import { CHECKS, classify, patience, PREPARATION, resolvesFor, runChecks, WORLD } from '../../apps/core/intelligence/checks.js';
import { deriveEntities } from '../../apps/core/intelligence/world.js';
import { enabledModules, MODULES } from '../../apps/core/intelligence/modules/index.js';
import university from '../../apps/core/intelligence/modules/university.js';
import schedule from '../../apps/core/intelligence/modules/schedule.js';
import career from '../../apps/core/intelligence/modules/career.js';
import communication from '../../apps/core/intelligence/modules/communication.js';
import finance, { findSubscriptions, merchantOf, parseStatement } from '../../apps/core/intelligence/modules/finance.js';
import travel from '../../apps/core/intelligence/modules/travel.js';
import development from '../../apps/core/intelligence/modules/development.js';
import maintenance from '../../apps/core/intelligence/modules/maintenance.js';
import retrieval from '../../apps/core/intelligence/modules/retrieval.js';
import opportunity from '../../apps/core/intelligence/modules/opportunity.js';
import decision, { analyze, _test as decisionTest } from '../../apps/core/intelligence/modules/decision.js';
import workflow, { findRepeats, signature } from '../../apps/core/intelligence/modules/workflow.js';

const NOW = Date.UTC(2026, 11, 12, 12);
let n = 0;
const item = (o) => ({ id: `itm_${++n}`, status: 'open', importance: 0.5, created_at: NOW - HOUR, data: {}, ...o });

/** operatord as far as the modules read it, plus a log of what they write. */
function fakeDaemon({ items = [], tasks = [], entities = [], objectives = [], kv = {}, approvals = [], memories = [] } = {}) {
  const writes = [];
  const client = {
    writes,
    async call(method, p = {}) {
      switch (method) {
        case 'item.list': return items.filter((i) => (!p.kinds || p.kinds.includes(i.kind)) && (!p.status || p.status.includes(i.status)));
        case 'task.list': return tasks.filter((t) => !p.status || p.status.includes(t.status));
        case 'world.search': return entities.filter((e) => !p.types || p.types.includes(e.type));
        case 'objective.list': return objectives;
        case 'kv.get': return kv[p.key] === undefined ? null : { key: p.key, value: kv[p.key] };
        case 'kv.set': kv[p.key] = p.value; writes.push([method, p]); return { ok: true };
        case 'approval.list': return approvals.filter((a) => a.status === (p.status || 'pending'));
        case 'approval.get': return approvals.find((a) => a.id === p.id) || null;
        case 'memory.search': return memories;
        case 'problem.list': return [];
        case 'world.upsert': case 'outcome.record': writes.push([method, p]); return { ok: true };
        default: throw Error(`unexpected call ${method}`);
      }
    },
  };
  return client;
}
const ctxFor = (db = {}, { config = {}, home = tmpdir() } = {}) => new Context({ client: fakeDaemon(db), config, home, now: () => NOW });
const fps = (list) => list.map((c) => c.fingerprint).sort();

// ------------------------------------------------------------------------------- common

test('fingerprints identify the situation, not its wording; templates fill from a problem and learning reverses them', () => {
  assert.equal(fingerprint('schedule', 'conflict', 'B', 'a'), 'schedule:conflict:b:a');
  assert.match(fingerprint('finance', 'x'.repeat(200)), /^finance:[0-9a-f]{16}$/, 'long keys are hashed');
  const pb = { title: 'CS 101: Essay', due_at: NOW, evidence: { course: 'CS 101', nested: { url: 'https://x' } } };
  assert.equal(render('Plan "{{title}}" for {{evidence.course}} ({{evidence.nested.url}}) by {{due}}; {{missing}}.', pb),
    `Plan "CS 101: Essay" for CS 101 (https://x) by ${new Date(NOW).toISOString()}; .`);
  assert.deepEqual(renderSteps([{ ref: 'a', goal: '{{title}}', input: { q: '{{evidence.course}}' } }], pb), [{ ref: 'a', goal: 'CS 101: Essay', input: { q: 'CS 101' } }]);
  assert.equal(generalize(`Write a plan for CS 101: Essay due ${new Date(NOW).toISOString()}`, pb), 'Write a plan for {{title}} due {{due}}');
  assert.equal(relevance('Machine learning internship in Python', new Set(['machine', 'learning', 'python'])), 1);
  assert.equal(relevance('Barista wanted', new Set(['python'])), 0);
  assert.equal(relevance('anything', new Set()), 0);
});

test('expected value weighs confidence, risk, minutes, money and the owner\'s learned preferences', () => {
  assert.equal(expectedValue({ id: 'a', confidence: 0.8, risk: 0.1, value_minutes: 30 }), 0.8 * 0.9 * 30);
  assert.equal(expectedValue({ id: 'a', confidence: 0.8, risk: 0, value_minutes: 10, money: 20 }), 0.8 * 50, 'a dollar counts as two minutes');
  assert.equal(expectedValue({ id: 'a', confidence: 0.5, value_minutes: 10 }, { options: { 'm.a': 1.5 } }, 'm'), 7.5);
  assert.equal(expectedValue({ id: 'a', confidence: 3, risk: -1, value_minutes: 10 }), 10, 'confidence and risk are clamped');
  // Preparing leaves the last step to the owner: worth less than resolving it.
  const prepare = expectedValue({ id: 'p', category: 'prepare', confidence: 0.8, value_minutes: 20, verify: [{ type: 'tasks' }, { type: 'file', pattern: 'x' }] });
  const act = expectedValue({ id: 'q', category: 'calendar.change', confidence: 0.8, value_minutes: 20, actions: [{ action: 'calendar.move_event', input: {} }] });
  assert.ok(act > prepare);
  assert.equal(prepare, 0.8 * 20 * 0.8);
});

test('a solution becomes a keyed task graph: retries deduplicate, order and deadlines are kept', () => {
  const pb = { id: 'pb_1', score: 0.73, module: 'university', due_at: NOW + DAY };
  const g = taskGraph(pb, [{ kind: 'research', goal: 'one' }, { ref: 'b', kind: 'research', goal: 'two', input: { context: 'mine' } }], { attempt: 2, sequential: true, context: 'shared' });
  assert.deepEqual(g.map((t) => [t.ref, t.idempotency_key, t.deps]), [['s1', 'problem:pb_1:2:s1', []], ['b', 'problem:pb_1:2:b', ['s1']]]);
  assert.equal(g[1].input.context, 'mine\n\nshared');
  assert.equal(g[0].priority, 7);
  assert.equal(g[0].source, 'problem:pb_1');
  assert.equal(taskGraph({ ...pb, due_at: Date.now() - DAY }, [{ kind: 'api', goal: 'x' }], { attempt: 1 })[0].deadline, undefined, 'a past due date is not a deadline');
});

test('the world model is derived from the owner\'s profile and what the connectors bring in', () => {
  const items = [
    item({ kind: 'deadline', source: 'canvas', title: 'CS 101: Essay', due_at: NOW + 2 * DAY, data: { course: 'CS 101' } }),
    item({ kind: 'deadline', source: 'canvas', title: 'CS 101: Quiz', due_at: NOW - DAY, status: 'done', data: { course: 'CS 101' } }),
    item({ kind: 'followup', source: 'gmail', title: 'Reply to Ana', data: { from: 'Ana' } }),
    item({ kind: 'notice', source: 'github', external_id: 'checks:me/repo#4', title: 'Checks failing on #4' }),
    item({ kind: 'travel', source: 'calendar', external_id: 'ev1', title: 'Flight to Lisbon', due_at: NOW + 5 * DAY, data: { location: 'LIS' } }),
  ];
  const w = deriveEntities(items, { profile: { name: 'Sam', university: 'State U', goals: ['Get a ML internship'], skills: ['Python'] }, now: NOW });
  assert.deepEqual([...w.keys()].sort(), ['course:cs 101', 'goal:get a ml internship', 'organization:state u', 'person:ana', 'person:me', 'project:github:me/repo',
    'skill:python', `trip:trip:calendar:ev1`].sort());
  assert.deepEqual(w.get('course:cs 101').attrs, { open_deadlines: 1, next_deadline: NOW + 2 * DAY, completed: 1, missing: 0 });
  assert.equal(w.get('person:me').attrs.university, 'State U');
  assert.equal(w.get('project:github:me/repo').attrs.failing_checks, 1);
  assert.equal(w.get('goal:get a ml internship').relations[0].predicate, 'has_goal');
});

test('modules can be switched off or chosen in config', () => {
  assert.equal(MODULES.length, 12);
  assert.equal(new Set(MODULES.map((m) => m.name)).size, 12);
  for (const m of MODULES) assert.ok(m.area && m.intervalMs > 0 && typeof m.detect === 'function' && typeof m.plan === 'function', m.name);
  assert.deepEqual(enabledModules({ disabled: ['finance', 'travel'] }).map((m) => m.name).includes('finance'), false);
  assert.deepEqual(enabledModules({ modules: ['decision', 'workflow'] }).map((m) => m.name), ['decision', 'workflow']);
});

// ------------------------------------------------------------------------------ modules

test('university: deadlines soon become plans, missed ones risks, three in 48 hours a crunch; done or covered work is left alone', async () => {
  const course = { source: 'canvas', kind: 'deadline', data: { course: 'CS 101' } };
  const essay = item({ ...course, title: 'CS 101: Essay', due_at: NOW + 3 * DAY });
  const tomorrow = item({ ...course, title: 'CS 101: Lab 3', due_at: NOW + DAY });
  const third = item({ ...course, title: 'CS 101: Reading', due_at: NOW + 1.5 * DAY });
  const missed = item({ ...course, title: 'CS 101: Lab 2', due_at: NOW - 2 * DAY });
  const submitted = item({ ...course, title: 'CS 101: Lab 1', due_at: NOW + 2 * DAY, data: { course: 'CS 101', submitted: true } });
  const covered = item({ ...course, title: 'CS 101: Poster', external_id: 'a:9', due_at: NOW + 2 * DAY });
  const accepted = item({ kind: 'suggestion', source: 'canvas', status: 'accepted', title: 'Start the poster', data: { for: 'a:9' } });
  const exam = item({ kind: 'event', source: 'calendar', title: 'Midterm exam: Physics', due_at: NOW + 4 * DAY });
  const far = item({ ...course, title: 'CS 101: Project', due_at: NOW + 20 * DAY });
  const personal = item({ kind: 'deadline', source: 'manual', title: 'Renew gym', due_at: NOW + DAY });
  const found = await university.detect(ctxFor({ items: [essay, tomorrow, third, missed, submitted, covered, accepted, exam, far, personal] }));
  assert.deepEqual(fps(found), fps([
    { fingerprint: `university:deadline:${essay.id}` }, { fingerprint: `university:deadline:${tomorrow.id}` }, { fingerprint: `university:deadline:${third.id}` },
    { fingerprint: `university:missing:${missed.id}` }, { fingerprint: `university:exam:${exam.id}` },
    { fingerprint: `university:crunch:${new Date(tomorrow.due_at).toISOString().slice(0, 10)}` }]));
  const by = Object.fromEntries(found.map((c) => [c.fingerprint.split(':')[1] + (c.item_id === tomorrow.id ? '-soon' : ''), c]));
  assert.equal(by.missing.urgency, 1);
  assert.equal(by['deadline-soon'].kind, 'risk', 'under two days is a risk');
  const [plan] = await university.plan({ ...by.deadline, id: 'pb', fingerprint: by.deadline.fingerprint }, ctxFor({ items: [] }));
  assert.equal(plan.id, 'work_plan');
  assert.deepEqual(plan.verify.map((v) => v.type), ['tasks', 'file', 'commitments']);
});

test('schedule: overlapping events and slipped commitments, but not repeats of one event or course work', async () => {
  const a = item({ kind: 'event', title: 'Team sync', due_at: NOW + DAY, data: { end: NOW + DAY + 2 * HOUR } });
  const b = item({ kind: 'event', title: 'Dentist', due_at: NOW + DAY + HOUR });
  const dup = item({ kind: 'event', title: 'Team sync', due_at: NOW + DAY + 30 * 60000 });
  const later = item({ kind: 'event', title: 'Gym', due_at: NOW + 2 * DAY });
  const overdue = item({ kind: 'commitment', source: 'manual', title: 'Send the rent form', due_at: NOW - 2 * DAY });
  const soon = item({ kind: 'commitment', source: 'manual', title: 'Call the bank', due_at: NOW + 5 * HOUR });
  const handled = item({ kind: 'commitment', source: 'manual', title: 'Pay fees', due_at: NOW + 5 * HOUR, task_id: 'tsk_1' });
  const coursework = item({ kind: 'deadline', source: 'canvas', title: 'CS 101: Essay', due_at: NOW - DAY });
  const found = await schedule.detect(ctxFor({ items: [a, b, dup, later, overdue, soon, handled, coursework] }));
  assert.deepEqual(fps(found), [fingerprint('schedule', 'conflict', ...[a.id, b.id].sort()), fingerprint('schedule', 'conflict', ...[b.id, dup.id].sort()),
    `schedule:due_soon:${soon.id}`, `schedule:overdue:${overdue.id}`].sort());
});

test('career: postings that fit the owner\'s goals and applications nobody answered', async () => {
  const entities = [
    { id: 'ent_g', type: 'goal', name: 'Machine learning internship', attrs: {} },
    { id: 'ent_s', type: 'skill', name: 'Python', attrs: {} },
    { id: 'ent_a', type: 'application', name: 'Acme ML intern', attrs: { applied_at: new Date(NOW - 20 * DAY).toISOString() } },
    { id: 'ent_b', type: 'application', name: 'Beta corp', attrs: { applied_at: new Date(NOW - 20 * DAY).toISOString(), response: 'rejected' } },
  ];
  const fit = item({ kind: 'opportunity', source: 'handshake', title: 'Machine learning intern (Python)', detail: 'Summer internship' });
  const off = item({ kind: 'opportunity', source: 'handshake', title: 'Sales associate position', detail: 'Retail role' });
  const closed = item({ kind: 'opportunity', source: 'handshake', title: 'Machine learning internship', due_at: NOW - DAY });
  const found = await career.detect(ctxFor({ items: [fit, off, closed], entities }));
  assert.deepEqual(fps(found), [`career:apply:${fit.id}`, 'career:followup:ent_a']);
  assert.ok(found.find((c) => c.item_id === fit.id).evidence.relevance >= 0.66);
});

test('communication: messages waiting too long, weighted by who sent them, and a backlog', async () => {
  const people = [{ id: 'p1', type: 'person', key: 'prof. lee', importance: 0.95, name: 'Prof. Lee' }];
  const old = item({ kind: 'followup', title: 'Thesis draft feedback', created_at: NOW - 30 * HOUR, data: { from: 'Prof. Lee' } });
  const unknown = item({ kind: 'followup', title: 'Newsletter question', created_at: NOW - 30 * HOUR, data: { from: 'someone@x.com' } });
  const fresh = item({ kind: 'followup', title: 'Lunch?', created_at: NOW - 2 * HOUR, data: { from: 'Ana' } });
  const urgent = item({ kind: 'message', title: 'Form due today', created_at: NOW - HOUR, due_at: NOW + 3 * HOUR, data: { from: 'Registrar' } });
  const found = await communication.detect(ctxFor({ items: [old, unknown, fresh, urgent], entities: people }));
  assert.deepEqual(fps(found), [`communication:reply:${old.id}`, `communication:reply:${unknown.id}`, `communication:reply:${urgent.id}`].sort());
  const imp = Object.fromEntries(found.map((c) => [c.item_id, c.importance]));
  assert.ok(imp[old.id] > imp[unknown.id], 'a professor outranks an unknown sender');
  assert.equal(found.find((c) => c.item_id === urgent.id).kind, 'risk');
  const many = Array.from({ length: 12 }, (_, i) => item({ kind: 'message', title: `m${i}`, created_at: NOW - HOUR }));
  assert.ok((await communication.detect(ctxFor({ items: many }))).some((c) => c.fingerprint.startsWith('communication:backlog:')));
});

test('finance: statements parse across bank formats; duplicates, price rises, subscriptions worth a review, new large charges and bills are found', async (t) => {
  // A debit/credit export with quotes, and an amount-only export where charges are negative.
  assert.deepEqual(parseStatement('Date,Description,Debit,Credit\n2026-12-01,"Cafe, ""Aroma""",4.50,\n2026-12-02,Refund,,4.50\n').map((x) => [x.description, x.amount]),
    [['Cafe, "Aroma"', 4.5], ['Refund', -4.5]]);
  assert.deepEqual(parseStatement('Posted;Payee;Amount\n31/12/2026;SHOP 1;-1.234,50\n01/12/2026;SALARY;2000,00\n02/12/2026;SHOP 2;-3,00\n').map((x) => [x.date, x.amount]),
    [[Date.UTC(2026, 11, 31), 1234.5], [Date.UTC(2026, 11, 1), -2000], [Date.UTC(2026, 11, 2), 3]], 'day-first dates, comma decimals, signs flipped');
  assert.equal(merchantOf('POS SPOTIFY P1A2B3 STOCKHOLM'), 'spotify stockholm');
  const subs = findSubscriptions(parseStatement('Date,Description,Amount\n2026-09-03,NETFLIX,15.49\n2026-10-03,NETFLIX,15.49\n2026-11-03,NETFLIX,15.49\n2026-11-05,ONE OFF,9.00\n'));
  assert.deepEqual(subs.map((s) => [s.merchant, s.cadence, s.yearly]), [['netflix', 'monthly', 15.49 * 12]]);

  const dir = mkdtempSync(join(tmpdir(), 'op-fin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'checking.csv'), [
    'Date,Description,Debit,Credit',
    ...['2026-09-03', '2026-10-03', '2026-11-03'].map((d, i) => `${d},SPOTIFY P${i}A2B3 STOCKHOLM,10.99,`), '2026-12-03,SPOTIFY R4T5Y6 STOCKHOLM,12.99,',
    ...['2026-08-10', '2026-09-10', '2026-10-10', '2026-11-10', '2026-12-10'].map((d) => `${d},GYM CLUB,30.00,`),
    '2026-12-01,CAMPUS BOOKSTORE #123,45.50,', '2026-12-02,CAMPUS BOOKSTORE #123,45.50,',
    '2026-11-25,CAFE AROMA,12.00,', '2026-11-26,CAFE AROMA,12.00,', '2026-11-28,CAFE AROMA,,12.00',
    '2026-12-05,LAPTOP WORLD ONLINE,899.00,',
  ].join('\n'));
  const bill = item({ kind: 'notice', title: 'Electricity bill: amount due $84.20', due_at: NOW + 5 * DAY });
  const db = { items: [bill], kv: {} };
  const ctx = ctxFor(db, { config: { finance: { statements: [dir] } } });
  const found = await finance.detect(ctx);
  assert.deepEqual(fps(found), [fingerprint('finance', 'dup:campus bookstore:45.50:2026-12-01'), fingerprint('finance', 'price', 'spotify stockholm', '12.99'),
    fingerprint('finance', 'review', 'gym club'), `finance:bill:${bill.id}`, found.find((c) => c.title.startsWith('New large charge')).fingerprint].sort());
  assert.match(found.find((c) => c.title.startsWith('New large charge')).title, /laptop world \$899\.00/);
  // The refunded duplicate is a saving that happened, recorded once however often it is seen.
  const savings = () => ctx.client.writes.filter(([m, p]) => m === 'outcome.record' && p.kind === 'saving');
  assert.deepEqual(savings().map(([, p]) => [p.money_saved, p.data.merchant]), [[12, 'cafe aroma']]);
  ctx.reset();
  await finance.detect(ctx);
  assert.equal(savings().length, 1);
  assert.ok(ctx.client.writes.some(([m, p]) => m === 'world.upsert' && p.type === 'subscription' && p.key === 'gym club' && p.attrs.yearly === 360));
});

test('travel: trips coming up, nights with nowhere booked and documents that expire too soon', async () => {
  const trip = item({ kind: 'travel', source: 'calendar', title: 'Conference in Lisbon', due_at: NOW + 5 * DAY, data: { end: NOW + 8 * DAY } });
  const booked = item({ kind: 'travel', source: 'calendar', title: 'Weekend in Porto', due_at: NOW + 6 * DAY, data: { end: NOW + 8 * DAY } });
  const hotel = item({ kind: 'notice', source: 'gmail', title: 'Your hotel reservation at Porto Inn', due_at: NOW + 6 * DAY });
  const docs = [{ id: 'doc1', type: 'document', name: 'Passport', attrs: { expires: new Date(NOW + 60 * DAY).toISOString() } },
    { id: 'doc2', type: 'document', name: 'Library card', attrs: { expires: new Date(NOW + 10 * DAY).toISOString() } }];
  const found = await travel.detect(ctxFor({ items: [trip, booked, hotel], entities: docs }));
  assert.deepEqual(fps(found), [`travel:prepare:${trip.id}`, `travel:prepare:${booked.id}`, `travel:stay:${trip.id}`,
    fingerprint('travel', 'document', 'doc1', trip.id), fingerprint('travel', 'document', 'doc1', booked.id)].sort());
});

test('development: failing checks, reviews, stale assignments and commits that exist only locally', async () => {
  const items = [
    item({ kind: 'notice', source: 'github', external_id: 'checks:me/app#7', title: 'Checks failing on me/app#7' }),
    item({ kind: 'notice', source: 'github', external_id: 'review:me/app#8', title: 'Review requested: me/app#8' }),
    item({ kind: 'notice', source: 'github', external_id: 'assigned:me/app#2', title: 'Old issue', created_at: NOW - 20 * DAY }),
    item({ kind: 'notice', source: 'github', external_id: 'assigned:me/app#3', title: 'New issue', created_at: NOW - DAY }),
  ];
  const found = await development.detect(ctxFor({ items }));
  assert.deepEqual(fps(found), ['development:checks:checks:me/app#7', 'development:review:review:me/app#8', 'development:stale:assigned:me/app#2']);
  assert.equal(found.find((c) => c.fingerprint.includes('checks')).title, 'Fix failing checks on me/app#7');
});

test('maintenance: old downloads, rejected tokens, connectors that keep failing and tasks failing the same way', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'op-maint-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, 'Downloads'));
  for (const [name, days] of [['old.zip', 60], ['new.zip', 1]]) {
    writeFileSync(join(home, 'Downloads', name), Buffer.alloc(4096));
    const at = (Date.now() - days * DAY) / 1000;
    utimesSync(join(home, 'Downloads', name), at, at);
  }
  const kv = { 'proactive:status': { connectors: { canvas: { state: 'auth', at: NOW }, gmail: { state: 'error', error: 'HTTP 503 from upstream 12345', at: NOW, next_at: NOW + 4 * HOUR } } } };
  const tasks = [1, 2, 3].map((i) => ({ id: `t${i}`, kind: 'research', status: 'failed', goal: 'g', error: `timeout after ${i * 1000} ms`, finished_at: NOW - HOUR }));
  const found = await maintenance.detect(ctxFor({ kv, tasks }, { home, config: { maintenance: { downloadsGb: 1e-6, minFreeGb: 0, minFreeRatio: 0 } } }));
  const kinds = found.map((c) => c.fingerprint.split(':')[1]).sort();
  assert.deepEqual(kinds, ['connector', 'downloads', 'failing', 'token']);
  assert.deepEqual(found.find((c) => c.fingerprint === 'maintenance:downloads').evidence.files.map((f) => f.path), [join(home, 'Downloads', 'old.zip')]);
  assert.equal(found.find((c) => c.fingerprint.startsWith('maintenance:failing')).title, '3 tasks failed the same way today', 'numbers do not split one error into three');
});

test('retrieval: an agent\'s question the owner\'s records already answer', async () => {
  const approvals = [{ id: 'apr_1', status: 'pending', category: 'question', summary: 'What is the owner\'s student ID number?', task_id: 'tsk_1', expires_at: NOW + HOUR },
    { id: 'apr_2', status: 'pending', category: 'question', summary: 'Which flavor of ice cream?', task_id: 'tsk_2' }];
  const memories = [{ id: 'mem_1', content: 'Student ID number: 20481234 (State University)', score: 0.02 }];
  const found = await retrieval.detect(ctxFor({ approvals, memories }));
  assert.equal(found.length, 1);
  assert.equal(found[0].fingerprint, 'retrieval:question:apr_1');
  assert.match(found[0].evidence.suggested, /20481234/);
  const [option] = await retrieval.plan(found[0]);
  assert.equal(option.category, 'question', 'only the owner answers agents');
  assert.equal(option.approval, false);
});

test('opportunity: scholarships and events that fit the owner; jobs are left to career', async () => {
  const entities = [{ id: 'g', type: 'interest', name: 'Robotics and machine learning', attrs: {} }];
  const fit = item({ kind: 'notice', source: 'gmail', title: 'Robotics hackathon: machine learning track', detail: 'Free for students' });
  const unrelated = item({ kind: 'notice', source: 'gmail', title: 'Poetry competition' });
  const job = item({ kind: 'opportunity', source: 'handshake', title: 'Robotics machine learning internship' });
  const plain = item({ kind: 'message', source: 'gmail', title: 'Robotics club minutes' });
  const found = await opportunity.detect(ctxFor({ items: [fit, unrelated, job, plain], entities }));
  assert.deepEqual(fps(found), [`opportunity:${fit.id}`]);
  assert.deepEqual(found[0].evidence.matched.sort(), ['learning', 'machine', 'robotics']);
});

test('decision: the weighted analysis, its sensitivity check and the scores it accepts from models', async () => {
  const scores = { A: { cost: 5, growth: 2 }, B: { cost: 2, growth: 5 } };
  const robust = analyze(['A', 'B'], [{ name: 'cost', weight: 1 }, { name: 'growth', weight: 4 }], scores);
  assert.equal(robust.ranking[0].option, 'B');
  assert.equal(robust.robust, true);
  assert.equal(robust.margin, 1.8);
  const close = analyze(['A', 'B'], [{ name: 'cost', weight: 1 }, { name: 'growth', weight: 1.2 }], scores);
  assert.equal(close.robust, false);
  assert.deepEqual(close.flips, [{ criterion: 'cost', factor: 1.5, winner: 'A' }, { criterion: 'growth', factor: 0.5, winner: 'A' }], 'either change of weight flips it');
  const { parseScores } = decisionTest;
  assert.deepEqual(parseScores('Here: {"scores":{"A":{"cost":5}},"risks":["r"]}', ['A'], [{ name: 'cost' }]), { scores: { A: { cost: 5 } }, risks: ['r'] });
  assert.equal(parseScores('{"scores":{"A":{"cost":9}}}', ['A'], [{ name: 'cost' }]), null, 'out of range');
  assert.equal(parseScores('{"scores":{}}', ['A'], [{ name: 'cost' }]), null, 'missing');
  const it = item({ kind: 'commitment', title: 'Decide: which apartment to rent', due_at: NOW + 2 * DAY });
  const found = await decision.detect(ctxFor({ items: [it, item({ kind: 'commitment', title: 'Buy milk' })] }));
  assert.deepEqual(fps(found), [`decision:item:${it.id}`]);
  const req = decision.request({ question: 'Which offer?', options: ['A', 'B'] });
  assert.equal(req.evidence.requested, true, 'the owner asked: never cleared as "no longer detected"');
  assert.ok(0.5 * req.importance + 0.35 * req.urgency + 0.15 * 0.3 >= 0.45, 'an owner\'s request clears the action threshold on its own');
});

test('workflow: the same work asked for again is recognized whatever the dates, names and links', () => {
  assert.equal(signature('Summarize https://a.com/x for bob@x.io on 2026-12-01'), signature('Summarize https://b.org for amy@y.com on 2026-12-08'));
  assert.equal(signature('Draft a reply to "Lab report" by Friday'), signature('Draft a reply to "Club notes" by Monday'));
  assert.notEqual(signature('Summarize the news'), signature('Book a flight'));
  const day = (i) => NOW - (10 - i) * DAY;
  const manual = [0, 1, 2, 3].map((i) => ({ id: `m${i}`, kind: 'research', status: 'completed', goal: `Summarize the news for 2026-12-0${i + 1}`, created_at: day(i), started_at: day(i), finished_at: day(i) + 6 * 60000 }));
  const items = [0, 1, 2].map((i) => ({ id: `i${i}`, source: 'gmail', kind: 'followup', title: `Thread ${i}` }));
  const accepted = items.map((it, i) => ({ id: `a${i}`, kind: 'communication', status: i === 2 ? 'failed' : 'completed', goal: `Reply to ${it.title}`, source: `item:${it.id}`, created_at: NOW - (5 - i) * HOUR }));
  const automated = [0, 1, 2].map((i) => ({ id: `x${i}`, kind: 'research', status: 'completed', goal: 'Summarize the news', source: 'automation:auto_1', created_at: day(i) }));
  const groups = findRepeats([...manual, ...accepted, ...automated], items, { now: NOW });
  assert.deepEqual(groups.map((g) => [g.key.split('|')[0], g.count, g.completed, g.cadenceMs]), [['manual', 4, 4, DAY], ['item', 3, 2, null]]);
  assert.equal(groups[0].agentMinutes, 6);
  assert.deepEqual(groups[1].trigger, { source: 'gmail', kind: 'followup' });
  assert.equal(groups[1].sampleTitle, 'Thread 1', 'the latest completed run is the sample');
  assert.deepEqual(findRepeats(manual.slice(0, 2), [], { now: NOW }), [], 'twice is not a pattern');
});

test('workflow: a repeated pattern is worth acting on by default, and its savings are counted per run', async () => {
  const tasks = [0, 1, 2].map((i) => ({ id: `m${i}`, kind: 'research', status: 'completed', goal: `Summarize the news for 2026-12-0${i + 1}`, created_at: NOW - (3 - i) * HOUR }));
  const [c] = await workflow.detect(ctxFor({ tasks }));
  const score = 0.5 * c.importance + 0.35 * c.urgency + 0.15 * 0.3;
  assert.ok(score >= 0.45, `score ${score} reaches the default threshold`);
  const [option] = await workflow.plan({ ...c, id: 'pb' }, ctxFor({}));
  assert.equal(option.id, 'save_skill', 'no rhythm and no trigger: a skill, not an automation');
  assert.equal(option.saves, 'per_run');
});

// ------------------------------------------------------------------------- resolution

test('preparation and resolution are different verdicts: only evidence from the world resolves, and waiting is not failing', () => {
  const r = (check, ok, extra = {}) => ({ check, ok, ...extra });
  assert.ok([...PREPARATION].every((c) => !WORLD.has(c)), 'no check is both');
  assert.equal(classify({ results: [r('tasks', true), r('file', true)] }), 'waiting', 'a verified report is preparation');
  assert.equal(classify({ results: [r('tasks', true), r('gone', false, { pending: true })] }), 'waiting');
  assert.equal(classify({ results: [r('local', true), r('gone', true)] }), 'resolved');
  assert.equal(classify({ results: [r('tasks', false), r('gone', true)] }), 'failed', 'a failed step is not excused by the world');
  assert.equal(classify({ results: [r('ci', false, { pending: true }), r('action', false)] }), 'failed');
  assert.equal(classify({ results: [] }), 'waiting', 'no evidence at all is never a resolution');
});

test('what resolves a solution: its own declaration, else its world checks and what was still pending, else the item or the detector', () => {
  const withItem = { item_id: 'itm_1' }, without = {};
  assert.deepEqual(resolvesFor({ resolves: [{ type: 'owner_confirmed' }], verify: [{ type: 'gone' }] }, without), [{ type: 'owner_confirmed' }]);
  assert.deepEqual(resolvesFor({ verify: [{ type: 'tasks' }, { type: 'calendar' }] }, withItem), [{ type: 'calendar' }]);
  assert.deepEqual(resolvesFor({ verify: [{ type: 'tasks' }, { type: 'ci' }] }, without, { results: [{ check: 'ci', ok: false, pending: true }, { check: 'reply', ok: false, pending: true }] }),
    [{ type: 'ci' }, { type: 'reply' }], 'pending checks are watched, without repeating one already declared');
  assert.deepEqual(resolvesFor({ verify: [{ type: 'tasks' }, { type: 'file' }] }, withItem), [{ type: 'item_done' }]);
  assert.deepEqual(resolvesFor({ verify: [{ type: 'tasks' }] }, without), [{ type: 'gone' }]);
  assert.equal(patience({}, 'executed'), 24 * HOUR);
  assert.equal(patience({ settle_hours: 2 }, 'executed'), 2 * HOUR);
  assert.equal(patience({}, 'prepared'), 21 * DAY);
  assert.equal(patience({ prepared_days: 3 }, 'prepared'), 3 * DAY);
});

test('checks: an agent\'s claim is not a verified task, a deadline that passed is not a problem gone, and the owner\'s answer decides a confirmation', async () => {
  const ctx = ctxFor({ items: [item({ id: 'itm_done', status: 'done' }), item({ id: 'itm_open' })],
    approvals: [{ id: 'apr_yes', status: 'approved' }, { id: 'apr_no', status: 'denied', answer: 'still deciding' }, { id: 'apr_wait', status: 'pending' }] });
  const t = (status, verified) => ({ id: `tsk_${status}_${verified}`, status, verified });
  assert.equal((await CHECKS.tasks(ctx, { tasks: [t('completed', true)] })).ok, true);
  assert.match((await CHECKS.tasks(ctx, { tasks: [t('completed', true), t('completed', null)] })).detail, /1 of 2 tasks did not complete verified: completed \(unverified\)/);
  assert.equal((await CHECKS.tasks(ctx, { tasks: [] })).ok, false, 'no tasks is no evidence');

  const seen = { detect: async () => [{ fingerprint: 'x:1' }] }, unseen = { detect: async () => [] };
  assert.deepEqual(await CHECKS.gone(ctx, { problem: { fingerprint: 'x:1' }, module: seen }), { ok: false, check: 'gone', detail: 'the detector still sees it', pending: true });
  assert.equal((await CHECKS.gone(ctx, { problem: { fingerprint: 'x:1' }, module: unseen })).ok, true);
  const lapsed = { fingerprint: 'x:1', due_at: NOW - HOUR };
  const r = await CHECKS.gone(ctx, { problem: lapsed, module: unseen });
  assert.equal(r.ok, false);
  assert.ok(!r.pending, 'final: the deadline was missed, not met');
  assert.equal((await CHECKS.gone(ctx, { problem: lapsed, module: unseen }, { after_due: true })).ok, true, 'unless the option says the date passing is the point');

  assert.equal((await CHECKS.item_done(ctx, { problem: { item_id: 'itm_done' } })).ok, true);
  assert.equal((await CHECKS.item_done(ctx, { problem: { item_id: 'itm_open' } })).pending, true);

  const confirm = (id) => CHECKS.owner_confirmed(ctx, { plan: { confirm_approval_id: id } });
  assert.equal((await confirm('apr_yes')).ok, true);
  assert.deepEqual(await confirm('apr_no'), { ok: false, check: 'owner_confirmed', detail: 'the owner said it is not resolved: still deciding' });
  assert.equal((await confirm('apr_wait')).pending, true);
  assert.equal((await CHECKS.owner_confirmed(ctx, { plan: {} })).pending, true);

  const v = await runChecks(ctx, [{ type: 'tasks' }, { type: 'nonsense' }], { tasks: [t('completed', true)] });
  assert.equal(v.ok, false);
  assert.deepEqual(v.results.at(-1), { ok: false, check: 'nonsense', detail: 'unknown check' });
});

test('an engine runs one tick at a time, however its timer and kicks interleave', async () => {
  // The daemon's lease cannot tell two passes of the same engine apart, so two overlapping ticks would both advance the
  // same problem (and, for example, record one solution as two successes).
  const client = { call: async () => null, subscribe: async () => ({ close: async () => {} }) };
  const e = new IntelligenceEngine({ client, home: mkdtempSync(join(tmpdir(), 'op-engine-')), modules: [], tickMs: 15 });
  let active = 0, most = 0, ticks = 0;
  e.tick = async () => { active++; most = Math.max(most, active); ticks++; await new Promise((r) => setTimeout(r, 40)); active--; };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await e.start();
  for (let round = 0; round < 3; round++) {
    // Kick in the gap after a timer tick, before the timer's next one.
    const seen = ticks;
    while (!(ticks > seen && active === 0)) await sleep(1);
    e.kick(1);
    await sleep(120);
  }
  await e.stop();
  assert.ok(ticks >= 4, `${ticks} ticks ran`);
  assert.equal(most, 1, 'never two ticks at once');
  assert.equal(active, 0, 'stop() waits for the running tick');
});
