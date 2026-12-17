#!/usr/bin/env node
// Resource use of Operator's core, this build against the released 17.1.0, measured on this
// machine in the same run.
//
//   node scripts/measure-resources.mjs [--out FILE] [--rounds 2] [--idle 30] [--sustain 30] [--settle 10]
//
// For each version it starts the core the way the app does (that version's own launcher, its
// operatord and its agent host, in a disposable home with no provider keys), then measures:
//   - cold start: from calling the launcher to the agent host reporting its workers;
//   - idle: memory (RSS) of operatord and the agent host, and their CPU over --idle seconds, from
//     cumulative CPU time;
//   - task latency: a trivial task from creation to completion through the daemon, one at a time
//     (p50, p95) and 200 at once (throughput);
//   - sustained load: 20 tasks a second for --sustain seconds, sampling memory every second (peak,
//     and growth from start to end).
// 17.1.0 runs its own code: operatord built from the 17.1.0 commit with the build number the
// release stamped, and its launcher, agent host and worker library from the same commit
// (tests/helpers/legacy-daemon.js). Versions alternate for --rounds rounds and each figure is the
// median. The figures are for this machine only: a CI runner's numbers are not an M4's. The checks
// compare v18 with 17.1 measured here; they fail when v18 uses clearly more.
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { cpus, totalmem, tmpdir, platform, arch } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { legacyDaemon, legacySource } from '../tests/helpers/legacy-daemon.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const argv = process.argv.slice(2);
const opt = (n, d) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : d);
const ROUNDS = Number(opt('rounds', 2)), IDLE_S = Number(opt('idle', 30)), SUSTAIN_S = Number(opt('sustain', 30)), SETTLE_S = Number(opt('settle', 10));
const OUT = opt('out', null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (xs) => { const s = xs.filter((x) => x != null).sort((a, b) => a - b); return s.length ? Math.round((s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) * 100) / 100 : null; };
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null; };
const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);
const r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);
const LINUX = platform() === 'linux';
const PAGE_KB = LINUX ? Number(execFileSync('getconf', ['PAGESIZE'], { encoding: 'utf8' })) / 1024 : 4;
const TICK = LINUX ? Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' })) : 100;

/** {rssMb, cpuS} of each pid that is running. */
function sample(pids) {
  const out = {};
  for (const pid of pids) {
    try {
      if (LINUX) {
        const f = readFileSync(`/proc/${pid}/stat`, 'utf8').split(')').pop().trim().split(/\s+/);
        out[pid] = { cpuS: (Number(f[11]) + Number(f[12])) / TICK, rssMb: (Number(f[21]) * PAGE_KB) / 1024 };
      } else {
        const [rss, time] = execFileSync('ps', ['-o', 'rss=,time=', '-p', String(pid)], { encoding: 'utf8' }).trim().split(/\s+/);
        const secs = time.split(':').reduce((s, p) => s * 60 + Number(p.replace(/^.*-/, '')), 0) + (time.includes('-') ? Number(time.split('-')[0]) * 86400 : 0);
        out[pid] = { cpuS: secs, rssMb: Number(rss) / 1024 };
      }
    } catch { /* gone */ }
  }
  return out;
}
const total = (s, key) => Object.values(s).reduce((a, x) => a + x[key], 0);

async function versionUnderTest(label) {
  if (label === 'this build') {
    const bin = join(ROOT, 'native/operatord/target/release/operatord');
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    return {
      label: `this build (${pkg.version})`, bin,
      launch: await import(pathToFileURL(join(ROOT, 'apps/core/launch.js'))),
      client: await import(pathToFileURL(join(ROOT, 'packages/daemon-client/index.js'))),
    };
  }
  const bin = legacyDaemon(label);
  const src = legacySource(label);
  if (!bin || !src) throw Error(`the released ${label} cannot be built here (it needs git history with its commit, and cargo)`);
  return {
    label, bin,
    launch: await import(pathToFileURL(join(src, 'apps/core/launch.js'))),
    client: await import(pathToFileURL(join(src, 'packages/daemon-client/index.js'))),
  };
}

async function measure(v) {
  const home = await mkdtemp(join(tmpdir(), 'op-measure-'));
  const env = { PATH: process.env.PATH, HOME: home, OPERATOR_HOME: join(home, '.operator'), OPERATOR_DAEMON_BIN: v.bin, OPERATOR_DISCOVERY: '0' };
  const r = { version: v.label };
  let core;
  try {
    const t0 = performance.now();
    core = await v.launch.startCore({ env });
    if (!core.available) throw Error(`${v.label}: the core did not start: ${core.reason}`);
    const owner = core.owner;
    const host = await poll(async () => (await owner.call('process.list')).find((p) => p.name === 'agent-host' && p.status === 'running'), 30000, 'the agent host');
    await poll(async () => (await owner.call('event.list', { types: ['host.started'] })).length > 0, 30000, 'host.started');
    r.cold_start_s = r2((performance.now() - t0) / 1000);
    const daemonPid = (await owner.call('health')).pid;
    const pids = [daemonPid, host.pid];

    await sleep(SETTLE_S * 1000);
    const a = sample(pids);
    await sleep(IDLE_S * 1000);
    const b = sample(pids);
    r.idle = {
      rss_mb: { operatord: r1(b[daemonPid]?.rssMb), agent_host: r1(b[host.pid]?.rssMb), total: r1(total(b, 'rssMb')) },
      cpu_pct: r2((100 * (total(b, 'cpuS') - total(a, 'cpuS'))) / IDLE_S),
      cpu_pct_by_process: {
        operatord: r2((100 * ((b[daemonPid]?.cpuS ?? 0) - (a[daemonPid]?.cpuS ?? 0))) / IDLE_S),
        agent_host: r2((100 * ((b[host.pid]?.cpuS ?? 0) - (a[host.pid]?.cpuS ?? 0))) / IDLE_S),
      },
    };

    // A trivial task through the daemon: what scheduling and the worker protocol cost.
    const agent = await new v.client.DaemonClient({ socket: v.client.daemonPaths(env).socket, tokenFile: v.client.daemonPaths(env).token, client: { name: 'measure' } }).open();
    const worker = await new v.client.Worker(agent, { name: 'measure', kinds: ['measure'], capacity: 4, handler: async () => ({ result: { ok: true } }) }).start();
    const one = [];
    for (let i = 0; i < 40; i++) {
      const s = performance.now();
      const t = await owner.call('task.create', { kind: 'measure', goal: `latency ${i}` });
      const w = await owner.call('task.wait', { ids: [t.id], wait_ms: 10000 });
      if (w.tasks[0].status !== 'completed') throw Error(`${v.label}: a task ended ${w.tasks[0].status}`);
      one.push(performance.now() - s);
    }
    r.latency_ms = { p50: r1(pct(one, 0.5)), p95: r1(pct(one, 0.95)) };
    const s = performance.now();
    const burst = await Promise.all(Array.from({ length: 200 }, (_, i) => owner.call('task.create', { kind: 'measure', goal: `burst ${i}` })));
    await waitAll(owner, burst.map((t) => t.id));
    r.burst_tasks_per_s = r1(200 / ((performance.now() - s) / 1000));

    // Sustained: 20 tasks a second, memory sampled every second.
    const ids = [];
    const rss = [];
    const start = sample(pids);
    const end = Date.now() + SUSTAIN_S * 1000;
    while (Date.now() < end) {
      const made = await Promise.all(Array.from({ length: 20 }, (_, i) => owner.call('task.create', { kind: 'measure', goal: `sustained ${ids.length + i}` })));
      ids.push(...made.map((t) => t.id));
      rss.push(total(sample(pids), 'rssMb'));
      await sleep(1000);
    }
    await waitAll(owner, ids);
    const after = sample(pids);
    r.sustained = { tasks: ids.length, seconds: SUSTAIN_S, peak_rss_mb: r1(Math.max(...rss, total(after, 'rssMb'))), rss_growth_mb: r1(total(after, 'rssMb') - total(start, 'rssMb')), cpu_pct: r2((100 * (total(after, 'cpuS') - total(start, 'cpuS'))) / SUSTAIN_S) };
    await worker.stop({ graceMs: 500 });
    agent.close();
    return r;
  } finally {
    await core?.owner?.call('daemon.shutdown').catch(() => {});
    core?.close?.();
    await sleep(500);
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
}

async function waitAll(owner, ids) {
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const w = await owner.call('task.wait', { ids: chunk, wait_ms: 120000 });
    const bad = w.tasks.find((t) => t.status !== 'completed');
    if (bad) throw Error(`a task ended ${bad.status}: ${bad.error || ''}`);
  }
}

async function poll(fn, timeoutMs, what) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

// v18 may use somewhat more than 17.1 (it does more: health checks, recovery, the parent watch),
// but not clearly more. Each limit is relative to 17.1 measured here, with a small absolute
// allowance for measurement noise.
const LIMITS = [
  { name: 'idle memory (operatord + agent host)', path: 'idle.rss_mb.total', limit: (old) => old * 1.15 + 15, unit: 'MB' },
  { name: 'idle CPU', path: 'idle.cpu_pct', limit: (old) => old + 1.0, unit: '% of one core' },
  { name: 'cold start', path: 'cold_start_s', limit: (old) => old * 1.5 + 1.0, unit: 's' },
  { name: 'task latency p50', path: 'latency_ms.p50', limit: (old) => old * 1.5 + 25, unit: 'ms' },
  { name: 'throughput (200 tasks at once)', path: 'burst_tasks_per_s', limit: (old) => old / 1.5, unit: 'tasks/s', higherIsBetter: true },
  { name: 'peak memory under sustained load', path: 'sustained.peak_rss_mb', limit: (old) => old * 1.15 + 20, unit: 'MB' },
  { name: 'memory growth under sustained load', path: 'sustained.rss_growth_mb', limit: (old) => Math.max(old, 0) * 1.5 + 20, unit: 'MB' },
];
const field = (o, p) => p.split('.').reduce((x, k) => x?.[k], o);

const versions = [await versionUnderTest('17.1.0'), await versionUnderTest('this build')];
const runs = Object.fromEntries(versions.map((v) => [v.label, []]));
for (let i = 0; i < ROUNDS; i++) {
  for (const v of (i % 2 ? [...versions].reverse() : versions)) {
    process.stderr.write(`measure: ${v.label}, round ${i + 1} of ${ROUNDS}\n`);
    runs[v.label].push(await measure(v));
  }
}
const med = (label) => {
  const rs = runs[label];
  const m = {};
  for (const l of LIMITS) {
    const keys = l.path.split('.');
    let o = m;
    for (const k of keys.slice(0, -1)) o = o[k] ||= {};
    o[keys.at(-1)] = median(rs.map((r) => field(r, l.path)));
  }
  m.latency_ms.p95 = median(rs.map((r) => r.latency_ms.p95));
  m.idle.rss_mb.operatord = median(rs.map((r) => r.idle.rss_mb.operatord));
  m.idle.rss_mb.agent_host = median(rs.map((r) => r.idle.rss_mb.agent_host));
  m.idle.cpu_pct_by_process = { operatord: median(rs.map((r) => r.idle.cpu_pct_by_process.operatord)), agent_host: median(rs.map((r) => r.idle.cpu_pct_by_process.agent_host)) };
  m.sustained.cpu_pct = median(rs.map((r) => r.sustained.cpu_pct));
  m.sustained.tasks = rs[0].sustained.tasks;
  return m;
};
const [old, cur] = versions.map((v) => med(v.label));
const checks = LIMITS.map((l) => {
  const a = field(old, l.path), b = field(cur, l.path), lim = l.limit(a);
  return { name: l.name, unit: l.unit, '17.1.0': a, v18: b, limit: r2(lim), ok: l.higherIsBetter ? b >= lim : b <= lim };
});
const report = {
  kind: 'controlled measurement on this machine (not the owner\'s Mac)',
  machine: { platform: platform(), arch: arch(), cpus: cpus().length, cpu: cpus()[0]?.model, memory_gb: r1(totalmem() / 2 ** 30), node: process.version },
  measured_at: new Date().toISOString(),
  method: { rounds: ROUNDS, settle_s: SETTLE_S, idle_s: IDLE_S, sustain_s: SUSTAIN_S, figures: 'median of the rounds', provider_keys: 'none (both hosts start their browser workers only)' },
  versions: { '17.1.0': old, v18: cur },
  runs,
  checks,
  ok: checks.every((c) => c.ok),
};
const text = JSON.stringify(report, null, 2) + '\n';
if (OUT) { await mkdir(dirname(OUT), { recursive: true }); await writeFile(OUT, text); }
for (const c of checks) console.log(`${c.ok ? 'ok  ' : 'FAIL'} ${c.name}: 17.1.0 ${c['17.1.0']} ${c.unit}, v18 ${c.v18} ${c.unit} (limit ${c.limit})`);
console.log(report.ok ? 'measure: v18 stays within the limits relative to 17.1.0 on this machine.' : 'measure: v18 uses clearly more than 17.1.0 on this machine.');
process.exit(report.ok ? 0 : 1);
