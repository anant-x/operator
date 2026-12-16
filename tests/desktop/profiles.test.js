// The host's browser profiles: listing, the sign-in window holding the agents' lock, and
// refusing to delete a profile that a browser has open.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { BrowserProfiles } from '../../apps/desktop/shell/profiles.js';

function fakeOwner({ busy = false } = {}) {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      calls.push([method, params]);
      if (method === 'lock.acquire') return busy ? { acquired: false } : { acquired: true, token: 7, resource: params.resource };
      return true;
    },
  };
}

function fakeChromium() {
  const launched = [];
  return {
    launched,
    async launchPersistentContext(dir, opts) {
      const ctx = new EventEmitter();
      ctx.pages = () => [];
      ctx.newPage = async () => ({ goto: async () => {} });
      ctx.close = async () => { ctx.emit('close'); };
      launched.push({ dir, opts, ctx });
      return ctx;
    },
  };
}

test('profiles are listed, opened for sign-in under the agents\' lock, and deleted only when closed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'op-profiles-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = fakeOwner();
  const chromium = fakeChromium();
  const profiles = new BrowserProfiles({ root, owner: () => owner, chromium: async () => chromium, launchOptions: async () => ({ executablePath: '/bin/browser' }), renewMs: 50 });

  assert.deepEqual(await profiles.list(), []);
  await mkdir(join(root, 'work', 'Default'), { recursive: true });
  await writeFile(join(root, 'work', 'Default', 'Cookies'), Buffer.alloc(300_000));
  await mkdir(join(root, 'Not A Profile'));
  const listed = await profiles.list();
  assert.deepEqual(listed.map((p) => [p.name, p.size_mb, p.open, p.in_use]), [['work', 0.3, false, false]]);

  // Opening takes the same lock the agents take, launches a visible browser, and renews the lock.
  await profiles.show('work');
  const acquire = owner.calls.find(([m]) => m === 'lock.acquire')[1];
  assert.equal(acquire.resource, 'browser-profile:work');
  assert.equal(chromium.launched[0].dir, join(root, 'work'));
  assert.equal(chromium.launched[0].opts.headless, false);
  assert.equal(chromium.launched[0].opts.executablePath, '/bin/browser');
  assert.equal((await profiles.list())[0].open, true);
  await new Promise((r) => setTimeout(r, 130));
  assert.ok(owner.calls.some(([m]) => m === 'lock.renew'), 'renews while open');
  await assert.rejects(profiles.remove('work'), /open/);

  // Closing (here, the owner closing the window) releases the lock.
  await chromium.launched[0].ctx.close();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(owner.calls.some(([m, p]) => m === 'lock.release' && p.token === 7));
  assert.equal((await profiles.list())[0].open, false);

  // A browser elsewhere holding the directory also blocks deletion.
  await symlink('host-1234', join(root, 'work', 'SingletonLock'));
  assert.equal((await profiles.list())[0].in_use, true);
  await assert.rejects(profiles.remove('work'), /open/);
  await rm(join(root, 'work', 'SingletonLock'));
  await profiles.remove('work');
  await assert.rejects(access(join(root, 'work')));

  // Names are checked before anything touches the disk.
  for (const bad of ['../x', 'Work', '', 'a'.repeat(41), 'a b']) {
    await assert.rejects(profiles.show(bad), /lowercase/);
    await assert.rejects(profiles.remove(bad), /lowercase/);
  }
});

test('a profile an agent is using cannot be opened, and nothing launches', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'op-profiles-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const chromium = fakeChromium();
  const busy = new BrowserProfiles({ root, owner: () => fakeOwner({ busy: true }), chromium: async () => chromium });
  await assert.rejects(busy.show('work'), /agent is using/);
  assert.equal(chromium.launched.length, 0);
  const down = new BrowserProfiles({ root, owner: () => null, chromium: async () => chromium });
  await assert.rejects(down.show('work'), /core is not running/);
});
