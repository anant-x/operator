// Whether a module is the program Node was asked to run. Node loads the main module from its real
// path, so comparing import.meta.url with process.argv[1] as typed fails whenever that path goes
// through a symlink (macOS's /tmp, an app folder reached through a link), and the program then
// loads, does nothing and exits 0. Both sides are compared as real paths instead.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** @param {string} url  the caller's import.meta.url */
export function isMain(url) {
  const arg = process.argv[1];
  if (!arg) return false;
  try { return realpathSync(arg) === realpathSync(fileURLToPath(url)); } catch { return false; }
}
