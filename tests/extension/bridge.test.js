// The extension bridge's own rules, without a browser (the real-browser path is tests/e2e/chrome-bridge).
import test from 'node:test';
import assert from 'node:assert/strict';
import { METHODS, originOf, siteAllowed, compareVersions, verifyAction, compactObservation, browserName, NativeBridge } from '../../apps/extension/background/nativeBridge.js';

test('sites: origins, grants and subdomains', () => {
  assert.equal(originOf('https://canvas.example.edu/courses/1?x=2'), 'https://canvas.example.edu');
  assert.equal(originOf('chrome://settings'), null);
  assert.equal(originOf('file:///etc/passwd'), null);
  assert.equal(originOf('not a url'), null);
  const sites = { 'https://web.whatsapp.com': { by: 'owner' }, 'https://example.edu': { subdomains: true } };
  assert.equal(siteAllowed(sites, 'https://web.whatsapp.com/'), true);
  assert.equal(siteAllowed(sites, 'http://web.whatsapp.com/'), false, 'http is a different origin');
  assert.equal(siteAllowed(sites, 'https://canvas.example.edu/x'), true);
  assert.equal(siteAllowed(sites, 'https://evil-example.edu/'), false);
  assert.equal(siteAllowed(sites, 'https://example.edu.evil.test/'), false);
  assert.equal(siteAllowed(sites, 'https://mail.google.com/'), false);
});

test('versions and the method table', () => {
  assert.equal(compareVersions('17.1.0', '17.0.9'), 1);
  assert.equal(compareVersions('17.1', '17.1.0'), 0);
  assert.equal(compareVersions('16.9.9', '17.0.0'), -1);
  for (const [m, kind] of Object.entries(METHODS)) assert.ok(['read', 'act'].includes(kind), m);
  for (const m of ['page.act', 'page.navigate', 'tabs.open', 'tabs.close', 'downloads.start', 'downloads.cancel', 'sites.grant']) assert.equal(METHODS[m], 'act', m);
});

const obs = (over = {}) => ({ url: 'https://x.test/a', title: 'A', visibleText: 'hello', elements: [{ operatorId: 'op-1', tag: 'input', type: 'text', value: '' }, { operatorId: 'op-2', tag: 'button', text: 'Send' }], ...over });

test('verified actions need evidence on the page', () => {
  const typed = verifyAction({ type: 'type', operatorId: 'op-1', text: 'hi' }, obs(), obs({ elements: [{ operatorId: 'op-1', tag: 'input', value: 'hi' }] }));
  assert.equal(typed.verified, true);
  assert.equal(typed.evidence.value, 'hi');
  assert.equal(verifyAction({ type: 'type', operatorId: 'op-1', text: 'hi' }, obs(), obs()).verified, false, 'text that never reached the field');
  assert.equal(verifyAction({ type: 'click', operatorId: 'op-2' }, obs(), obs()).verified, false, 'a click that changed nothing');
  assert.equal(verifyAction({ type: 'click', operatorId: 'op-2' }, obs(), obs({ visibleText: 'hello sent' })).verified, true);
  assert.equal(verifyAction({ type: 'click', operatorId: 'op-2' }, obs(), obs({ url: 'https://x.test/b' })).verified, true);
  const expected = verifyAction({ type: 'click', operatorId: 'op-2' }, obs(), obs({ visibleText: 'hello sent' }), { text: 'Delivered' });
  assert.equal(expected.verified, false, 'the caller\'s expectation decides');
  assert.deepEqual(expected.evidence.expect, { text: false });
  const sel = verifyAction({ type: 'select', operatorId: 'op-1', value: 'b' }, obs(), obs({ elements: [{ operatorId: 'op-1', value: 'b', options: [] }] }));
  assert.equal(sel.verified, true);
});

test('observations: no sensitive values, signed-out pages flagged', () => {
  const c = compactObservation({ url: 'u', title: 't', visibleText: 'x'.repeat(50), loginRequired: { detected: false },
    elements: [{ operatorId: 'op-1', tag: 'input', type: 'password', value: '[REDACTED]', redacted: true }, { operatorId: 'op-2', tag: 'a', text: 'Home', href: '/' }] }, { maxText: 10 });
  assert.equal(c.text.length, 10);
  assert.equal(c.elements[0].value, undefined);
  assert.equal(c.elements[0].sensitive, true);
  assert.equal(c.login_required, true, 'a password field means signed out');
  assert.equal(compactObservation({ url: 'u', loginRequired: { detected: false }, elements: [] }).login_required, false);
});

test('the bridge refuses before it touches the browser', async () => {
  const store = { operator_bridge_sites: {} };
  const chrome = { storage: { local: { get: async (k) => ({ [k]: store[k] }), set: async (o) => Object.assign(store, o) } }, runtime: { getManifest: () => ({ version: '17.1.0' }) },
    tabs: { get: async () => { throw Error('must not be reached'); } } };
  const b = new NativeBridge({ chrome, log: () => {} });
  await assert.rejects(b.handle('debugger.attach', {}, { role: 'owner' }), (e) => e.code === 'bad_request');
  await assert.rejects(b.handle('sites.grant', { origin: 'https://x.test' }, { role: 'agent' }), (e) => e.code === 'forbidden');
  await assert.rejects(b.handle('page.act', { tab: 1, action: { type: 'click' } }, { role: 'owner', effect: 'read' }), (e) => e.code === 'forbidden');
  store.operator_emergency_v10 = true;
  await assert.rejects(b.handle('page.act', { tab: 1, action: { type: 'click' } }, { role: 'owner', effect: 'act' }), (e) => e.code === 'halted');
  delete store.operator_emergency_v10;
  await assert.rejects(b.handle('sites.grant', { origin: 'chrome://settings' }, { role: 'owner' }), (e) => e.code === 'bad_request');
  assert.equal((await b.handle('sites.grant', { origin: 'https://x.test/path' }, { role: 'owner' })).origin, 'https://x.test');
});

test('sites allowed and removed at the same moment are all kept, and a removed site stays removed', async () => {
  const store = { operator_bridge_sites: { 'https://old.test': { by: 'owner' } } };
  const copy = (v) => (v === undefined ? v : structuredClone(v)); // chrome.storage hands out copies
  const chrome = { storage: { local: { get: async (k) => ({ [k]: copy(store[k]) }), set: async (o) => { Object.assign(store, copy(o)); } } }, runtime: { getManifest: () => ({ version: '18.1.0' }) }, tabs: {} };
  const b = new NativeBridge({ chrome, log: () => {} });
  await Promise.all([b.revoke('https://old.test'), b.grant('https://a.test'), b.grant('https://b.test'), b.grant('https://c.test')]);
  assert.deepEqual(Object.keys(await b.sites()).sort(), ['https://a.test', 'https://b.test', 'https://c.test']);
});

test('the app names the browser, not the placeholder brand Chrome adds', () => {
  assert.equal(browserName([{ brand: 'Google Chrome', version: '140' }, { brand: 'Chromium', version: '140' }, { brand: 'Not=A?Brand', version: '24' }]), 'Google Chrome 140');
  assert.equal(browserName([{ brand: 'Not.A/Brand', version: '24' }, { brand: 'Chromium', version: '158' }]), 'Chromium 158');
  assert.equal(browserName([]), '');
  assert.equal(browserName(undefined), '');
});
