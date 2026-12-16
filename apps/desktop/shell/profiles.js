// Named browser profiles for browser agents (OPERATOR_HOME/browser-profiles/<name>). Agents use a
// profile when a task names one, so sign-ins survive between tasks. The owner signs in by
// opening the profile in a visible window here. While it is open the host holds the same daemon
// lock the agents take, so an agent never opens a profile the owner is using, and the reverse.
import { readdir, stat, rm, lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

export const PROFILE_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const lockName = (name) => `browser-profile:${name}`;

function check(name) {
  if (typeof name !== 'string' || !PROFILE_RE.test(name)) throw Error('A profile name uses lowercase letters, digits and dashes, up to 40 characters.');
  return name;
}

async function size(dir, depth = 0) {
  let total = 0;
  let entries = [];
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory() && depth < 6) total += await size(p, depth + 1);
    else if (e.isFile()) total += (await stat(p).catch(() => ({ size: 0 }))).size;
  }
  return total;
}

/** Chromium holds a SingletonLock link in a profile directory while a browser has it open. */
async function inUse(dir) {
  try { await lstat(join(dir, 'SingletonLock')); return true; } catch { return false; }
}

export class BrowserProfiles {
  /**
   * @param {object} o
   * @param {string} o.root    the profiles directory (OPERATOR_HOME/browser-profiles, as the agents use)
   * @param {() => object|null} o.owner   the daemon owner client, or null when the core is down
   * @param {() => Promise<{launchPersistentContext:Function}>} o.chromium
   * @param {() => Promise<object>} [o.launchOptions]  executable and channel for the browser
   */
  constructor({ root, owner, chromium, launchOptions = async () => ({}), renewMs = 60_000 }) {
    Object.assign(this, { root, owner, chromium, launchOptions, renewMs });
    this.open = new Map(); // name -> {context, token, timer}
  }

  async list() {
    const root = this.root;
    let names = [];
    try { names = (await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory() && PROFILE_RE.test(e.name)).map((e) => e.name); } catch { /* none yet */ }
    const out = [];
    for (const name of names.sort()) {
      const dir = join(root, name);
      const st = await stat(dir).catch(() => null);
      out.push({ name, size_mb: Math.round((await size(dir)) / 1e5) / 10, modified: st ? st.mtimeMs : null, open: this.open.has(name), in_use: await inUse(dir) });
    }
    return out;
  }

  /** Opens a profile in a visible window so the owner can sign in to sites. */
  async show(name, { url = 'about:blank' } = {}) {
    check(name);
    if (this.open.has(name)) return { name, open: true };
    const owner = this.owner();
    if (!owner) throw Error('Operator core is not running.');
    const holder = `owner:profile:${name}`;
    const got = await owner.call('lock.acquire', { resource: lockName(name), holder, ttl_ms: this.renewMs * 3, wait_ms: 1000 });
    if (!got?.acquired) throw Error(`An agent is using the ${name} profile. Try again when its task finishes.`);
    const release = () => owner.call('lock.release', { resource: lockName(name), holder, token: got.token }).catch(() => {});
    let context;
    try {
      const dir = join(this.root, name);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      context = await (await this.chromium()).launchPersistentContext(dir, { ...(await this.launchOptions()), headless: false, viewport: null });
    } catch (e) { await release(); throw Error(`The ${name} profile could not be opened: ${e.message.split('\n')[0]}`); }
    const timer = setInterval(() => owner.call('lock.renew', { resource: lockName(name), holder, token: got.token, ttl_ms: this.renewMs * 3 }).catch(() => {}), this.renewMs);
    timer.unref?.();
    const entry = { context, timer, release };
    this.open.set(name, entry);
    context.on('close', () => this.#closed(name, entry));
    const page = context.pages()[0] || await context.newPage();
    if (/^https?:\/\//.test(url)) await page.goto(url).catch(() => {});
    return { name, open: true };
  }

  async #closed(name, entry) {
    if (this.open.get(name) !== entry) return;
    this.open.delete(name);
    clearInterval(entry.timer);
    await entry.release();
  }

  async hide(name) {
    const entry = this.open.get(check(name));
    if (!entry) return { name, open: false };
    await entry.context.close().catch(() => {});
    await this.#closed(name, entry);
    return { name, open: false };
  }

  /** Deletes a profile and everything signed in to with it. Refused while it is open anywhere. */
  async remove(name) {
    check(name);
    const dir = join(this.root, name);
    if (this.open.has(name) || await inUse(dir)) throw Error(`The ${name} profile is open. Close it first.`);
    await rm(dir, { recursive: true, force: true });
    return { name, removed: true };
  }

  async closeAll() {
    for (const name of [...this.open.keys()]) await this.hide(name).catch(() => {});
  }
}
