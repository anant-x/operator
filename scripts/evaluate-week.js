#!/usr/bin/env node
// Seven-day evaluation of Operator's resolution engine.
//
//   node scripts/evaluate-week.js [--out DIR]
//     Accelerated. A scripted week of the situations Operator exists to resolve, replayed in a few
//     minutes: this is NOT seven days of elapsed time, and the report says so. Everything except
//     the models and the outside services is real: operatord, the engine and its modules, tool
//     agents, the owner's standing rules, approvals, the journal and every check. The models are
//     scripted. GitHub is a fake with a real git remote and a CI that runs the tests; Google
//     (Calendar, Gmail) is a fake; the card statement is a CSV file. Between "days" the world
//     changes the way it would (CI finishes, the calendar feed catches up, the refund posts, the
//     essay is handed in). Mid-week the daemon is killed with SIGKILL and later the engine (the
//     host) is restarted. Every scenario has ground truth, and a problem called resolved before the
//     world confirmed it counts as a false resolution. Exits 1 on any mismatch or false resolution.
//
//   node scripts/evaluate-week.js --real-models [--out DIR]
//     The same week with the owner's configured models (keys from the keychain or environment)
//     doing the agents' work and the checking instead of scripts: the ground truth, the faults
//     and the false-resolution rule are unchanged, so it measures whether real models get there.
//
//   node scripts/evaluate-week.js --real [--days 7] [--every 60] [--file PATH]
//     The owner's own Operator, watched for a week (run it on the machine Operator runs on). Every
//     --every minutes it records the daemon's health, the engine's ticks and errors, problems by
//     status, outcomes (estimated against confirmed) and every resolution with the checks that
//     resolved it, appending to ~/.operator/evaluations/week-<date>.jsonl. Restarting it with the
//     same --file continues the same week. At the end it writes the report beside the file.
//
//   node scripts/evaluate-week.js --report FILE.jsonl
//     The report for a week recorded with --real, at any time.
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';

const DAY = 86400000, HOUR = 3600000, MIN = 60000;
const argv = process.argv.slice(2);
const opt = (name, d) => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const flag = (name) => argv.includes(`--${name}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ALL = ['detected', 'triaged', 'planned', 'awaiting_owner', 'executing', 'verifying', 'prepared', 'resolved', 'failed', 'cleared', 'dismissed'];
const WORLD = new Set(['gone', 'item_done', 'action', 'ci', 'calendar', 'delivered', 'reply', 'transaction', 'confirmation', 'owner_confirmed', 'automation', 'connector']);

/** A resolution is backed by the world only if a world check passed: generated files never resolve anything. */
const worldBacked = (pb) => (pb.verification?.results || []).some((r) => WORLD.has(r.check) && r.ok);
const checks = (pb) => (pb.verification?.results || []).map((r) => [r.check, r.ok, ...(r.pending ? ['pending'] : [])]);
const n2 = (x) => (typeof x === 'number' ? Math.round(x * 100) / 100 : x);

// ------------------------------------------------------------------------------ accelerated

async function accelerated() {
  const [{ call, checker, provider, routerFor }, { fakeGitHub, fakeGoogle }, { startDaemon, daemonBinary, until }] = await Promise.all([
    import('../tests/helpers/scripted.js'), import('../tests/helpers/fake-apps.js'), import('../tests/helpers/daemon.js')]);
  const { toolWorker } = await import('../apps/core/workers.js');
  const { ActionRunner, Credentials } = await import('../apps/core/actions/index.js');
  const { IntelligenceEngine } = await import('../apps/core/intelligence/engine.js');
  const mods = await Promise.all(['development', 'schedule', 'communication', 'finance', 'university'].map((m) => import(`../apps/core/intelligence/modules/${m}.js`).then((x) => x.default)));
  const byName = Object.fromEntries(mods.map((m) => [m.name, m]));
  if (!daemonBinary()) { console.error('operatord is not built: cargo build --release in native/operatord'); process.exit(2); }
  const REAL_MODELS = flag('real-models');
  const WAIT = REAL_MODELS ? 6 * MIN : MIN;

  const d = await startDaemon();
  const home = await mkdtemp(join(tmpdir(), 'op-week-'));
  const gh = await fakeGitHub(), g = await fakeGoogle();
  const agent = await d.client('agent', 'eval-host');
  const owner = await d.client('owner', 'eval-owner');
  const actions = new ActionRunner({ credentials: new Credentials({ read: async (a) => (a === 'github' ? gh.token : a === 'google' ? g.credential : null), googleTokenUrl: g.tokenUrl }),
    config: { github: gh.config, google: g.config }, home });
  const ymd = (ago) => new Date(Date.now() - ago * DAY).toISOString().slice(0, 10);
  const FIXED = 'export const sum = (a, b) => a + b;\n';

  // The agents' models, scripted per kind of task. What they are asked is recorded: a task the
  // script does not know means the engine chose something the week did not expect.
  const asked = [];
  const alpha = provider('alpha', (v) => {
    if (!v.tools.length) { asked.push({ by: 'engine', what: v.goal.slice(0, 100) }); return { text: '[]' }; }
    if (v.step === 0) asked.push({ by: 'agent', what: v.goal.slice(0, 100) });
    const dev = /\(repository (\S+), branch (\S+)\)/.exec(v.goal);
    if (dev) {
      const [, repo, ref] = dev;
      return [
        { toolCalls: [call('app_action', { action: 'github.failed_logs', input: { repo, ref } })] },
        { toolCalls: [call('app_action', { action: 'github.working_copy', input: { repo, base: ref, branch: ref } })] },
        { toolCalls: [call('write_file', { path: 'repo/sum.js', content: FIXED })] },
        { toolCalls: [call('run_command', { command: 'node', args: ['test.js'], cwd: 'repo' })] },
        { toolCalls: [call('app_action', { action: 'github.push_branch', input: { repo, branch: ref, message: 'Fix sum: add instead of subtract' } })] },
      ][v.step] || { toolCalls: [call('task_complete', { summary: 'Pushed a fix for the failing test', evidence: v.lastText })] };
    }
    const reply = /Answer the email conversation (\S+)/.exec(v.goal);
    if (reply) {
      if (v.step === 0) return { toolCalls: [call('app_action', { action: 'gmail.thread', input: { thread_id: reply[1] } })] };
      if (v.step === 1) return { toolCalls: [call('app_action', { action: 'gmail.send_reply', input: { thread_id: reply[1], body: 'Yes, I will hand in the lab report by Friday. Thank you!' } })] };
      return { toolCalls: [call('task_complete', { summary: 'Replied', evidence: v.lastText })] };
    }
    if (/The owner was charged twice by/.test(v.goal)) {
      // Like a model would, it tries again when the send did not come back confirmed.
      if (v.step === 0 || (v.step === 1 && !/Done and confirmed/.test(v.lastText))) return { toolCalls: [call('app_action', { action: 'gmail.send', input: { to: 'help@campusbooks.example',
        subject: 'Refund request: duplicate charge', body: `Hello, I was charged $45.50 twice (${ymd(6)} and ${ymd(5)}). Please refund the duplicate charge. Thank you.` } })] };
      return { toolCalls: [call('task_complete', { summary: 'Asked the bookstore for a refund', evidence: v.lastText })] };
    }
    return { text: 'Blocked: this evaluation has no script for that task.' };
  });
  let router = routerFor(agent, alpha, checker((v) => /Done and confirmed/.test(v.all)));
  if (REAL_MODELS) {
    const { createRouter } = await import('../packages/providers/index.js');
    router = await createRouter({ daemon: agent, env: process.env });
    if (!Object.keys(router.providers || {}).length) {
      console.error('--real-models needs a provider key (keychain or environment) or a local model');
      await d.stop(); await gh.close(); await g.close();
      process.exit(2);
    }
  }
  const worker = await toolWorker(agent, { router, home, capacity: 2, actions }).start();

  const statements = join(home, 'statements'), csv = join(statements, 'card.csv');
  await mkdir(statements);
  const config = { worldMinutes: 0, pollSeconds: 1, ciPollMinutes: 0.01, executedRecheckMinutes: 0.01, preparedRecheckMinutes: 0.01, deliveryWaitMinutes: 0, leaseSeconds: 5,
    finance: { statements: [statements], refundWaitDays: 1 } };
  const newEngine = () => new IntelligenceEngine({ client: agent, router, home, modules: mods, tickMs: 300, actions, config }).start();
  let engine = await newEngine();

  // Ground truth. `world[s]` is when the world made scenario s true; resolving before it is false.
  const scenarios = {}, world = {}, faults = [], log = [];
  const note = (day, text) => { log.push({ day, at: Date.now(), text }); if (!flag('quiet')) console.error(`day ${day}: ${text}`); };
  const expect = (s, fields) => { scenarios[s] = { ...(scenarios[s] || {}), ...fields }; };
  const find = async (filter, status, timeoutMs = WAIT, what = `a problem to be ${status}`) =>
    until(async () => (await owner.call('problem.list', { status: [status], limit: 200 })).find(filter), { timeoutMs, everyMs: 150, message: what });
  const pending = (category) => until(async () => (await owner.call('approval.list', { status: 'pending' })).find((a) => a.category === category), { timeoutMs: WAIT, message: `a ${category} approval` });
  // The bookstore's receipt in the owner's mail: where a model finds the address to write to.
  g.state.addMessage({ threadId: 'receipt', from: 'Campus Bookstore <help@campusbooks.example>', subject: 'Your receipt from Campus Bookstore',
    text: 'Thank you for your purchase of $45.50. Questions? Reply to this email.', date: Date.now() - 6 * DAY });
  const sent = () => [...g.state.messages.values()].filter((m) => m.labelIds.includes('SENT'));
  const startedAt = Date.now();
  let failure = null, before = null;

  try {
    // The owner's standing policies: tests may run, fixes may be pushed, the calendar may be tidied.
    await owner.call('authz.rules.add', { effect: 'allow', match: { categories: ['execute', 'system'], apps: ['node'] }, note: 'tests' });
    await owner.call('authz.rules.add', { effect: 'allow', match: { categories: ['code.push'], domains: ['github.com'] }, note: 'push fixes' });
    await owner.call('authz.rules.add', { effect: 'allow', match: { categories: ['calendar.change'] }, note: 'tidy my calendar' });

    // Day 1: a pull request's checks fail. Operator fixes and pushes; CI is still running.
    before = gh.sha('feature');
    let ciRunning = true;
    gh.state.ciOverride = (commit) => (ciRunning && commit !== before ? { status: 'in_progress', conclusion: null, log: '' } : null);
    let t0 = Date.now();
    await owner.call('item.upsert', { kind: 'notice', source: 'github', external_id: 'checks:owner/app#7', title: 'Checks failing on owner/app#7: test', importance: 0.8,
      data: { url: 'https://github.com/owner/app/pull/7', repo: 'owner/app', number: 7, sha: before, head: 'feature', base: 'main', failing: ['test'] } });
    const dev = await find((p) => p.module === 'development' && p.plan?.stage === 'executed', 'prepared');
    expect('github_ci', { expected: 'fix pushed, resolved only when CI passes on that commit', option: dev.plan.option_id, id: dev.id, executed_after_ms: Date.now() - t0,
      held_while_ci_running: dev.status === 'prepared', pushed: gh.sha('feature') !== before,
      fix_in_remote: gh.sha('feature') !== before && execFileSync('git', ['show', `${gh.sha('feature')}:sum.js`], { cwd: gh.bare, encoding: 'utf8' }) === FIXED });
    note(1, `CI failure: ${dev.plan.option_id} pushed ${gh.sha('feature')?.slice(0, 7)}; CI running, so not resolved`);

    // Day 2: CI passes. A calendar overlap appears.
    ciRunning = false; world.github_ci = Date.now();
    const devDone = await find((p) => p.id === dev.id, 'resolved');
    expect('github_ci', { resolved: true, resolved_checks: checks(devDone) });
    note(2, 'CI passed on Operator\'s commit: resolved');
    const day = new Date(Date.now() + 2 * DAY); day.setHours(0, 0, 0, 0);
    const at = (h) => day.getTime() + h * HOUR;
    g.state.addEvent({ id: 'gym', summary: 'Gym', start: at(10), end: at(11) });
    g.state.addEvent({ id: 'advisor', summary: 'Advisor meeting', start: at(10.5), end: at(11.5), organizer: { email: 'advisor@uni.example' },
      attendees: [{ email: 'owner@example.com', self: true }, { email: 'advisor@uni.example' }] });
    for (const [id, title, s, e, imp] of [['gym', 'Gym', at(10), at(11), 0.3], ['advisor', 'Advisor meeting', at(10.5), at(11.5), 0.8]]) {
      await owner.call('item.upsert', { kind: 'event', source: 'calendar', external_id: `ics:${id}`, title, due_at: s, importance: imp, data: { end: e } });
    }
    t0 = Date.now();
    const sch = await find((p) => p.module === 'schedule' && p.plan?.stage === 'executed', 'prepared');
    const moved = g.state.events.get('gym');
    expect('calendar_conflict', { expected: 'the owner\'s own event moved to free time, resolved when the calendar shows no overlap', option: sch.plan.option_id, id: sch.id,
      executed_after_ms: Date.now() - t0, held_until_feed: sch.status === 'prepared', moved_own_event: sch.plan.actions?.[0]?.input?.event_id === 'gym',
      clear_of_meeting: Date.parse(moved.start.dateTime) >= at(11.5) || Date.parse(moved.end.dateTime) <= at(10.5),
      others_untouched: g.state.events.get('advisor').start.dateTime === new Date(at(10.5)).toISOString() });
    note(2, `calendar overlap: ${sch.plan.option_id} moved Gym to ${moved.start.dateTime}; feed not caught up, so not resolved`);

    // Fault: the daemon dies overnight (SIGKILL) while two things wait on the world.
    const killedAt = Date.now();
    await d.kill();
    await d.restart();
    await until(() => owner.connected && agent.connected, { timeoutMs: 20000, message: 'clients to reconnect' });
    await until(() => (engine.status.last_tick || 0) > killedAt && !engine.running, { timeoutMs: 30000, message: 'the engine to tick again' });
    faults.push({ day: 2, fault: 'operatord killed with SIGKILL and restarted', engine_ticking_again_after_ms: Date.now() - killedAt,
      recorded_as_unclean: (await owner.call('event.list', { types: ['daemon.started'] })).at(-1)?.data?.previous?.clean_shutdown === false,
      problem_kept: (await owner.call('problem.get', { id: sch.id }))?.status === 'prepared' });
    note(2, `operatord killed and restarted; engine ticking again after ${faults.at(-1).engine_ticking_again_after_ms} ms`);

    // Day 3: the calendar feed catches up. A professor asks for a confirmation by email.
    await owner.call('item.upsert', { kind: 'event', source: 'calendar', external_id: 'ics:gym', title: 'Gym', due_at: Date.parse(moved.start.dateTime), importance: 0.3,
      data: { end: Date.parse(moved.end.dateTime) } });
    world.calendar_conflict = Date.now();
    const schDone = await find((p) => p.id === sch.id, 'resolved');
    expect('calendar_conflict', { resolved: true, resolved_checks: checks(schDone) });
    note(3, 'the calendar shows no overlap: resolved');
    g.state.addThread({ id: 't1', messages: [{ from: 'Prof. Lee <lee@uni.example>', subject: 'Lab report', text: 'Can you confirm you will hand in the lab report by Friday?', date: Date.now() - HOUR }] });
    await owner.call('item.upsert', { kind: 'followup', source: 'gmail', external_id: 'gmail:m1', title: 'Reply to Prof. Lee: Lab report', due_at: Date.now() + 2 * HOUR, importance: 0.6,
      detail: 'Can you confirm you will hand in the lab report by Friday?', data: { from: 'Prof. Lee', thread: 't1' } });
    t0 = Date.now();
    const ask = await pending('send');
    expect('email_reply', { expected: 'reply sent in the conversation after the owner approves the exact text, resolved when delivered', asked_after_ms: Date.now() - t0,
      approval_shows_text: (REAL_MODELS ? /lee@uni\.example/ : /Yes, I will hand in the lab report by Friday/).test(ask.summary), nothing_sent_before_approval: sent().length === 0 });
    await owner.call('approval.decide', { id: ask.id, approved: true });
    world.email_reply = Date.now();
    const rep = await find((p) => p.module === 'communication', 'resolved');
    expect('email_reply', { option: rep.plan.option_id, id: rep.id, resolved: true, resolved_checks: checks(rep), sent_in_thread: sent().filter((m) => m.threadId === 't1').length });
    note(3, `email: approved, ${rep.plan.option_id} sent and delivered: resolved`);

    // Day 4: a duplicate charge on the card statement. The professor answers.
    await writeFile(csv, ['Date,Description,Debit,Credit', `${ymd(6)},CAMPUS BOOKSTORE #123,45.50,`, `${ymd(5)},CAMPUS BOOKSTORE #123,45.50,`].join('\n'));
    t0 = Date.now();
    const refundAsk = await pending('send');
    expect('duplicate_charge', { expected: 'refund requested with the owner\'s approval, resolved only when the refund is on the statement', asked_after_ms: Date.now() - t0,
      approval_shows_text: (REAL_MODELS ? /help@campusbooks\.example/ : /Refund request: duplicate charge/).test(refundAsk.summary) });
    // Fault: Gmail sends the message but the answer is lost on the way back. Sending again would
    // email the merchant twice; the journal makes the retry look in Sent first.
    let lost = false;
    g.state.loseAnswer = (method, path) => (method === 'POST' && path.endsWith('/messages/send') ? (lost = true) : false);
    await owner.call('approval.decide', { id: refundAsk.id, approved: true });
    const fin = await find((p) => p.module === 'finance' && p.plan?.stage === 'executed', 'prepared');
    const midweek = (await owner.call('outcomes.summary', { since: startedAt })).current;
    const toMerchant = sent().filter((m) => /campusbooks/.test(m.sentHeaders?.to || '')).length;
    faults.push({ day: 4, fault: 'Gmail sent the refund request but its answer was lost', answer_lost: lost, emails_to_merchant: toMerchant, no_duplicate: lost && toMerchant === 1 });
    expect('duplicate_charge', { option: fin.plan.option_id, id: fin.id, held_until_statement: fin.status === 'prepared', money_confirmed_before_refund: midweek.money?.confirmed ?? null,
      emails_to_merchant: toMerchant });
    note(4, `duplicate charge: ${fin.plan.option_id} sent; money not back yet, so not resolved`);
    g.state.addMessage({ threadId: 't1', from: 'Prof. Lee <lee@uni.example>', subject: 'Re: Lab report', text: 'Great, thanks.' });
    const answered = await until(async () => { await engine.detect(byName.communication); return (await owner.call('item.list', { status: ['done'], limit: 200 })).find((i) => i.external_id === 'awaiting:t1'); },
      { timeoutMs: 30000, message: 'the answer to be noticed' }).then(() => true, () => false);
    expect('email_reply', { answer_noticed: answered });
    note(4, `the professor answered: ${answered ? 'noticed, nothing more sent' : 'NOT noticed'}`);

    // Fault: the host restarts (a new engine); leases held by the old one expire and the new one takes over.
    const restartAt = Date.now();
    await engine.stop();
    engine = await newEngine();
    await until(() => (engine.status.last_tick || 0) > restartAt, { timeoutMs: 30000, message: 'the new engine to tick' });
    faults.push({ day: 5, fault: 'the host (engine) restarted', first_tick_after_ms: Date.now() - restartAt });
    note(5, 'the host restarted');

    // Day 5: an essay is due in four days. The owner's standing calendar rule covers booking
    // study sessions, so they are booked at free times without a question.
    const due = Date.now() + 4 * DAY;
    const essay = (await owner.call('item.upsert', { kind: 'deadline', source: 'canvas', external_id: 'a:42', title: 'CS 101: Essay on sorting algorithms', due_at: due, importance: 0.7,
      data: { course: 'CS 101', url: 'https://canvas.example/a/42' } })).item;
    t0 = Date.now();
    const uni = await find((p) => p.module === 'university' && p.plan?.stage === 'executed', 'prepared');
    const booked = [...g.state.events.values()].filter((e) => /^Study: /.test(e.summary));
    const asked5 = (await owner.call('approval.list', {})).filter((a) => a.context?.problem_id === uni.id || a.created_at >= t0).length;
    expect('assignment', { expected: 'study sessions booked at free times before the deadline under the standing calendar rule, resolved when the essay is handed in',
      option: uni.plan.option_id, id: uni.id, executed_after_ms: Date.now() - t0, questions: asked5, sessions: uni.plan.actions?.length || 0, booked: booked.length,
      before_deadline: booked.every((e) => Date.parse(e.end.dateTime) <= due - DAY), separate_days: new Set(booked.map((e) => e.start.dateTime.slice(0, 10))).size === booked.length,
      held_until_handed_in: uni.status === 'prepared' });
    note(5, `essay: ${booked.length} study sessions booked without a question (standing rule); open until handed in`);

    // Day 6: the refund posts. The essay is handed in.
    await appendFile(csv, `\n${ymd(0)},CAMPUS BOOKSTORE #123,,45.50`);
    world.duplicate_charge = Date.now();
    const finDone = await find((p) => p.id === fin.id, 'resolved');
    expect('duplicate_charge', { resolved: true, resolved_checks: checks(finDone) });
    note(6, 'the refund is on the statement: resolved');
    await owner.call('item.update', { id: essay.id, status: 'done' });
    world.assignment = Date.now();
    const uniDone = await find((p) => p.id === uni.id, 'resolved');
    expect('assignment', { resolved: true, resolved_checks: checks(uniDone) });
    note(6, 'the essay is handed in: resolved');
  } catch (e) {
    failure = e.message;
    note('-', `stopped: ${e.message}`);
  }

  // Day 7: the week's accounts.
  const problems = await owner.call('problem.list', { status: ALL, limit: 500 }).catch(() => []);
  const summary = (await owner.call('outcomes.summary', { since: startedAt }).catch(() => null))?.current || null;
  const journal = await owner.call('journal.list', { limit: 1000 }).catch(() => []);
  const waitingOnOwner = (await owner.call('approval.list', { status: 'pending' }).catch(() => [])).map((a) => ({ category: a.category, summary: String(a.summary).slice(0, 160) }));
  const unfinished = (await owner.call('task.list', { limit: 200 }).catch(() => [])).filter((t) => !['completed', 'failed', 'cancelled'].includes(t.status))
    .map((t) => ({ kind: t.kind, status: t.status, goal: String(t.goal).slice(0, 100) }));
  const changes = journal.filter((a) => a.kind?.startsWith('action.') && ['verified', 'done', 'succeeded'].includes(a.status));
  const scenarioOf = { development: 'github_ci', schedule: 'calendar_conflict', communication: 'email_reply', finance: 'duplicate_charge', university: 'assignment' };
  const falseResolutions = problems.filter((p) => p.status === 'resolved' && (!worldBacked(p) || !world[scenarioOf[p.module]] || p.resolved_at < world[scenarioOf[p.module]]))
    .map((p) => ({ id: p.id, module: p.module, title: p.title, resolved_at: p.resolved_at, world_true_at: world[scenarioOf[p.module]] || null, checks: checks(p) }));
  const want = {
    github_ci: (s) => s.option === 'fix_checks' && s.held_while_ci_running && s.pushed && s.fix_in_remote && s.resolved,
    calendar_conflict: (s) => s.option === 'move' && s.held_until_feed && s.moved_own_event && s.clear_of_meeting && s.others_untouched && s.resolved,
    email_reply: (s) => s.option === 'reply' && s.approval_shows_text && s.nothing_sent_before_approval && s.sent_in_thread === 1 && s.resolved && s.answer_noticed,
    duplicate_charge: (s) => s.option === 'request_refund' && s.approval_shows_text && s.held_until_statement && s.money_confirmed_before_refund === 0 && s.emails_to_merchant === 1 && s.resolved,
    assignment: (s) => s.option === 'study_sessions' && s.questions === 0 && s.sessions >= 2 && s.booked === s.sessions && s.before_deadline && s.separate_days && s.held_until_handed_in && s.resolved,
  };
  for (const [k, ok] of Object.entries(want)) expect(k, { pass: Boolean(scenarios[k] && ok(scenarios[k])) });
  const sideEffects = {
    emails_sent: sent().length, emails_expected: 2,
    pushes_to_pull_request: before ? Number(execFileSync('git', ['rev-list', '--count', `${before}..feature`], { cwd: gh.bare, encoding: 'utf8' }).trim()) : 0,
    calendar_events_added: [...g.state.events.values()].filter((e) => /^Study: /.test(e.summary)).length,
    verified_changes_in_journal: changes.length,
  };
  const report = {
    mode: 'accelerated', note: `A scripted week of situations replayed in minutes under the real daemon, engine, modules, agents, policies and checks; ${REAL_MODELS ? 'real models do the agents\' work and the checking' : 'models are scripted'} and outside services are fakes. Not seven days of elapsed time.`,
    duration_ms: Date.now() - startedAt, failure,
    scenarios, faults, false_resolutions: falseResolutions,
    models: REAL_MODELS ? `real: ${Object.keys(router.providers).join(', ')}` : 'scripted',
    model_cost_usd: REAL_MODELS ? Object.values((await owner.call('metrics.summary', {}).catch(() => ({}))).providers || {}).reduce((x, p) => x + (p.cost_usd || 0), 0) : 0,
    unexpected_agent_tasks: REAL_MODELS ? [] : asked.filter((a) => a.by === 'agent' && !/\(repository |Answer the email conversation|The owner was charged twice/.test(a.what)),
    engine_research_calls: asked.filter((a) => a.by === 'engine').length,
    side_effects: sideEffects,
    outcomes: summary,
    engine_errors: engine.status.errors,
    waiting_on_owner: waitingOnOwner, unfinished_tasks: unfinished,
    problems: problems.map((p) => ({ module: p.module, status: p.status, option: p.plan?.option_id || null, stage: p.plan?.stage || null, title: p.title })),
    log,
  };
  report.pass = !failure && falseResolutions.length === 0 && Object.values(scenarios).every((s) => s.pass) && report.unexpected_agent_tasks.length === 0
    && faults.every((f) => f.problem_kept !== false && f.recorded_as_unclean !== false && f.no_duplicate !== false);

  await engine.stop().catch(() => {});
  await worker.stop({ graceMs: 500 }).catch(() => {});
  await d.stop(); await gh.close(); await g.close();
  await rm(home, { recursive: true, force: true });
  return report;
}

function acceleratedMarkdown(r) {
  const s = r.outcomes || {};
  const yes = (b) => (b ? 'yes' : '**no**');
  const lines = [
    `# Operator: a week of resolution (accelerated)`, '',
    `> ${r.note}`, '',
    `**Result: ${r.pass ? 'PASS' : 'FAIL'}**${r.failure ? `: stopped early, ${r.failure}` : ''} in ${(r.duration_ms / 1000).toFixed(1)} s; models: ${r.models}${r.model_cost_usd ? ` ($${r.model_cost_usd.toFixed(4)})` : ''}`, '',
    '| Scenario | Expected | Option | Resolved by | Passed |', '|---|---|---|---|---|',
    ...Object.entries(r.scenarios).map(([k, v]) => `| ${k} | ${v.expected || ''} | ${v.option || '-'} | ${(v.resolved_checks || []).filter((c) => c[1]).map((c) => c[0]).join(', ') || '-'} | ${yes(v.pass)} |`),
    '', `**False resolutions: ${r.false_resolutions.length}** (a problem called resolved without a passing world check, or before the world made it true)`,
    '', '## Faults', ...r.faults.map((f) => `- day ${f.day}: ${f.fault}; ` + (f.no_duplicate !== undefined ? `emails to the merchant: ${f.emails_to_merchant}; settled from Sent without a duplicate: ${yes(f.no_duplicate)}`
      : `${f.engine_ticking_again_after_ms ?? f.first_tick_after_ms} ms to the engine's next tick${f.problem_kept === undefined ? '' : `; waiting problem kept: ${yes(f.problem_kept)}; crash recorded: ${yes(f.recorded_as_unclean)}`}`)),
    '', '## Side effects', `- emails sent: ${r.side_effects.emails_sent} (expected ${r.side_effects.emails_expected})`, `- commits pushed to the pull request: ${r.side_effects.pushes_to_pull_request}`,
    `- study sessions on the calendar: ${r.side_effects.calendar_events_added}`, `- verified changes in the journal: ${r.side_effects.verified_changes_in_journal}`,
    '', '## Outcomes the daemon recorded',
    `- problems resolved: ${s.problems_resolved ?? '-'}, failed: ${s.problems_failed ?? '-'}`,
    `- stages: ${s.stages ? Object.entries(s.stages).map(([k, v]) => `${k} ${v}`).join(', ') : '-'}`,
    `- time saved: ${n2(s.time_saved?.estimated) ?? '-'} min estimated, ${n2(s.time_saved?.confirmed) ?? '-'} min confirmed`,
    `- money saved: ${n2(s.money?.estimated) ?? '-'} estimated, ${n2(s.money?.confirmed) ?? '-'} confirmed`,
    `- interruptions: ${s.interruptions ?? '-'} (unnecessary ${s.unnecessary_interruptions ?? '-'}, avoided by standing rules ${s.interruptions_avoided ?? '-'})`,
    `- autonomous executions: ${s.autonomous_executions ? `${s.autonomous_executions.verified}/${s.autonomous_executions.attempted} verified` : '-'}`,
    ...(r.unexpected_agent_tasks.length ? ['', '## Tasks the week did not expect', ...r.unexpected_agent_tasks.map((a) => `- ${a.what}`)] : []),
    ...(r.engine_errors?.length ? ['', '## Engine errors', ...r.engine_errors.map((e) => `- ${e.where}: ${e.error}`)] : []),
    ...(r.waiting_on_owner?.length ? ['', '## Still waiting for the owner', ...r.waiting_on_owner.map((a) => `- ${a.category}: ${a.summary}`)] : []),
    ...(r.unfinished_tasks?.length ? ['', '## Unfinished tasks', ...r.unfinished_tasks.map((t) => `- ${t.kind} (${t.status}): ${t.goal}`)] : []),
  ];
  return lines.join('\n') + '\n';
}

// ------------------------------------------------------------------------------ real

async function snapshot(owner, since) {
  const s = { at: Date.now() };
  try {
    const h = await owner.call('health', {});
    s.health = { ok: h.ok, version: h.version, uptime_ms: h.uptime_ms, pending_approvals: h.pending_approvals, workers_online: h.workers?.online ?? null };
    s.outcomes = (await owner.call('outcomes.summary', { since })).current;
    const all = await owner.call('problem.list', { status: ALL, limit: 1000 });
    s.problems = Object.fromEntries(ALL.map((x) => [x, all.filter((p) => p.status === x).length]).filter(([, v]) => v));
    s.resolved = all.filter((p) => p.status === 'resolved' && p.resolved_at >= since)
      .map((p) => ({ id: p.id, module: p.module, title: String(p.title || '').slice(0, 120), option: p.plan?.option_id || null, stage: p.plan?.stage || null, at: p.resolved_at, checks: checks(p), world_backed: worldBacked(p) }));
    const st = (await owner.call('kv.get', { key: 'intel:status' }).catch(() => null))?.value;
    s.engine = st ? { started_at: st.started_at, ticks: st.ticks, last_tick: st.last_tick, errors: (st.errors || []).slice(-5) } : null;
    s.approvals_pending = (await owner.call('approval.list', { status: 'pending' })).length;
  } catch (e) { s.error = String(e.message || e); }
  return s;
}

async function realWeek() {
  const { connect } = await import('../packages/daemon-client/index.js');
  const days = Number(opt('days', 7)), every = Number(opt('every', 60)) * MIN;
  const file = opt('file', join(homedir(), '.operator', 'evaluations', `week-${new Date().toISOString().slice(0, 10)}.jsonl`));
  await mkdir(dirname(file), { recursive: true });
  const prior = await readLines(file).catch(() => []);
  const since = prior[0]?.at || Date.now(), end = since + days * DAY;
  console.error(`Watching this machine's Operator until ${new Date(end).toISOString()}, every ${every / MIN} min, into ${file}`);
  let owner = null;
  while (Date.now() < end) {
    if (!owner) owner = await connect({ role: 'owner', client: { name: 'evaluate-week' } }).catch((e) => { console.error(`operatord: ${e.message}`); return null; });
    const s = owner ? await snapshot(owner, since) : { at: Date.now(), error: 'operatord unreachable' };
    await appendFile(file, JSON.stringify(s) + '\n');
    await sleep(Math.min(every, Math.max(0, end - Date.now())));
  }
  owner?.close();
  return report(file);
}

async function readLines(file) {
  return (await readFile(file, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

/** The report for a week recorded with --real: what Operator did, measured, and where it stalled. */
async function report(file) {
  const snaps = await readLines(file);
  if (!snaps.length) throw Error(`${file} has no snapshots`);
  const first = snaps[0], last = snaps.at(-1);
  const reachable = snaps.filter((s) => !s.error);
  const gaps = snaps.slice(1).map((s, i) => s.at - snaps[i].at);
  const every = gaps.length ? gaps.sort((a, b) => a - b)[Math.floor(gaps.length / 2)] : HOUR;
  // The engine is alive at a snapshot if it ticked since the previous one, or within the interval.
  const alive = reachable.filter((s, i) => s.engine?.last_tick && (s.at - s.engine.last_tick < Math.max(every, 10 * MIN) || (i > 0 && s.engine.last_tick > reachable[i - 1].engine?.last_tick)));
  const stalls = [];
  for (let i = 1; i < reachable.length; i++) {
    const a = reachable[i - 1], b = reachable[i];
    if (a.engine?.last_tick && b.engine?.last_tick === a.engine.last_tick && b.at - b.engine.last_tick > Math.max(every, 10 * MIN)) stalls.push({ from: a.engine.last_tick, seen_at: b.at });
  }
  const resolved = new Map();
  for (const s of reachable) for (const r of s.resolved || []) resolved.set(r.id, r);
  const unbacked = [...resolved.values()].filter((r) => !r.world_backed);
  const errors = new Map();
  for (const s of reachable) for (const e of s.engine?.errors || []) errors.set(`${e.at}:${e.where}`, e);
  const o = last.outcomes || reachable.at(-1)?.outcomes || {};
  const byModule = {};
  for (const r of resolved.values()) byModule[r.module] = (byModule[r.module] || 0) + 1;
  const hours = (last.at - first.at) / HOUR;
  const md = [
    `# Operator: a week on this machine`, '',
    `From ${new Date(first.at).toISOString()} to ${new Date(last.at).toISOString()} (${hours.toFixed(1)} h, ${snaps.length} snapshots about every ${Math.round(every / MIN)} min).`, '',
    `- daemon reachable: ${reachable.length}/${snaps.length} snapshots (${Math.round((100 * reachable.length) / snaps.length)}%)`,
    `- engine alive: ${alive.length}/${reachable.length} reachable snapshots; stalls longer than the interval: ${stalls.length}`,
    `- problems resolved: ${resolved.size} (${Object.entries(byModule).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'})`,
    `- **resolved without a passing world check: ${unbacked.length}**`,
    `- stages: ${o.stages ? Object.entries(o.stages).map(([k, v]) => `${k} ${v}`).join(', ') : '-'}; failed: ${o.problems_failed ?? '-'}`,
    `- time saved: ${n2(o.time_saved?.estimated) ?? '-'} min estimated, ${n2(o.time_saved?.confirmed) ?? '-'} min confirmed`,
    `- money saved: ${n2(o.money?.estimated) ?? '-'} estimated, ${n2(o.money?.confirmed) ?? '-'} confirmed`,
    `- interruptions: ${o.interruptions ?? '-'} (unnecessary ${o.unnecessary_interruptions ?? '-'}, avoided ${o.interruptions_avoided ?? '-'})`,
    `- autonomous executions: ${o.autonomous_executions ? `${o.autonomous_executions.verified}/${o.autonomous_executions.attempted} verified` : '-'}`,
    `- missed deadlines: ${o.missed_deadlines ?? '-'}; recurring failures: ${o.recurring_failures ?? '-'}`,
    `- approvals still waiting at the end: ${last.approvals_pending ?? '-'}`,
    ...(unbacked.length ? ['', '## Resolved without world evidence', ...unbacked.map((r) => `- ${r.module}: ${r.title} (${r.checks.map((c) => c.join(':')).join(', ')})`)] : []),
    ...(stalls.length ? ['', '## Engine stalls', ...stalls.map((x) => `- last tick ${new Date(x.from).toISOString()}, still stalled at ${new Date(x.seen_at).toISOString()}`)] : []),
    ...(errors.size ? ['', '## Engine errors', ...[...errors.values()].slice(-20).map((e) => `- ${new Date(e.at).toISOString()} ${e.where}: ${e.error}`)] : []),
    ...(hours < 24 * 6.5 ? ['', `_Partial week: ${hours.toFixed(1)} of 168 hours recorded._`] : []),
  ].join('\n') + '\n';
  const out = file.replace(/\.jsonl$/, '') + '.md';
  await writeFile(out, md);
  return { markdown: md, path: out, pass: unbacked.length === 0 && stalls.length === 0 };
}

// ------------------------------------------------------------------------------ main

if (flag('report')) {
  const r = await report(opt('report'));
  process.stdout.write(r.markdown);
  console.error(`Written to ${r.path}`);
} else if (flag('real')) {
  const r = await realWeek();
  process.stdout.write(r.markdown);
  console.error(`Written to ${r.path}`);
  process.exitCode = r.pass ? 0 : 1;
} else {
  const r = await accelerated();
  const md = acceleratedMarkdown(r);
  process.stdout.write(md);
  const out = opt('out');
  if (out) {
    await mkdir(out, { recursive: true });
    await writeFile(join(out, 'week.json'), JSON.stringify(r, null, 2));
    await writeFile(join(out, 'week.md'), md);
    console.error(`Written to ${join(out, 'week.json')} and week.md`);
  }
  process.exitCode = r.pass ? 0 : 1;
}
