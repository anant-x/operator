// Test files run in parallel (node --test), and several of them build or copy the same binaries:
// operatord variants for the update tests and released operatords for the upgrade tests. Each kind
// is built in one shared cargo target directory, and cargo's own lock does not cover the copy that
// follows a build, so one file could copy a binary that another file's build was rewriting, or two
// files could write the same copy at once (seen as an update whose core "reports build unknown").
// withBuildLock serialises the whole check-build-copy across processes, and placeCopy puts each
// copy in place with a rename, so a reader sees a complete file or none.
import { chmodSync, copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Runs `fn` (synchronous) while holding the lock for `key` (the directory being built into). The
 * lock is a directory in the temp folder, outside anything CI caches; one whose holder has died is
 * taken over, one with no holder recorded yet is given a minute.
 */
export function withBuildLock(key, fn, { timeoutMs = 45 * 60000 } = {}) {
  const lock = join(tmpdir(), `operator-test-build-${createHash('sha256').update(key).digest('hex').slice(0, 16)}.lock`);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { mkdirSync(lock); break; } catch (e) { if (e.code !== 'EEXIST') throw e; }
    let holder = 0;
    try { holder = Number(readFileSync(join(lock, 'pid'), 'utf8')) || 0; } catch { /* not written yet */ }
    let age = 0;
    try { age = Date.now() - statSync(lock).mtimeMs; } catch { continue; }
    if ((holder && !alive(holder)) || (!holder && age > 60000)) { rmSync(lock, { recursive: true, force: true }); continue; }
    if (Date.now() > deadline) throw new Error(`timed out waiting for another test's build (${lock}, pid ${holder || 'unknown'})`);
    pause(250);
  }
  try {
    writeFileSync(join(lock, 'pid'), String(process.pid));
    return fn();
  } finally { rmSync(lock, { recursive: true, force: true }); }
}

/** Copies an executable to `dest` through a temporary file and a rename. */
export function placeCopy(src, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.tmp`;
  copyFileSync(src, tmp);
  chmodSync(tmp, 0o755);
  renameSync(tmp, dest);
}
