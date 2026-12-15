import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateActionPolicy } from '../../apps/extension/shared/policy/policyEngine.js';
import { DEFAULT_SETTINGS } from '../../apps/extension/shared/types.js';

const wa = { url: 'https://web.whatsapp.com/', title: 'WhatsApp', elements: [], whatsapp: { draftText: '' } };
const send = { type: 'type', operatorId: 'op-1', text: 'hello bro', pressEnter: true };
const box = { operatorId: 'op-1', tag: 'div', label: 'Type a message' };
const S = { ...DEFAULT_SETTINGS };

test('defaults: WhatsApp auto-approve is OFF', () => {
  assert.equal(DEFAULT_SETTINGS.whatsappAutoApprove, false);
});
test('manual agent sending on WhatsApp needs approval by default', () => {
  const r = evaluateActionPolicy(send, box, {}, S, wa, { goal: 'message him' });
  assert.equal(r.requiresApproval, true);
});
test('watch consent still requires confirmation before a routine send', () => {
  const r = evaluateActionPolicy(send, box, {}, S, wa, { autoReply: true, autoReplyConsent: true, goal: 'reply' });
  assert.equal(r.requiresApproval, true);
  assert.equal(r.mandatory, true);
});
test('auto-reply WITHOUT consent still needs approval', () => {
  const r = evaluateActionPolicy(send, box, {}, S, wa, { autoReply: true, autoReplyConsent: false, goal: 'reply' });
  assert.equal(r.requiresApproval, true);
});
test('planner requiresApproval is honoured in auto-reply for non-send actions', () => {
  const click = { type: 'click', operatorId: 'op-2' };
  const el = { operatorId: 'op-2', tag: 'a', text: 'Open link', href: 'https://evil.example/x' };
  const r = evaluateActionPolicy(click, el, { requiresApproval: true, approvalReason: 'unknown link' }, S, wa, { autoReply: true, autoReplyConsent: true });
  assert.equal(r.requiresApproval, true);
});
test('money/legal content is mandatory approval even with consent', () => {
  const pay = { ...send, text: 'ok I will transfer the money now' };
  const r = evaluateActionPolicy(pay, box, {}, S, wa, { autoReply: true, autoReplyConsent: true });
  assert.equal(r.requiresApproval, true);
  assert.equal(r.mandatory, true);
});
test('emergency stop blocks everything', () => {
  const r = evaluateActionPolicy(send, box, {}, { ...S, emergencyStop: true }, wa, { autoReply: true, autoReplyConsent: true });
  assert.equal(r.blocked, true);
});
test('password fields always need approval', () => {
  const r = evaluateActionPolicy({ type: 'type', operatorId: 'op-3', text: 'x' }, { operatorId: 'op-3', tag: 'input', type: 'password', label: 'Password' }, {}, { ...S, freeMode: true }, { url: 'https://a.com' }, {});
  assert.equal(r.requiresApproval, true);
});
