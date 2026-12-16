// Which Chrome installs may use the bridge. Chrome already lets only Operator's extension start the
// host; on top of that each install of the extension (each Chrome profile) is paired once: when
// the owner clicks Connect Chrome in the app, a pairing window opens for ten minutes, the
// extension that connects in that window gets a random secret, and only a hash of it is kept here.
// After that the extension proves itself with the secret on every connection, so a different
// extension given the same ID later is not trusted without the owner's click.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

export const WINDOW_MS = 10 * 60 * 1000;
const hash = (s) => createHash('sha256').update(String(s)).digest('hex');
const INSTANCE = /^[\w-]{8,64}$/;

export class Pairings {
  /** @param {string} dir  <Operator home>/chrome (0700) */
  constructor(dir, { now = () => Date.now() } = {}) {
    Object.assign(this, { dir, now });
    this.file = join(dir, 'pairings.json');
    this.windowFile = join(dir, 'pairing-window.json');
  }

  async #read(file, fallback) {
    try { return JSON.parse(await readFile(file, 'utf8')); } catch { return fallback; }
  }

  async #write(file, value) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    await rename(tmp, file);
  }

  async all() { return (await this.#read(this.file, { instances: {} })).instances || {}; }

  /** True when this install proved it was paired. */
  async verify(instance, secret) {
    if (!INSTANCE.test(String(instance || '')) || typeof secret !== 'string' || secret.length < 32) return false;
    const rec = (await this.all())[instance];
    if (!rec?.hash) return false;
    const a = Buffer.from(hash(secret), 'hex'), b = Buffer.from(rec.hash, 'hex');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
    await this.touch(instance);
    return true;
  }

  async touch(instance, info = {}) {
    const data = await this.#read(this.file, { instances: {} });
    if (!data.instances?.[instance]) return;
    Object.assign(data.instances[instance], info, { last_seen: this.now() });
    await this.#write(this.file, data);
  }

  async windowOpen() {
    const w = await this.#read(this.windowFile, null);
    return Boolean(w && Number(w.until) > this.now());
  }

  /** The owner clicked Connect Chrome: new installs may pair for the next ten minutes. */
  async openWindow(ms = WINDOW_MS) {
    const until = this.now() + ms;
    await this.#write(this.windowFile, { until, opened_at: this.now() });
    return until;
  }

  async closeWindow() { await rm(this.windowFile, { force: true }); }

  /** Pairs an install while the window is open. Returns the secret to hand to the extension. */
  async pair(instance, info = {}) {
    if (!(await this.windowOpen())) throw Object.assign(Error('Open Operator and click Connect Chrome to allow this browser.'), { code: 'not_paired' });
    const id = INSTANCE.test(String(instance || '')) ? instance : randomUUID();
    const secret = randomBytes(32).toString('base64url');
    const data = await this.#read(this.file, { instances: {} });
    data.instances ||= {};
    data.instances[id] = { hash: hash(secret), created_at: this.now(), last_seen: this.now(), browser: String(info.browser || '').slice(0, 80), label: String(info.label || '').slice(0, 80) };
    await this.#write(this.file, data);
    return { instance: id, secret };
  }

  async revoke(instance) {
    const data = await this.#read(this.file, { instances: {} });
    const had = Boolean(data.instances?.[instance]);
    if (had) { delete data.instances[instance]; await this.#write(this.file, data); }
    return had;
  }

  async revokeAll() { await this.#write(this.file, { instances: {} }); }

  /** For the app: paired installs without their secret hashes. */
  async list() {
    return Object.entries(await this.all()).map(([id, r]) => ({ id, browser: r.browser, label: r.label, created_at: r.created_at, last_seen: r.last_seen }));
  }
}
