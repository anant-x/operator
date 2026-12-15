import test from 'node:test';
import assert from 'node:assert/strict';
import { validate, canTransition } from '../../packages/contracts/index.js';
import { migrateV6ToV7, needsMigration } from '../../infrastructure/migrations/v6ToV7.js';

test('task contract validates and rejects', () => {
  assert.equal(validate('task', { id: 't1', goal: 'x', status: 'queued' }).ok, true);
  assert.equal(validate('task', { id: 't1', goal: '  ', status: 'queued' }).ok, false);
  assert.equal(validate('task', { id: 't1', goal: 'x', status: 'bogus' }).ok, false);
});
test('approval wait can never become completed', () => {
  assert.equal(canTransition('waiting_approval', 'completed'), false);
  assert.equal(canTransition('waiting_approval', 'running'), true);
  assert.equal(canTransition('failed', 'queued'), true);
});
test('v6→v7 migration: strips secrets, maps types, idempotent', () => {
  const v6 = {
    operator_settings: { apiKey: 'SECRET', theme: 'dark', backendToken: 'T' },
    operator_memories: [{ id: 'm1', type: 'personal', text: 'Name is A' }, { id: 'm1', type: 'personal', text: 'dup' }, { id: 'm2', type: 'x', text: '' }],
    operator_dots: [{ id: 'd1', name: 'Mail', instructions: 'check mail', permissions: 'read_only', intervalMinutes: 60 }],
  };
  assert.equal(needsMigration(v6), true);
  const a = migrateV6ToV7(v6, { now: 1 });
  assert.equal(a.data.operator_v7_settings.apiKey, undefined);
  assert.equal(a.data.operator_v7_settings.theme, 'dark');
  assert.equal(a.data.operator_v7_memories.length, 1);
  assert.equal(a.data.operator_v7_memories[0].type, 'profile');
  assert.equal(a.ledger.failedRecords, 1);
  assert.equal(a.data.operator_v7_dots[0].id, 'd1');
  assert.equal(a.data.operator_v7_dots[0].autonomy.level, 'research');
  const b = migrateV6ToV7(a.data, { now: 2 });
  assert.equal(b.data.operator_v7_memories.length, 1);
  assert.equal(b.ledger.checksum, a.ledger.checksum);
  assert.equal(needsMigration(b.data), false);
  assert.equal(a.data.operator_settings.apiKey, 'SECRET'); // legacy keys untouched (rollback)
  assert.equal(a.data.operator_memories.length, 3);
});
