// Diagnostic report: one JSON file with what someone needs to diagnose a problem: the health
// report, the installation, the background service, Chrome, providers (key presence, never
// values), the update state, recent recovery attempts and the ends of Operator's logs. It is
// redacted before it is written (see redact.js), lists how many values of each kind were
// removed, and is written only to the owner's own disk (0600). Sending it is the owner's choice.
import { mkdir, open, writeFile, rename, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import os from 'node:os';
import { Redactor } from './redact.js';
import { readJournal } from './engine.js';

/** The last `lines` lines of a file, reading at most `maxBytes` from its end. */
export async function tail(file, { lines = 200, maxBytes = 256 * 1024 } = {}) {
  let fh;
  try {
    fh = await open(file, 'r');
    const { size } = await fh.stat();
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, size - len);
    const all = buf.toString('utf8').split('\n');
    if (size > len) all.shift(); // a partial first line
    return all.filter((l, i) => l || i < all.length - 1).slice(-lines);
  } catch { return null; } finally { await fh?.close().catch(() => {}); }
}

export function logFiles({ env = process.env, home = env.HOME || os.homedir(), platform = process.platform } = {}) {
  const op = env.OPERATOR_HOME || join(home, '.operator');
  const daemon = env.OPERATOR_DAEMON_DIR || join(op, 'daemon');
  return {
    app: platform === 'darwin' ? join(home, 'Library/Logs/Operator/host.log') : join(op, 'logs/app.log'),
    daemon: join(daemon, 'operatord.log'),
    agents: join(daemon, 'logs', 'agent-host.log'),
  };
}

/**
 * Builds and writes the report. `sections` are async functions whose results are included under
 * their names (a failing section records its error instead). Returns {path, bytes, redactions}.
 */
export async function exportDiagnostics({ env = process.env, home = env.HOME || os.homedir(), platform = process.platform, report, sections = {}, dir = null, now = Date.now(), keep = 10 } = {}) {
  const operatorHome = env.OPERATOR_HOME || join(home, '.operator');
  const out = {
    format: 'operator-diagnostics/1',
    generated_at: new Date(now).toISOString(),
    note: 'Redacted: API keys, tokens, email addresses, phone numbers, URL secrets, user names and the home folder path are removed. No API key values are ever collected.',
    system: {
      platform, release: os.release(), arch: process.arch, cpus: os.cpus()?.[0]?.model || null, cores: os.cpus()?.length || null,
      memory_gb: Math.round(os.totalmem() / 2 ** 30), free_memory_gb: Math.round((os.freemem() / 2 ** 30) * 10) / 10, uptime_h: Math.round(os.uptime() / 360) / 10,
      node: process.versions.node,
    },
    health: report || null,
  };
  for (const [name, fn] of Object.entries(sections)) {
    try { out[name] = await Promise.race([fn(), new Promise((_, rej) => setTimeout(() => rej(Error('timed out')), 20000).unref?.())]); }
    catch (e) { out[name] = { error: String(e.message || e).slice(0, 300) }; }
  }
  out.recoveries = await readJournal({ env, limit: 200 });
  out.logs = {};
  for (const [name, file] of Object.entries(logFiles({ env, home, platform }))) {
    const lines = await tail(file, { lines: 300 });
    out.logs[name] = lines ? { file, lines } : { file, missing: true };
  }
  const r = new Redactor({ home });
  const clean = r.value(out);
  clean.redactions = r.counts;
  const target = dir || join(operatorHome, 'diagnostics');
  await mkdir(target, { recursive: true, mode: 0o700 });
  const name = `operator-diagnostics-${new Date(now).toISOString().replace(/[:.]/g, '-')}.json`;
  const path = join(target, name);
  const text = JSON.stringify(clean, null, 2) + '\n';
  await writeFile(`${path}.tmp`, text, { mode: 0o600 });
  await rename(`${path}.tmp`, path);
  // Keep the newest `keep` reports; older ones are Operator's own files and safe to remove.
  try {
    const old = (await readdir(target)).filter((f) => /^operator-diagnostics-.*\.json$/.test(f)).sort().slice(0, -keep);
    for (const f of old) await rm(join(target, f), { force: true });
  } catch { /* best effort */ }
  return { path, bytes: Buffer.byteLength(text), redactions: r.counts, generated_at: out.generated_at };
}

