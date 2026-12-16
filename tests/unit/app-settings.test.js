// The app's own settings: v17.1 moves browser work to the owner's Chrome, so settings written by
// v17.0 have the dedicated browser turned off once, and nothing else changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppSettings, DEFAULTS, sanitize } from '../../apps/desktop/shell/settings.js';

async function dir(t) {
  const d = await mkdtemp(join(tmpdir(), 'op-settings-'));
  t.after(() => rm(d, { recursive: true, force: true }));
  return d;
}

test('first launch: Chrome-first defaults (no dedicated browser, tasks wait for Chrome)', async (t) => {
  const s = new AppSettings(join(await dir(t), 'app.json'));
  const v = await s.load();
  assert.equal(v.browserBackground, false);
  assert.equal(v.browserFallback, 'wait');
  assert.equal(DEFAULTS.settingsVersion, 2);
});

test('settings from v17.0 are migrated once and keep everything else', async (t) => {
  const file = join(await dir(t), 'app.json');
  await writeFile(file, JSON.stringify({ theme: 'light', mode: 'performance', browserBackground: true, notifyApprovals: false }));
  const s = new AppSettings(file);
  const v = await s.load();
  assert.equal(v.browserBackground, false, 'the dedicated browser is turned off by the update');
  assert.equal(v.theme, 'light');
  assert.equal(v.mode, 'performance');
  assert.equal(v.notifyApprovals, false);
  const onDisk = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(onDisk.settingsVersion, 2);
  assert.equal(onDisk.browserBackground, false);

  // The owner turns it back on: the next launch keeps their choice.
  await s.update({ browserBackground: true, browserFallback: 'isolated' });
  const again = await new AppSettings(file).load();
  assert.equal(again.browserBackground, true);
  assert.equal(again.browserFallback, 'isolated');
});

test('browserFallback accepts only wait or isolated', () => {
  assert.equal(sanitize({ browserFallback: 'brave' }).browserFallback, 'wait');
  assert.equal(sanitize({ browserFallback: 'isolated' }).browserFallback, 'isolated');
});
