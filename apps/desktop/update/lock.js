// One updater at a time per ~/.operator (v18.0.1). Two copies of Operator running at once (a
// copy macOS translocated and the one in Applications, or Downloads and Applications) share
// ~/.operator/updates; without this they download and unpack into the same folders at the same
// time, and one deletes what the other is unpacking. The lock is a file naming the process that
// holds it; a lock whose process is gone, or that is older than any update can take, is stale.
import { open, readFile, rm } from 'node:fs/promises';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

export const LOCK_TTL_MS = 6 * 60 * 60 * 1000;

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

export async function readLock(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; }
}

/** Whether a recorded holder no longer holds the lock. */
export function isStale(holder, { now = Date.now(), ttlMs = LOCK_TTL_MS } = {}) {
  if (!holder || !Number.isInteger(holder.pid) || holder.pid <= 0) return true;
  if (!alive(holder.pid)) return true;
  return !(now - Number(holder.at || 0) < ttlMs);
}

/**
 * Takes the lock. Returns {ok: true, release} or {ok: false, holder} when a live process holds it.
 * `what` says what the holder is doing; `app` which copy of Operator it is.
 */
export async function acquireLock(file, { app = null, what = 'update', pid = process.pid, now = Date.now } = {}) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  for (let i = 0; i < 2; i++) {
    try {
      const fh = await open(file, 'wx', 0o600);
      const me = { pid, app, what, at: now() };
      try { await fh.writeFile(JSON.stringify(me) + '\n'); } finally { await fh.close(); }
      let released = false;
      return {
        ok: true, holder: me,
        release: async () => {
          if (released) return;
          released = true;
          const cur = await readLock(file);
          if (cur && cur.pid === me.pid && cur.at === me.at) await rm(file, { force: true });
        },
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const holder = await readLock(file);
      if (holder && !isStale(holder, { now: now() })) return { ok: false, holder };
      // Stale (its process is gone): take it over once.
      await rm(file, { force: true });
    }
  }
  return { ok: false, holder: await readLock(file) };
}
