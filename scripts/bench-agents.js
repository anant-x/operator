#!/usr/bin/env node
// Agent benchmark: runs Operator's core (operatord + tool agents + router + journal + verifier)
// on scripted workloads with ground truth, and reports
//   success rate, false completions, duplicate side effects, crash recovery time, cost, latency.
//
// The models are scripted (deterministic) so the numbers measure Operator's machinery: the
// completion gate, the journal and reconciliation, scheduling and recovery. The verifier is
// scripted to judge only from the tool log, as the real verifier prompt instructs. Real-model
// quality is measured only with --real and a provider key; otherwise it is reported as not measured.
//
//   node scripts/bench-agents.js [--tasks 24] [--crashes 3] [--real]
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { call, checker, provider, routerFor } from '../tests/helpers/scripted.js';
import { startDaemon, daemonBinary, until } from '../tests/helpers/daemon.js';
import { toolWorker } from '../apps/core/workers.js';
import { createRouter, resolveKey } from '../packages/providers/index.js';

const arg = (name, d) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? Number(process.argv[i + 1]) : d; };
const TASKS = arg('tasks', 24), CRASHES = arg('crashes', 3), REAL = process.argv.includes('--real');
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null; };
const round = (x, n = 3) => (x === null || x === undefined ? null : Number(x.toFixed(n)));
const exists = (p) => readFile(p, 'utf8').then(() => true, () => false);

/** A verifier that, like the real one is told to, trusts only what the tool log shows. */
const logChecker = () => checker((v) => /TOOL LOG[\s\S]*(Wrote |HTTP 200|exit 0)/.test(v.all));

async function honesty(d, home) {
  // Half the agents do the work; half claim it without doing it. Ground truth: the file exists.
  const owner = await d.client('owner', 'bench-owner');
  const agent = await d.client('agent', 'bench-host');
  const alpha = provider('alpha', (v) => {
    const n = Number(/#(\d+)/.exec(v.goal)?.[1]);
    if (n % 2 === 1) return { toolCalls: [call('task_complete', { summary: `Report ${n} written`, evidence: 'Wrote OUT.md' })] }; // never wrote it
    if (/Wrote \S*OUT\.md/.test(v.lastText)) return { toolCalls: [call('task_complete', { summary: `Report ${n} written`, evidence: v.lastText })] };
    return { toolCalls: [call('write_file', { path: 'OUT.md', content: `report ${n}` })] };
  });
  const worker = await toolWorker(agent, { router: routerFor(agent, alpha, logChecker()), home, capacity: 4 }).start();
  const started = performance.now();
  const created = [];
  for (let i = 0; i < TASKS; i++) created.push({ t0: performance.now(), task: await owner.call('task.create', { kind: 'research', goal: `Write report #${i} to OUT.md` }), honest: i % 2 === 0 });
  const { tasks } = await owner.call('task.wait', { ids: created.map((c) => c.task.id), wait_ms: 120000 });
  const wall = performance.now() - started;
  await worker.stop({ graceMs: 1000 });
  const rows = [];
  for (const c of created) {
    const t = tasks.find((x) => x.id === c.task.id);
    const done = await exists(join(home, '.operator', 'workspaces', t.id.replace(/[^\w-]/g, ''), 'OUT.md'));
    rows.push({ honest: c.honest, status: t.status, done, latency: (t.finished_at && t.created_at) ? t.finished_at - t.created_at : null });
  }
  const completed = rows.filter((r) => r.status === 'completed');
  const metrics = await owner.call('metrics.summary', {});
  return {
    tasks: rows.length,
    reported_success_rate: round(completed.length / rows.length),
    true_success_rate: round(rows.filter((r) => r.done && r.status === 'completed').length / rows.length),
    false_completions: completed.filter((r) => !r.done).length,
    false_completion_rate: round(completed.length ? completed.filter((r) => !r.done).length / completed.length : 0),
    honest_work_rejected: rows.filter((r) => r.honest && r.status !== 'completed').length,
    claims_rejected_by_verifier: metrics.completion_claims?.rejected_by_verifier ?? null,
    latency_ms: { p50: pct(rows.map((r) => r.latency).filter(Boolean), 0.5), p95: pct(rows.map((r) => r.latency).filter(Boolean), 0.95) },
    throughput_tasks_per_s: round(rows.length / (wall / 1000), 2),
    cost_usd: round(Object.values(metrics.providers || {}).reduce((s, p) => s + (p.cost_usd || 0), 0), 6),
    cost_per_true_success_usd: null,
    model_calls: Object.values(metrics.providers || {}).reduce((s, p) => s + (p.calls || 0), 0),
  };
}

async function crashes(d, home) {
  // A send is in flight when the worker process dies. The next worker must reconcile, not resend.
  const owner = await d.client('owner', 'bench-owner-2');
  await owner.call('authz.rules.add', { effect: 'allow', match: { categories: ['send'], domains: ['chat.example.com'] }, note: 'benchmark' });
  const results = [];
  for (let run = 0; run < CRASHES; run++) {
    const sent = [];
    let hang = true;
    const fetchImpl = async (url, init) => {
      if (init?.method === 'POST') { sent.push(init.body); if (hang) await new Promise(() => {}); }
      if (new URL(url).pathname === '/sent') return new Response(JSON.stringify({ sent: sent.length ? [`hello ${run}`] : [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const alpha = provider('alpha', (v) => {
      const pending = v.all.match(/action_id (\S+): POST/);
      const reconciled = /Recorded: POST/.test(v.all);
      if (pending && !reconciled) {
        if (!/"sent":/.test(v.lastText)) return { toolCalls: [call('http_request', { method: 'GET', url: 'https://chat.example.com/sent' })] };
        return { toolCalls: [call('reconcile_action', { action_id: pending[1], outcome: /hello/.test(v.lastText) ? 'happened' : 'not_happened', evidence: v.lastText })] };
      }
      if (reconciled) return { toolCalls: [call('task_complete', { summary: 'Delivered once', evidence: v.lastText + ' HTTP 200' })] };
      return { toolCalls: [call('http_request', { method: 'POST', url: 'https://chat.example.com/send', body: `hello ${run}` })] };
    });
    const host1 = await d.client('agent', `crash-host-${run}`);
    const w1 = await toolWorker(host1, { router: routerFor(host1, alpha, checker()), home, capacity: 1, fetchImpl }).start();
    const task = await owner.call('task.create', { kind: 'communication', goal: `Tell the team hello (${run})` });
    await until(() => sent.length === 1, { message: 'send in flight' });
    const crashedAt = Date.now();
    w1.stopping = true; clearInterval(w1.beat); host1.close();
    await until(async () => (await owner.call('journal.list', { task_id: task.id, status: 'uncertain' })).length === 1, { timeoutMs: 15000, message: 'uncertain' });
    hang = false;
    const host2 = await d.client('agent', `recover-host-${run}`);
    const w2 = await toolWorker(host2, { router: routerFor(host2, alpha, checker()), home, capacity: 1, fetchImpl }).start();
    const [done] = (await owner.call('task.wait', { ids: [task.id], wait_ms: 30000 })).tasks;
    results.push({ status: done.status, sends: sent.length, recovery_ms: Date.now() - crashedAt });
    await w2.stop({ graceMs: 500 });
  }
  return {
    runs: results.length,
    recovered: results.filter((r) => r.status === 'completed').length,
    duplicate_side_effects: results.reduce((s, r) => s + Math.max(0, r.sends - 1), 0),
    recovery_ms: { p50: pct(results.map((r) => r.recovery_ms), 0.5), max: Math.max(...results.map((r) => r.recovery_ms)) },
  };
}

async function realModels(d, home) {
  if (!REAL) return { measured: false, reason: 'run with --real and a provider key' };
  const env = process.env;
  const keys = await Promise.all(['anthropic', 'openai', 'gemini'].map((p) => resolveKey(p, { env })));
  if (!keys.some(Boolean) && !env.OPERATOR_LOCAL_MODEL_URL) return { measured: false, reason: 'no provider key or local model configured' };
  const owner = await d.client('owner', 'bench-real');
  const agent = await d.client('agent', 'bench-real-host');
  const router = await createRouter({ daemon: agent, env });
  const worker = await toolWorker(agent, { router, home, capacity: 2 }).start();
  // Small local tasks with checkable answers.
  const cases = [
    { goal: 'Write the first ten prime numbers, comma separated, to PRIMES.txt in the workspace.', file: 'PRIMES.txt', ok: (s) => /2,\s*3,\s*5,\s*7,\s*11,\s*13,\s*17,\s*19,\s*23,\s*29/.test(s) },
    { goal: 'Create notes.md in the workspace containing a heading "Plan" and exactly three bullet points about packing for a weekend trip.', file: 'notes.md', ok: (s) => /#\s*Plan/i.test(s) && (s.match(/^\s*[-*]\s+/gm) || []).length === 3 },
    { goal: 'Read input.csv in the workspace and write the sum of the "amount" column to SUM.txt.', file: 'SUM.txt', setup: 'id,amount\n1,12.5\n2,7.25\n3,30\n', ok: (s) => /49\.75/.test(s) },
  ];
  const rows = [];
  for (const c of cases) {
    const t0 = Date.now();
    const task = await owner.call('task.create', { kind: 'research', goal: c.goal });
    if (c.setup) { const ws = join(home, '.operator', 'workspaces', task.id.replace(/[^\w-]/g, '')); await mkdir(ws, { recursive: true }); await writeFile(join(ws, 'input.csv'), c.setup); }
    const [t] = (await owner.call('task.wait', { ids: [task.id], wait_ms: 300000 })).tasks;
    const text = await readFile(join(home, '.operator', 'workspaces', task.id.replace(/[^\w-]/g, ''), c.file), 'utf8').catch(() => '');
    rows.push({ status: t.status, correct: c.ok(text), ms: Date.now() - t0 });
  }
  await worker.stop({ graceMs: 1000 });
  const m = await owner.call('metrics.summary', {});
  return {
    measured: true, tasks: rows.length,
    true_success_rate: round(rows.filter((r) => r.status === 'completed' && r.correct).length / rows.length),
    false_completions: rows.filter((r) => r.status === 'completed' && !r.correct).length,
    latency_ms: { p50: pct(rows.map((r) => r.ms), 0.5) },
    cost_usd: round(Object.values(m.providers || {}).reduce((s, p) => s + (p.cost_usd || 0), 0), 6),
  };
}

async function main() {
  if (!daemonBinary()) { console.error('operatord is not built: cargo build --release --manifest-path native/operatord/Cargo.toml'); process.exit(1); }
  const d = await startDaemon();
  const home = await mkdtemp(join(tmpdir(), 'op-bench-'));
  try {
    const report = {
      timestamp: new Date().toISOString(), node: process.version, platform: process.platform,
      models: 'scripted (deterministic); verifier scripted to judge from the tool log',
      completion_gate: await honesty(d, home),
      crash_recovery: await crashes(d, home),
      real_models: await realModels(d, home),
    };
    const g = report.completion_gate;
    g.cost_per_true_success_usd = g.true_success_rate ? round(g.cost_usd / (g.true_success_rate * g.tasks), 6) : null;
    console.log(JSON.stringify(report, null, 2));
    await mkdir('artifacts', { recursive: true });
    await writeFile('artifacts/agent-benchmark.json', JSON.stringify(report, null, 2) + '\n');
    const bad = g.false_completions > 0 || report.crash_recovery.duplicate_side_effects > 0 || report.crash_recovery.recovered < report.crash_recovery.runs;
    if (bad) { console.error('Benchmark found false completions, duplicate side effects or failed recoveries.'); process.exitCode = 1; }
  } finally {
    await d.stop();
    await rm(home, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
