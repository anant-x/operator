import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wakeTab, answered } from '../../apps/extension/shared/frozenTab.js';

const fake = ({ frozen, collapsed = false, groupId = 7 }) => {
  const s = { frozen, collapsed, updates: 0 };
  return { s, tabs: { get: async () => ({ id: 1, frozen: s.frozen, groupId }) },
    tabGroups: { update: async (_id, c) => { s.updates++; if (s.collapsed && c.collapsed === false) { s.collapsed = false; s.frozen = false; } } } };
};

test('a running tab is left alone', async () => {
  const c = fake({ frozen: false });
  await wakeTab(c, 1);
  assert.equal(c.s.updates, 0);
});

test('a tab frozen in a collapsed group wakes when the group is opened', async () => {
  const c = fake({ frozen: true, collapsed: true });
  await wakeTab(c, 1, { timeoutMs: 1000 });
  assert.deepEqual(c.s, { frozen: false, collapsed: false, updates: 1 });
});

test('a tab that stays frozen is an error, not an endless wait', async () => {
  await assert.rejects(wakeTab(fake({ frozen: true }), 1, { timeoutMs: 150 }), { code: 'tab_frozen' });
  await assert.rejects(wakeTab(fake({ frozen: true, groupId: -1 }), 1, { timeoutMs: 150 }), { code: 'tab_frozen' });
});

test('a page that never answers is an error', async () => {
  await assert.rejects(answered(new Promise(() => {}), 50), { code: 'tab_unresponsive' });
  assert.equal(await answered(Promise.resolve(5), 50), 5);
});
