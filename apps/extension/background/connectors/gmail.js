const scope = 'https://www.googleapis.com/auth/gmail.readonly';
const endpoint = 'https://gmail.googleapis.com/gmail/v1/users/me/messages';
export const MAIL_GOAL = /\b(inbox|gmail|e-?mails?|mailbox|mails?|otp|verification code)\b/i;
const CODE_GOAL = /\b(otp|one[- ]time|verification code|login code|sign[- ]in code)\b/i;
const mask = s => String(s || '').replace(/\b\d{4,8}\b/g, '[code]').slice(0, 250);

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

export async function searchMail(goal, query, { fetchImpl = fetch, now = Date.now(), authorize, stillConnected } = {}) {
  if (!MAIL_GOAL.test(goal)) throw new Error('Inbox access needs a mail-related task.');
  const connected = stillConnected || (async () => Boolean((await chrome.storage.local.get('operator_mail_connected')).operator_mail_connected));
  if (!await connected()) throw new Error('Gmail connector is disconnected. Connect it in Settings or use your inbox tab.');
  const token = authorize ? await authorize() : (await chrome.identity.getAuthToken({ interactive: false, scopes: [scope] })).token;
  if (!token) throw new Error('Reconnect Gmail in Settings.');
  const read = async url => {
    if (!await connected()) throw new Error('Gmail disconnected.');
    const res = await fetchImpl(url, { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' });
    if (!res.ok) throw new Error('Gmail request failed (' + res.status + ').');
    return res.json();
  };
  const locator = CODE_GOAL.test(goal);
  const recent = Math.floor((now - 600000) / 1000);
  const q = locator ? `after:${recent} {subject:code subject:OTP subject:verification} ${query || ''}` : query || 'in:inbox';
  const list = await read(endpoint + '?' + new URLSearchParams({ q, maxResults: '10' }));
  const items = await Promise.all((list.messages || []).map(async ({ id }) => {
    const params = new URLSearchParams({ format: 'metadata', fields: 'id,threadId,internalDate,payload/headers' });
    params.append('metadataHeaders', 'From');
    if (!locator) params.append('metadataHeaders', 'Subject');
    const m = await read(endpoint + '/' + encodeURIComponent(id) + '?' + params);
    const header = name => m.payload?.headers?.find(h => h.name.toLowerCase() === name)?.value;
    const time = Number(m.internalDate);
    if (locator && (!Number.isFinite(time) || time < recent * 1000 || time > now)) return null;
    return { from: mask(header('from')), subject: locator ? 'Recent verification email' : mask(header('subject')),
      time, threadId: m.threadId };
  }));
  if (!await connected()) throw new Error('Gmail disconnected.');
  return items.filter(Boolean).sort((a, b) => b.time - a.time);
}
