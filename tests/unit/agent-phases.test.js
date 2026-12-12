// The browser agent's loop phases, one at a time: limits, guards, the approval gate, completion,
// and the backward-compatible AgentRunner interface after the split into modules.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentRunner, actionSignature, compactHistory, countTrailingUnverifiedSame, detectRecurringIntent, enrichChess, humanHandoff, verifyActionOutcome } from '../../apps/extension/background/agentLoop.js';
import { BREAK, NEXT } from '../../apps/extension/background/agent/runLoop.js';
import { TASK_STATUS, ACTION_TYPE } from '../../apps/extension/shared/types.js';

function runner(extra = {}) {
  const archived = [], audits = [];
  const store = {
    saveCurrentTask: async () => {}, getFullState: async () => ({}), archiveTask: async (t) => archived.push(t), appendAuditLog: async (e) => audits.push(e),
  };
  const r = new AgentRunner({ store, browser: {}, planner: {}, ...extra });
  return { r, archived, audits };
}
const task = (over = {}) => ({ id: 't', goal: 'book a table', status: TASK_STATUS.RUNNING, stepHistory: [], messages: [], logs: [], usage: { apiCalls: 0, estimatedTokens: 0 }, ...over });

test('the split keeps the AgentRunner interface and the helper exports', () => {
  for (const m of ['startTask', 'retryTask', 'runMonitorTick', 'pauseTask', 'resumeTask', 'stopTask', 'approvePendingAction', 'rejectPendingAction', 'checkChatReply',
    'submitUserReply', 'addUserMessage', 'recordRouted', 'enqueueTask', '_runLoop', '_executeAndVerifyStep', '_uncertain', '_waitForHuman', '_kickoffLoop']) {
    assert.equal(typeof AgentRunner.prototype[m], 'function', m);
  }
  for (const f of [actionSignature, compactHistory, countTrailingUnverifiedSame, detectRecurringIntent, enrichChess, humanHandoff, verifyActionOutcome]) assert.equal(typeof f, 'function');
});

test('limits: the token budget waits for the owner, the step limit fails the task', async () => {
  const { r, archived } = runner();
  const t1 = task({ usage: { estimatedTokens: 5000 } });
  assert.equal(await r._checkLimits(t1, { maxTokens: 4000 }, 1, 0), BREAK);
  assert.equal(t1.status, TASK_STATUS.WAITING_USER_INPUT);
  assert.match(t1.pendingQuestion, /budget/);
  const t2 = task({ planningAttempts: 10 });
  assert.equal(await r._checkLimits(t2, { maxSteps: 10 }, 3, 10), BREAK);
  assert.equal(t2.status, TASK_STATUS.FAILED);
  assert.equal(archived.length, 1);
  assert.equal(await r._checkLimits(task(), { maxSteps: 10 }, 3, 10), null);
});

test('guards: blocked domains, the loop guard escalating to the owner, and the reply guard', async () => {
  const { r, archived } = runner();
  const t = task();
  assert.equal(await r._guard(t, { blockedDomains: ['bad.example'] }, { type: ACTION_TYPE.NAVIGATE, url: 'https://bad.example/x' }), NEXT);
  const click = { type: 'click', operatorId: 'op-3' };
  t.stepHistory = [1, 2, 3].map((n) => ({ stepNumber: n, action: click, verified: false }));
  assert.equal(await r._guard(t, {}, click), NEXT);
  assert.match(t.lastActionResult.error, /LOOP GUARD/);
  assert.equal(await r._guard(t, {}, click), NEXT);
  assert.equal(await r._guard(t, {}, click), BREAK, 'third veto asks the owner');
  assert.equal(t.status, TASK_STATUS.WAITING_USER_INPUT);
  assert.equal(await r._guard(task(), {}, { type: 'click', operatorId: 'op-9' }), null, 'a fresh action passes');

  const reply = task({ replyGuard: { recentOutgoing: ['See you at 7'], sentThisTask: [], typed: 0 } });
  assert.equal(await r._guard(reply, {}, { type: ACTION_TYPE.TYPE, text: 'See you at 7' }), NEXT);
  assert.match(reply.lastActionResult.error, /REPEAT GUARD/);
  reply.vetoCount = 3;
  assert.equal(await r._guard(reply, {}, { type: ACTION_TYPE.TYPE, text: 'see you at 7' }), BREAK);
  assert.equal(reply.status, TASK_STATUS.FAILED);
  assert.equal(archived.length, 1);
});

test('gate: a policy block is audited, a risky action waits for approval, a safe one returns its safety result', async () => {
  const { r, audits } = runner();
  const observation = { url: 'https://shop.example/checkout', elements: [{ operatorId: 'op-1', tag: 'button', text: 'Place order' }], visibleText: 'Total $42 Place order' };
  const ctx = { observation, targetTab: { id: 4 }, stepNumber: 2 };
  const t = task({ originDomain: 'shop.example' });
  assert.equal(await r._gate(t, { permissionMode: 'ask' }, { thought: 'buy it' }, { type: 'click', operatorId: 'op-1' }, ctx), BREAK, 'placing an order waits for the owner');
  assert.equal(t.status, TASK_STATUS.WAITING_APPROVAL);
  assert.equal(t.pendingApproval.tabId, 4);
  assert.equal(t.pendingApproval.riskLevel, 'high');
  // An action the policy forbids here (a clip upload outside YouTube Studio) is refused outright and audited.
  const blocked = task({ originDomain: 'shop.example' });
  assert.equal(await r._gate(blocked, { permissionMode: 'ask' }, { thought: 'upload' }, { type: ACTION_TYPE.ATTACH_CLIP }, ctx), NEXT);
  assert.equal(audits.at(-1).policyRule, 'studio_only');
  assert.equal(audits.at(-1).decision, 'blocked');
  assert.equal(blocked.lastActionResult.blockedByPolicy, true);
  const safe = await r._gate(task({ originDomain: 'news.example' }), { permissionMode: 'ask' }, { thought: 'scroll' }, { type: 'scroll', direction: 'down' },
    { observation: { url: 'https://news.example', elements: [] }, targetTab: { id: 1 }, stepNumber: 1 });
  assert.equal(typeof safe, 'object');
  assert.equal(safe.blocked, false);
});

test('complete: an unverified finish goes back to work, then asks the owner; a verified one completes', async () => {
  let verdict = { complete: false, missing: 'No confirmation number on the page.' };
  const { r, archived } = runner({ planner: { critique: async () => verdict } });
  r._activeRunToken = 'run';
  const t = task();
  const ctx = { stepNumber: 1, observation: { url: 'https://x.example', visibleText: '' } };
  const done = { action: { type: ACTION_TYPE.DONE }, finalAnswer: 'Booked for 7pm.' };
  assert.equal(await r._complete(t, {}, done, done.action, ctx, 'run'), NEXT);
  assert.equal(t.lastActionResult.error, 'No confirmation number on the page.');
  assert.equal(await r._complete(t, {}, done, done.action, ctx, 'run'), NEXT);
  assert.equal(await r._complete(t, {}, done, done.action, ctx, 'run'), BREAK);
  assert.equal(t.status, TASK_STATUS.WAITING_USER_INPUT, 'never reports success it could not verify');
  verdict = { complete: true };
  const t2 = task();
  assert.equal(await r._complete(t2, {}, done, done.action, ctx, 'run'), BREAK);
  assert.equal(t2.status, TASK_STATUS.COMPLETED);
  assert.equal(t2.finalAnswer, 'Booked for 7pm.');
  assert.equal(archived.length, 1);
  assert.equal(await r._complete(task(), {}, done, done.action, ctx, 'another-run'), BREAK, 'a superseded run stops');
});
