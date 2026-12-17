// The new version proves itself before an update counts: the bundle is the promised build, the
// core that runs is this build's (with its migrations applied), the agent host came back, every
// task that was pending before the update is still there, and the browser extension kept its
// identity (so its settings and sessions are the same). Otherwise the installer rolls back.
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function readTxn(paths) {
  let plan = null, status = null, reason = null, database = null;
  try { plan = JSON.parse(await readFile(join(paths.txn, 'plan.json'), 'utf8')); } catch { /* none */ }
  try { status = (await readFile(join(paths.txn, 'status'), 'utf8')).trim(); } catch { /* none */ }
  try { reason = (await readFile(join(paths.txn, 'reason'), 'utf8')).trim(); } catch { /* none */ }
  try { database = (await readFile(join(paths.txn, 'database'), 'utf8')).trim(); } catch { /* none */ }
  return plan || status ? { plan, status, reason, database } : null;
}

/** Settles the outcome once: false when the installer already decided (it timed out). */
export async function decide(paths, status, reason = '') {
  try { await mkdir(join(paths.txn, 'decided')); } catch (e) { if (e.code === 'EEXIST') return false; throw e; }
  if (reason) await writeFile(join(paths.txn, 'reason'), reason + '\n');
  await writeFile(join(paths.txn, 'status.tmp'), status + '\n');
  await rename(join(paths.txn, 'status.tmp'), join(paths.txn, 'status'));
  return true;
}

export async function archiveTxn(paths) {
  if (!(await stat(paths.txn).catch(() => null))) return;
  await mkdir(paths.archive, { recursive: true, mode: 0o700 });
  await rename(paths.txn, join(paths.archive, new Date().toISOString().replace(/[:.]/g, '-')));
}

// Lifecycle verdicts that are not this version's doing: going back would meet the same holder.
const EXTERNAL_CORE = new Set(['foreign_holder', 'foreign_listener']);

async function within(ms, fn, every = 250) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    try { last = await fn(); if (last.ok) return last; } catch (e) { last = { ok: false, detail: e.message }; }
    if (Date.now() >= end) return last;
    await sleep(every);
  }
}

/**
 * Runs the health checks for `plan` in the freshly launched version. Returns {ok, checks}.
 * `core` is startCore's result; `extensionId` the loaded extension's id (null when headless).
 */
export async function runHealthChecks({ plan, bundle, core, extensionId = null, waitMs = 30000 }) {
  const checks = [];
  // `external`: the failure has a cause outside this version, which going back would not fix.
  const add = (name, ok, detail = '', external = null) => checks.push({ name, ok: Boolean(ok), detail, ...(external && !ok ? { external } : {}) });
  add('bundle', bundle.build === plan.to.build && bundle.version === plan.to.version, `${bundle.version} (${bundle.build})`);
  if (!core?.available) {
    add('core', false, core?.reason || 'The core did not start.', EXTERNAL_CORE.has(core?.code) ? 'another process holds Operator\'s background service, and Operator does not stop a process it cannot verify as its own.' : null);
  } else if (core.relation === 'newer_running') {
    add('core', false, `a newer core (${core.daemon?.version} build ${core.daemon?.build}) is running`, `a newer Operator core (${core.daemon?.version}) than this version is running.`);
  } else {
    const h = await within(waitMs, async () => {
      const health = await core.owner.call('health');
      const ok = health.ok && String(health.build) === String(plan.to.build) && health.schema === health.schema_supported;
      return { ok, detail: `core ${health.version} (${health.build}), schema ${health.schema}/${health.schema_supported}`, health };
    });
    add('core', h.ok, h.detail);
    if (plan.host_expected) {
      const host = await within(waitMs, async () => {
        const p = (await core.owner.call('process.list')).find((x) => x.name === 'agent-host');
        return { ok: p?.status === 'running', detail: `agent host ${p?.status || 'missing'}` };
      });
      add('agent_host', host.ok, host.detail);
    }
    const lost = [];
    for (const id of plan.tasks || []) {
      try {
        const t = await core.owner.call('task.get', { id });
        if (['failed', 'cancelled'].includes(t.status)) lost.push(`${id} ${t.status}`);
      } catch { lost.push(`${id} missing`); }
    }
    add('tasks', lost.length === 0, lost.length ? `lost: ${lost.join(', ')}` : `${(plan.tasks || []).length} pending tasks kept`);
  }
  if (plan.extension_id) add('extension', !extensionId || extensionId === plan.extension_id, extensionId ? `extension ${extensionId}` : 'headless');
  if (plan.profile) add('profile', Boolean(await stat(plan.profile).catch(() => null)), plan.profile);
  const failing = checks.filter((c) => !c.ok);
  return { ok: failing.length === 0, checks, external: failing.length && failing.every((c) => c.external) ? failing.map((c) => c.external).join(' ') : null };
}

/** Records the new version's processes so the installer can stop them when rolling back. */
export async function writePids(paths, pids) {
  await writeFile(join(paths.txn, 'app.pids'), pids.filter(Boolean).join(' ') + '\n', { mode: 0o600 });
}

export async function clearTxn(paths) { await rm(paths.txn, { recursive: true, force: true }); }
