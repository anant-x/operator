// Connect Chrome: puts Operator's bridge into the owner's everyday Google Chrome.
//   1. A copy of the extension, with Operator's fixed key (identity.js), in a stable folder the
//      owner loads once in chrome://extensions (Chrome allows no silent install of an extension
//      from outside its store). The app refreshes the copy on every launch, and the extension
//      reloads itself when the copy on disk is newer, so the extension updates with the app.
//   2. A launcher that starts the host (host.js) on the app's own Node.
//   3. The native-messaging host manifest in Chrome's folder, allowing only Operator's extension.
//   4. A ten-minute pairing window (pairing.js) for the install that connects next.
import { execFile } from 'node:child_process';
import { access, chmod, cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHROME_KEY, ENDPOINT, EXTENSION_ID, HOST_NAME } from './identity.js';
import { chromePaths, readConfig } from './host.js';
import { Pairings } from './pairing.js';

const exists = (p) => access(p).then(() => true, () => false);
const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
export const HOST_SCRIPT = fileURLToPath(new URL('./host.js', import.meta.url));
export const EXTENSION_SOURCE = fileURLToPath(new URL('../extension/', import.meta.url));

/** Where Chrome looks for a user's native-messaging hosts, Google Chrome first. */
export function nativeHostDirs({ platform = process.platform, home = homedir(), env = process.env } = {}) {
  if (env.OPERATOR_CHROME_NM_DIRS) return env.OPERATOR_CHROME_NM_DIRS.split(delimiter).filter(Boolean);
  if (platform === 'darwin') {
    const s = join(home, 'Library/Application Support');
    return ['Google/Chrome', 'Google/Chrome Beta', 'Google/Chrome Canary', 'Chromium'].map((b) => join(s, b, 'NativeMessagingHosts'));
  }
  if (platform === 'linux') {
    const c = env.XDG_CONFIG_HOME || join(home, '.config');
    return ['google-chrome', 'google-chrome-beta', 'chromium'].map((b) => join(c, b, 'NativeMessagingHosts'));
  }
  return [];
}

/** The folder the owner loads in Chrome: visible, outside the app bundle, stable across updates. */
export function extensionDir({ platform = process.platform, home = homedir(), env = process.env } = {}) {
  if (env.OPERATOR_CHROME_EXTENSION_DIR) return env.OPERATOR_CHROME_EXTENSION_DIR;
  if (platform === 'darwin') return join(home, 'Library/Application Support/Operator/Chrome Extension');
  return join(env.XDG_DATA_HOME || join(home, '.local/share'), 'operator', 'chrome-extension');
}

async function chromeApp(platform) {
  if (platform === 'darwin') {
    for (const p of ['/Applications/Google Chrome.app', join(homedir(), 'Applications/Google Chrome.app')]) if (await exists(p)) return p;
    return null;
  }
  if (platform === 'linux') {
    for (const p of ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome']) if (await exists(p)) return p;
  }
  return null;
}

/** Copies the extension with Operator's key and the app's version. Replaces an older copy whole. */
export async function installExtension({ source = EXTENSION_SOURCE, dest, version }) {
  const manifest = JSON.parse(await readFile(join(source, 'manifest.json'), 'utf8'));
  const next = `${dest}.new`, old = `${dest}.old`;
  await rm(next, { recursive: true, force: true });
  await mkdir(dirname(dest), { recursive: true });
  await cp(source, next, { recursive: true, dereference: true, filter: (p) => !/\/\.DS_Store$|\/node_modules\//.test(p) });
  manifest.key = CHROME_KEY;
  if (version) { manifest.version = String(version).split('-')[0]; manifest.version_name = String(version); }
  await writeFile(join(next, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  await rm(old, { recursive: true, force: true });
  if (await exists(dest)) await rename(dest, old);
  await rename(next, dest);
  await rm(old, { recursive: true, force: true });
  return { dir: dest, version: manifest.version };
}

export class ChromeConnector {
  /**
   * @param {object} o
   * @param {string} o.version     the app's version (the extension copy gets the same)
   * @param {string} o.node        the Node that runs the host (the app's bundled Node)
   * @param {() => any} o.owner    the owner's daemon client, or null while the core is down
   */
  constructor({ env = process.env, platform = process.platform, home = env.HOME || homedir(), version, node = process.execPath, owner = () => null, log = () => {}, opener = null, source = EXTENSION_SOURCE } = {}) {
    Object.assign(this, { env, platform, home, version, node, owner, log, source });
    this.paths = chromePaths(env, home);
    this.pairings = new Pairings(this.paths.dir);
    this.extDir = extensionDir({ platform, home, env });
    this.launcher = join(this.paths.dir, 'operator-chrome-host');
    this.opener = opener || ((args) => new Promise((r) => execFile(args[0], args.slice(1), () => r())));
  }

  hostDirs() { return nativeHostDirs({ platform: this.platform, home: this.home, env: this.env }); }

  async #writeHost() {
    await mkdir(this.paths.dir, { recursive: true, mode: 0o700 });
    await chmod(this.paths.dir, 0o700);
    const keep = ['OPERATOR_HOME', 'OPERATOR_DAEMON_DIR', 'OPERATOR_DAEMON_SOCKET'].filter((k) => this.env[k]);
    await writeFile(this.launcher, [
      '#!/bin/sh',
      '# Started by Chrome for Operator\'s extension (written by the Operator app; do not edit).',
      ...keep.map((k) => `export ${k}=${quote(this.env[k])}`),
      `exec ${quote(this.node)} ${quote(HOST_SCRIPT)} "$@"`,
      '',
    ].join('\n'), { mode: 0o700 });
    await chmod(this.launcher, 0o700);
    const ids = [EXTENSION_ID, ...String(this.env.OPERATOR_CHROME_EXTENSION_IDS || '').split(',').filter((x) => /^[a-p]{32}$/.test(x))];
    const manifest = { name: HOST_NAME, description: 'Operator: connects your Chrome to the Operator app', path: this.launcher, type: 'stdio', allowed_origins: ids.map((id) => `chrome-extension://${id}/`) };
    const written = [];
    for (const [i, dir] of this.hostDirs().entries()) {
      // Google Chrome's folder always (Chrome may not have run yet); other browsers only if present.
      if (i > 0 && !(await exists(dirname(dir)))) continue;
      await mkdir(dir, { recursive: true });
      const file = join(dir, `${HOST_NAME}.json`);
      await writeFile(file, JSON.stringify(manifest, null, 2) + '\n');
      written.push(file);
    }
    await writeFile(this.paths.config, JSON.stringify({ extension_ids: ids, extension_dir: this.extDir, operator_version: this.version, written_at: Date.now() }, null, 2) + '\n', { mode: 0o600 });
    return written;
  }

  /** Was Chrome connected from this computer before? (Then every launch keeps the bridge current.) */
  async installed() { return exists(this.paths.config); }

  /**
   * The Connect Chrome button. Installs or refreshes everything, opens the pairing window and,
   * unless `open` is false, shows Chrome's extensions page and the folder to load.
   */
  async connect({ open = !this.env.OPERATOR_CHROME_NO_OPEN } = {}) {
    const ext = await installExtension({ source: this.source, dest: this.extDir, version: this.version });
    const manifests = await this.#writeHost();
    const until = await this.pairings.openWindow();
    this.log(`Chrome bridge installed (${manifests.length} host manifest${manifests.length === 1 ? '' : 's'}); pairing open until ${new Date(until).toISOString()}`);
    const already = await this.endpoint();
    if (open && !already) await this.#show();
    return { ...(await this.status()), installed_version: ext.version, steps: already ? [] : this.steps() };
  }

  steps() {
    const mac = this.platform === 'darwin';
    return [
      'In Chrome, open chrome://extensions and turn on Developer mode (top right).',
      `Drag the "${mac ? 'Chrome Extension' : 'chrome-extension'}" folder${mac ? ' from the Finder window' : ''} onto that page, or click Load unpacked and choose it.`,
      'Operator connects within a few seconds. You do this once: the extension updates with the app.',
    ];
  }

  async #show() {
    if (this.platform === 'darwin') {
      const app = await chromeApp('darwin');
      if (app) await this.opener(['open', '-a', app, 'chrome://extensions/']);
      await this.opener(['open', '-R', this.extDir]);
    } else if (this.platform === 'linux') {
      const bin = await chromeApp('linux');
      if (bin) await this.opener([bin, 'chrome://extensions/']);
      await this.opener(['xdg-open', dirname(this.extDir)]);
    }
  }

  /** At every app launch: keep the extension copy, launcher and manifests current (paths move on update). */
  async refresh() {
    if (!(await this.installed())) return { refreshed: false };
    let onDisk = null;
    try { onDisk = JSON.parse(await readFile(join(this.extDir, 'manifest.json'), 'utf8')); } catch { /* removed */ }
    const want = String(this.version || '').split('-')[0];
    let updated = false;
    if (!onDisk || onDisk.version !== want || onDisk.key !== CHROME_KEY) { await installExtension({ source: this.source, dest: this.extDir, version: this.version }); updated = true; }
    await this.#writeHost();
    return { refreshed: true, extension_updated: updated };
  }

  /** Disconnect Chrome: Chrome can no longer start the host, and every pairing is forgotten. */
  async disconnect() {
    for (const dir of this.hostDirs()) await rm(join(dir, `${HOST_NAME}.json`), { force: true });
    await this.pairings.revokeAll();
    await this.pairings.closeWindow();
    await rm(this.paths.config, { force: true });
    return this.status();
  }

  async endpoint() {
    const owner = this.owner();
    if (!owner) return null;
    const list = await owner.call('endpoint.list').catch(() => []);
    return list.find((e) => e.name === ENDPOINT) || null;
  }

  async status() {
    const manifests = [];
    for (const dir of this.hostDirs()) { const f = join(dir, `${HOST_NAME}.json`); if (await exists(f)) manifests.push(f); }
    let onDisk = null;
    try { onDisk = JSON.parse(await readFile(join(this.extDir, 'manifest.json'), 'utf8')).version; } catch { /* not installed */ }
    let w = null;
    try { w = JSON.parse(await readFile(this.pairings.windowFile, 'utf8')); } catch { /* closed */ }
    const endpoint = await this.endpoint();
    return {
      installed: manifests.length > 0, connected: Boolean(endpoint), endpoint,
      extension_id: EXTENSION_ID, extension_dir: this.extDir, extension_version: onDisk, app_version: this.version,
      host_manifests: manifests, paired: await this.pairings.list(),
      pairing_until: w && w.until > Date.now() ? w.until : null,
      chrome_found: Boolean(await chromeApp(this.platform)),
    };
  }

  /** A call to the owner's Chrome as the owner (site authorization, downloads, tabs for the app). */
  async call(method, params = {}, { effect = 'read', timeoutMs = 30000 } = {}) {
    const owner = this.owner();
    if (!owner) throw Error('Operator core is not running.');
    return owner.callEndpoint(ENDPOINT, method, params, { effect, timeoutMs });
  }
}

export { readConfig };
