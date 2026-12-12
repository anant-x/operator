// Proactive intelligence: calendar and text parsing, then the engine against a real operatord with
// scripted GitHub, Canvas and feed servers, a calendar file and a documents folder — items,
// de-duplication, resolution, connector events driving a pre-authorized automation, suggestions,
// notifications (dedupe, quiet hours, rate limit), the daily briefing, restart, and the panel's
// Canvas/Gmail hand-off through the bridge.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expand, wallToUtc } from '../../apps/core/connectors/ical.js';
import { extractDeadlines, travelKind } from '../../apps/core/connectors/common.js';
import { buildConnectors, ProactiveEngine, rulesBriefing } from '../../apps/core/proactive.js';
import { coreBridge } from '../../apps/core/launch.js';
import { ingestRecords } from '../../apps/core/ingest.js';
import { startDaemon, skipWithoutDaemon, until } from '../helpers/daemon.js';

const HOUR = 3600000, DAY = 24 * HOUR;
const iso = (ms) => new Date(ms).toISOString();
const icsTime = (ms) => iso(ms).replace(/[-:]/g, '').replace(/\.\d{3}/, '');

test('calendar events expand with time zones, recurrence, exceptions and cancellations', () => {
  const ics = [
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VEVENT', 'UID:standup', 'DTSTART;TZID=America/New_York:20260302T093000', 'DTEND;TZID=America/New_York:20260302T094500',
    'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=6', 'EXDATE;TZID=America/New_York:20260304T093000', 'SUMMARY:Standup\\, team', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:standup', 'RECURRENCE-ID;TZID=America/New_York:20260309T093000', 'DTSTART;TZID=America/New_York:20260309T110000',
    'DTEND;TZID=America/New_York:20260309T111500', 'SUMMARY:Standup (moved)', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:trip', 'DTSTART;VALUE=DATE:20260310', 'DTEND;VALUE=DATE:20260312', 'SUMMARY:Conference', 'LOCATION:Austin',
    'BEGIN:VALARM', 'TRIGGER:-PT15M', 'SUMMARY:alarm text', 'END:VALARM', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:gone', 'DTSTART:20260305T150000Z', 'STATUS:CANCELLED', 'SUMMARY:Cancelled', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:long', 'DTSTART:20260306T150000Z', 'DURATION:PT2H', 'SUMMARY:A very long title that is folded across', ' two lines', 'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
  const evs = expand(ics, { from: Date.UTC(2026, 2, 1), to: Date.UTC(2026, 2, 31) });
  const standups = evs.filter((e) => e.uid === 'standup');
  // Mon 2, (Wed 4 excluded), Mon 9 moved to 11:00, Wed 11, Mon 16, Wed 18 — COUNT=6 includes the excluded one.
  assert.deepEqual(standups.map((e) => iso(e.start)), [
    '2026-03-02T14:30:00.000Z', '2026-03-09T15:00:00.000Z', '2026-03-11T13:30:00.000Z', '2026-03-16T13:30:00.000Z', '2026-03-18T13:30:00.000Z']);
  assert.equal(standups[0].summary, 'Standup, team');
  assert.equal(standups[1].summary, 'Standup (moved)');
  assert.equal(standups[2].end - standups[2].start, 15 * 60000, 'duration kept across the DST change on March 8');
  const trip = evs.find((e) => e.uid === 'trip');
  assert.equal(trip.allDay, true);
  assert.equal(trip.end - trip.start, 2 * DAY);
  assert.equal(trip.summary, 'Conference', 'alarm summary does not leak into the event');
  assert.ok(!evs.some((e) => e.uid === 'gone'));
  assert.equal(evs.find((e) => e.uid === 'long').summary, 'A very long title that is folded acrosstwo lines');
  assert.equal(evs.find((e) => e.uid === 'long').end - evs.find((e) => e.uid === 'long').start, 2 * HOUR);
  assert.equal(wallToUtc({ y: 2026, m: 7, d: 1, h: 12 }, 'Asia/Hong_Kong'), Date.UTC(2026, 6, 1, 4));
});

test('deadlines and travel are found in text', () => {
  const now = new Date(2026, 11, 12, 9).getTime();
  const found = extractDeadlines('Welcome to the course. The final project is due December 20, 2026 at 5pm. Office hours are on Fridays.\nApplications close 2027-01-15.\nWe met on May 3 10 people came.', { now });
  assert.deepEqual(found.map((f) => [f.title, new Date(f.due_at).toString().slice(0, 21)]), [
    ['The final project is due December 20, 2026 at 5pm.', 'Sun Dec 20 2026 17:00'],
    ['Applications close 2027-01-15.', 'Fri Jan 15 2027 23:59'],
  ]);
  assert.equal(extractDeadlines('Submit the form by Jan 5', { now }).length, 1, 'a date without a year is the next one');
  assert.equal(travelKind('Flight UA 857 SFO → HKG'), 'flight');
  assert.equal(travelKind('Your hotel reservation in Lisbon'), 'hotel');
  assert.equal(travelKind('Team lunch'), null);
});

/** A scripted HTTPS world: GitHub, Canvas and a job feed. `state` changes between polls. */
function world(now, state) {
  const calls = [];
  const json = (body, headers = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
  const repo = 'https://api.github.com/repos/acme/app';
  const fetch = async (url, opts = {}) => {
    calls.push(url);
    const u = new URL(url);
    if (u.host === 'api.github.com') {
      if (state.githubDown) return new Response('unauthorized', { status: 401 });
      assert.equal(opts.headers.authorization, 'Bearer gh-test-token');
      if (u.pathname === '/search/issues') {
        const q = u.searchParams.get('q');
        if (q.includes('review-requested')) return json({ items: state.review ? [{ number: 7, title: 'Add cache', html_url: 'https://github.com/acme/app/pull/7', repository_url: repo, user: { login: 'sam' } }] : [] });
        if (q.includes('assignee')) return json({ items: [{ number: 3, title: 'Fix login', html_url: 'https://github.com/acme/app/issues/3', repository_url: repo }] });
        if (q.includes('author')) return json({ items: [{ number: 9, title: 'My PR', html_url: 'https://github.com/acme/app/pull/9', repository_url: repo, pull_request: {} }] });
      }
      if (u.pathname === '/repos/acme/app/pulls/9') return json({ head: { sha: 'abc123' } });
      if (u.pathname === '/repos/acme/app/commits/abc123/check-runs') {
        if (state.checksError) return new Response('boom', { status: 500 });
        return json({ check_runs: [{ name: 'test', conclusion: state.checksFail ? 'failure' : 'success' }, { name: 'lint', conclusion: 'success' }] });
      }
    }
    if (u.host === 'canvas.test') {
      assert.equal(opts.headers.authorization, 'Bearer canvas-test-token');
      if (u.pathname === '/api/v1/planner/items' && !u.searchParams.get('page')) {
        return json([
          { plannable_type: 'assignment', plannable_id: 11, plannable: { title: 'Essay 2', due_at: iso(now + 2 * DAY), points_possible: 100 }, context_name: 'ENG 101', html_url: '/courses/5/assignments/11', course_id: 5, submissions: { submitted: state.essaySubmitted } },
          { plannable_type: 'assignment', plannable_id: 12, plannable: { title: 'Lab 1', due_at: iso(now + 5 * DAY) }, context_name: 'CHEM 110', html_url: '/courses/6/assignments/12', course_id: 6, submissions: { submitted: true } },
          { plannable_type: 'calendar_event', plannable_id: 20, plannable: { title: 'Midterm review' }, plannable_date: iso(now + 30 * 60000), context_name: 'ENG 101', html_url: '/calendar?event_id=20' },
        ], { link: '<https://canvas.test/api/v1/planner/items?page=2>; rel="next"' });
      }
      if (u.pathname === '/api/v1/planner/items' && u.searchParams.get('page') === '2') {
        return json([{ plannable_type: 'announcement', plannable_id: 30, plannable: { title: 'Room change' }, context_name: 'ENG 101', html_url: '/courses/5/discussion_topics/30' }],
          { link: '<https://evil.test/steal>; rel="next"' });
      }
      if (u.pathname === '/api/v1/courses/5/assignments/11') return json({ description: '<p>Write <b>1500</b> words on a novel of your choice.</p>' });
    }
    if (u.host === 'jobs.test') {
      return new Response(`<?xml version="1.0"?><rss><channel>
        <item><title>Software Engineering Intern, Summer</title><link>https://jobs.test/1</link><guid>job-1</guid><pubDate>${new Date(now - DAY).toUTCString()}</pubDate>
          <description><![CDATA[Great role. <b>Apply by</b> ${new Date(now + 2 * DAY).toISOString().slice(0, 10)}.]]></description></item>
        <item><title>Senior Accountant</title><link>https://jobs.test/2</link><guid>job-2</guid><pubDate>${new Date(now - DAY).toUTCString()}</pubDate><description>Finance team.</description></item>
        <item><title>Old intern post</title><link>https://jobs.test/3</link><guid>job-3</guid><pubDate>${new Date(now - 60 * DAY).toUTCString()}</pubDate><description>Stale.</description></item>
      </channel></rss>`, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
  return { fetch, calls };
}

test('the proactive engine keeps the inbox current, drives automations, suggests, notifies and briefs', { timeout: 60000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  const dir = await mkdtemp(join(tmpdir(), 'op-proactive-'));
  t.after(async () => { await d.stop(); await rm(dir, { recursive: true, force: true }); });
  const owner = await d.client('owner', 'owner');
  const agent = await d.client('agent', 'agent-host');

  let clock = new Date(new Date().setHours(10, 0, 0, 0)).getTime(); // a morning, after the briefing hour
  const now = () => clock;
  const state = { review: true, checksFail: true, essaySubmitted: false };
  const net = world(clock, state);

  // A calendar file with a flight tomorrow, and a documents folder with a syllabus and an invite.
  const cal = join(dir, 'personal.ics');
  await writeFile(cal, ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:flight-1', `DTSTART:${icsTime(clock + 30 * HOUR)}`, `DTEND:${icsTime(clock + 44 * HOUR)}`,
    'SUMMARY:Flight UA 857 SFO → HKG', 'LOCATION:SFO Terminal 3', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:dinner', `DTSTART:${icsTime(clock + 3 * DAY)}`, 'DURATION:PT2H', 'SUMMARY:Dinner with Priya', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n'));
  const docs = join(dir, 'Inbox');
  await import('node:fs/promises').then((fs) => fs.mkdir(docs));
  const due = new Date(clock + 10 * DAY);
  const dueText = `${due.toLocaleString('en-US', { month: 'long' })} ${due.getDate()}, ${due.getFullYear()}`;
  await writeFile(join(docs, 'syllabus.txt'), `ENG 101 syllabus.\nThe final portfolio is due ${dueText} at 5pm.\nThe API key is sk-ant-api03-${'x'.repeat(40)} (never share).`);
  await writeFile(join(docs, '.hidden.txt'), 'due tomorrow');
  await writeFile(join(docs, 'photo.jpg'), 'binary');

  const config = {
    github: { enabled: true }, canvas: { baseUrl: 'https://canvas.test' },
    calendars: [{ name: 'Personal', path: cal }], feeds: [{ name: 'Internships', url: 'https://jobs.test/rss', keywords: ['intern'] }],
    documents: { paths: [docs] }, briefing: { hour: 8, model: true }, notifications: { quietHours: [22, 7], dueSoonMinutes: 60 },
  };
  const keys = { github: 'gh-test-token', canvas: 'canvas-test-token' };
  const { connectors, notes } = await buildConnectors(config, { resolveKey: async (p) => keys[p] || null, home: dir, redact: (s) => s.replace(/sk-ant-[\w-]+/g, '[redacted key]') });
  assert.deepEqual(connectors.map((c) => c.name), ['github', 'canvas', 'calendar', 'feeds', 'documents']);
  assert.deepEqual(notes, []);

  // The owner pre-authorized one workflow: diagnose failing checks automatically.
  await owner.call('automation.add', { id: 'always:connector.github.checks_failed', name: 'Diagnose failing checks', event_type: 'connector.github.checks_failed', mode: 'auto',
    task: { kind: 'development', goal: 'Find out why checks fail on {{data.url}}' } });

  const shown = [];
  const mkEngine = () => new ProactiveEngine({ client: agent, connectors, config, router: null, fetch: net.fetch, now, tickMs: 3600000,
    notify: async (n) => { shown.push(n); return true; } });
  const engine = await mkEngine().start();
  await until(() => engine.state.get('documents')?.status?.state === 'ok', { message: 'first tick' });
  await engine.running;

  const items = async (status = ['open', 'done', 'accepted']) => owner.call('item.list', { status, limit: 500 });
  let all = await items();
  const by = (src, ext) => all.find((i) => i.source === src && i.external_id === ext);
  // GitHub
  assert.equal(by('github', 'review:acme/app#7').kind, 'followup');
  assert.equal(by('github', 'review:acme/app#7').data.always.event_type, 'connector.github.review_requested');
  assert.equal(by('github', 'assigned:acme/app#3').kind, 'commitment');
  assert.deepEqual(by('github', 'checks:acme/app#9').data.failing, ['test']);
  // Canvas: pagination followed on the same host only; submitted work is done; a plan near the deadline.
  assert.ok(!net.calls.some((u) => u.includes('evil.test')));
  assert.equal(by('canvas', 'assignment:11').due_at, clock + 2 * DAY);
  assert.equal(by('canvas', 'assignment:12').status, 'done');
  assert.equal(by('canvas', 'announcement:30').kind, 'notice');
  const plan = by('canvas', 'plan:assignment:11');
  assert.equal(plan.kind, 'suggestion');
  assert.match(plan.data.task.input.context, /Write 1500 words/);
  // Calendar: the flight is travel with a check-in suggestion.
  assert.equal(by('calendar', `ics:flight-1@${clock + 30 * HOUR}`).kind, 'travel');
  assert.equal(by('calendar', `checkin:flight-1@${clock + 30 * HOUR}`).data.task.kind, 'browser');
  // Feeds: keyword filter and age limit; the deadline in the description.
  assert.deepEqual(all.filter((i) => i.source === 'feeds').map((i) => i.title), ['Software Engineering Intern, Summer']);
  // Documents: hidden and non-document files skipped; the deadline extracted; the key redacted.
  const doc = all.find((i) => i.source === 'documents' && i.kind === 'document');
  assert.equal(doc.title, 'syllabus.txt');
  assert.doesNotMatch(doc.data.task.input.context, /sk-ant-/);
  const portfolio = all.find((i) => i.source === 'documents' && i.kind === 'deadline');
  assert.match(portfolio.title, /final portfolio is due/);
  assert.equal(new Date(portfolio.due_at).getHours(), 17);
  // Next steps: the internship (due in 2 days, no task yet) gets a suggestion; Essay 2 already has a plan.
  const next = all.filter((i) => i.source === 'proactive');
  assert.deepEqual(next.map((i) => i.title), ['Prepare: Software Engineering Intern, Summer']);

  // The connector event started the pre-authorized automation in the daemon.
  const auto = await until(async () => (await owner.call('task.list', { kind: 'development' })).filter((x) => x.source === 'automation:always:connector.github.checks_failed'), { message: 'automation task' });
  assert.equal(auto.length, 1);
  assert.match(auto[0].goal, /pull\/9/);

  // Notifications: the midterm review starts in 30 minutes, the check-in suggestion is important, the briefing is written.
  assert.ok(shown.some((n) => n.title === 'Starts in 30 min' && /Midterm review/.test(n.body)), JSON.stringify(shown));
  await until(() => shown.some((n) => n.title === 'Operator suggests' && /Check in for Flight/.test(n.body)), { message: 'suggestion notification' });
  assert.ok(shown.some((n) => n.title === 'Your Operator briefing'));
  const brief = (await owner.call('kv.get', { key: 'briefing:latest' })).value;
  assert.equal(brief.by, 'rules');
  assert.match(brief.text, /Midterm review/);
  assert.match(brief.text, /Agents: /);

  // An approval request reaches the owner's desktop once.
  const before = shown.length;
  await agent.call('authz.check', { category: 'send', summary: 'Email the landlord about the lease' });
  await until(() => shown.length > before, { message: 'approval notification' });
  assert.equal(shown.at(-1).title, 'Operator needs your approval');
  assert.match(shown.at(-1).body, /landlord/);

  // Second poll with nothing changed: no writes, no new events, no repeated notifications.
  const writes = async () => (await owner.call('event.list', { since: 0, types: ['item.updated', 'item.created'], limit: 1000 })).length;
  const writesBefore = await writes();
  const notesBefore = shown.length;
  for (const st of engine.state.values()) st.nextAt = 0;
  clock += 5 * 60000;
  await engine.tick();
  assert.equal(await writes(), writesBefore, 'unchanged items are not rewritten');
  assert.equal(shown.length, notesBefore);

  // The review was submitted, checks pass, the essay is handed in: those items are resolved.
  state.review = false; state.checksFail = false; state.essaySubmitted = true;
  for (const st of engine.state.values()) st.nextAt = 0;
  await engine.tick();
  all = await items();
  assert.equal(by('github', 'review:acme/app#7').status, 'done');
  assert.equal(by('github', 'checks:acme/app#9').status, 'done');
  assert.equal(by('github', 'assigned:acme/app#3').status, 'open');
  assert.equal(by('canvas', 'assignment:11').status, 'done');

  // Checks fail again: the same item reopens (no duplicate), so the automation does not start a second task.
  state.checksFail = true;
  for (const st of engine.state.values()) st.nextAt = 0;
  await engine.tick();
  all = await items();
  assert.equal(by('github', 'checks:acme/app#9').status, 'open');
  assert.equal(all.filter((i) => i.external_id === 'checks:acme/app#9').length, 1);
  assert.equal((await owner.call('task.list', { kind: 'development' })).filter((x) => x.source.startsWith('automation:')).length, 1);

  // A partial poll (one check-run request fails) does not resolve anything.
  state.checksError = true; state.review = true;
  for (const st of engine.state.values()) st.nextAt = 0;
  await engine.tick();
  state.checksError = false;
  all = await items();
  assert.equal(by('github', 'checks:acme/app#9').status, 'open');

  // A rejected token backs off for hours and is reported; the other connectors keep working.
  state.githubDown = true;
  for (const st of engine.state.values()) st.nextAt = 0;
  await engine.tick();
  const status = (await owner.call('kv.get', { key: 'proactive:status' })).value.connectors;
  assert.equal(status.github.state, 'auth');
  assert.ok(status.github.next_at - clock >= 5 * HOUR);
  assert.equal(status.canvas.state, 'ok');
  state.githubDown = false;

  // The briefing is written once a day, and on request.
  assert.equal(await engine.maybeBriefing(clock), null);
  const briefingsBefore = (await owner.call('event.list', { since: 0, types: ['briefing.daily'], limit: 50 })).length;
  await owner.call('event.publish', { type: 'briefing.requested', data: {} });
  await until(async () => (await owner.call('event.list', { since: 0, types: ['briefing.daily'], limit: 50 })).length > briefingsBefore, { message: 'requested briefing' });

  // Quiet hours hold back ordinary notifications but record them.
  clock = new Date(clock).setHours(23, 30, 0, 0);
  const sentBefore = shown.length;
  assert.equal(await engine.send('test:quiet', { title: 'Something minor', body: '' }), false);
  assert.equal(shown.length, sentBefore);
  assert.equal(await engine.send('test:urgent', { title: 'Security prompt', body: '', urgent: true }), true);
  const sent = await owner.call('event.list', { since: 0, types: ['notification.sent'], limit: 200 });
  assert.equal(sent.find((e) => e.data.key === 'test:quiet').data.suppressed, 'quiet_hours');
  await engine.stop();

  // After a restart the engine remembers what it stored and what it announced.
  const eventsBefore = (await owner.call('event.list', { since: 0, types: ['connector.github.review_requested', 'connector.canvas.deadline'], limit: 200 })).length;
  const engine2 = await mkEngine().start();
  await engine2.running;
  await engine2.stop();
  const eventsAfter = (await owner.call('event.list', { since: 0, types: ['connector.github.review_requested', 'connector.canvas.deadline'], limit: 200 })).length;
  assert.equal(eventsAfter, eventsBefore);
  assert.equal(new Set(shown.map((n) => n.title + n.body)).size, shown.length, 'no notification was shown twice');
});

test('the panel hands Canvas and Gmail records to the core without duplicating connector items', { timeout: 30000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  t.after(() => d.stop());
  const owner = await d.client('owner', 'owner');
  const now = Date.now();
  // The core's Canvas connector already stored this assignment.
  await owner.call('item.upsert', { kind: 'deadline', source: 'canvas', external_id: 'assignment:11', title: 'ENG 101: Essay 2', due_at: now + 2 * DAY });

  const panel = { mainFrame() { return frame; } };
  const frame = { url: () => 'file:///panel.html' };
  const call = coreBridge(panel, 'file:///panel.html', { available: true, owner });
  const caller = { page: panel, frame };

  const canvas = await call(caller, 'connector.ingest', { source: 'canvas', records: [
    { id: '11', title: 'Essay 2', courseName: 'ENG 101', dueAt: iso(now + 2 * DAY), url: 'https://canvas.test/courses/5/assignments/11', instructions: 'Write 1500 words.' },
    { id: '12', title: 'Lab 1', courseName: 'CHEM 110', dueAt: iso(now + 5 * DAY), submitted: true },
  ] });
  assert.deepEqual(canvas, { created: 2, updated: 1 }, 'assignment 11 updated, lab 1 and the essay plan created');
  const gmail = await call(caller, 'connector.ingest', { source: 'gmail', records: [
    { id: 'm1', threadId: 't1', from: '"Dana Lee" <dana@example.com>', subject: 'Can you send the budget by Friday?', snippet: 'Hi, could you share the numbers', unread: true },
    { id: 'm2', threadId: 't2', from: 'no-reply@shop.example', subject: 'Please rate your order', snippet: '' },
    { id: 'm3', threadId: 't3', from: 'Airline <trips@air.example>', subject: 'Your flight confirmation UA 857', snippet: 'SFO to HKG' },
    { id: 'm4', threadId: 't4', from: 'Sam <sam@example.com>', subject: 'Photos from the weekend', snippet: 'Here they are' },
  ] });
  assert.deepEqual(gmail, { created: 2, updated: 0 });
  const all = await owner.call('item.list', { status: ['open', 'done'], limit: 100 });
  assert.equal(all.filter((i) => i.external_id === 'assignment:11').length, 1);
  assert.equal(all.find((i) => i.external_id === 'assignment:12').status, 'done');
  const reply = all.find((i) => i.external_id === 'gmail:m1');
  assert.equal(reply.kind, 'followup');
  assert.equal(reply.title, 'Reply to Dana Lee: Can you send the budget by Friday?');
  assert.equal(reply.data.url, 'https://mail.google.com/mail/u/0/#inbox/t1');
  assert.equal(all.find((i) => i.external_id === 'gmail:m3').kind, 'travel');
  assert.ok(!all.some((i) => i.external_id === 'gmail:m2' || i.external_id === 'gmail:m4'));
  const events = await owner.call('event.list', { since: 0, types: ['connector.gmail.followup', 'connector.canvas.deadline'], limit: 50 });
  assert.deepEqual(events.map((e) => e.type).sort(), ['connector.canvas.deadline', 'connector.gmail.followup']);

  // The panel reads only the briefing and connector status, and only through the bridge's allowlist.
  await owner.call('kv.set', { key: 'briefing:latest', value: { text: 'hello' } });
  assert.equal((await call(caller, 'kv.get', { key: 'briefing:latest' })).value.text, 'hello');
  await assert.rejects(call(caller, 'kv.get', { key: 'proactive:seen:github' }), /not available/);
  await assert.rejects(call(caller, 'connector.ingest', { source: 'files', records: [] }), /Unknown source/);
  await assert.rejects(ingestRecords(owner, 'gmail', 'nope'), /must be a list/);
  assert.match(rulesBriefing(await owner.call('briefing'), now), /due today/);
});
