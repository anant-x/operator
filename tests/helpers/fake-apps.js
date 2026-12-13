// Fake GitHub and Google (Calendar, Gmail, OAuth) servers for testing application actions end to
// end. GitHub's branches live in a real bare git repository (pushed to over file://), so a push is
// verified exactly as on github.com: by reading the branch back through the API.
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();

function listen(handler) {
  return new Promise((resolve) => {
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url, 'http://x');
      const send = (status, data, type = 'application/json') => { res.writeHead(status, { 'content-type': type }); res.end(typeof data === 'string' ? data : JSON.stringify(data)); };
      try { await handler({ req, url, body, json: () => (body ? JSON.parse(body) : {}), send }); }
      catch (e) { send(500, { message: e.message }); }
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) }));
  });
}

/**
 * A GitHub with one repository `owner/app`: main has a failing test, and the owner's pull request
 * #7 (branch feature) fails CI until a commit makes `node test.js` pass.
 */
export async function fakeGitHub({ token = 'gh-test-token', login = 'owner' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'op-gh-'));
  const remotes = join(root, 'remotes');
  mkdirSync(join(remotes, 'owner'), { recursive: true });
  const bare = join(remotes, 'owner', 'app.git');
  git(root, 'init', '--quiet', '--bare', '-b', 'main', bare);
  git(bare, 'config', 'uploadpack.allowFilter', 'true');
  const seed = join(root, 'seed');
  git(root, 'clone', '--quiet', bare, seed);
  writeFileSync(join(seed, 'sum.js'), 'export const sum = (a, b) => a - b;\n');
  writeFileSync(join(seed, 'test.js'), "import { sum } from './sum.js';\nif (sum(2, 3) !== 5) { console.error('sum(2, 3) should be 5'); process.exit(1); }\nconsole.log('ok');\n");
  writeFileSync(join(seed, 'package.json'), '{"type":"module"}\n');
  git(seed, 'add', '.'); git(seed, 'commit', '--quiet', '-m', 'init'); git(seed, 'push', '--quiet', 'origin', 'main');
  git(seed, 'checkout', '--quiet', '-b', 'feature');
  writeFileSync(join(seed, 'README.md'), '# app\n');
  git(seed, 'add', '.'); git(seed, 'commit', '--quiet', '-m', 'feature'); git(seed, 'push', '--quiet', 'origin', 'feature');
  const state = { pulls: [{ number: 7, title: 'Add a feature', head: 'feature', base: 'main', author: login, state: 'open' }], comments: [], calls: [], nextPull: 20, nextComment: 100 };
  const sha = (ref) => { try { return git(bare, 'rev-parse', '--verify', '--quiet', ref.startsWith('refs/') ? ref : `refs/heads/${ref}`); } catch { try { return git(bare, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`); } catch { return null; } } };
  // CI: a commit passes when its test.js passes, decided by actually running it.
  const ciCache = new Map();
  state.ciFor = (commit) => {
    if (state.ciOverride) { const o = state.ciOverride(commit); if (o) return o; }
    if (!ciCache.has(commit)) {
      const dir = mkdtempSync(join(tmpdir(), 'op-ci-'));
      git(root, 'clone', '--quiet', bare, dir); git(dir, 'checkout', '--quiet', commit);
      let ok = true, log = '';
      try { log = execFileSync(process.execPath, ['test.js'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { ok = false; log = String(e.stderr || '') + String(e.stdout || ''); }
      rmSync(dir, { recursive: true, force: true });
      ciCache.set(commit, { conclusion: ok ? 'success' : 'failure', log });
    }
    return ciCache.get(commit);
  };
  const pullJson = (p) => ({ number: p.number, html_url: `https://github.com/owner/app/pull/${p.number}`, state: p.state, merged: false, draft: false, title: p.title,
    user: { login: p.author }, head: { ref: p.head, sha: sha(p.head), repo: { full_name: 'owner/app' } }, base: { ref: p.base, repo: { full_name: 'owner/app' } } });
  const api = await listen(({ req, url, json, send }) => {
    state.calls.push(`${req.method} ${url.pathname}`);
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { message: 'Bad credentials' });
    const p = url.pathname;
    let m;
    if (p === '/user') return send(200, { login, id: 4242 });
    if ((m = p.match(/^\/repos\/owner\/app\/pulls\/(\d+)$/))) { const pr = state.pulls.find((x) => x.number === Number(m[1])); return pr ? send(200, pullJson(pr)) : send(404, { message: 'Not Found' }); }
    if (p === '/repos/owner/app/pulls' && req.method === 'GET') {
      const head = url.searchParams.get('head')?.split(':')[1];
      return send(200, state.pulls.filter((x) => x.state === 'open' && (!head || x.head === head)).map(pullJson));
    }
    if (p === '/repos/owner/app/pulls' && req.method === 'POST') {
      const b = json();
      if (!sha(b.head)) return send(422, { message: `No commits for ${b.head}` });
      const pr = { number: state.nextPull++, title: b.title, head: b.head, base: b.base, author: login, state: 'open', body: b.body };
      state.pulls.push(pr);
      return send(201, pullJson(pr));
    }
    if ((m = p.match(/^\/repos\/owner\/app\/commits\/([^/]+)$/))) { const s = sha(decodeURIComponent(m[1])); return s ? send(200, { sha: s }) : send(404, { message: 'No commit' }); }
    if ((m = p.match(/^\/repos\/owner\/app\/commits\/([0-9a-f]{40})\/check-runs$/))) {
      const ci = state.ciFor(m[1]);
      return send(200, { check_runs: [{ id: Number.parseInt(m[1].slice(0, 6), 16), name: 'test', status: ci.status || 'completed', conclusion: ci.status === 'in_progress' ? null : ci.conclusion, html_url: 'https://ci/x' }] });
    }
    if (p.match(/^\/repos\/owner\/app\/commits\/[0-9a-f]{40}\/status$/)) return send(200, { statuses: [] });
    if ((m = p.match(/^\/repos\/owner\/app\/check-runs\/(\d+)$/))) return send(200, { id: Number(m[1]), output: { title: 'Tests failed', summary: 'node test.js exited with 1' } });
    if ((m = p.match(/^\/repos\/owner\/app\/actions\/jobs\/(\d+)\/logs$/))) {
      const commit = git(bare, 'rev-list', '--all').split('\n').find((c) => Number.parseInt(c.slice(0, 6), 16) === Number(m[1]));
      return send(200, commit ? state.ciFor(commit).log : '', 'text/plain');
    }
    if ((m = p.match(/^\/repos\/owner\/app\/git\/ref\/heads\/(.+)$/))) { const s = sha(decodeURIComponent(m[1])); return s ? send(200, { object: { sha: s } }) : send(404, { message: 'Not Found' }); }
    if ((m = p.match(/^\/repos\/owner\/app\/issues\/(\d+)\/comments$/))) {
      if (req.method === 'POST') { const c = { id: state.nextComment++, issue: Number(m[1]), body: json().body, user: { login }, html_url: 'https://github.com/c' }; state.comments.push(c); return send(201, c); }
      return send(200, state.comments.filter((c) => c.issue === Number(m[1])));
    }
    if ((m = p.match(/^\/repos\/owner\/app\/issues\/comments\/(\d+)$/))) { const c = state.comments.find((x) => x.id === Number(m[1])); return c ? send(200, c) : send(404, {}); }
    return send(404, { message: `fake GitHub has no ${req.method} ${p}` });
  });
  return { ...api, token, state, bare, remotes, gitBase: `file://${remotes}`, sha, config: { api: api.url, gitBase: `file://${remotes}` },
    async close() { await api.close(); rmSync(root, { recursive: true, force: true }); } };
}

/**
 * Google: OAuth (refresh token → access token), a calendar where the owner organizes some events,
 * and a Gmail with threads.
 */
export async function fakeGoogle({ email = 'owner@example.com', refreshToken = 'refresh-1' } = {}) {
  const state = { tokens: 0, events: new Map(), threads: new Map(), messages: new Map(), calls: [], nextId: 1, failNext: null };
  const token = () => `g-access-${state.tokens}`;
  const iso = (t) => new Date(t).toISOString();
  state.addEvent = (e) => { const ev = { id: e.id || `ev${state.nextId++}`, status: 'confirmed', organizer: { self: true }, ...e, start: { dateTime: iso(e.start) }, end: { dateTime: iso(e.end) } }; state.events.set(ev.id, ev); return ev; };
  state.addThread = ({ id, messages }) => {
    state.threads.set(id, []);
    for (const m of messages) state.addMessage({ ...m, threadId: id });
  };
  state.addMessage = ({ threadId, from, to = email, subject, text, labels = ['INBOX'], date = Date.now(), messageId }) => {
    const id = `m${state.nextId++}`;
    const msg = { id, threadId, labelIds: labels, internalDate: String(date), snippet: text.slice(0, 100),
      payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: from }, { name: 'To', value: to }, { name: 'Subject', value: subject }, { name: 'Message-ID', value: messageId || `<${id}@mail>` }],
        body: { data: Buffer.from(text).toString('base64url') } } };
    state.messages.set(id, msg);
    if (!state.threads.has(threadId)) state.threads.set(threadId, []);
    state.threads.get(threadId).push(id);
    return msg;
  };
  const header = (m, n) => m.payload.headers.find((h) => h.name.toLowerCase() === n.toLowerCase())?.value || '';
  const s = await listen(({ req, url, body, json, send }) => {
    const p = url.pathname;
    state.calls.push(`${req.method} ${p}`);
    if (p === '/token') {
      const f = new URLSearchParams(body);
      if (f.get('refresh_token') !== refreshToken || f.get('grant_type') !== 'refresh_token') return send(400, { error: 'invalid_grant' });
      state.tokens++;
      return send(200, { access_token: token(), expires_in: 3600, token_type: 'Bearer' });
    }
    if (req.headers.authorization !== `Bearer ${token()}`) return send(401, { error: { message: 'Invalid Credentials' } });
    if (state.failNext && p.includes(state.failNext.path) && req.method === state.failNext.method) {
      const f = state.failNext; state.failNext = null;
      return send(f.status || 503, { error: { message: 'backend error' } }); // refused before anything happened (a lost answer: loseAnswer)
    }
    let m;
    if ((m = p.match(/^\/calendar\/v3\/calendars\/([^/]+)\/events$/))) {
      if (req.method === 'POST') { const b = json(); const ev = state.addEvent({ ...b, start: Date.parse(b.start.dateTime), end: Date.parse(b.end.dateTime) }); return send(200, ev); }
      const from = Date.parse(url.searchParams.get('timeMin')), to = Date.parse(url.searchParams.get('timeMax'));
      const prop = url.searchParams.get('privateExtendedProperty');
      const items = [...state.events.values()].filter((e) => Date.parse(e.start.dateTime) < to && Date.parse(e.end.dateTime) > from)
        .filter((e) => !prop || `operator=${e.extendedProperties?.private?.operator}` === prop)
        .sort((a, b) => Date.parse(a.start.dateTime) - Date.parse(b.start.dateTime));
      return send(200, { items });
    }
    if ((m = p.match(/^\/calendar\/v3\/calendars\/([^/]+)\/events\/([^/]+)$/))) {
      const ev = state.events.get(decodeURIComponent(m[2]));
      if (!ev) return send(404, { error: { message: 'Not Found' } });
      if (req.method === 'PATCH') {
        const b = json();
        if (b.start) ev.start = b.start;
        if (b.end) ev.end = b.end;
        ev.updated = new Date().toISOString();
        ev.sendUpdates = url.searchParams.get('sendUpdates');
        if (state.loseAnswer?.(req.method, p)) { state.loseAnswer = null; req.socket.destroy(); return; }
      }
      return send(200, ev);
    }
    if (p === '/gmail/v1/users/me/profile') return send(200, { emailAddress: email });
    if ((m = p.match(/^\/gmail\/v1\/users\/me\/threads\/([^/]+)$/))) {
      const ids = state.threads.get(decodeURIComponent(m[1]));
      return ids ? send(200, { id: m[1], messages: ids.map((i) => state.messages.get(i)) }) : send(404, { error: { message: 'Not Found' } });
    }
    if (p === '/gmail/v1/users/me/messages/send') {
      const { raw, threadId } = json();
      const text = Buffer.from(raw, 'base64url').toString('utf8');
      const [head, ...rest] = text.split('\r\n\r\n');
      const headers = Object.fromEntries(head.split('\r\n').map((l) => { const i = l.indexOf(':'); return [l.slice(0, i).toLowerCase(), l.slice(i + 1).trim()]; }));
      const tid = threadId || `t${state.nextId++}`;
      const msg = state.addMessage({ threadId: tid, from: email, to: headers.to, subject: headers.subject, text: rest.join('\r\n\r\n'), labels: ['SENT'] });
      msg.sentHeaders = headers;
      if (state.loseAnswer?.(req.method, p)) { state.loseAnswer = null; req.socket.destroy(); return; }
      return send(200, { id: msg.id, threadId: tid, labelIds: ['SENT'] });
    }
    if ((m = p.match(/^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/))) { const msg = state.messages.get(m[1]); return msg ? send(200, msg) : send(404, { error: { message: 'Not Found' } }); }
    if (p === '/gmail/v1/users/me/messages') {
      const q = url.searchParams.get('q') || '';
      const to = q.match(/to:(\S+)/)?.[1], subj = q.match(/subject:"([^"]+)"/)?.[1], sent = /in:sent/.test(q), from = q.match(/from:(\S+)/)?.[1];
      const list = [...state.messages.values()].filter((x) => (!sent || x.labelIds.includes('SENT')) && (!to || header(x, 'To').includes(to)) && (!subj || header(x, 'Subject').includes(subj)) && (!from || header(x, 'From').includes(from)));
      return send(200, { messages: list.map((x) => ({ id: x.id, threadId: x.threadId })) });
    }
    return send(404, { error: { message: `fake Google has no ${req.method} ${p}` } });
  });
  const credential = JSON.stringify({ client_id: 'cid', client_secret: 'secret', refresh_token: refreshToken });
  return { ...s, state, email, credential, header,
    config: { calendarApi: `${s.url}/calendar/v3`, gmailApi: `${s.url}/gmail/v1` }, tokenUrl: `${s.url}/token` };
}

/** An in-memory journal and authorization with the daemon's semantics, for unit tests of actions. */
export function memoryEnv({ decide = () => 'allow', key = 'test:1', workspace } = {}) {
  const journal = new Map(), asked = [], reconciled = [];
  return {
    key, workspace, journal, asked, reconciled,
    async authorize(req) {
      asked.push(req);
      const d = decide(req);
      if (d !== 'allow') { const e = new Error(`not authorized: ${req.summary}`); e.name = 'NotAuthorized'; throw e; }
    },
    async act(kind, intent, fn, { key: k, verify } = {}) {
      const prev = journal.get(k);
      if (prev && ['succeeded', 'verified'].includes(prev.status)) return { duplicate: true, action: prev, result: prev.result };
      if (prev && ['executing', 'uncertain'].includes(prev.status)) { prev.status = 'uncertain'; const e = new Error('reconcile'); e.name = 'ReconcileRequired'; e.action = prev; throw e; }
      const a = prev || { id: `act${journal.size + 1}`, kind, intent, attempts: 0 };
      a.status = 'executing'; a.attempts++;
      journal.set(k, a);
      try { a.result = await fn(a); } catch (e) { a.status = e?.uncertain ? 'uncertain' : 'failed'; a.error = e.message; throw e; }
      a.status = 'succeeded';
      if (verify) { const v = await verify(a.result); a.status = v.verified ? 'verified' : 'succeeded'; a.evidence = v.evidence; }
      return { duplicate: false, action: a, result: a.result };
    },
    async prior(k) { return journal.get(k) || null; },
    async reconcile(id, outcome, evidence) {
      reconciled.push({ id, outcome, evidence });
      const a = [...journal.values()].find((x) => x.id === id);
      a.status = outcome === 'happened' ? 'succeeded' : outcome === 'not_happened' ? 'failed' : 'uncertain';
    },
    async verified(id, ok, evidence) {
      const a = [...journal.values()].find((x) => x.id === id);
      if (ok) { a.status = 'verified'; a.evidence = evidence; }
    },
  };
}
