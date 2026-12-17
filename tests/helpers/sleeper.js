// A real, long-running program at a path a test chooses (a decoy called operatord, the executable
// inside a fake Operator.app), so that ps shows that path and /proc/<pid>/exe names that file.
// A renamed copy of /bin/sleep no longer does this everywhere: on Ubuntu 26.04 sleep is uutils
// coreutils, one multicall binary that will not run under a name it does not know ("coreutils:
// unknown program 'operatord'"). So the sleeper is the Node that runs the tests: one copy of it in
// /tmp per test process, hard-linked under each chosen name (copied where a link is not possible),
// and given a timer to wait on. Tests must not write to or chmod these files: links share one inode.
import { chmodSync, copyFileSync, linkSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

let source = null;

function nodeCopy() {
  if (source) return source;
  const dir = mkdtempSync('/tmp/op-sleeper-');
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
  source = join(dir, 'node');
  copyFileSync(process.execPath, source);
  chmodSync(source, 0o755);
  return source;
}

/** Puts a sleeper at `dest` and returns the arguments that keep it running for `seconds`. */
export function placeSleeper(dest, seconds = 300) {
  const src = nodeCopy();
  try { linkSync(src, dest); } catch { copyFileSync(src, dest); chmodSync(dest, 0o755); }
  return sleeperArgs(seconds);
}

/** The arguments for a sleeper placed by placeSleeper. */
export const sleeperArgs = (seconds = 300) => ['-e', `setTimeout(() => {}, ${Math.round(seconds * 1000)})`];
