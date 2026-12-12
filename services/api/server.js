import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { registerJobs } from './jobs.js';
import http from 'node:http';
import crypto from 'node:crypto';
import { openDb, tx } from './db.js';

const safeEqual = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = crypto.createHash('sha256').update(a).digest(), y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y) && a.length === b.length;
};
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const now = () => Date.now();
const uid = (p) => `${p}_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
const STATES = ['queued','planning','running','waiting_approval','paused','blocked','completed','failed','cancelled'];
const TERMINAL = new Set(['completed','failed','cancelled']);
const MAX_BODY = 1_000_000;

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

export function createApi({ dbPath = ':memory:', adminKey, rateLimit = { max: 120, windowMs: 60_000 } } = {}) {
  if (!adminKey) throw new Error('adminKey required');
  const db = openDb(dbPath);
  const buckets = new Map();
  const audit = (userId, deviceId, action, target) =>
    db.prepare('INSERT INTO audit_events (user_id, device_id, action, target, at) VALUES (?,?,?,?,?)').run(userId ?? null, deviceId ?? null, action, target ?? null, now());

  function limited(key) {
    const t = now(); const b = buckets.get(key);
    if (!b || t - b.start > rateLimit.windowMs) { buckets.set(key, { start: t, n: 1 }); return false; }
    return ++b.n > rateLimit.max;
  }

  function authDevice(req) {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    if (!m) throw new HttpError(401, 'missing token');
    const d = db.prepare('SELECT id, user_id FROM devices WHERE token_hash = ? AND revoked_at IS NULL').get(sha(m[1]));
    if (!d) throw new HttpError(401, 'invalid token');
    return { deviceId: d.id, userId: d.user_id };
  }

  const j = (v) => (v === undefined || v === null ? null : JSON.stringify(v));
  const p = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
  const taskOut = (r) => r && ({ id: r.id, projectId: r.project_id, dotId: r.dot_id, goal: r.goal, status: r.status, runtime: r.runtime, result: r.result, error: r.error, checkpoint: p(r.checkpoint), version: r.version, createdAt: r.created_at, updatedAt: r.updated_at });

  const routes = [];
  const route = (method, pattern, fn) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn });

  registerJobs({ route, db, HttpError });

  // ---- admin (provisioning)
  route('POST', '/admin/devices', ({ body, admin }) => {
    if (!admin) throw new HttpError(403, 'admin key required');
    if (!body.name) throw new HttpError(400, 'name required');
    const userId = body.userId || uid('usr');
    if (!db.prepare('SELECT 1 FROM users WHERE id=?').get(userId)) db.prepare('INSERT INTO users (id,name,created_at) VALUES (?,?,?)').run(userId, body.userName || 'user', now());
    const token = 'opd_' + crypto.randomBytes(24).toString('hex');
    const id = uid('dev');
    db.prepare('INSERT INTO devices (id,user_id,name,token_hash,created_at) VALUES (?,?,?,?,?)').run(id, userId, body.name, sha(token), now());
    audit(userId, id, 'device.create', id);
    return [201, { deviceId: id, userId, token }];
  }, true);
  route('DELETE', '/admin/devices/:id', ({ params, admin }) => {
    if (!admin) throw new HttpError(403, 'admin key required');
    const r = db.prepare('UPDATE devices SET revoked_at=? WHERE id=? AND revoked_at IS NULL').run(now(), params.id);
    if (!r.changes) throw new HttpError(404, 'not found');
    audit(null, params.id, 'device.revoke', params.id);
    return [200, { ok: true }];
  }, true);

  route('GET', '/health', () => [200, { ok: true, schema: 7 }], true);

  // ---- agents/tasks
  route('POST', '/agents', ({ auth, body }) => {
    if (!body.goal || typeof body.goal !== 'string') throw new HttpError(400, 'goal required');
    const id = body.id || uid('tsk');
    const status = body.status && STATES.includes(body.status) ? body.status : 'queued';
    const t = now();
    tx(db, () => {
      db.prepare('INSERT INTO tasks (id,user_id,project_id,dot_id,goal,status,runtime,checkpoint,result,error,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, auth.userId, body.projectId ?? null, body.dotId ?? null, body.goal, status, body.runtime || 'browser', j(body.checkpoint), body.result ?? null, body.error ?? null, t, t);
      for (const dep of body.dependsOn || []) db.prepare('INSERT OR IGNORE INTO task_dependencies (task_id, depends_on) VALUES (?,?)').run(id, dep);
      db.prepare('INSERT INTO agent_events (user_id,task_id,type,data,at) VALUES (?,?,?,?,?)').run(auth.userId, id, 'created', j({ status }), t);
    });
    audit(auth.userId, auth.deviceId, 'task.create', id);
    return [201, taskOut(db.prepare('SELECT * FROM tasks WHERE id=?').get(id))];
  });
  route('GET', '/agents', ({ auth, query }) => {
    const rows = query.status
      ? db.prepare('SELECT * FROM tasks WHERE user_id=? AND status=? ORDER BY updated_at DESC LIMIT 200').all(auth.userId, query.status)
      : db.prepare('SELECT * FROM tasks WHERE user_id=? ORDER BY updated_at DESC LIMIT 200').all(auth.userId);
    return [200, { tasks: rows.map(taskOut) }];
  });
  route('GET', '/agents/:id', ({ auth, params }) => {
    const r = db.prepare('SELECT * FROM tasks WHERE id=? AND user_id=?').get(params.id, auth.userId);
    if (!r) throw new HttpError(404, 'not found');
    return [200, taskOut(r)];
  });
  route('PATCH', '/agents/:id', ({ auth, params, body }) => {
    const r = db.prepare('SELECT * FROM tasks WHERE id=? AND user_id=?').get(params.id, auth.userId);
    if (!r) throw new HttpError(404, 'not found');
    if (body.version !== undefined && body.version !== r.version) throw new HttpError(409, 'version conflict');
    if (TERMINAL.has(r.status) && body.status && body.status !== r.status) throw new HttpError(409, `task is ${r.status}`);
    if (r.status === 'waiting_approval' && body.status === 'completed') throw new HttpError(409, 'cannot complete while waiting approval');
    if (body.status && !STATES.includes(body.status)) throw new HttpError(400, 'bad status');
    const t = now();
    tx(db, () => {
      db.prepare('UPDATE tasks SET status=?, result=?, error=?, checkpoint=?, version=version+1, updated_at=? WHERE id=?')
        .run(body.status ?? r.status, body.result ?? r.result, body.error ?? r.error, body.checkpoint !== undefined ? j(body.checkpoint) : r.checkpoint, t, r.id);
      db.prepare('INSERT INTO agent_events (user_id,task_id,type,data,at) VALUES (?,?,?,?,?)').run(auth.userId, r.id, 'updated', j({ from: r.status, to: body.status ?? r.status }), t);
    });
    return [200, taskOut(db.prepare('SELECT * FROM tasks WHERE id=?').get(r.id))];
  });
  route('GET', '/agents/:id/events', ({ auth, params, query }) => {
    if (!db.prepare('SELECT 1 FROM tasks WHERE id=? AND user_id=?').get(params.id, auth.userId)) throw new HttpError(404, 'not found');
    const rows = db.prepare('SELECT id,type,data,at FROM agent_events WHERE task_id=? AND user_id=? AND id>? ORDER BY id LIMIT 500').all(params.id, auth.userId, Number(query.after) || 0);
    return [200, { events: rows.map((e) => ({ id: e.id, type: e.type, data: p(e.data), at: e.at })) }];
  });
  route('POST', '/agents/:id/events', ({ auth, params, body }) => {
    if (!db.prepare('SELECT 1 FROM tasks WHERE id=? AND user_id=?').get(params.id, auth.userId)) throw new HttpError(404, 'not found');
    if (!body.type) throw new HttpError(400, 'type required');
    db.prepare('INSERT INTO agent_events (user_id,task_id,type,data,at) VALUES (?,?,?,?,?)').run(auth.userId, params.id, String(body.type).slice(0, 64), j(body.data), now());
    return [201, { ok: true }];
  });

  // ---- dots & memory (upsert, last-writer-wins by updatedAt)
  route('PUT', '/dots/:id', ({ auth, params, body }) => {
    if (!body.name) throw new HttpError(400, 'name required');
    const t = body.updatedAt || now();
    const cur = db.prepare('SELECT updated_at FROM dots WHERE user_id=? AND id=?').get(auth.userId, params.id);
    if (cur && cur.updated_at > t) return [200, { ok: true, ignored: 'stale' }];
    db.prepare('INSERT INTO dots (id,user_id,name,body,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(user_id,id) DO UPDATE SET name=excluded.name, body=excluded.body, updated_at=excluded.updated_at')
      .run(params.id, auth.userId, body.name, j(body.body || {}), t);
    return [200, { ok: true }];
  });
  route('GET', '/dots', ({ auth }) => [200, { dots: db.prepare('SELECT id,name,body,updated_at FROM dots WHERE user_id=?').all(auth.userId).map((d) => ({ id: d.id, name: d.name, body: p(d.body), updatedAt: d.updated_at })) }]);
  route('DELETE', '/dots/:id', ({ auth, params }) => { db.prepare('DELETE FROM dots WHERE user_id=? AND id=?').run(auth.userId, params.id); return [200, { ok: true }]; });

  route('PUT', '/memory/:id', ({ auth, params, body }) => {
    if (!body.content || !body.type) throw new HttpError(400, 'type and content required');
    // With updatedAt (the time of the edit on the device that made it), the newest edit wins and
    // a copy that is not newer is ignored, so devices that pull and push the same record don't loop.
    const edited = Number.isFinite(body.updatedAt) ? Math.min(body.updatedAt, now() + 60000) : null;
    const cur = edited !== null ? db.prepare('SELECT updated_at FROM memories WHERE user_id=? AND id=?').get(auth.userId, params.id) : null;
    if (cur && cur.updated_at >= edited) return [200, { ok: true, ignored: 'stale' }];
    const t = edited ?? now();
    db.prepare(`INSERT INTO memories (id,user_id,type,content,confidence,scope,provenance,expires_at,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(user_id,id) DO UPDATE SET type=excluded.type, content=excluded.content, confidence=excluded.confidence, scope=excluded.scope, provenance=excluded.provenance, expires_at=excluded.expires_at, status=excluded.status, updated_at=excluded.updated_at`)
      .run(params.id, auth.userId, body.type, String(body.content).slice(0, 4000), body.confidence ?? null, body.scope ?? null, j(body.provenance), body.expiresAt ?? null, body.status || 'active', t, t);
    return [200, { ok: true }];
  });
  route('GET', '/memory', ({ auth, query }) => {
    const rows = db.prepare("SELECT * FROM memories WHERE user_id=? AND status='active' AND (expires_at IS NULL OR expires_at>?) ORDER BY updated_at DESC LIMIT 500").all(auth.userId, now());
    const q = (query.q || '').toLowerCase();
    return [200, { memories: rows.filter((m) => !q || m.content.toLowerCase().includes(q)).map((m) => ({ id: m.id, type: m.type, content: m.content, confidence: m.confidence, scope: m.scope, provenance: p(m.provenance), updatedAt: m.updated_at })) }];
  });
  route('DELETE', '/memory/:id', ({ auth, params }) => { db.prepare("UPDATE memories SET status='deleted', updated_at=? WHERE user_id=? AND id=?").run(now(), auth.userId, params.id); audit(auth.userId, auth.deviceId, 'memory.delete', params.id); return [200, { ok: true }]; });

  // ---- approvals
  route('POST', '/approvals', ({ auth, body }) => {
    if (!body.taskId || !body.reason) throw new HttpError(400, 'taskId and reason required');
    const id = body.id || uid('apr');
    db.prepare('INSERT INTO approvals (id,user_id,task_id,reason,risk_level,status,created_at) VALUES (?,?,?,?,?,?,?)').run(id, auth.userId, body.taskId, body.reason, body.riskLevel || 'medium', 'pending', now());
    return [201, { id, status: 'pending' }];
  });
  route('GET', '/approvals', ({ auth, query }) => [200, { approvals: db.prepare('SELECT * FROM approvals WHERE user_id=? AND status=? ORDER BY created_at DESC LIMIT 100').all(auth.userId, query.status || 'pending') }]);
  route('POST', '/approvals/:id/decision', ({ auth, params, body }) => {
    if (!['approved', 'rejected'].includes(body.decision)) throw new HttpError(400, 'decision must be approved|rejected');
    const r = db.prepare("UPDATE approvals SET status=?, decided_at=? WHERE id=? AND user_id=? AND status='pending'").run(body.decision, now(), params.id, auth.userId);
    if (!r.changes) throw new HttpError(409, 'not pending or not found');
    audit(auth.userId, auth.deviceId, 'approval.' + body.decision, params.id);
    return [200, { ok: true }];
  });

  // ---- sync pull: everything changed since cursor
  route('GET', '/sync', ({ auth, query }) => {
    const since = Number(query.since) || 0;
    const changes = db.prepare('SELECT * FROM sync_changes WHERE user_id=? AND seq>? ORDER BY seq LIMIT 500').all(auth.userId, since);
    const latest = new Map(changes.map(c => [c.kind + ':' + c.entity_id, c]));
    const out = { cursor: changes.at(-1)?.seq ?? since, tasks: [], dots: [], memories: [] };
    for (const c of latest.values()) {
      if (c.deleted) {
        out[c.kind].push({ id: c.entity_id, status: 'deleted' });
      } else if (c.kind === 'tasks') {
        out.tasks.push(taskOut(db.prepare('SELECT * FROM tasks WHERE user_id=? AND id=?').get(auth.userId, c.entity_id)));
      } else if (c.kind === 'dots') {
        const d = db.prepare('SELECT * FROM dots WHERE user_id=? AND id=?').get(auth.userId, c.entity_id);
        out.dots.push(d ? { id: d.id, name: d.name, body: p(d.body), updatedAt: d.updated_at } : { id: c.entity_id, status: 'deleted' });
      } else {
        const m = db.prepare('SELECT id,type,content,status,confidence,provenance,updated_at FROM memories WHERE user_id=? AND id=?').get(auth.userId, c.entity_id);
        if (m) out.memories.push({ ...m, provenance: p(m.provenance) });
      }
    }
    return [200, out];
  });

  async function readBody(req) {
    let size = 0; const chunks = [];
    for await (const c of req) { size += c.length; if (size > MAX_BODY) throw new HttpError(413, 'body too large'); chunks.push(c); }
    if (!chunks.length) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'invalid json'); }
  }

  async function handler(req, res) {
    const send = (status, body) => { const s = JSON.stringify(body); res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s), 'x-content-type-options': 'nosniff' }); res.end(s); };
    try {
      const url = new URL(req.url, 'http://x');
      const assets = { '/': ['index.html','text/html'], '/dashboard.css': ['dashboard.css','text/css'], '/dashboard.js': ['dashboard.js','text/javascript'] };
      if (req.method === 'GET' && Object.hasOwn(assets, url.pathname)) {
        const [file,type] = assets[url.pathname];
        const asset = readFileSync(new URL('../../apps/web/' + file, import.meta.url));
        res.writeHead(200, { 'content-type': type, 'cache-control':'no-store', 'content-security-policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'", 'x-content-type-options':'nosniff' });
        return res.end(asset);
      }
      const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname.replace(/^\/api\/v1(?=\/)/, '')));
      if (!r) throw new HttpError(404, 'no such route');
      const params = r.re.exec(url.pathname.replace(/^\/api\/v1(?=\/)/, '')).groups || {};
      const query = Object.fromEntries(url.searchParams);
      const isPublicOrAdmin = r.pub === true;
      const admin = safeEqual(req.headers['x-admin-key'], adminKey);
      let auth = null;
      if (!isPublicOrAdmin) auth = authDevice(req);
      if (limited(auth ? auth.deviceId : (req.socket.remoteAddress || 'ip'))) throw new HttpError(429, 'rate limited');
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};
      const suppliedKey = req.headers['idempotency-key'];
      const idem = suppliedKey && auth ? JSON.stringify([auth.deviceId,req.method,url.pathname,suppliedKey]) : null;
      if (auth && idem && req.method === 'POST') {
        const hit = db.prepare('SELECT status, body FROM idempotency WHERE user_id=? AND key=?').get(auth.userId, idem);
        if (hit) { res.setHeader?.('x-idempotent-replay', 'true'); const s = hit.body; res.writeHead(hit.status, { 'content-type': 'application/json', 'x-idempotent-replay': 'true' }); return res.end(s); }
      }
      const [status, out] = r.fn({ auth, body, params, query, admin });
      if (auth && idem && req.method === 'POST' && status < 500) {
        db.prepare('INSERT OR IGNORE INTO idempotency (user_id,key,status,body,created_at) VALUES (?,?,?,?,?)').run(auth.userId, idem, status, JSON.stringify(out), now());
      }
      send(status, out);
    } catch (e) {
      if (e instanceof HttpError) return send(e.status, { error: e.message });
      if (/UNIQUE|PRIMARY KEY/i.test(String(e?.message))) return send(409, { error: 'already exists' });
      console.error('api error', e);
      send(500, { error: 'internal error' });
    }
  }

  // mark public/admin routes
  for (const r of routes) r.pub = false;
  for (const r of routes) if (/admin|health/.test(r.re.source)) r.pub = true;

  const server = http.createServer(handler);
  return { server, db, listen: (port = 0, host = '127.0.0.1') => new Promise((ok,fail) => server.once('error',fail).listen(port, host, () => ok(server.address().port))), close: () => new Promise((ok) => { server.close(() => { db.close(); ok(); }); server.closeAllConnections?.(); }) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const key = process.env.OPERATOR_ADMIN_KEY;
  if (!key) { console.error('Set OPERATOR_ADMIN_KEY'); process.exit(1); }
  const api = createApi({ dbPath: process.env.OPERATOR_DB || './operator.db', adminKey: key });
  api.listen(Number(process.env.PORT) || 8787, process.env.OPERATOR_HOST || '127.0.0.1').then((p) => console.log('Operator API on http://127.0.0.1:' + p));
}
