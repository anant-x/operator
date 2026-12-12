import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateActionPolicy } from '../../apps/extension/shared/policy/policyEngine.js';
import { DEFAULT_SETTINGS } from '../../apps/extension/shared/types.js';

const wa = { url: 'https://web.whatsapp.com/', title: 'WhatsApp', elements: [], whatsapp: { draftText: '' } };
const send = { type: 'type', operatorId: 'op-1', text: 'hello bro', pressEnter: true };
const box = { operatorId: 'op-1', tag: 'div', label: 'Type a message' };
const S = { ...DEFAULT_SETTINGS, permissionMode: 'ask' };
const A = { ...DEFAULT_SETTINGS };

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

test('default is full autonomy: sends, submits and cross-site moves run without asking', () => {
  assert.equal(DEFAULT_SETTINGS.permissionMode, 'autonomous');
  assert.equal(evaluateActionPolicy(send, box, {}, A, wa, { goal: 'message him' }).requiresApproval, false);
  const submit = { operatorId: 'op-9', tag: 'button', type: 'submit', text: 'Submit assignment' };
  assert.equal(evaluateActionPolicy({ type: 'click', operatorId: 'op-9' }, submit, {}, A, { url: 'https://canvas.example/' }, {}).requiresApproval, false);
  assert.equal(evaluateActionPolicy({ type: 'navigate', url: 'https://web.whatsapp.com/' }, null, { requiresApproval: true }, A, { url: 'https://google.com/' }, { originDomain: 'google.com' }).requiresApproval, false);
});
test('full autonomy still hands money, passwords and account deletion to the human', () => {
  const click = (text, href) => evaluateActionPolicy({ type: 'click', operatorId: 'x' }, { operatorId: 'x', tag: 'button', text, href }, {}, A, { url: 'https://shop.example/' }, {});
  assert.equal(click('Place order').requiresApproval, true);
  assert.equal(click('Buy now').requiresApproval, true);
  assert.equal(click('Continue', 'https://shop.example/checkout/').requiresApproval, true);
  assert.equal(click('Delete account').requiresApproval, true);
  assert.equal(click('Subscribe').requiresApproval, false);
  const pw = evaluateActionPolicy({ type: 'type', operatorId: 'p', text: 'x' }, { operatorId: 'p', tag: 'input', type: 'password' }, {}, A, { url: 'https://a.com' }, {});
  assert.equal(pw.requiresApproval, true);
  assert.equal(evaluateActionPolicy({ type: 'navigate', url: 'javascript:alert(1)' }, null, {}, A, {}, {}).blocked, true);
});
test('full autonomy auto-replies need consent and never promise money', () => {
  assert.equal(evaluateActionPolicy(send, box, {}, A, wa, { autoReply: true, autoReplyConsent: true }).requiresApproval, false);
  assert.equal(evaluateActionPolicy(send, box, {}, A, wa, { autoReply: true, autoReplyConsent: false }).requiresApproval, true);
  const pay = { ...send, text: 'ok I will transfer the money now' };
  assert.equal(evaluateActionPolicy(pay, box, {}, A, wa, { autoReply: true, autoReplyConsent: true }).requiresApproval, true);
});
