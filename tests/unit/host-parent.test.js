// The supervised agent host follows its daemon: when the daemon that started it is gone (killed
// outright, so it could not stop its children), the host stops too. See watchParent in host.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { watchParent } from '../../apps/core/host.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('watchParent: fires once when the daemon is no longer the parent, and at once if it is already gone', async () => {
  let ppid = 4242;
  const gone = [];
  const stop = watchParent((p) => gone.push(p), { parent: 4242, everyMs: 10, ppid: () => ppid });
  await sleep(40);
  assert.deepEqual(gone, [], 'the daemon is still the parent');
  ppid = 1; // re-parented: the daemon died
  await sleep(40);
  assert.deepEqual(gone, [4242]);
  await sleep(40);
  assert.deepEqual(gone, [4242], 'only once');
  stop();

  // Started after the daemon already died: noticed straight away, not after the first interval.
  const early = [];
  watchParent((p) => early.push(p), { parent: 777, everyMs: 60000, ppid: () => 1 });
  await sleep(0);
  assert.deepEqual(early, [777]);

  // Stopped watching: nothing fires.
  const quiet = [];
  const off = watchParent((p) => quiet.push(p), { parent: 5, everyMs: 10, ppid: () => 5 });
  off();
  await sleep(30);
  assert.deepEqual(quiet, []);
});
