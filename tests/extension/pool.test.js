import test from 'node:test';
import assert from 'node:assert/strict';
import { splitInstruction, ScopedStore } from '../../apps/extension/background/agentPool.js';
import { StateStore } from '../../apps/extension/shared/storage.js';

function memBackend() {
  const m = new Map();
  return { get: async (k) => m.get(k), set: async (k, v) => void m.set(k, v), remove: async (k) => void m.delete(k) };
}

test('splitInstruction splits lines and verbs', () => {
  assert.deepEqual(splitInstruction('research laptops\ncheck my email'), ['research laptops', 'check my email']);
  assert.equal(splitInstruction('buy milk').length, 1);
  assert.equal(splitInstruction('research flights, check weather and summarize news').length, 3);
});

test('scoped stores keep separate current tasks', async () => {
  const base = new StateStore(memBackend());
  const a = new ScopedStore(base, 'a');
  const b = new ScopedStore(base, 'b');
  await a.saveCurrentTask({ id: 1, goal: 'A' });
  await b.saveCurrentTask({ id: 2, goal: 'B' });
  assert.equal((await a.getCurrentTask()).goal, 'A');
  assert.equal((await b.getCurrentTask()).goal, 'B');
  assert.equal((await base.getAgentTask('a')).goal, 'A');
  assert.equal(await a.dequeue(), null);
});

test('concurrent watch updates are not lost', async () => {
  const base = new StateStore(memBackend());
  const w = await base.addWatch({ label: 'x', pattern: 'p' });
  await Promise.all([base.updateWatch(w.id, { triggerCount: 5 }), base.updateWatch(w.id, { lastCheckedAt: 9 })]);
  const got = (await base.getWatches())[0];
  assert.equal(got.triggerCount, 5);
  assert.equal(got.lastCheckedAt, 9);
});

import { splitIndependent } from '../../apps/extension/background/agentPool.js';
import { selectPlaybooks } from '../../apps/extension/background/playbooks.js';

test('splitIndependent keeps sequential tasks together', () => {
  assert.equal(splitIndependent('open youtube and search cats').length, 1);
  assert.equal(splitIndependent('check my email and also play chess').length, 2);
  assert.equal(splitIndependent('1) check email\n2) fill the survey').length, 2);
});
test('playbooks match goals', () => {
  assert.ok(selectPlaybooks('search my mail for the otp').some((t) => t.includes('OTP')));
  assert.ok(selectPlaybooks('play chess').some((t) => t.includes('CHESS')));
  assert.ok(selectPlaybooks('hello').length >= 1);
});

test('legacy foreground flags cannot activate task tabs, including newly opened tabs', async () => {
  const { ScopedBrowser } = await import('../../apps/extension/background/agentPool.js');
  const owned = new Set();
  const base = {
    openTab: async (url, opts) => { assert.equal(opts.active, false); return {id:owned.size+1,url}; },
    activateTab: () => assert.fail('Unexpected focus change'),
    observeTab: async id => ({id}),
  };
  const browser = new ScopedBrowser(base, {foreground:true,tabIds:owned});
  const first = await browser.getActiveTab();
  await browser.openTab('https://example.org/');
  await browser.switchTab(first.id);
  assert.deepEqual(await browser.observeTab(first.id),{id:first.id});
});
