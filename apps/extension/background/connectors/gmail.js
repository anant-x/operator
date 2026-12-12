const scope = 'https://www.googleapis.com/auth/gmail.readonly';
const endpoint = 'https://gmail.googleapis.com/gmail/v1/users/me/messages';
export const MAIL_GOAL = /\b(inbox|gmail|e-?mails?|mailbox|mails?|otp|verification code)\b/i;
const CODE_GOAL = /\b(otp|one[- ]time|verification code|login code|sign[- ]in code)\b/i;
// Messages that carry login codes, reset links or security alerts. Their bodies never reach a model.
const SENSITIVE_MAIL = /\b(otp|one[- ]time|verification|verify|passcode|pass code|security code|login code|sign[- ]?in|log[- ]?in|password|2fa|two[- ]factor|reset)\b/i;
const mask = s => String(s || '').replace(/\b\d{4,8}\b/g, '[code]').slice(0, 250);
// In a body, a number is only a code when a code word is close by, so dates and amounts survive.
const maskCodes = s => String(s || '').replace(/(\b(?:code|otp|pin|passcode|password|verification|token)\b[^\n]{0,40}?)\b([A-Z0-9]{4,8})\b/gi,
  (all, lead, value) => (/\d/.test(value) ? lead + '[code]' : all));

export const MAX_RESULTS = 100;
export const MAX_BODY = 8000;
const CONCURRENCY = 5;

export async function connectMail() {
  if (!chrome.runtime.getManifest().oauth2?.client_id) throw new Error('Configure your Google Chrome Extension OAuth client first. See the project README.');
  const result = await chrome.identity.getAuthToken({ interactive: true, scopes: [scope] });
  if (!result.token || (result.grantedScopes && !result.grantedScopes.includes(scope))) throw new Error('Gmail read permission was not granted.');
  await chrome.storage.local.set({ operator_mail_connected: true });
}

export async function disconnectMail() {
  await chrome.storage.local.remove('operator_mail_connected');
  await chrome.identity.clearAllCachedAuthTokens();
}

/** Connected-check, token and a reader that retries rate limits and server errors. */
async function session(goal, { fetchImpl = fetch, authorize, stillConnected, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  if (!MAIL_GOAL.test(goal)) throw new Error('Inbox access needs a mail-related task.');
  const connected = stillConnected || (async () => Boolean((await chrome.storage.local.get('operator_mail_connected')).operator_mail_connected));
  if (!await connected()) throw new Error('Gmail connector is disconnected. Connect it in Settings or use your inbox tab.');
  const token = authorize ? await authorize() : (await chrome.identity.getAuthToken({ interactive: false, scopes: [scope] })).token;
  if (!token) throw new Error('Reconnect Gmail in Settings.');
  const read = async url => {
    for (let attempt = 0; ; attempt++) {
      if (!await connected()) throw new Error('Gmail disconnected.');
      const res = await fetchImpl(url, { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' });
      if (res.ok) return res.json();
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        const wait = Number(res.headers?.get?.('retry-after'));
        await sleep(Number.isFinite(wait) && wait > 0 ? Math.min(wait, 10) * 1000 : 500 * 2 ** attempt);
        continue;
      }
      if (res.status === 404) throw new Error('That Gmail message no longer exists.');
      throw new Error('Gmail request failed (' + res.status + ').');
    }
  };
  return { connected, read };
}

/** Runs fn over items with at most `limit` in flight, keeping order. */
async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

export async function searchMail(goal, query, { now = Date.now(), limit = 25, ...options } = {}) {
  const { connected, read } = await session(goal, options);
  const locator = CODE_GOAL.test(goal);
  const recent = Math.floor((now - 600000) / 1000);
  const q = locator ? `after:${recent} {subject:code subject:OTP subject:verification} ${query || ''}` : query || 'in:inbox';
  const want = locator ? 10 : Math.max(1, Math.min(MAX_RESULTS, Math.floor(Number(limit)) || 25));
  const ids = [];
  let pageToken = '', pages = 0, more = false;
  do {
    const params = new URLSearchParams({ q, maxResults: String(Math.min(want - ids.length, 100)) });
    if (pageToken) params.set('pageToken', pageToken);
    const list = await read(endpoint + '?' + params);
    for (const m of list.messages || []) if (ids.length < want && !ids.includes(m.id)) ids.push(m.id);
    pageToken = list.nextPageToken || '';
    more = Boolean(pageToken);
  } while (pageToken && ids.length < want && ++pages < 10);
  const items = await pool(ids, CONCURRENCY, async id => {
    const params = new URLSearchParams({ format: 'metadata', fields: locator ? 'id,threadId,internalDate,payload/headers' : 'id,threadId,internalDate,snippet,labelIds,payload/headers' });
    params.append('metadataHeaders', 'From');
    if (!locator) params.append('metadataHeaders', 'Subject');
    const m = await read(endpoint + '/' + encodeURIComponent(id) + '?' + params);
    const header = name => m.payload?.headers?.find(h => h.name.toLowerCase() === name)?.value;
    const time = Number(m.internalDate);
    if (locator && (!Number.isFinite(time) || time < recent * 1000 || time > now)) return null;
    if (locator) return { from: mask(header('from')), subject: 'Recent verification email', time, threadId: m.threadId };
    const subject = header('subject');
    const sensitive = SENSITIVE_MAIL.test(subject || '');
    return { id: m.id || id, from: mask(header('from')), subject: mask(subject), time, threadId: m.threadId,
      snippet: sensitive ? '' : mask(decodeEntities(m.snippet || '')), unread: Array.isArray(m.labelIds) && m.labelIds.includes('UNREAD') };
  });
  if (!await connected()) throw new Error('Gmail disconnected.');
  const result = items.filter(Boolean).sort((a, b) => b.time - a.time);
  if (!locator && more) Object.defineProperty(result, 'more', { value: true });
  return result;
}

/**
 * The text of one message the task needs. Withheld for code/OTP tasks and for login, reset and
 * security mail, so a verification code is never handed to a model. Codes in any body are masked.
 */
export async function readMail(goal, id, options = {}) {
  if (CODE_GOAL.test(goal)) throw new Error('Verification emails are never read by Operator. Open it in your inbox yourself.');
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(String(id || ''))) throw new Error('Give the message id from search_mail.');
  const { connected, read } = await session(goal, options);
  const m = await read(endpoint + '/' + encodeURIComponent(id) + '?' + new URLSearchParams({ format: 'full', fields: 'id,threadId,internalDate,labelIds,payload' }));
  if (!await connected()) throw new Error('Gmail disconnected.');
  const header = name => m.payload?.headers?.find(h => h.name.toLowerCase() === name)?.value || '';
  const subject = header('subject');
  const base = { id: m.id || id, threadId: m.threadId, from: mask(header('from')), subject: mask(subject), time: Number(m.internalDate) };
  if (SENSITIVE_MAIL.test(subject)) return { ...base, body: '', withheld: 'This looks like a login, password or security email, so its text is not read. Ask the owner to open it.' };
  const { text, html, attachments } = collect(m.payload);
  let body = text || htmlToText(html);
  body = maskCodes(body).replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const truncated = body.length > MAX_BODY;
  return { ...base, body: truncated ? body.slice(0, MAX_BODY) + '\n[…truncated]' : body, truncated, attachments };
}

function collect(part, out = { text: '', html: '', attachments: [] }) {
  if (!part) return out;
  const type = String(part.mimeType || '').toLowerCase();
  if (part.filename) out.attachments.push({ name: String(part.filename).slice(0, 120), type, size: Number(part.body?.size) || 0 });
  else if (type === 'text/plain' && part.body?.data && !out.text) out.text = decodeBase64Url(part.body.data);
  else if (type === 'text/html' && part.body?.data && !out.html) out.html = decodeBase64Url(part.body.data);
  for (const child of part.parts || []) collect(child, out);
  return out;
}

export function decodeBase64Url(data) {
  const b64 = String(data).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
const decodeEntities = s => String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+|#39);/gi, (all, e) => {
  if (e[0] === '#') { const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1)); return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : all; }
  return ENTITIES[e.toLowerCase()] ?? all;
});

export function htmlToText(html) {
  return decodeEntities(String(html || '')
    .replace(/<(script|style|head|title)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|\/p|\/div|\/tr|\/li|\/h[1-6])[^>]*>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n• ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/[ \t ]+/g, ' ');
}
