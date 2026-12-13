import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSchedule, nextRun, parseCron, parseScheduleText, Scheduler } from '../../apps/core/scheduler.js';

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

test('schedules are read out of plain sentences', () => {
  const now = new Date(Date.now() + 86400000);
  now.setHours(10, 0, 0, 0);
  const at = now.getTime();
  const p = (t) => parseScheduleText(t, at);
  assert.deepEqual(p('every weekday at 9am summarize my unread email'), { schedule: { daily: '09:00', days: [1, 2, 3, 4, 5] }, goal: 'Summarize my unread email', phrase: 'every weekday at 9am' });
  assert.deepEqual(p('Check my GitHub notifications every 2 hours').schedule, { every_minutes: 120 });
  assert.equal(p('Check my GitHub notifications every 2 hours').goal, 'Check my GitHub notifications');
  assert.deepEqual(p('every monday and thursday at 18:00 review my budget').schedule, { daily: '18:00', days: [1, 4] });
  assert.deepEqual(p('on fridays at 5pm send the weekly report').schedule, { daily: '17:00', days: [5] });
  assert.deepEqual(p('daily at 7:30pm plan tomorrow').schedule, { daily: '19:30' });
  assert.deepEqual(p('every morning brief me').schedule, { daily: '08:00' });
  assert.deepEqual(p('every day at noon take a break').schedule, { daily: '12:00' });
  assert.deepEqual(p('hourly sync my courses').schedule, { every_minutes: 60 });
  const tomorrow = new Date(at); tomorrow.setDate(tomorrow.getDate() + 1); tomorrow.setHours(17, 0, 0, 0);
  assert.deepEqual(p('remind me to call the bank tomorrow at 5pm'), { schedule: { once: tomorrow.getTime() }, goal: 'Remind me to call the bank', phrase: 'tomorrow at 5pm' });
  assert.deepEqual(p('in 20 minutes check the oven').schedule, { once: at + 20 * 60000 });
  assert.throws(() => p('every 3 minutes ping'), /every 5 minutes/);
  assert.throws(() => p('summarize my email'), /Say when/);
  assert.throws(() => p('every day at 9am'), /what Operator should do/);
  assert.throws(() => p('every day at 13pm do it'), /Say when/);
});
