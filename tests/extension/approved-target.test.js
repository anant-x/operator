// What the owner approved is what gets clicked. Element ids are positions in one look at the page,
// so when the page changes while an approval waits, the same id can be another element.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentRunner } from '../../apps/extension/background/agentLoop.js';
import { TASK_STATUS } from '../../apps/extension/shared/types.js';

const URL = 'https://moodle.example/mod/assign/view.php?id=2';
const submit = (id) => ({ operatorId: id, tag: 'button', type: 'submit', text: 'Submit assignment', label: 'Submit assignment', formAction: '/mod/assign/view.php' });
const course = (id) => ({ operatorId: id, tag: 'a', text: 'COMP1011', label: 'COMP1011', href: '/course/view.php?id=2' });
const page = (elements, url = URL) => ({ url, elements, visibleText: '' });

function waiting(before, now, action = { type: 'click', operatorId: 'op-17' }) {
  const target = before.elements.find((e) => e.operatorId === action.operatorId);
  const task = { id: 't1', origin: 'operator', originDomain: 'moodle.example', goal: 'hand it in', status: TASK_STATUS.WAITING_APPROVAL, totalSteps: 3, stepHistory: [], messages: [], logs: [], managedTabIds: [4],
    pendingApproval: { id: 't1:4:a', authority: 'operator', stepNumber: 4, tabId: 4, riskLevel: 'high', reason: 'Submits.', prevObservation: before,
      decision: { thought: 'hand in', action }, targetElement: target && { operatorId: target.operatorId, tag: target.tag, text: target.text, label: target.label } } };
  const r = Object.create(AgentRunner.prototype), ran = [], audit = [];
  Object.assign(r, { store: { getCurrentTask: async () => task, getSettings: async () => ({ permissionMode: 'ask' }), appendAuditLog: async (x) => void audit.push(x) },
    browser: { observeTab: async () => now }, _appendLog: async () => {}, _emitState: async () => {}, _kickoffLoop: () => { r.resumed = true; },
    _executeAndVerifyStep: async (t, tab, decision) => { const a = decision.action; ran.push(now.elements.find((e) => e.operatorId === a.operatorId)?.text || a.type); } });
  return { r, task, ran, audit, approve: () => r.approvePendingAction({ authority: 'operator' }) };
}

test('the approved button moved to another id: that button is clicked, never what now has its old id', async () => {
  const w = waiting(page([course('op-16'), submit('op-17')]), page([{ ...course('op-16'), text: 'My courses', label: 'My courses', href: '/my' }, course('op-17'), submit('op-19')]));
  await w.approve();
  if (w.task.status === TASK_STATUS.WAITING_APPROVAL) await w.approve(); // an owner who confirms again
  assert.deepEqual(w.ran, ['Submit assignment']);
});

for (const [name, now] of [
  ['is gone', page([course('op-17')])],
  ['is there twice, so which one is unknown', page([course('op-17'), submit('op-18'), submit('op-19')])],
  ['is on another page of the site', page([course('op-17'), submit('op-19')], 'https://moodle.example/mod/assign/view.php?id=9')],
  ['is on another site', page([course('op-16'), submit('op-17')], 'https://other.example/')],
]) test(`the approved button ${name}: nothing is clicked, the approval is used up, and the page is looked at again`, async () => {
  const w = waiting(page([course('op-16'), submit('op-17')]), now);
  await w.approve(); await w.approve();
  assert.deepEqual(w.ran, []);
  assert.equal(w.task.pendingApproval, null);
  assert.equal(w.task.status, TASK_STATUS.RUNNING);
  assert.equal(w.task.lastActionResult.ok, false);
  assert.equal(w.r.resumed, true);
  assert.deepEqual(w.audit.map((a) => a.decision), ['expired']);
});

test('two equal buttons before the change: one being left does not say which was approved', async () => {
  const w = waiting(page([submit('op-17'), submit('op-18')]), page([course('op-17'), submit('op-18')]));
  await w.approve(); await w.approve();
  assert.deepEqual(w.ran, []);
});

test('an unchanged page: the approved button is clicked once; a page that cannot be read keeps waiting', async () => {
  const same = page([course('op-16'), submit('op-17')]);
  const w = waiting(same, same);
  await w.approve(); await w.approve();
  assert.deepEqual(w.ran, ['Submit assignment']);
  const blind = waiting(same, null);
  await blind.approve();
  assert.deepEqual(blind.ran, []);
  assert.equal(blind.task.status, TASK_STATUS.WAITING_APPROVAL);
  assert.equal(blind.task.pendingApproval.prevObservation, same);
});
