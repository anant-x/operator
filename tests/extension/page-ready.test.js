// When the engine may look at a page: real sites keep a tab "loading" for as long as they load adverts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFrames } from '../../apps/extension/shared/frames.js';
import { waitForPage } from '../../apps/extension/shared/pageReady.js';

const fake = ({ status = 'loading', pendingUrl, page, after }) => {
  const s = { status, pendingUrl, page, started: Date.now() };
  return { tabs: { get: async () => { if (after && Date.now() - s.started > after.ms) Object.assign(s, after); return { id: 1, status: s.status, pendingUrl: s.pendingUrl }; } },
    scripting: { executeScript: async ({ target }) => { assert.deepEqual(target.frameIds, [0], 'asks the page itself, not its frames'); return [{ result: typeof s.page === 'function' ? await s.page() : s.page }]; } } };
};
const took = async (chrome, timeoutMs = 600) => { const t = Date.now(); await waitForPage(chrome, 1, { timeoutMs, pollMs: 20 }); return Date.now() - t; };

test('a loaded page whose adverts still load is ready now', async () => {
  assert.ok(await took(fake({ page: { ready: true, leaving: 0 } })) < 200);
});
test('a page that is being left is not: its replacement is waited for', async () => {
  const ms = await took(fake({ page: { ready: true, leaving: 50 }, after: { ms: 200, status: 'complete' } }));
  assert.ok(ms >= 200 && ms < 500, String(ms));
});
test('a tab on its way to another address is waited for', async () => {
  const ms = await took(fake({ pendingUrl: 'https://a.example/', page: { ready: true, leaving: 0 }, after: { ms: 200, status: 'complete' } }));
  assert.ok(ms >= 200 && ms < 500, String(ms));
});
test('a page still loading, one without the engine and one that never answers wait as before, with an end', async () => {
  for (const page of [{ ready: false, leaving: 0 }, null, () => new Promise(() => {})]) {
    const ms = await took(fake({ page }), 300);
    assert.ok(ms >= 290 && ms < 1500, String(ms));
  }
});
test('a page that said it was leaving but stayed (a download) is ready again after a while', async () => {
  assert.ok(await took(fake({ page: { ready: true, leaving: 60000 } })) < 200);
});

test('a frame that never loads does not hold up the others, or the task', async () => {
  const asked = [];
  const frame = { frameId: 3, result: { url: 'https://a.example/f', title: 'F', text: 'Inside', controls: [] } };
  const chrome = (slow, now) => ({ scripting: { executeScript: (o) => { asked.push(Boolean(o.injectImmediately)); return o.injectImmediately ? now() : slow(); } } });
  const never = () => new Promise(() => {});
  const limits = { waitMs: 60, nowMs: 60 };
  assert.equal((await readFrames(chrome(async () => [frame], never), 1, limits))[0].text, 'Inside');
  assert.deepEqual(asked, [false], 'loaded frames are read once');
  assert.equal((await readFrames(chrome(never, async () => [frame]), 1, limits))[0].text, 'Inside');
  assert.deepEqual(await readFrames(chrome(never, never), 1, limits), []);
  assert.deepEqual(await readFrames(chrome(async () => { throw Error('gone'); }, never), 1, limits), []);
});
