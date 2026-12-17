// Room on disk for an update, checked before anything is downloaded or stopped: the download and
// its unpacked copy; at install, the new bundle beside the installed one, a copy of the installed
// version for going back, and a backup of the database. Needs on the same disk add up.
import { lstat, readdir, stat, statfs } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

const MB = 2 ** 20;
/** Left free after an update, so the Mac and the database keep working. */
export const MARGIN = 256 * MB;

export async function freeBytes(path) {
  const s = await statfs(path);
  return s.bavail * s.bsize;
}

/** Bytes used by a file or folder (links are not followed). 0 when it does not exist. */
export async function dirSize(path) {
  let st;
  try { st = await lstat(path); } catch { return 0; }
  if (!st.isDirectory()) return st.size;
  let total = 0;
  for (const name of await readdir(path).catch(() => [])) total += await dirSize(join(path, name));
  return total;
}

async function existingAncestor(path) {
  let p = path;
  for (;;) {
    if (await stat(p).catch(() => null)) return p;
    const up = dirname(p);
    if (up === p) return p;
    p = up;
  }
}

const gb = (n) => (n >= 2 ** 30 ? `${(n / 2 ** 30).toFixed(1)} GB` : `${Math.max(1, Math.round(n / MB))} MB`);
const shown = (p) => { const h = homedir(); return h && p.startsWith(h + '/') ? '~' + p.slice(h.length) : p; };

/**
 * `needs`: [{path, bytes, what}]. Returns null when there is room on every disk involved, else
 * {message, path, need, free, what}.
 */
export async function checkSpace(needs, { freeSpace = freeBytes, margin = MARGIN } = {}) {
  const disks = new Map();
  for (const n of needs) {
    if (!(n.bytes > 0)) continue;
    const at = await existingAncestor(n.path);
    const dev = (await stat(at).catch(() => null))?.dev ?? at;
    const d = disks.get(dev) || { at, bytes: 0, what: [] };
    d.bytes += n.bytes;
    d.what.push(n.what);
    disks.set(dev, d);
  }
  for (const d of disks.values()) {
    const free = await freeSpace(d.at);
    if (free < d.bytes + margin) {
      return {
        path: d.at, need: d.bytes + margin, free, what: d.what,
        message: `Not enough free disk space for the update: it needs about ${gb(d.bytes + margin)} on the disk with ${shown(d.at)} (${d.what.join(', ')}), and ${gb(free)} is free. Free some space; nothing was changed.`,
      };
    }
  }
  return null;
}
