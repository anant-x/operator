import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAssistantBrief } from '../../apps/extension/shared/assistantHandoff.js';

test('an assistant handoff contains only the requested goal and coarse progress', () => {
  const brief = buildAssistantBrief({
    goal: '  Make a note  ', phase: 'done', apiKey: 'secret-key',
    frame: 'private frame', log: 'private log',
  });
  assert.match(brief, /Goal: Make a note\n/);
  assert.match(brief, /Completed and independently verified by Operator/);
  assert.doesNotMatch(brief, /secret-key|private frame|private log/);
});

test('an assistant handoff limits goal length and handles missing or unexpected data', () => {
  assert.match(buildAssistantBrief(), /Goal: \[Describe the task\]/);
  assert.match(buildAssistantBrief({ phase: 'toString' }), /Not started/);
  const goalLine = buildAssistantBrief({ goal: 'x'.repeat(2500), phase: 'running' }).split('\n')[2];
  assert.equal(goalLine.length, 'Goal: '.length + 2000);
});

test('an assistant handoff never calls an unconfirmed run complete', () => {
  assert.match(buildAssistantBrief({ goal: 'x', phase: 'unverified' }), /could not be confirmed/);
  assert.match(buildAssistantBrief({ goal: 'x', phase: 'needs_owner' }), /stopped before finishing/);
  assert.doesNotMatch(buildAssistantBrief({ goal: 'x', phase: 'unverified' }), /verified by Operator/);
});
