#!/usr/bin/env node
// v18 reliability evaluation: an accelerated multi-day workload with faults, on Operator's real
// machinery, with ground truth.
//
//   node scripts/evaluate-v18.mjs [--days 7] [--day-seconds 12] [--out DIR]
//
// CONTROLLED, NOT LIVE. Everything Operator runs is real: operatord, its supervisor, the worker
// library (leases, heartbeats, the journal, reconciliation, recovery), and the provider router with
// the real OpenAI-compatible adapter, error classification and model registry. The outside world
// is local and fake: two model providers ("alpha" and "beta", which answer arithmetic so every
// answer can be checked) and a message outbox (which records every message it receives, so a
// duplicate or a missing message is seen). No account of the owner's is used.
//
// ACCELERATED. Each simulated day lasts --day-seconds of real time. Operator's waits are scaled
// down to match (the router's clock runs SPEED times faster, so a provider's 60 s cool-down takes
// 6 s; retry waits are divided by SPEED): this measures whether Operator gets there, not how long
// a real day takes.
//
// The workload: each day, research tasks (a model call whose answer is checked) and send tasks (a
// consequential action with an idempotency key, verified in the outbox). The faults, one or two a
// day: a worker process killed, the daemon killed mid-send, a provider rate-limiting, the network
// down, a model retired by its provider, a provider answering garbage, the machine asleep (every
// Operator process stopped with SIGSTOP), and a provider refusing the key.
//
// Reported: completion rate, verified success, false completions, recovery success, time to
// recover from each fault (and the mean), duplicate and missing side effects, crashes (injected
// and unplanned), unresolved failures, model calls and cost at the prices set for the simulated
// models, and peak memory of Operator's processes. Exits 1 on a false completion, a duplicate or
// missing message, an unplanned crash, an unresolved task or a fault not recovered from.
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp as mkdtempP, rm as rmP, writeFile as writeFileP, mkdir as mkdirP } from 'node:fs/promises';
import { tmpdir, platform, arch, cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const argv = process.argv.slice(2);
const opt = (n, d) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : d);
const SPEED = 10;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);
const r3 = (x) => (x == null ? null : Math.round(x * 1000) / 1000);
const keyFor = (name) => ['eval', 'key', name].join('-'); // a stand-in, built at run time
const PRICES = { 'alpha-large': { input: 3, output: 15 }, 'alpha-large-2': { input: 3, output: 15 }, 'beta-small': { input: 0.5, output: 2 } };

// ---------------------------------------------------------------------------------------------
// Worker mode: run by operatord's supervisor (workers.json), like Operator's agent host.
// ---------------------------------------------------------------------------------------------
async function workerMain() {
  const env = process.env;
  const { DaemonClient, Worker } = await import('../packages/daemon-client/index.js');
  const { Router, ModelRegistry, openaiAdapter } = await import('../packages/providers/index.js');
  const { watchParent } = await import('../apps/core/host.js');
  const WORLD = env.EVAL_WORLD;
  const start = Date.now();
  const now = () => start + (Date.now() - start) * SPEED; // Operator's waits, accelerated
  const client = await new DaemonClient({ socket: env.OPERATOR_DAEMON_SOCKET, tokenFile: env.OPERATOR_DAEMON_TOKEN_FILE, client: { name: env.OPERATOR_SUPERVISED } }).open();
  const provider = (name) => ({ trust: 'personal', prices: PRICES, adapter: openaiAdapter({ apiKey: keyFor(name), baseURL: `${WORLD}/p/${name}/v1`, name }) });
  const router = new Router({
    now, daemon: client,
    registry: new ModelRegistry({ file: join(env.EVAL_HOME, 'models.json'), now }),
    providers: { alpha: provider('alpha'), beta: provider('beta') },
    routes: { reasoning: [['alpha', 'alpha-large'], ['beta', 'beta-small']] },
  });
  const getJson = async (path) => (await fetch(`${WORLD}${path}`)).json();
  const sentCount = async (key) => (await getJson(`/outbox/sent?key=${encodeURIComponent(key)}`)).count;

  async function research(ctx) {
    const { id, a, b } = ctx.task.input;
    const res = await router.chat({ route: 'reasoning', taskId: ctx.task.id, persist: false, messages: [{ role: 'user', content: `Compute: ${id} ${a} + ${b}` }] });
    const m = /RESULT (\S+) = (-?\d+)/.exec(res.text || '');
    // The check a real task does against its source: the answer must be the one asked for.
    if (!m || m[1] !== id || Number(m[2]) !== a + b) throw Object.assign(Error(`the answer did not check out: ${String(res.text).slice(0, 80)}`), { kind: 'server' });
    return { result: { value: Number(m[2]), provider: res.provider, model: res.model, cost_usd: res.costUsd ?? 0, tokens: (res.usage?.inputTokens || 0) + (res.usage?.outputTokens || 0) }, verified: true };
  }

  async function send(ctx) {
    const { key, to } = ctx.task.input;
    // An earlier attempt whose outcome is unknown is settled from the outbox, never guessed.
    for (const a of await ctx.uncertainActions()) {
      const n = await sentCount(a.idempotency_key);
      await ctx.reconcile(a.id, n > 0 ? 'happened' : 'not_happened', `the outbox shows ${n}`);
    }
    const act = () => ctx.act('message.send', { to }, async () => {
      try {
        const r = await fetch(`${WORLD}/outbox/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key, to }) });
        if (!r.ok) throw Object.assign(Error(`the outbox answered ${r.status}`), { kind: 'server' });
        return await r.json();
      } catch (e) {
        if (e.kind) throw e;
        // Refused before anything was sent: a plain network failure. Anything else (a reset, no
        // answer) may have happened after the outbox took the message: uncertain.
        const refused = e?.cause?.code === 'ECONNREFUSED';
        throw Object.assign(Error(refused ? 'the outbox could not be reached' : 'the outbox did not answer after the message was handed over', { cause: e }), { kind: 'network', uncertain: !refused });
      }
    }, { key, verify: async () => { const n = await sentCount(key); return { verified: n > 0, evidence: `the outbox shows ${n}` }; } });
    let r;
    try { r = await act(); } catch (e) {
      if (e.name !== 'ReconcileRequired') throw e;
      const n = await sentCount(key);
      await ctx.reconcile(e.action.id, n > 0 ? 'happened' : 'not_happened', `the outbox shows ${n}`);
      r = await act();
    }
    return { result: { duplicate: r.duplicate, message_id: r.result?.id ?? null }, verified: true };
  }

  const worker = await new Worker(client, {
    name: env.OPERATOR_SUPERVISED, kinds: ['eval-research', 'eval-send'], capacity: 3, leaseMs: 6000,
    retryDelay: (r) => (r.retryInMs ? Math.max(500, Math.round(r.retryInMs / SPEED)) : null),
    handler: (ctx) => (ctx.task.kind === 'eval-send' ? send(ctx) : research(ctx)),
  }).start();
  let stopping = false;
  const shutdown = async () => { if (stopping) return; stopping = true; await worker.stop({ graceMs: 1000 }); process.exit(0); };
  process.once('SIGTERM', shutdown);
  watchParent(() => shutdown(), { parent: Number(env.OPERATOR_DAEMON_PID) || process.ppid, everyMs: 500 });
}

// ---------------------------------------------------------------------------------------------
// The world: two model providers and a message outbox, with switchable faults.
// ---------------------------------------------------------------------------------------------
function startWorld() {
  const w = {
    down: false,
    // A model call takes 300-700 ms and a message 200 ms, so work is in flight when a fault hits.
    providers: { alpha: { mode: 'ok', retired: false, calls: {} }, beta: { mode: 'ok', retired: false, calls: {} } },
    outbox: { mode: 'ok', delayMs: 200, counts: new Map(), received: 0, lost: 0 },
  };
  const count = (p, what) => { w.providers[p].calls[what] = (w.providers[p].calls[what] || 0) + 1; };
  const json = (res, status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
  const server = createServer(async (req, res) => {
    if (w.down) return req.socket.destroy(); // no network
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://world');
    const body = raw ? JSON.parse(raw) : {};
    const pm = /^\/p\/(alpha|beta)\/v1\/chat\/completions$/.exec(url.pathname);
    if (pm) {
      const name = pm[1], p = w.providers[name];
      if (req.headers.authorization !== `Bearer ${keyFor(name)}` || p.mode === 'unauthorized') {
        count(name, 'refused_key');
        return json(res, 401, { error: { message: 'Incorrect API key provided. The key has expired.', type: 'invalid_request_error', code: 'invalid_api_key' } });
      }
      if (p.mode === 'rate_limited') { count(name, 'rate_limited'); return json(res, 429, { error: { message: 'Rate limit reached for requests', type: 'requests', code: 'rate_limit_exceeded' } }, { 'retry-after': '20' }); }
      if (p.retired && body.model === `${name}-large`) {
        count(name, 'retired_model');
        return json(res, 404, { error: { message: `The model \`${body.model}\` has been retired. Please use ${name}-large-2 instead.`, type: 'invalid_request_error', code: 'model_not_found' } });
      }
      if (p.mode === 'malformed') { count(name, 'malformed'); res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html><body>Service temporarily unavailable</body></html>'); }
      await sleep(300 + Math.floor(Math.random() * 400));
      const content = body.messages?.at(-1)?.content;
      const said = Array.isArray(content) ? content.map((c) => c?.text || '').join(' ') : String(content || '');
      const q = /Compute: (\S+) (-?\d+) \+ (-?\d+)/.exec(said);
      count(name, 'answered');
      const text = q ? `RESULT ${q[1]} = ${Number(q[2]) + Number(q[3])}` : 'I can only compute.';
      return json(res, 200, { id: 'c', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 } });
    }
    if (url.pathname === '/outbox/send' && req.method === 'POST') {
      if (w.outbox.mode === 'refuse') return req.socket.destroy();
      w.outbox.counts.set(body.key, (w.outbox.counts.get(body.key) || 0) + 1);
      const n = ++w.outbox.received;
      if (w.outbox.delayMs) await sleep(w.outbox.delayMs);
      // Lossy: every other message is delivered but its answer is lost on the way back.
      if (w.outbox.mode === 'lossy' && n % 2 === 0) { w.outbox.lost++; return req.socket.destroy(); }
      return json(res, 200, { id: `m-${n}` });
    }
    if (url.pathname === '/outbox/sent') return json(res, 200, { count: w.outbox.counts.get(url.searchParams.get('key')) || 0 });
    json(res, 404, { error: { message: 'not found' } });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ w, server, url: `http://127.0.0.1:${server.address().port}` })));
}

// ---------------------------------------------------------------------------------------------
// The evaluation.
// ---------------------------------------------------------------------------------------------
async function main() {
  const { startDaemon } = await import('../tests/helpers/daemon.js');
  const DAYS = Number(opt('days', 7)), DAY_MS = Number(opt('day-seconds', 12)) * 1000, OUT = opt('out', null);
  const home = await mkdtempP(join(tmpdir(), 'op-eval18-'));
  const { w, server, url } = await startWorld();
  const workerSpec = (name) => ({ name, command: process.execPath, args: [SELF, '--worker'], env: { EVAL_WORLD: url, EVAL_HOME: home }, restart: 'always', max_restarts: 50 });
  const d = await startDaemon({ workers: [workerSpec('eval-worker-1'), workerSpec('eval-worker-2')] });
  const owner = await d.client('owner', 'evaluator');
  const t0 = Date.now();
  const log = (msg) => process.stderr.write(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}\n`);

  // Ground truth for every task created.
  const truth = new Map(); // task id -> {kind, value?|key?, day, probe}
  let seq = 0;
  async function research(day, probe = false) {
    const id = `q${++seq}`, a = 1000 + seq * 7, b = seq * 13;
    const t = await owner.call('task.create', { kind: 'eval-research', goal: `research ${id}`, input: { id, a, b }, max_attempts: 3 }, { retry: true });
    truth.set(t.id, { kind: 'research', value: a + b, day, probe });
    return t.id;
  }
  async function send(day, probe = false) {
    const key = `msg-${++seq}`;
    const t = await owner.call('task.create', { kind: 'eval-send', goal: `send ${key}`, input: { key, to: 'mira' }, max_attempts: 3 }, { retry: true });
    truth.set(t.id, { kind: 'send', key, day, probe });
    return t.id;
  }

  // Memory and process starts: sampled every second while the daemon answers.
  const LINUX = platform() === 'linux';
  const rssMb = (pid) => {
    try {
      if (LINUX) return (Number(readFileSync(`/proc/${pid}/statm`, 'utf8').split(' ')[1]) * 4096) / 2 ** 20;
      return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim()) / 1024;
    } catch { return 0; }
  };
  const mem = { peak_total_mb: 0, peak: {}, first: null, last: null };
  const workerPids = new Set();
  let paused = false;
  let workers = [];
  const sampler = setInterval(async () => {
    if (paused) return;
    try { workers = (await owner.call('process.list', {}, { timeoutMs: 2000 })).filter((p) => p.status === 'running'); } catch { /* restarting */ }
    for (const p of workers) workerPids.add(p.pid);
    const daemon = rssMb(d.pid);
    const ws = workers.map((p) => rssMb(p.pid));
    const total = daemon + ws.reduce((s, x) => s + x, 0);
    mem.peak.operatord = Math.max(mem.peak.operatord || 0, daemon);
    mem.peak.worker = Math.max(mem.peak.worker || 0, ...ws, 0);
    mem.peak_total_mb = Math.max(mem.peak_total_mb, total);
    if (!mem.first && total) mem.first = total;
    if (total) mem.last = total;
  }, 1000);

  // Faults: each records when it began and ended; recovery is when a probe task created at the
  // end of the fault (or right after a crash) completes and checks out.
  const faults = [];
  let injectedCrashes = 0;
  // Each fault gets probe tasks created as it begins (after a crash, once the crash happened), so
  // they run into it; recovery is when they have all completed and checked out.
  async function fault(day, name, kind, start, end = async () => {}, { holdMs = 0, probes = ['research', 'send'] } = {}) {
    const f = { day, name, kind, started_ms: Date.now() - t0 };
    log(`day ${day}: ${name}`);
    const at = {};
    await start(at); // a crash fault sets at.hit to when the process died
    f.hit_ms = at.hit ? at.hit - t0 : f.started_ms;
    const ids = [];
    for (const p of probes) ids.push(await (p === 'send' ? send(day, true) : research(day, true)));
    if (holdMs) await sleep(holdMs);
    await end();
    f.ended_ms = Date.now() - t0;
    f.probe_ids = ids;
    faults.push(f);
  }
  const killOneWorker = async () => {
    const p = (await owner.call('process.list', {})).find((x) => x.status === 'running');
    if (p) { process.kill(p.pid, 'SIGKILL'); injectedCrashes++; }
  };
  const operatorPids = async () => [d.pid, ...(await owner.call('process.list', {})).filter((p) => p.status === 'running').map((p) => p.pid)];

  const schedule = {
    2: [async () => fault(2, 'a worker process is killed (SIGKILL) while it runs tasks', 'worker_crash', killOneWorker),
      async () => fault(2, 'alpha rate-limits every request (429, Retry-After 20 s)', 'rate_limit', () => { w.providers.alpha.mode = 'rate_limited'; }, () => { w.providers.alpha.mode = 'ok'; }, { holdMs: 3000, probes: ['research'] })],
    3: [async () => fault(3, 'the daemon is killed (SIGKILL) while messages are being sent, and started again 2 s later', 'daemon_crash', async (at) => {
      w.outbox.delayMs = 1500;
      await send(3); await send(3); await send(3);
      await sleep(600);
      await d.kill(); injectedCrashes++; at.hit = Date.now();
      await sleep(2000);
      await d.restart();
      w.outbox.delayMs = 200;
    })],
    4: [async () => fault(4, 'the network is down for 5 s', 'network', () => { w.down = true; }, () => { w.down = false; }, { holdMs: 5000 }),
      async () => fault(4, 'the outbox loses every other answer after taking the message', 'lost_answers', () => { w.outbox.mode = 'lossy'; }, async () => { for (let i = 0; i < 4; i++) await send(4); await sleep(3000); w.outbox.mode = 'ok'; }, { probes: ['send'] })],
    5: [async () => fault(5, 'alpha retires alpha-large (404, naming alpha-large-2 as its replacement)', 'retired_model', () => { w.providers.alpha.retired = true; }, async () => {}, { probes: ['research'] }),
      async () => fault(5, 'alpha answers with an HTML page instead of JSON for 3 s', 'malformed', () => { w.providers.alpha.mode = 'malformed'; }, () => { w.providers.alpha.mode = 'ok'; }, { holdMs: 3000, probes: ['research'] })],
    6: [async () => fault(6, 'the machine sleeps for 8 s: every Operator process is stopped (SIGSTOP), then resumed', 'sleep', async () => {
      const pids = await operatorPids();
      paused = true; // the owner is not creating tasks either: the machine is asleep
      for (const p of pids) process.kill(p, 'SIGSTOP');
      await sleep(8000);
      for (const p of pids) process.kill(p, 'SIGCONT');
      paused = false;
    })],
    7: [async () => fault(7, 'alpha refuses the key (401: expired); only the owner can renew it', 'key_refused', () => { w.providers.alpha.mode = 'unauthorized'; }, async () => {}, { probes: ['research'] }),
      async () => fault(7, 'a worker process is killed again', 'worker_crash', killOneWorker)],
  };

  // Each day: 15 tasks (10 research, 5 sends) spread evenly through it, and that day's faults at a
  // third and at two thirds of it, while the tasks keep coming.
  for (let day = 1; day <= DAYS; day++) {
    const dayStart = Date.now();
    log(`day ${day}`);
    const workload = (async () => {
      for (let i = 0; i < 15; i++) {
        const at = dayStart + (i * DAY_MS) / 15;
        while (Date.now() < at || paused) await sleep(50);
        await (i % 3 === 2 ? send(day) : research(day));
      }
    })();
    const injected = (async () => {
      for (const [i, f] of (schedule[day] || []).entries()) {
        const at = dayStart + ((i + 1) * DAY_MS) / 3;
        while (Date.now() < at) await sleep(50);
        await f();
      }
    })();
    await Promise.all([workload, injected]);
    const rest = DAY_MS - (Date.now() - dayStart);
    if (rest > 0) await sleep(rest);
  }

  // Drain: every task reaches an end state, or the run says which did not.
  log('waiting for the remaining tasks');
  const ids = [...truth.keys()];
  const drainEnd = Date.now() + 120000;
  let tasks = [];
  for (;;) {
    tasks = [];
    for (let i = 0; i < ids.length; i += 100) tasks.push(...(await owner.call('task.wait', { ids: ids.slice(i, i + 100), wait_ms: 1000 })).tasks);
    if (tasks.every((t) => ['completed', 'failed', 'cancelled'].includes(t.status)) || Date.now() > drainEnd) break;
    await sleep(1000);
  }
  clearInterval(sampler);
  const byId = new Map(tasks.map((t) => [t.id, t]));

  const retries = await owner.call('event.list', { types: ['task.retry_scheduled'], limit: 5000 }).catch(() => []);
  const retried = new Set(retries.map((e) => e.task_id || e.data?.task_id).filter(Boolean));
  // Recovery time per fault: when its probes completed (from the task's own timestamps).
  for (const f of faults) {
    const probes = f.probe_ids.map((id) => byId.get(id));
    const ok = probes.every((t) => t?.status === 'completed');
    const doneAt = Math.max(...probes.map((t) => Number(t?.finished_at || t?.updated_at || 0)));
    const began = t0 + f.hit_ms, ended = t0 + f.ended_ms;
    f.recovered = ok;
    // Seconds after the fault ended until its probes had completed (0: Operator kept working through it).
    f.recovered_after_end_s = ok && doneAt ? r1(Math.max(0, doneAt - ended) / 1000) : null;
    f.fault_lasted_s = r1((f.ended_ms - f.started_ms) / 1000);
    // Tasks created before it began and not yet finished: the work it caught.
    f.tasks_open_when_it_began = tasks.filter((t) => t.created_at <= began && (!t.finished_at || t.finished_at > began)).length;
    f.tasks_retried = tasks.filter((t) => t.created_at <= ended && (!t.finished_at || t.finished_at > began) && ((t.attempts || 0) > 1 || retried.has(t.id))).length;
    delete f.probe_ids;
  }

  // Ground truth.
  const journal = await owner.call('journal.list', { limit: 5000 });
  const rows = [];
  for (const [id, g] of truth) {
    const t = byId.get(id);
    const row = { id, kind: g.kind, day: g.day, probe: g.probe, status: t?.status, attempts: t?.attempts, error: t?.error || null };
    if (g.kind === 'research') row.correct = t?.status === 'completed' && t.result?.value === g.value;
    else {
      row.outbox_count = w.outbox.counts.get(g.key) || 0;
      row.correct = t?.status === 'completed' && row.outbox_count === 1;
      row.actions = journal.filter((a) => a.task_id === id).map((a) => a.status);
    }
    row.affected = (t?.attempts || 0) > 1 || retried.has(id) || (row.actions || []).some((s) => s !== 'succeeded') || Boolean(t?.result?.duplicate);
    if (t?.result) { row.cost_usd = t.result.cost_usd || 0; row.tokens = t.result.tokens || 0; row.provider = t.result.provider; row.model = t.result.model; }
    rows.push(row);
  }
  const created = rows.length;
  const completed = rows.filter((r) => r.status === 'completed');
  const correct = rows.filter((r) => r.correct);
  const falseCompletions = completed.filter((r) => !r.correct);
  const sends = rows.filter((r) => r.kind === 'send');
  const duplicates = sends.filter((r) => r.outbox_count > 1);
  const missing = sends.filter((r) => r.status === 'completed' && r.outbox_count === 0);
  const affected = rows.filter((r) => r.affected);
  const unresolved = rows.filter((r) => !r.correct);
  const expectedStarts = 2 + 2 /* the daemon's restart starts both again */ + faults.filter((f) => f.kind === 'worker_crash').length;
  const unplanned = Math.max(0, workerPids.size - expectedStarts);
  const calls = Object.fromEntries(Object.entries(w.providers).map(([k, p]) => [k, p.calls]));
  const recovered = faults.filter((f) => f.recovered);
  const ttr = recovered.map((f) => f.recovered_after_end_s).filter((x) => x != null);
  const blocked = await owner.call('event.list', { types: ['provider.model_unavailable', 'provider.unusable'], limit: 100 }).catch(() => []);

  const report = {
    kind: 'controlled, accelerated simulation (local fake providers and outbox; no live accounts)',
    simulated_days: DAYS, real_seconds: r1((Date.now() - t0) / 1000), speed: `${DAY_MS / 1000} s per simulated day; Operator's waits divided by ${SPEED}`,
    machine: { platform: platform(), arch: arch(), cpus: cpus().length, memory_gb: r1(totalmem() / 2 ** 30), node: process.version },
    tasks: { created, completed: completed.length, failed: rows.filter((r) => r.status === 'failed').length, not_finished: rows.filter((r) => !['completed', 'failed', 'cancelled'].includes(r.status)).length },
    completion_rate: r3(completed.length / created),
    verified_success_rate: r3(correct.length / created),
    false_completions: falseCompletions.length,
    recovery: { tasks_affected_by_a_fault: affected.length, recovered: affected.filter((r) => r.correct).length, rate: affected.length ? r3(affected.filter((r) => r.correct).length / affected.length) : null },
    faults,
    mean_time_to_recover_s: ttr.length ? r1(ttr.reduce((s, x) => s + x, 0) / ttr.length) : null,
    side_effects: { messages_sent: sends.length, duplicates: duplicates.length, missing: missing.length, answers_lost_by_the_outbox: w.outbox.lost },
    crashes: { injected: injectedCrashes, worker_processes_started: workerPids.size, expected_starts: expectedStarts, unplanned },
    unresolved: unresolved.map((r) => ({ id: r.id, kind: r.kind, status: r.status, error: r.error })),
    model_calls: calls,
    model_cost: { usd: Number(rows.reduce((s, r) => s + (r.cost_usd || 0), 0).toFixed(6)), tokens: rows.reduce((s, r) => s + (r.tokens || 0), 0), prices_per_million_tokens: PRICES, note: 'prices set for the simulated models; refused and failed calls are not charged' },
    provider_notices: blocked.map((e) => ({ type: e.type, ...e.data })),
    memory_mb: { peak_total: r1(mem.peak_total_mb), peak_operatord: r1(mem.peak.operatord), peak_worker: r1(mem.peak.worker), first_sample_total: r1(mem.first), last_sample_total: r1(mem.last) },
    tasks_detail: rows,
  };
  report.ok = report.false_completions === 0 && duplicates.length === 0 && missing.length === 0 && unplanned === 0 && unresolved.length === 0 && faults.every((f) => f.recovered);

  await d.stop();
  server.close();
  await rmP(home, { recursive: true, force: true });
  if (OUT) {
    await mkdirP(OUT, { recursive: true });
    await writeFileP(join(OUT, 'evaluation-v18.json'), JSON.stringify(report, null, 2) + '\n');
    await writeFileP(join(OUT, 'evaluation-v18.md'), markdown(report));
  }
  process.stdout.write(markdown(report));
  process.exit(report.ok ? 0 : 1);
}

function markdown(r) {
  const pctx = (x) => (x == null ? 'n/a' : `${(x * 100).toFixed(1)}%`);
  const lines = [
    '# v18 reliability evaluation', '',
    `**${r.kind}.** ${r.simulated_days} simulated days in ${r.real_seconds} s (${r.speed}). On ${r.machine.platform} ${r.machine.arch}, ${r.machine.cpus} CPUs, Node ${r.machine.node}.`, '',
    `| Measure | Result |`, `|---|---|`,
    `| Tasks | ${r.tasks.created} created, ${r.tasks.completed} completed, ${r.tasks.failed} failed, ${r.tasks.not_finished} not finished |`,
    `| Completion rate | ${pctx(r.completion_rate)} |`,
    `| Verified success (checked against ground truth) | ${pctx(r.verified_success_rate)} |`,
    `| False completions | ${r.false_completions} |`,
    `| Recovery success | ${r.recovery.recovered} of ${r.recovery.tasks_affected_by_a_fault} tasks a fault reached (${pctx(r.recovery.rate)}) |`,
    `| Mean time to recover after a fault ends | ${r.mean_time_to_recover_s ?? 'n/a'} s (accelerated: Operator's waits divided by ${SPEED}) |`,
    `| Duplicate side effects | ${r.side_effects.duplicates} (of ${r.side_effects.messages_sent} messages; ${r.side_effects.answers_lost_by_the_outbox} answers lost on the way back) |`,
    `| Missing side effects (completed, not in the outbox) | ${r.side_effects.missing} |`,
    `| Crashes | ${r.crashes.injected} injected, ${r.crashes.unplanned} unplanned |`,
    `| Unresolved failures | ${r.unresolved.length} |`,
    `| Model cost | $${r.model_cost.usd} for ${r.model_cost.tokens} tokens (simulated prices) |`,
    `| Peak memory (operatord + workers) | ${r.memory_mb.peak_total} MB (operatord ${r.memory_mb.peak_operatord} MB, largest worker ${r.memory_mb.peak_worker} MB) |`,
    '', '## Faults', '', 'Open tasks: created before the fault began and not finished yet. Retried: of the tasks open during it, those that needed another try. Time after it ended: until the probes created as it began had completed and checked out (0 = Operator kept working through it).', '',
    '| Day | Fault | Lasted | Open tasks | Retried | Recovered | Time after it ended |', '|---|---|---|---|---|---|---|',
    ...r.faults.map((f) => `| ${f.day} | ${f.name} | ${f.fault_lasted_s} s | ${f.tasks_open_when_it_began} | ${f.tasks_retried} | ${f.recovered ? 'yes' : '**no**'} | ${f.recovered_after_end_s ?? '-'} s |`),
    '', `Model calls by provider: ${Object.entries(r.model_calls).map(([k, v]) => `${k} ${JSON.stringify(v)}`).join('; ')}.`,
    r.provider_notices.length ? `Told to the owner: ${r.provider_notices.map((n) => `${n.type} (${n.provider || ''} ${n.model || ''})`.trim()).join('; ')}.` : '',
    r.unresolved.length ? `\nUnresolved:\n${r.unresolved.map((u) => `- ${u.id} ${u.kind} ${u.status}: ${u.error}`).join('\n')}` : '',
    '', r.ok ? '**Passed**: no false completion, duplicate or missing message, unplanned crash or unresolved task, and every fault was recovered from.' : '**Failed**: see above.', '',
  ];
  return lines.join('\n');
}

if (argv.includes('--worker')) workerMain().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
else main().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
