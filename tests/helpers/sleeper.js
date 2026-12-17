// A real, long-running program at a path a test chooses (a decoy called operatord, the executable
// inside a fake Operator.app), so ps and /proc show that path. A copy of /bin/sleep does this
// where sleep is a program of its own (GNU and BSD coreutils). Where it is a multicall binary that
// picks the utility by its file name (uutils coreutils, the default on Ubuntu 26.04), a copy under
// another name exits at once ("function/utility not found"); such a copy is told the utility as
// its first argument instead.
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync } from 'node:fs';

let multicall = null;

/** Copies sleep to `dest` and returns the arguments that keep that copy running for `seconds`. */
export function placeSleeper(dest, seconds = 300) {
  copyFileSync('/bin/sleep', dest);
  chmodSync(dest, 0o755);
  if (multicall === null) {
    if (spawnSync(dest, ['0']).status === 0) multicall = false;
    else if (spawnSync(dest, ['sleep', '0']).status === 0) multicall = true;
    else throw new Error(`a copy of /bin/sleep at ${dest} does not run under that name`);
  }
  return sleeperArgs(seconds);
}

/** The arguments for a copy placed by placeSleeper. */
export const sleeperArgs = (seconds = 300) => (multicall ? ['sleep', String(seconds)] : [String(seconds)]);
