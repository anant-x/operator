// Self-healing against a real operatord: the background service is killed (a crash), the health
// engine finds it not running from `operatord inspect`, starts it again within its budget,
// verifies with a fresh check, and journals the recovery in ~/.operator/health/recoveries.jsonl.
// A stale socket file left by the crash does not confuse it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startDaemon, skipWithoutDaemon } from '../helpers/daemon.js';
import { connect, ensureDaemon, stopDaemon, inspectDaemon, daemonPaths } from '../../packages/daemon-client/index.js';
import { HealthEngine } from '../../apps/desktop/health/engine.js';

test('a crashed background service is found, restarted, verified and journaled', { timeout: 90000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  const home = mkdtempSync(join(tmpdir(), 'op-heal-'));
  const env = { ...d.env, HOME: home, OPERATOR_HOME: join(home, '.operator') };
  t.after(async () => { await stopDaemon({ env, timeoutMs: 10000 }).catch(() => {}); await d.stop(); rmSync(home, { recursive: true, force: true }); });
  const owner = await connect({ role: 'owner', client: { name: 'health-test' }, env, paths: daemonPaths(env) });
  t.after(() => owner.close());

  const engine = new HealthEngine({
    env,
    sources: {
      core: async () => {
        if (!owner.connected) return { available: false, reason: 'disconnected', mayOwn: true, inspect: await inspectDaemon({ env, timeoutMs: 1500 }) };
        try { return { available: true, relation: 'same', mayOwn: true, health: await owner.call('health', {}, { timeoutMs: 3000 }) }; }
        catch (e) { return { available: false, reason: e.message, mayOwn: true, inspect: await inspectDaemon({ env, timeoutMs: 1500 }) }; }
      },
    },
    actions: {
      'core.start': async () => {
        const r = await ensureDaemon({ env, journal: false });
        for (let i = 0; i < 60 && !owner.connected; i++) await new Promise((res) => setTimeout(res, 100));
        return { detail: r.started ? 'started' : 'already running' };
      },
    },
  });

  let rep = await engine.report();
  assert.equal(rep.components.find((c) => c.id === 'core').status, 'ok', JSON.stringify(rep.issues));
  const pidBefore = (await owner.call('health', {})).pid;

  await d.kill();
  assert.ok(existsSync(daemonPaths(env).socket), 'the crash left its socket file behind');
  rep = await engine.report();
  const issue = rep.issues.find((i) => i.code === 'core.unavailable');
  assert.ok(issue, JSON.stringify(rep.issues));
  assert.ok(['not_running', 'stale_socket'].includes(issue.data.verdict), issue.data.verdict);
  assert.equal(issue.automatic, true);

  const [r] = await engine.heal(rep);
  assert.equal(r.ok, true, r.detail);
  const after = await owner.call('health', {});
  assert.notEqual(after.pid, pidBefore, 'a new operatord answers on the same connection (the client reconnected)');
  const final = await engine.report();
  assert.equal(final.components.find((c) => c.id === 'core').status, 'ok');
  assert.ok(!final.issues.some((i) => i.code.startsWith('core.')));
  // This test daemon runs no agent host; the engine says so instead of calling it healthy.
  assert.ok(final.issues.some((i) => i.code === 'agents.missing'));

  const journal = readFileSync(join(home, '.operator/health/recoveries.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const entry = journal.find((e) => e.step === 'core.start');
  assert.equal(entry.source, 'auto');
  assert.equal(entry.ok, true);
  assert.equal(entry.failure.kind, 'core.unavailable');
  assert.ok(entry.duration_ms > 0);
});
