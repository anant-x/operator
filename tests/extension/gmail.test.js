import test from 'node:test';
import assert from 'node:assert/strict';
import { searchMail, readMail, htmlToText, decodeBase64Url, MAX_BODY } from '../../apps/extension/background/connectors/gmail.js';

const b64url = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const base = { stillConnected: async () => true, authorize: async () => 'token', sleep: async () => {} };

function fakeGmail({ total = 60, subject = (i) => `Invoice ${i}`, fail = {} } = {}) {
  const urls = [];
  let inFlight = 0, peak = 0;
  const fetchImpl = async (raw) => {
    const url = new URL(raw);
    urls.push(url);
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 2));
    inFlight--;
    if (fail[url.pathname] && fail[url.pathname]-- > 0) return new Response('slow down', { status: 429, headers: { 'retry-after': '1' } });
    if (url.pathname.endsWith('/messages')) {
      const start = Number(url.searchParams.get('pageToken') || 0);
      const size = Number(url.searchParams.get('maxResults'));
      const ids = Array.from({ length: Math.max(0, Math.min(size, total - start)) }, (_, k) => ({ id: 'msg' + String(start + k).padStart(4, '0') }));
      return Response.json({ messages: ids, ...(start + ids.length < total ? { nextPageToken: String(start + ids.length) } : {}) });
    }
    const id = url.pathname.split('/').pop(), i = Number(id.slice(3));
    return Response.json({ id, threadId: 't' + i, internalDate: String(1e12 + i), snippet: 'Amount due 1500 HKD &amp; ref 20261212', labelIds: i % 2 ? ['UNREAD'] : [],
      payload: { headers: [{ name: 'From', value: 'Billing <billing@example.test>' }, { name: 'Subject', value: subject(i) }] } });
  };
  return { fetchImpl, urls, peak: () => peak };
}

test('search_mail pages past the first 10 results with bounded concurrency', async () => {
  const g = fakeGmail({ total: 60 });
  const items = await searchMail('Summarise my inbox', 'in:inbox', { ...base, fetchImpl: g.fetchImpl, limit: 40 });
  assert.equal(items.length, 40);
  assert.equal(items.more, true, 'tells the agent there is more');
  assert.ok(g.peak() <= 5, `at most 5 requests in flight, saw ${g.peak()}`);
  assert.deepEqual(items[0], { id: 'msg0039', from: 'Billing <billing@example.test>', subject: 'Invoice 39', time: 1e12 + 39, threadId: 't39',
    snippet: 'Amount due [code] HKD & ref [code]', unread: true }, 'newest first, ids returned for read_mail; previews keep the strict mask');
  const all = await searchMail('Summarise my inbox', '', { ...base, fetchImpl: fakeGmail({ total: 500 }).fetchImpl, limit: 1000 });
  assert.equal(all.length, 100, 'hard cap');
});

test('search_mail retries rate limits and server errors, then gives up clearly', async () => {
  const path = '/gmail/v1/users/me/messages';
  const g = fakeGmail({ total: 3, fail: { [path]: 2 } });
  assert.equal((await searchMail('check my email', '', { ...base, fetchImpl: g.fetchImpl })).length, 3);
  const h = fakeGmail({ total: 3, fail: { [path]: 5 } });
  await assert.rejects(searchMail('check my email', '', { ...base, fetchImpl: h.fetchImpl }), /Gmail request failed \(429\)/);
});

test('security and login mail never shows a preview, and code tasks keep the locator', async () => {
  const g = fakeGmail({ total: 2, subject: (i) => (i ? 'Your sign-in code' : 'Lunch on Friday?') });
  const items = await searchMail('check my email', '', { ...base, fetchImpl: g.fetchImpl });
  assert.equal(items.find((x) => x.id === 'msg0001').snippet, '');
  assert.notEqual(items.find((x) => x.id === 'msg0000').snippet, '');
  const code = fakeGmail({ total: 30 });
  await searchMail('find my verification code email', '', { ...base, fetchImpl: code.fetchImpl, now: 1e12 + 100000 });
  assert.equal(code.urls[0].searchParams.get('maxResults'), '10');
  assert.doesNotMatch(code.urls[1].searchParams.get('fields'), /snippet/);
});

function message(payload, subject = 'Project update') {
  return async () => Response.json({ id: 'abc123xyz', threadId: 't1', internalDate: '1700000000000',
    payload: { headers: [{ name: 'From', value: 'Ada <ada@example.test>' }, { name: 'Subject', value: subject }], ...payload } });
}

test('read_mail returns the plain text of a multipart message with codes masked', async () => {
  const fetchImpl = message({ mimeType: 'multipart/mixed', parts: [
    { mimeType: 'multipart/alternative', parts: [
      { mimeType: 'text/plain', body: { data: b64url('Hi,\r\n\r\nThe deadline moved to 15 March 2026. Budget is 4800 HKD.\nYour access code: 829461\n\n\n\nThanks — Ada') } },
      { mimeType: 'text/html', body: { data: b64url('<p>ignored</p>') } }] },
    { mimeType: 'application/pdf', filename: 'plan.pdf', body: { attachmentId: 'x', size: 2048 } }] });
  const mail = await readMail('summarise the email from Ada', 'abc123xyz', { ...base, fetchImpl });
  assert.match(mail.body, /15 March 2026\. Budget is 4800 HKD/, 'dates and amounts survive');
  assert.match(mail.body, /access code: \[code\]/);
  assert.doesNotMatch(mail.body, /829461|\n{3}/);
  assert.match(mail.body, /Thanks — Ada/, 'UTF-8 decoded');
  assert.deepEqual(mail.attachments, [{ name: 'plan.pdf', type: 'application/pdf', size: 2048 }]);
  assert.equal(mail.truncated, false);
});

test('read_mail falls back to HTML, strips scripts, and truncates huge bodies', async () => {
  const html = '<html><head><style>p{}</style></head><body><script>steal()</script><p>Hello&nbsp;there &amp; welcome</p><ul><li>One</li><li>Two</li></ul>' + '<p>x</p>'.repeat(5000) + '</body></html>';
  const mail = await readMail('read my email', 'abc123xyz', { ...base, fetchImpl: message({ mimeType: 'text/html', body: { data: b64url(html) } }) });
  assert.match(mail.body, /^Hello there & welcome\n+• One\n+• Two/);
  assert.doesNotMatch(mail.body, /steal|p\{\}/);
  assert.equal(mail.truncated, true);
  assert.ok(mail.body.length <= MAX_BODY + 20);
});

test('read_mail withholds login and security mail and refuses code tasks or bad ids', async () => {
  const secret = message({ mimeType: 'text/plain', body: { data: b64url('Your code is 123456') } }, 'Reset your password');
  const mail = await readMail('read my email', 'abc123xyz', { ...base, fetchImpl: secret });
  assert.equal(mail.body, '');
  assert.match(mail.withheld, /security email/);
  let called = false;
  const spy = async () => { called = true; return Response.json({}); };
  await assert.rejects(readMail('get my OTP from email', 'abc123xyz', { ...base, fetchImpl: spy }), /never read/);
  await assert.rejects(readMail('read my email', '../../drafts', { ...base, fetchImpl: spy }), /message id/);
  await assert.rejects(readMail('book a flight', 'abc123xyz', { ...base, fetchImpl: spy }), /mail-related/);
  assert.equal(called, false, 'nothing fetched for refused reads');
  await assert.rejects(readMail('read my email', 'abc123xyz', { ...base, fetchImpl: async () => new Response('', { status: 404 }) }), /no longer exists/);
});

test('helpers decode base64url and entities safely', () => {
  assert.equal(decodeBase64Url(b64url('héllo ✓ ?>')), 'héllo ✓ ?>');
  assert.equal(htmlToText('a&#x1F600;b&#0;c&bogus;').trim(), 'a😀b&#0;c&bogus;');
});
