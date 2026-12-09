import test from 'node:test';
import assert from 'node:assert/strict';
import { TaskGraph, researchPipeline } from '../../packages/agent-sdk/taskGraph.js';

const mk = () => new TaskGraph(researchPipeline('laptops'));

test('only dependency-free nodes are ready; completion unlocks the next', () => {
  const g = mk();
  assert.deepEqual(g.ready().map((n) => n.id), ['research']);
  g.start('research', 'a1');
  assert.deepEqual(g.ready(), []);
  g.complete('research', 'facts');
  assert.deepEqual(g.ready().map((n) => n.id), ['analysis']);
  assert.match(g.handoff('analysis'), /facts/);
});
test('cycles and unknown dependencies are rejected', () => {
  assert.throws(() => new TaskGraph({ nodes: [{ id: 'a', goal: 'x', dependsOn: ['b'] }, { id: 'b', goal: 'y', dependsOn: ['a'] }] }), /cycle/i);
  assert.throws(() => new TaskGraph({ nodes: [{ id: 'a', goal: 'x', dependsOn: ['zz'] }] }), /unknown/);
});
test('retry then fail blocks dependents', () => {
  const g = mk();
  g.start('research'); g.fail('research', 'timeout');
  assert.equal(g.nodes.get('research').status, 'ready'); // retry
  g.start('research'); g.fail('research', 'timeout again');
  assert.equal(g.nodes.get('research').status, 'failed');
  assert.equal(g.nodes.get('report').status, 'blocked');
  assert.equal(g.summary().state, 'failed');
});
test('cancel propagates downstream and reports running agents', () => {
  const g = mk();
  g.start('research', 'a1');
  const running = g.cancel('research');
  assert.deepEqual(running, ['research']);
  assert.equal(g.nodes.get('quality').status, 'cancelled');
  assert.equal(g.isDone(), true);
});
test('late duplicate events are idempotent', () => {
  const g = mk();
  g.start('research'); g.complete('research', 'a'); g.complete('research', 'b'); g.fail('research', 'x');
  assert.equal(g.nodes.get('research').result, 'a');
  assert.equal(g.nodes.get('research').status, 'completed');
});
test('checkpoint/restore survives a crash mid-run', () => {
  const g = mk();
  g.start('research', 'a1'); g.complete('research', 'facts'); g.start('analysis', null);
  const g2 = TaskGraph.restore(JSON.parse(JSON.stringify(g.checkpoint())));
  assert.equal(g2.nodes.get('research').result, 'facts');
  assert.equal(g2.nodes.get('analysis').status, 'ready'); // orphaned running node is re-queued
});
test('parallel branches run together, join waits for both', () => {
  const g = new TaskGraph({ nodes: [{ id: 'a', goal: 'a' }, { id: 'b', goal: 'b' }, { id: 'j', goal: 'j', dependsOn: ['a', 'b'] }] });
  assert.equal(g.ready().length, 2);
  g.start('a'); g.complete('a', '1');
  assert.deepEqual(g.ready().map((n) => n.id), ['b']);
  g.start('b'); g.complete('b', '2');
  assert.deepEqual(g.ready().map((n) => n.id), ['j']);
});
