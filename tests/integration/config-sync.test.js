// v18 shared configuration against the real operatord: providers.json migrates once into the
// daemon's versioned configuration, keys are refused there, only the owner may change it, a
// stale writer gets a conflict, and a running agent host applies a model change live (no
// restart) while a task that already started keeps the revision it began with.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startDaemon, skipWithoutDaemon, until } from '../helpers/daemon.js';
import { startHost } from '../../apps/core/host.js';
import { configureProviders, migrateProviderConfig, readProviderConfig } from '../../apps/desktop/shell/providers.js';
import { providerStatus } from '../../apps/desktop/shell/providerStatus.js';

test('model settings live in the daemon, apply to the agent host without a restart, and never hold keys', async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  const home = mkdtempSync('/tmp/opcfg-');
  t.after(async () => { await d.stop(); rmSync(home, { recursive: true, force: true }); });
  const file = join(home, 'providers.json');
  writeFileSync(file, JSON.stringify({ policy: 'fast', gemini: { model: 'models/gemini-2.5-pro', apiKey: 'AIzaShouldNeverMove' }, routes: undefined }));
  const owner = await d.client('owner', 'test-owner');

  // Migration: once, without the key.
  const m = await migrateProviderConfig(owner, file);
  assert.deepEqual([m.migrated, m.revision], [true, 1]);
  assert.equal((await migrateProviderConfig(owner, file)).migrated, false);
  const doc = await owner.call('config.get', {});
  assert.equal(doc.config.providers.gemini.model, 'gemini-2.5-pro');
  assert.equal(doc.config.providers.gemini.apiKey, undefined);
  assert.equal(doc.config.routing.mode, 'fastest');

  // Keys are refused; agents cannot change the configuration; stale writers get a conflict.
  await assert.rejects(owner.call('config.set', { patch: { providers: { openai: { note: 'sk-proj-abcdefghijklmnopqrstuvwxyz012345' } } } }), /credential/);
  await assert.rejects(owner.call('config.set', { patch: { providers: { openai: { api_key: 'whatever-string' } } } }), /credential/);
  const agent = await d.client('agent', 'test-agent');
  await assert.rejects(agent.call('config.set', { patch: { routing: { mode: 'fastest' } } }), (e) => ['forbidden', 'unauthorized'].includes(e.code));
  assert.equal((await agent.call('config.get', {})).revision, 1, 'agents may read it');
  await assert.rejects(owner.call('config.set', { patch: { routing: { mode: 'balanced' } }, base_revision: 0 }), (e) => e.code === 'conflict');

  // A running agent host built from revision 1.
  const env = { ...d.env, HOME: home, OPERATOR_HOME: home, GEMINI_API_KEY: 'test-gemini-key-not-real-0123456789', ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', OPERATOR_DISCOVERY: '0' };
  for (const k of Object.keys(env)) if (env[k] === '') delete env[k];
  const host = await startHost({ env, home, browser: false, desktop: false, tool: true, proactive: false, intelligence: false, schedules: false, monitorSeconds: 0, observer: null, actions: null, anthropic: null, log: () => {} });
  t.after(() => host.stop({ graceMs: 200 }));
  assert.equal(host.router.revision, 1);
  assert.equal(host.router.mode, 'fastest');
  assert.deepEqual(host.router.routes.reasoning[0], ['gemini', 'gemini-2.5-pro']);
  const running = host.router.pin(); // what a task that already started holds

  const applied = [];
  const sub = await owner.subscribe({ types: ['host.config_applied'] }, (e) => applied.push(e.data));
  t.after(() => sub.close());
  const view = await configureProviders(file, { provider: { id: 'gemini', model: 'models/gemini-3.8-flash' }, mode: 'max_intelligence', limits: { per_task_usd: 0.75, paid_fallback: 'never' } }, { owner });
  assert.equal(view.source, 'daemon');
  assert.equal(view.revision, 2);
  assert.equal(view.providers.gemini.model, 'gemini-3.8-flash');
  await until(() => applied.some((a) => a.revision === 2), { message: 'the agent host applied revision 2' });
  assert.deepEqual(host.router.routes.reasoning[0], ['gemini', 'gemini-3.8-flash'], 'new tasks use the new model');
  assert.equal(host.router.limits.per_task_usd, 0.75);
  assert.equal(host.router.limits.paid_fallback, 'never');
  assert.equal(running.revision, 1, 'a running task keeps its revision');
  assert.deepEqual(running.routes.reasoning[0], ['gemini', 'gemini-2.5-pro']);

  // The providers.json mirror follows, for an older Operator after a rollback.
  const mirror = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(mirror.gemini.model, 'gemini-3.8-flash');
  assert.equal(mirror.policy, 'quality');
  assert.equal(mirror.gemini.apiKey, undefined);
  assert.equal((await readProviderConfig(file, { owner })).limits.per_task_usd, 0.75);

  // A key change reaches the host as an event and gives the provider a fresh chance.
  host.router.registry.noteFailure('gemini', 'gemini-3.8-flash', Object.assign(new Error('API key not valid'), { status: 400 }));
  assert.ok(host.router.registry.blocked('gemini', 'gemini-3.8-flash'));
  const before = applied.length;
  await owner.call('event.publish', { type: 'providers.keys_changed', data: { provider: 'gemini' } });
  await until(() => applied.length > before, { message: 'reload after the key change' });
  assert.equal(host.router.registry.blocked('gemini', 'gemini-3.8-flash'), null);

  // Provider cards keep the facts apart.
  const status = await providerStatus({ env, operatorHome: home, owner, keys: { gemini: 'k' } });
  const g = status.providers.find((p) => p.id === 'gemini');
  assert.equal(g.key, 'configured');
  assert.equal(g.model.id, 'gemini-3.8-flash');
  assert.equal(status.providers.find((p) => p.id === 'openai').key, 'missing');
  assert.equal(status.revision, 2);
});
