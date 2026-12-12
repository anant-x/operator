// The daemon protocol contract: generated from operatord's Rust source, kept in sync with it, and
// covering every daemon method the JavaScript code calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { generate, render, OUT } from '../../scripts/gen-daemon-contract.js';
import { DAEMON_CONTRACT, validateCall, agentMayPublish, CONTRACTS_VERSION } from '../../packages/contracts/daemon.js';
import { PANEL_METHODS } from '../../apps/core/launch.js';
import { DaemonClient, DaemonError } from '../../packages/daemon-client/index.js';

test('the committed contract matches the daemon source', () => {
  assert.equal(readFileSync(OUT, 'utf8'), render(generate()), 'run node scripts/gen-daemon-contract.js');
  assert.equal(CONTRACTS_VERSION, 9);
});

test('the contract reflects the daemon: methods, roles, required parameters', () => {
  const m = DAEMON_CONTRACT.methods;
  assert.ok(Object.keys(m).length >= 70);
  assert.deepEqual(Object.entries(m['task.create'].params).filter(([, v]) => v.required).map(([k]) => k).sort(), ['goal', 'kind']);
  for (const owner of ['approval.decide', 'authz.rules.add', 'automation.add', 'memory.correct', 'memory.merge', 'item.accept', 'daemon.shutdown', 'process.reload', 'remote.pair', 'remote.list', 'remote.revoke']) assert.equal(m[owner].owner, true, owner);
  for (const agent of ['task.create', 'memory.put', 'event.publish', 'item.upsert', 'authz.check', 'lock.acquire']) assert.equal(m[agent].owner, false, agent);
  assert.equal(m['task.lease'].params.worker_id.required, true);
  assert.equal(m['lock.acquire'].params.resources.type, 'strings');
  assert.ok(DAEMON_CONTRACT.item_kinds.includes('followup'));
  assert.ok(DAEMON_CONTRACT.memory_types.includes('procedural'));
});

test('calls are validated before they reach the daemon', async () => {
  assert.deepEqual(validateCall('task.create', { kind: 'research', goal: 'x', priority: 5 }).errors, []);
  assert.deepEqual(validateCall('task.create', { kind: 'research' }).errors, ['goal is required']);
  assert.deepEqual(validateCall('task.create', { kind: 'research', goal: 'x', priority: 'high' }).errors, ['priority must be a number']);
  assert.deepEqual(validateCall('lock.acquire', { holder: 'w', resources: ['a', 1] }).errors, ['resources must be a string or a list of strings']);
  assert.equal(validateCall('task.create', { kind: 'x', goal: 'y', extra: true }).ok, true, 'extra fields are allowed');
  assert.equal(validateCall('approval.decide', { id: 'a' }).owner, true);
  assert.equal(validateCall('nope.nothing', {}).ok, false);
  assert.equal(agentMayPublish('screen.signal'), true);
  assert.equal(agentMayPublish('task.completed'), false);
  // The client refuses a malformed call locally, without a connection.
  const client = new DaemonClient({ socket: '/nonexistent', tokenFile: '/nonexistent' });
  await assert.rejects(client.call('item.upsert', { kind: 'deadline', title: 'x' }), (e) => e instanceof DaemonError && e.code === 'bad_params' && /source is required/.test(e.message));
});

function sources(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'vendor' || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (name.endsWith('.js')) out.push(p);
  }
  return out;
}

test('every daemon method the code calls is in the contract, and the panel allowlist is real', () => {
  const root = new URL('../../', import.meta.url).pathname;
  const called = new Set();
  for (const f of [...sources(join(root, 'apps/core')), ...sources(join(root, 'packages')), join(root, 'apps/desktop/start.js')]) {
    for (const m of readFileSync(f, 'utf8').matchAll(/\b(?:client|owner|daemon|agent|core\.owner|this\.client|this\.owner|ctx\.client|this\.daemon|ctx|c|this\.ctx)\.call\('([a-z_]+(?:\.[a-z_]+)+|briefing|health)'/g)) called.add(m[1]);
  }
  assert.ok(called.size > 30, `found ${called.size} call sites`);
  const missing = [...called].filter((m) => !DAEMON_CONTRACT.methods[m]);
  assert.deepEqual(missing, []);
  const bridgeOnly = new Set(['memory.import', 'awareness.dom', 'connector.ingest', 'briefing.request', 'intel.ask', 'intel.decide']);
  assert.deepEqual([...PANEL_METHODS].filter((m) => !bridgeOnly.has(m) && !DAEMON_CONTRACT.methods[m]), []);
});

test('every method a remote device may call exists in the contract and none is owner-only', () => {
  const root = new URL('../../', import.meta.url).pathname;
  const src = readFileSync(join(root, 'native/operatord/src/store/remote.rs'), 'utf8');
  const block = src.match(/pub const ALLOWED: \[&str; (\d+)\] = \[([\s\S]*?)\];/);
  assert.ok(block, 'ALLOWED list not found');
  const allowed = [...block[2].matchAll(/"([a-z_.]+)"/g)].map((m) => m[1]);
  assert.equal(allowed.length, Number(block[1]));
  for (const m of allowed) {
    if (m === 'ping') continue; // answered before dispatch, not a contract method
    assert.ok(DAEMON_CONTRACT.methods[m], `${m} is not a daemon method`);
    assert.equal(DAEMON_CONTRACT.methods[m].owner, false, `${m} is owner-only`);
  }
  for (const m of ['remote.pair', 'memory.put', 'memory.search', 'automation.add', 'authz.rules.add', 'task.create', 'connector.ingest']) assert.ok(!allowed.includes(m), m);
});
