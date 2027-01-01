// Operator's browser agents in the owner's Chrome, end to end: the agent host's browser worker
// takes browser tasks from operatord's queue and runs them in background tabs of a real Chromium
// through the native bridge. The model is scripted (deterministic) but the daemon, the worker,
// the policy and approvals, the journal, the verification, the extension, the host and the
// browser are the real ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { skipWithoutDaemon, until } from '../helpers/daemon.js';
import { connectedChrome, PDF, sha } from '../helpers/chrome.js';
import { provider, call, checker, routerFor } from '../helpers/scripted.js';
import { browserWorker } from '../../apps/core/workers.js';

const idOf = (text, re) => (text.match(re) || [])[1];

test('browser tasks wait for Chrome, then run in its background tabs with approvals, verification and downloads', { timeout: 240000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const c = await connectedChrome();
  t.after(() => c.stop());
  const { owner, site } = c;
  const agent = await c.d.client('agent', 'agent-host');

  // The scripted model: open the course page, answer, submit, download the report, remember, finish.
  const alpha = provider('alpha', (v) => {
    if (v.step === 0) return { toolCalls: [call('chrome_open', { url: `${site}/courses` })] };
    if (v.step === 1) {
      const tab = Number(idOf(v.lastText, /Opened tab (\d+)/));
      const field = idOf(v.lastText, /\[(op-\d+)\] input "Answer/);
      return { toolCalls: [call('chrome_act', { tab, type: 'type', element: field, text: 'Rivers carve valleys.' })] };
    }
    if (v.step === 2) {
      const tab = Number(idOf(v.all, /Opened tab (\d+)/));
      const button = idOf(v.lastText, /\[(op-\d+)\] button "Submit answer/);
      return { toolCalls: [call('chrome_act', { tab, type: 'click', element: button, expect_text: 'Submitted: Rivers carve valleys.' })] };
    }
    if (v.step === 3) return { toolCalls: [call('chrome_download', { url: `${site}/files/report.pdf`, filename: 'course-report.pdf' })] };
    if (v.step === 4) return { toolCalls: [call('remember', { fact: 'Assignment 1 on the course site is an essay on rivers, due Friday.' })] };
    return { toolCalls: [call('task_complete', { summary: 'Submitted the answer and saved the course report.', evidence: v.all.split('\n').filter((l) => /confirmed on the page|checked on disk/.test(l)).join('\n') })] };
  });
  const beta = checker((v) => /done and confirmed on the page/.test(v.all) && /Downloaded and checked on disk/.test(v.all));
  const router = routerFor(agent, alpha, beta);
  // The app's own Chrome agent (what an extension from before 18.1 gets); the extension's engine,
  // which 18.1 uses, is covered by tests/e2e/browser-parity.test.js.
  const worker = await browserWorker(agent, { anthropic: null, router, home: c.root, capacity: 3, chromePollMs: 200, engine: 'app' }).start();
  t.after(() => worker.stop({ graceMs: 1000 }));

  // Before Chrome is connected, a browser task waits for it (it does not fall back to another browser).
  const early = await owner.call('task.create', { kind: 'browser', goal: 'List my Chrome tabs', input: { steps: [{ tool: 'chrome_tabs' }] } });
  const waiting = await until(async () => { const x = await owner.call('task.get', { id: early.id }); return x.status === 'waiting' && x; }, { timeoutMs: 15000, message: 'the task to wait for Chrome' })
    .catch(async (e) => assert.fail(`${e.message}: ${JSON.stringify(await owner.call('task.get', { id: early.id }))}`));
  assert.match(waiting.waiting_reason, /Waiting for Google Chrome/);

  await c.connect();
  await c.launch();
  const done = (await owner.call('task.wait', { ids: [early.id], wait_ms: 30000 })).tasks[0];
  assert.equal(done.status, 'completed', JSON.stringify(done));
  assert.match(done.result.steps[0].output, /No web pages are open|tab \d+/);

  // The owner signs in once and allows the course site.
  await owner.callEndpoint('chrome', 'tabs.open', { url: `${site}/login` }, { effect: 'act' });
  await owner.callEndpoint('chrome', 'sites.grant', { origin: site }, { effect: 'act' });

  // A model-driven task: the submit is a send, so the owner's policy asks first.
  const task = await owner.call('task.create', { kind: 'browser', goal: 'Answer assignment 1 on my course site and save the course report' });
  const approval = await until(async () => (await owner.call('approval.list', { status: 'pending' })).find((a) => a.task_id === task.id), { timeoutMs: 60000, message: 'the approval for the submit' });
  assert.match(approval.summary, /Submit answer/);
  assert.equal(c.submitted.length, 0, 'nothing is submitted before the owner approves');
  await owner.call('approval.decide', { id: approval.id, approved: true, decided_by: 'owner' });
  const finished = (await owner.call('task.wait', { ids: [task.id], wait_ms: 90000 })).tasks[0];
  assert.equal(finished.status, 'completed', JSON.stringify(finished.error || finished));
  assert.deepEqual(c.submitted, [{ body: 'Rivers carve valleys.', signedIn: true }], 'submitted once, in the signed-in session');
  const [file] = finished.result.downloads;
  assert.equal(file.bytes, PDF.length);
  assert.equal(sha(readFileSync(file.path)), sha(PDF));
  assert.equal(file.sha256, sha(PDF));

  // The journal: every action recorded and verified; the submit as a consequential action.
  const journal = await owner.call('journal.list', { task_id: task.id });
  const kinds = journal.map((a) => `${a.kind}:${a.status}`);
  for (const k of ['chrome.open', 'chrome.type', 'chrome.click', 'chrome.download']) assert.ok(kinds.some((x) => x.startsWith(k + ':') && /succeeded|verified/.test(x)), `${k} in ${kinds}`);
  const click = journal.find((a) => a.kind === 'chrome.click');
  assert.equal(click.consequential, true);
  assert.equal(click.intent.consequence, 'send');

  // Unified memory: what the agent learned is in Operator's memory.
  const mem = await owner.call('memory.search', { query: 'essay on rivers' });
  assert.ok(mem.some((m) => /essay on rivers/.test(m.content || m.text)), JSON.stringify(mem));

  // The task's own tabs were closed; the owner's tabs were not touched.
  const tabs = (await owner.callEndpoint('chrome', 'tabs.list', {}, { effect: 'read' })).tabs;
  assert.ok(!tabs.some((x) => x.url?.endsWith('/courses') && x.opened_by_operator), 'the agent closed its tab');
  assert.ok(tabs.some((x) => x.url?.endsWith('/login')), 'the owner\'s tab stays');

  // Concurrent tasks, each in its own background tab, scripted (no model).
  const ids = await Promise.all([1, 2, 3].map(async (n) => (await owner.call('task.create', { kind: 'browser', goal: `Press Show more on page ${n}`, input: { steps: [
    { tool: 'chrome_open', input: { url: `${site}/page/${n}` } },
    { tool: 'chrome_act', input: { type: 'click', target: 'Show more', expect_text: `Done ${n}` } },
  ] } })).id));
  const all = (await owner.call('task.wait', { ids, wait_ms: 60000 })).tasks;
  assert.deepEqual(all.map((x) => x.status), ['completed', 'completed', 'completed'], JSON.stringify(all.map((x) => x.error)));
  const started = await Promise.all(ids.map(async (id) => (await owner.call('journal.list', { task_id: id })).find((a) => a.kind === 'chrome.click')));
  assert.ok(started.every((a) => a.status === 'verified' || a.status === 'succeeded'));

  // An action whose effect does not show fails the task instead of being reported as done.
  const bad = await owner.call('task.create', { kind: 'browser', goal: 'Press Show more and expect a grade', input: { steps: [
    { tool: 'chrome_open', input: { url: `${site}/page/9` } },
    { tool: 'chrome_act', input: { type: 'click', target: 'Show more', expect_text: 'Grade: A+' } },
  ] } });
  const failed = (await owner.call('task.wait', { ids: [bad.id], wait_ms: 60000 })).tasks[0];
  assert.equal(failed.status, 'failed');
  assert.match(String(failed.error), /did not take effect/);

  // A site the owner did not allow: refused, with what to do about it.
  const refused = await owner.call('task.create', { kind: 'browser', goal: 'Open another site', input: { steps: [{ tool: 'chrome_open', input: { url: `${c.other}/page/1` } }] } });
  const r = (await owner.call('task.wait', { ids: [refused.id], wait_ms: 60000 })).tasks[0];
  assert.equal(r.status, 'failed');
  assert.match(String(r.error), /not allowed/);
});
