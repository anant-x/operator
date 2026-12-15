// Optional cloud sync. Off unless a cloud URL + device token are set (stored under
// `operator_cloud`, never in exported settings). Only task metadata is sent:
// never API keys, page contents, or cookies. Failures queue offline and retry.
const KEY = 'operator_cloud';
const QUEUE_KEY = 'operator_sync_queue';
const MAX_QUEUE = 500;

const STATUS_MAP = {
  idle: 'queued', running: 'running', paused: 'paused', waiting_approval: 'waiting_approval',
  waiting_user_input: 'blocked', monitoring: 'running', completed: 'completed', failed: 'failed', stopped: 'cancelled',
};

export class SyncManager {
  constructor({ storage, fetchImpl = (...a) => fetch(...a), now = () => Date.now() } = {}) {
    this.storage = storage; this.fetch = fetchImpl; this.now = now;
    this._chain = Promise.resolve();
  }
  _lock(fn) { const r = this._chain.then(fn, fn); this._chain = r.catch(() => {}); return r; }
  async _get(k, d) { const o = await this.storage.get(k); return o?.[k] ?? d; }
  async config() { return this._get(KEY, null); }
  async configure({ url, token, acceptJobs = false, verify = false }) {
    if (!url) { await this.storage.remove?.(KEY); return; }
    const target = new URL(url);
    if (target.protocol !== 'https:' && !(target.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(target.hostname))) throw new Error('Use HTTPS for remote sync.');
    if (target.username || target.password || target.hash || target.search || !token) throw new Error('Enter a service URL and a device token.');
    const config = { url:target.href.replace(/\/+$/, ''), token, acceptJobs:Boolean(acceptJobs) };
    if (verify) {
      const probe = await this._req(config,'GET','/devices');
      if (probe.status !== 200 || !probe.data?.userId) throw new Error('Pairing failed. Check the service URL and device token.');
      config.queueKey = QUEUE_KEY + ':' + config.url + ':' + probe.data.userId;
    }
    await this._lock(() => this.storage.set({ [KEY]: config }));
  }
  async enabled() { const c = await this.config(); return !!(c?.url && c?.token); }

  /** Queue a task-state change (cheap, safe to call on every update). */
  async enqueueTask(task) {
    if (!task?.id) return false;
    const c = await this.config();
    if (!c?.url || !c.token) return false;
    const queueKey = c.queueKey || QUEUE_KEY;
    const body = {
      id: String(task.id), goal: String(task.goal || '').slice(0, 2000),
      status: STATUS_MAP[task.status] || 'running', projectId: task.projectId ?? null, dotId: task.dotId ?? null,
      result: task.status === 'completed' ? String(task.finalAnswer || '').slice(0, 4000) : undefined,
      error: task.status === 'failed' ? String(task.error || '').slice(0, 1000) : undefined,
    };
    return this._lock(async () => {
      const q = await this._get(queueKey, []);
      const i = q.findIndex((x) => x.body.id === body.id);          // coalesce: keep latest state per task
      const item = { body, key: `${body.id}:${body.status}`, at: this.now() };
      if (i >= 0) q[i] = item; else q.push(item);
      await this.storage.set({ [queueKey]: q.slice(-MAX_QUEUE) });
      return true;
    });
  }

  async _req(c, method, path, body, key) {
    const res = await this.fetch(c.url + path, {
      method, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + c.token, ...(key ? { 'idempotency-key': key } : {}) },
      redirect: 'error', signal: AbortSignal.timeout(15000), body: body ? JSON.stringify(body) : undefined,
    });
    let data = null; try { data = await res.json(); } catch {}
    return { status: res.status, data };
  }

  /** Push queued items. Returns {sent, remaining}. Network errors keep items; 4xx (other than 409/429) drop them. */
  async flush() {
    const c = await this.config();
    if (!c?.url || !c?.token) return { sent: 0, remaining: 0, disabled: true };
    return this._lock(async () => {
      const queueKey = c.queueKey || QUEUE_KEY;
      let q = await this._get(queueKey, []); let sent = 0;
      const keep = [];
      for (let n = 0; n < q.length; n++) {
        const it = q[n];
        try {
          let r = await this._req(c, 'POST', '/agents', it.body, it.key);          // create (idempotent)
          if (r.status === 201 || r.status === 200) {
            // POST may have replayed an older status; make sure the latest status lands.
            if (r.data?.status !== it.body.status) {
              r = await this._req(c, 'PATCH', '/agents/' + encodeURIComponent(it.body.id), { status: it.body.status, result: it.body.result, error: it.body.error });
            }
          } else if (r.status === 409) {
            // 409 → row exists already (PK) or version race: update instead
            r = await this._req(c, 'PATCH', '/agents/' + encodeURIComponent(it.body.id), { status: it.body.status, result: it.body.result, error: it.body.error });
          }
          if (r.status === 401) { keep.push(...q.slice(n)); break; }               // bad token: keep, stop
          if (r.status === 429 || r.status >= 500) { keep.push(...q.slice(n)); break; }
          sent++;                                                                    // success, or permanent 4xx → drop
        } catch {
          keep.push(...q.slice(n)); break;                                           // offline
        }
      }
      await this.storage.set({ [queueKey]: keep });
      return { sent, remaining: keep.length };
    });
  }

  async pullDots(since = 0) {
    const c = await this.config(); if (!c?.url) return null;
    const r = await this._req(c, 'GET', '/sync?since=' + since);
    return r.status === 200 ? r.data : null;
  }
}
