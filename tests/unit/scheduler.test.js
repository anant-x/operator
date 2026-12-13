import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSchedule, nextRun, parseCron, Scheduler } from '../../apps/core/scheduler.js';

test('schedules are validated and normalized', () => {
  assert.deepEqual(normalizeSchedule({ every_minutes: 30 }), { every_minutes: 30 });
  assert.throws(() => normalizeSchedule({ every_minutes: 1 }), /every 5 minutes/);
  assert.deepEqual(normalizeSchedule({ daily: '9:05', days: [5, 1, 1, 9] }), { daily: '09:05', days: [1, 5] });
  assert.throws(() => normalizeSchedule({ daily: '25:00' }), /HH:MM/);
  assert.throws(() => normalizeSchedule({ once: Date.now() - 3600000 }), /passed/);
  assert.throws(() => normalizeSchedule({ cron: '* * *' }), /five fields/);
  assert.throws(() => normalizeSchedule({}), /when it should run/);
  assert.ok(parseCron('*/15 9-17 * * 1-5').minute.has(45));
});

test('next run times follow the schedule in local time', () => {
  const base = new Date(2026, 0, 5, 8, 30).getTime(); // Monday 08:30
  assert.equal(nextRun({ daily: '09:00' }, base), new Date(2026, 0, 5, 9, 0).getTime());
  assert.equal(nextRun({ daily: '08:00' }, base), new Date(2026, 0, 6, 8, 0).getTime());
  assert.equal(nextRun({ daily: '09:00', days: [6] }, base), new Date(2026, 0, 10, 9, 0).getTime()); // Saturday
  assert.equal(nextRun({ cron: '0 9 * * 1-5' }, base), new Date(2026, 0, 5, 9, 0).getTime());
  assert.equal(nextRun({ cron: '30 12 1 * *' }, base), new Date(2026, 1, 1, 12, 30).getTime());
  assert.equal(nextRun({ every_minutes: 10 }, base), base + 600000);
  assert.equal(nextRun({ once: base + 1000 }, base), base + 1000);
  assert.equal(nextRun({ once: base - 1000 }, base), null);
});

test('the scheduler fires due schedules once, skips invalid ones and pauses with the stop', async () => {
  let now = 1_000_000;
  const kv = { schedules: { auto_aaaaaaa1: { every_minutes: 5 }, auto_bbbbbbb2: { every_minutes: 1 }, auto_ccccccc3: { once: now + 1000 } } };
  const events = [];
  const client = {
    call: async (m, p) => {
      if (m === 'kv.get') return { value: kv[p.key] ?? null };
      if (m === 'kv.set') { kv[p.key] = p.value; return { ok: true }; }
      if (m === 'event.publish') { events.push(p); return {}; }
      throw Error(m);
    },
  };
  const s = new Scheduler({ client, now: () => now });
  assert.deepEqual(await s.tick(), []);               // first sight: counting starts
  now += 2000;
  assert.deepEqual(await s.tick(), ['auto_ccccccc3']); // the one-time run
  now += 5 * 60000;
  assert.deepEqual(await s.tick(), ['auto_aaaaaaa1']); // the too-frequent schedule never fires
  assert.deepEqual(await s.tick(), []);
  now += 5 * 60000;
  s.paused = true;
  assert.deepEqual(await s.tick(), []);
  s.paused = false;
  assert.deepEqual(await s.tick(), ['auto_aaaaaaa1']);
  assert.ok(events.every((e) => e.type === 'schedule.fired'));
  assert.equal(kv['schedules:state'].auto_ccccccc3.next, null);
});
