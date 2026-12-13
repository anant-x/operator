// The dedicated browser profile (~/.operator/browser) with the Operator extension, run as a
// background worker of the app rather than as its interface. It is headless unless the owner
// asks to see it (to sign in to a site, or to watch the extension work); switching relaunches the
// same persistent profile, so sign-ins, extension settings and the extension's identity are kept.
// If the browser exits unexpectedly it is restarted with backoff.
import { EventEmitter } from 'node:events';
import { access, mkdir } from 'node:fs/promises';
import { constants } from 'node:fs';

// The same choice v16 made, so the profile keeps opening in the browser that created it.
export const MAC_BROWSERS = [
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
];

export async function chooseBrowser({ env = process.env, platform = process.platform, exists = isExecutable } = {}) {
  if (env.OPERATOR_CHROMIUM) return { executablePath: env.OPERATOR_CHROMIUM, name: label(env.OPERATOR_CHROMIUM) };
  if (platform === 'darwin') for (const p of MAC_BROWSERS) if (await exists(p)) return { executablePath: p, name: label(p) };
  return { executablePath: undefined, channel: 'chromium', name: 'Chromium (Playwright)' };
}

async function isExecutable(p) { try { await access(p, constants.X_OK); return true; } catch { return false; } }
const label = (p) => (/Brave/.test(p) ? 'Brave' : /Chrome/.test(p) ? 'Google Chrome' : /Edge/.test(p) ? 'Microsoft Edge' : 'Chromium');

export class DedicatedBrowser extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.profile    the persistent profile directory
   * @param {string} o.extension  the unpacked extension directory
   * @param {{launchPersistentContext:Function}} o.chromium  playwright-core's chromium
   */
  constructor({ profile, extension, chromium, env = process.env, log = () => {}, maxRestarts = 5 }) {
    super();
    Object.assign(this, { profile, extension, chromium, env, log, maxRestarts });
    this.context = null;
    this.worker = null;
    this.extensionId = null;
    this.state = 'stopped';
    this.visible = false;
    this.error = null;
    this.binary = null;
    this.restarts = [];
    this.wanted = false;
    this.starting = null;
  }

  status() {
    return { state: this.state, visible: this.visible, extensionId: this.extensionId, browser: this.binary?.name || null, error: this.error, profile: this.profile };
  }

  #set(state, extra = {}) {
    this.state = state;
    Object.assign(this, extra);
    this.emit('status', this.status());
  }

  /** Starts (or restarts in the requested mode). Resolves when the extension is running. */
  start({ visible = this.visible } = {}) {
    this.wanted = true;
    const go = async () => {
      if (this.context && this.visible === visible && this.state === 'running') return this.status();
      await this.#close();
      this.binary = await chooseBrowser({ env: this.env });
      this.#set('starting', { visible, error: null });
      await mkdir(this.profile, { recursive: true, mode: 0o700 });
      const args = ['--disable-extensions-except=' + this.extension, '--load-extension=' + this.extension];
      try {
        this.context = await this.chromium.launchPersistentContext(this.profile, {
          channel: this.binary.channel, executablePath: this.binary.executablePath,
          headless: !visible, args, viewport: null,
        });
      } catch (e) {
        this.#set('failed', { error: `The dedicated browser did not start (${this.binary.name}): ${String(e.message).split('\n')[0]}` });
        throw Error(this.error);
      }
      const ctx = this.context;
      ctx.once('close', () => this.#closed(ctx));
      try {
        this.worker = ctx.serviceWorkers().find((w) => w.url().endsWith('/background/serviceWorker.js'))
          || await ctx.waitForEvent('serviceworker', { timeout: 15000, predicate: (w) => w.url().endsWith('/background/serviceWorker.js') });
      } catch {
        await this.#close();
        this.#set('failed', { error: `${this.binary.name} started but did not load the Operator extension${visible ? '' : ' in the background'}.` });
        throw Error(this.error);
      }
      // An unpacked extension's id comes from its path: the same app location keeps the same id.
      this.extensionId = new URL(this.worker.url()).host;
      // A visible window starts with one blank tab; a headless one needs none.
      if (!visible) for (const p of ctx.pages()) if (p.url() === 'about:blank') await p.close().catch(() => {});
      this.#set('running');
      return this.status();
    };
    this.starting = (this.starting || Promise.resolve()).catch(() => {}).then(go);
    return this.starting;
  }

  /** Shows the browser (relaunches visibly) so the owner can sign in or watch. */
  show() { return this.start({ visible: true }); }
  hide() { return this.start({ visible: false }); }

  async stop() {
    this.wanted = false;
    await this.#close();
    this.#set('stopped');
  }

  async #close() {
    const ctx = this.context;
    this.context = null;
    this.worker = null;
    if (ctx) await ctx.close().catch(() => {});
  }

  #closed(ctx) {
    if (ctx !== this.context) return; // closed on purpose (restart or stop)
    this.context = null;
    this.worker = null;
    if (!this.wanted) { this.#set('stopped'); return; }
    // The owner closed the visible window: go back to the background rather than stopping the
    // extension's watchers and sync.
    const now = Date.now();
    this.restarts = this.restarts.filter((t) => now - t < 10 * 60000);
    if (this.restarts.length >= this.maxRestarts) {
      this.#set('failed', { error: 'The dedicated browser keeps closing; restart it from Connections.' });
      return;
    }
    this.restarts.push(now);
    const delay = Math.min(30000, 1000 * 2 ** (this.restarts.length - 1));
    this.#set('restarting', { error: null });
    this.log(`Dedicated browser closed; restarting in the background in ${delay / 1000}s.`);
    setTimeout(() => { if (this.wanted && !this.context) this.start({ visible: false }).catch((e) => this.log(e.message)); }, delay).unref?.();
  }

  /** Runs a function in the extension's service worker (its chrome.* APIs). */
  async inExtension(fn, arg) {
    if (!this.worker) throw Error('The dedicated browser is not running.');
    return this.worker.evaluate(fn, arg);
  }

  /** The extension's own emergency stop (the same flag v16's Pause all set). */
  emergencyStop() {
    return this.inExtension(() => chrome.storage.local.set({ operator_emergency_v10: true })).catch(() => {});
  }

  clearEmergency() {
    return this.inExtension(() => chrome.storage.local.remove('operator_emergency_v10')).catch(() => {});
  }

  /** The model settings v16 kept in the extension, for moving the key into the OS credential store. */
  readModelSettings() {
    return this.inExtension(async () => {
      const s = (await chrome.storage.local.get('operator_settings')).operator_settings || {};
      return { provider: s.provider || null, apiKey: typeof s.apiKey === 'string' ? s.apiKey : '', model: s.model || null };
    });
  }
}
