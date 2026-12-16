// The owner's routing settings: what the interface may change in providers.json, what it refuses,
// and that the rest of the file (routes, prices, trust) is kept.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readProviderConfig, configureProviders } from '../../apps/desktop/shell/providers.js';

test('routing settings are validated, kept private and merged into the existing file', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'op-provcfg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'providers.json');
  await writeFile(file, JSON.stringify({ routes: { consult: [['openai', 'gpt-5']] }, openai: { prices: { 'gpt-5': { input: 1, output: 2 } } } }));

  const start = await readProviderConfig(file);
  assert.equal(start.policy, 'quality');
  assert.equal(start.providers.openai.enabled, true, 'cloud providers are on unless turned off');
  assert.equal(start.assistants['claude-code'].enabled, false, 'command-line assistants are off unless turned on');

  await configureProviders(file, { policy: 'cheap' });
  await configureProviders(file, { provider: { id: 'openai', enabled: false, model: 'gpt-5-mini' } });
  await configureProviders(file, { provider: { id: 'codex', enabled: true } });
  await configureProviders(file, { ollama: { enabled: true, host: 'http://127.0.0.1:11434', model: 'llama3.1' } });
  const after = await readProviderConfig(file);
  assert.equal(after.policy, 'cheap');
  assert.deepEqual(after.providers.openai, { enabled: false, model: 'gpt-5-mini' });
  assert.equal(after.assistants.codex.enabled, true);
  assert.equal(after.ollama.enabled, true);

  const raw = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(raw.routes, { consult: [['openai', 'gpt-5']] }, 'routes kept');
  assert.deepEqual(raw.openai.prices, { 'gpt-5': { input: 1, output: 2 } }, 'prices kept');
  assert.equal(raw.codex.enabled, true);
  assert.equal((await stat(file)).mode & 0o777, 0o600);

  // Turning things back: a cloud provider returns to its default (on); an assistant to off.
  await configureProviders(file, { provider: { id: 'openai', enabled: true } });
  await configureProviders(file, { provider: { id: 'codex', enabled: false } });
  const back = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(back.openai.enabled, undefined);
  assert.equal(back.codex.enabled, undefined);

  await assert.rejects(configureProviders(file, { policy: 'random' }), /quality, balanced/);
  await assert.rejects(configureProviders(file, { provider: { id: 'evil' } }), /Unknown provider/);
  await assert.rejects(configureProviders(file, { provider: { id: 'openai', model: 'gpt; rm -rf /' } }), /model name/);
  await assert.rejects(configureProviders(file, { ollama: { host: 'http://example.com:11434' } }), /this computer|local/i);
});
