import test from 'node:test';
import assert from 'node:assert/strict';
import { looksLikeChatReply, extractContact, hasLiveHint, needsHuman, isRepeat } from '../../apps/extension/background/router.js';

test('detects chat-reply intent', () => {
  assert.equal(looksLikeChatReply('talk to Aabheer on my behalf', 'https://web.whatsapp.com/'), true);
  assert.equal(looksLikeChatReply('find the cheapest laptop', 'https://example.com'), false);
  assert.equal(extractContact('reply to Aabheer for me'), 'Aabheer');
});
test('live hints', () => {
  assert.equal(hasLiveHint('tell me when tickets are back'), true);
  assert.equal(hasLiveHint('open google'), false);
});
test('sensitive messages need a human', () => {
  assert.equal(needsHuman(['send me your OTP']), true);
  assert.equal(needsHuman(['kya scene hai']), false);
});
test('repeat detection', () => {
  assert.equal(isRepeat('Sab badiya bhai!', ['sab badiya bhai']), true);
  assert.equal(isRepeat('kal milte hain', ['sab badiya bhai']), false);
});
