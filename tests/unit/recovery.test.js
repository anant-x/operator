// Task recovery (v18): which failures are retried, which wait for the network or the owner, and
// how the Mac's sleep and memory pressure are noticed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { taskRecovery, SLEEP_GAP_MS, TASK_ADVICE } from '../../packages/daemon-client/recovery.js';
import { memoryPressure, levelFromMeminfo } from '../../packages/daemon-client/pressure.js';
import { exhaustedError } from '../../packages/providers/router.js';

const http = (status, message) => Object.assign(new Error(message), { status });
const daemonErr = (code, message) => Object.assign(new Error(message), { name: 'DaemonError', code });

test('network, timeouts and provider outages are transient: they wait without using an attempt', () => {
  const offline = taskRecovery(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }));
  assert.deepEqual([offline.retryable, offline.transient, offline.kind], [true, true, 'network']);
  assert.ok(offline.retryInMs >= 10000, 'waits for the network rather than hammering');

  const every = exhaustedError([{ provider: 'google', model: 'gemini-3.8-flash', kind: 'network' }, { provider: 'openai', model: 'gpt-5', kind: 'network' }], new Error('fetch failed'));
  assert.deepEqual([taskRecovery(every).transient, taskRecovery(every).kind], [true, 'network']);

  const busy = exhaustedError([{ provider: 'anthropic', model: 'm', kind: 'overloaded', status: 529 }], http(529, 'Overloaded'));
  assert.deepEqual([taskRecovery(busy).transient, taskRecovery(busy).kind], [true, 'overloaded']);

  const limited = Object.assign(http(429, 'Too many requests'), { retryAfterMs: 90000 });
  assert.deepEqual([taskRecovery(limited).kind, taskRecovery(limited).retryInMs], ['rate_limit', 90000], 'Retry-After is honoured');
});

test('the core restarting or Chrome disconnecting is transient', () => {
  assert.deepEqual(pick(taskRecovery(daemonErr('disconnected', 'The Operator core disconnected.'))), [true, true, 'core_restarted']);
  assert.deepEqual(pick(taskRecovery(daemonErr('unavailable', 'Chrome is not connected to Operator.'))), [true, true, 'chrome_disconnected']);
});

test('failures the owner must fix are not retried, and say what to do', () => {
  for (const [e, kind] of [
    [exhaustedError([{ provider: 'google', model: 'gemini-2.5-pro', kind: 'auth', status: 401 }], http(401, 'API key not valid')), 'auth'],
    [exhaustedError([{ provider: 'openai', model: 'gpt-5', kind: 'quota', status: 429 }], http(429, 'You exceeded your current quota')), 'quota'],
    [exhaustedError([{ provider: 'google', model: 'gemini-2.5-pro', kind: 'model_unavailable', status: 404 }], http(404, 'models/gemini-2.5-pro is no longer available to new users')), 'model_unavailable'],
    [exhaustedError([{ provider: '-', model: '-', kind: 'budget' }], new Error('The monthly limit of $5 for paid models is reached.')), 'budget'],
    [exhaustedError([{ provider: '-', model: '-', kind: 'no_model' }], new Error('No configured model can take this request.')), 'no_model'],
  ]) {
    const r = taskRecovery(e);
    assert.equal(r.retryable, false, String(e.message));
    assert.equal(r.transient, false);
    assert.equal(r.kind, kind);
    assert.ok(TASK_ADVICE[r.kind]?.action, `advice for ${r.kind}`);
  }
  // A handler's explicit "do not retry" wins over everything.
  assert.deepEqual(pick(taskRecovery(Object.assign(new Error('fetch failed'), { retryable: false }))), [false, false, 'task']);
});

test('an action whose outcome is unknown is never retried blindly', () => {
  const e = Object.assign(new Error('Reconcile first'), { name: 'ReconcileRequired' });
  assert.deepEqual(pick(taskRecovery(e)), [false, false, 'uncertain_action']);
  assert.deepEqual(pick(taskRecovery(e, { sleptMs: 10 * 60000 })), [false, false, 'uncertain_action'], 'not even after sleep');
  const denied = Object.assign(new Error('declined'), { name: 'NotAuthorized' });
  assert.deepEqual(pick(taskRecovery(denied)), [false, false, 'not_authorized']);
});

test('a failure while the Mac slept is retried soon, but a permanent one is not', () => {
  const odd = new Error('There is no element "Send" in tab 4 now.');
  assert.deepEqual(pick(taskRecovery(odd)), [false, false, 'unknown'], 'an ordinary failure is final, as in v17');
  const afterSleep = taskRecovery(odd, { sleptMs: SLEEP_GAP_MS + 1 });
  assert.deepEqual([...pick(afterSleep), afterSleep.retryInMs <= 10000], [true, true, 'sleep', true]);
  const auth = exhaustedError([{ provider: 'p', model: 'm', kind: 'auth', status: 401 }], http(401, 'unauthorized'));
  assert.equal(taskRecovery(auth, { sleptMs: SLEEP_GAP_MS * 5 }).retryable, false);
});

test('a handler-declared retry still uses the task\'s attempts', () => {
  const r = taskRecovery(Object.assign(new Error('The page was still loading.'), { retryable: true, retryInMs: 5000 }));
  assert.deepEqual([r.retryable, r.transient, r.retryInMs], [true, false, 5000]);
});

test('memory pressure: macOS reports it directly; Linux from available memory', async () => {
  const mac = (level) => memoryPressure({ platform: 'darwin', run: async () => `${level}\n` });
  assert.equal((await mac(1)).level, 'normal');
  assert.equal((await mac(2)).level, 'warn');
  assert.equal((await mac(4)).level, 'critical');
  assert.equal((await memoryPressure({ platform: 'darwin', run: async () => { throw new Error('no sysctl'); } })).level, 'unknown');

  const meminfo = (avail, total = 16_000_000) => `MemTotal:       ${total} kB\nMemFree:          100000 kB\nMemAvailable:   ${avail} kB\n`;
  assert.equal(levelFromMeminfo(meminfo(8_000_000)).level, 'normal');
  assert.equal(levelFromMeminfo(meminfo(1_200_000)).level, 'warn');
  assert.equal(levelFromMeminfo(meminfo(500_000)).level, 'critical');
  assert.equal(levelFromMeminfo('garbage').level, 'unknown');
});

function pick(r) { return [r.retryable, r.transient, r.kind]; }
