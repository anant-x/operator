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
const run = (cmd, args, opts) => new Promise((resolve) => {
  const child = execFile(cmd, args, { timeout: 15000, maxBuffer: 1 << 20, ...opts }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || ''), error: err }));
  child.stdin?.end();
});

// Inside Operator.app: the bundled Node and the host script (see native/app/src/host.rs).
export const BUNDLE_NODE = 'Contents/Helpers/node';
export const BUNDLE_HOST = 'Contents/Resources/apps/chrome/host.js';
/** Copies that must never be written into a launcher: macOS moves or deletes them. */
export const TEMPORARY = /\/AppTranslocation\/|^\/Volumes\/|^\/private\/var\/folders\/|^\/var\/folders\//;

/**
 * The launcher Chrome starts. It finds the installed Operator each time it runs (the
 * installation record, then /Applications, then ~/Applications), so moving, replacing or
 * updating the app never leaves Chrome starting a host that no longer exists. A translocated or
 * disk-image copy is never used. With no app bundle (development, Linux) it runs the Node and
 * host that wrote it. When nothing can run it tells the extension why, in Chrome's own message
 * format, instead of exiting silently ("Native host has exited").
 */
export function launcherScript({ env = {}, keep = ['OPERATOR_HOME', 'OPERATOR_DAEMON_DIR', 'OPERATOR_DAEMON_SOCKET'], appBundle = null, node, host = HOST_SCRIPT, applications = '/Applications' } = {}) {
  const writer = appBundle && !TEMPORARY.test(appBundle) ? appBundle : '';
  const direct = node && host && !TEMPORARY.test(node) && !TEMPORARY.test(host) && !(writer && node.startsWith(writer + '/'));
  const message = JSON.stringify({ type: 'launch_failed', code: 'app_missing', message: 'Chrome could not find Operator. Open Operator from your Applications folder, then click Repair Chrome Connection in Connections.' });
  return [
    '#!/bin/sh',
    '# Started by Chrome for Operator\'s extension. Written by the Operator app; do not edit.',
    '# Finds the installed Operator every time, so moving or updating the app never breaks Chrome.',
    ...keep.filter((k) => env[k]).map((k) => `export ${k}=${quote(env[k])}`),
    'home_dir="${OPERATOR_HOME:-$HOME/.operator}"',
    `node_rel=${quote(BUNDLE_NODE)}`,
    `host_rel=${quote(BUNDLE_HOST)}`,
    'usable() {',
    '  case "$1" in ""|*/AppTranslocation/*|/Volumes/*|/private/var/folders/*|/var/folders/*) return 1 ;; esac',
    '  [ -x "$1/$node_rel" ] && [ -f "$1/$host_rel" ]',
    '}',
    'recorded=$(sed -n \'s/^[[:space:]]*"app"[[:space:]]*:[[:space:]]*"\\(.*\\)",\\{0,1\\}[[:space:]]*$/\\1/p\' "$home_dir/install/current.json" 2>/dev/null | head -n 1)',
    `for app in "$recorded" ${quote(join(applications, 'Operator.app'))} "$HOME/Applications/Operator.app"${writer ? ` ${quote(writer)}` : ''}; do`,
    '  if usable "$app"; then OPERATOR_CHROME_APP="$app" exec "$app/$node_rel" "$app/$host_rel" "$@"; fi',
    'done',
    ...(direct ? [
      '# No installed app bundle (development or Linux install): the Node and host that wrote this file.',
      `if [ -x ${quote(node)} ] && [ -f ${quote(host)} ]; then exec ${quote(node)} ${quote(host)} "$@"; fi`,
    ] : []),
    `msg=${quote(message)}`,
    'len=${#msg}',
    // Chrome's framing: a 32-bit length in native (little-endian) byte order, then the JSON.
    'printf "$(printf \'\\\\%03o\\\\%03o\\\\%03o\\\\%03o\' $((len % 256)) $((len / 256 % 256)) 0 0)"',
    'printf \'%s\' "$msg"',
    'exit 3',
    '',
  ].join('\n');
}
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

function compareVersion(a, b) {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
}

/** What each connection state means and what the owner can do (Repair handles the rest). */
export const ADVICE = {
  not_set_up: { what: 'Chrome is not connected to Operator yet.', action: 'Click Connect Chrome and load the folder it shows in chrome://extensions (once).' },
  manifest_wrong: { what: 'Chrome\'s connection file for Operator is missing or points at an old copy.', action: 'Click Repair Chrome Connection.' },
  waiting_for_extension: { what: 'The Operator extension has not connected yet.', action: 'In chrome://extensions, check that Developer mode is on and the Operator extension is loaded and turned on (Load unpacked → the folder Connect Chrome shows).' },
  // Chrome turns unpacked extensions off when Developer mode is switched off (at its next reload or restart).
  extension_disconnected: { what: 'The Operator extension is not connected right now.', action: 'Open Chrome. If it is open, check in chrome://extensions that Developer mode is on and the Operator extension is turned on, or click Repair Chrome Connection.' },
  stale: { what: 'Chrome\'s connection stopped answering.', action: 'The extension reconnects by itself within a minute; if not, click Repair Chrome Connection.' },
  extension_outdated: { what: 'Chrome is running an older copy of the Operator extension.', action: 'Chrome reloads it by itself; if it stays, click the reload icon on the Operator extension in chrome://extensions.' },
  launcher_broken: { what: 'Chrome cannot start Operator\'s connection.', action: 'Move Operator to Applications (from Downloads or the disk image), open it from there, then click Repair Chrome Connection.' },
  core_unreachable: { what: 'Chrome\'s connection cannot reach Operator\'s background service.', action: 'Open Operator. If the problem stays, use Repair All in Health.' },
};

export class ChromeConnector {
  /**
   * @param {object} o
   * @param {string} o.version     the app's version (the extension copy gets the same)
   * @param {string} o.node        the Node that runs the host (the app's bundled Node)
   * @param {() => any} o.owner    the owner's daemon client, or null while the core is down
   */
  constructor({ env = process.env, platform = process.platform, home = env.HOME || homedir(), version, node = process.execPath, owner = () => null, log = () => {}, opener = null, source = EXTENSION_SOURCE,
    appBundle = env.OPERATOR_APP_BUNDLE || null, applications = env.OPERATOR_APPLICATIONS_DIR || '/Applications' } = {}) {
    Object.assign(this, { env, platform, home, version, node, owner, log, source, appBundle, applications });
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
    const script = launcherScript({ env: this.env, appBundle: this.appBundle, node: this.node, host: HOST_SCRIPT, applications: this.applications });
    let current = null;
    try { current = await readFile(this.launcher, 'utf8'); } catch { /* first time */ }
    if (current !== script) {
      const tmp = `${this.launcher}.${process.pid}.tmp`;
      await writeFile(tmp, script, { mode: 0o700 });
      await rename(tmp, this.launcher); // atomic: Chrome never starts a half-written launcher
    }
    await chmod(this.launcher, 0o700);
    const ids = [EXTENSION_ID, ...String(this.env.OPERATOR_CHROME_EXTENSION_IDS || '').split(',').filter((x) => /^[a-p]{32}$/.test(x))];
    const manifest = { name: HOST_NAME, description: 'Operator: connects your Chrome to the Operator app', path: this.launcher, type: 'stdio', allowed_origins: ids.map((id) => `chrome-extension://${id}/`) };
    const written = [];
    const body = JSON.stringify(manifest, null, 2) + '\n';
    for (const [i, dir] of this.hostDirs().entries()) {
      // Google Chrome's folder always (Chrome may not have run yet); other browsers only if present.
      if (i > 0 && !(await exists(dirname(dir)))) continue;
      await mkdir(dir, { recursive: true });
      const file = join(dir, `${HOST_NAME}.json`);
      let same = false;
      try { same = (await readFile(file, 'utf8')) === body; } catch { /* missing */ }
      if (!same) { const tmp = `${file}.${process.pid}.tmp`; await writeFile(tmp, body); await rename(tmp, file); }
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
    // While the background service is down the answer is "not connected" now, not after the
    // client's wait for a reconnection.
    if (!owner || owner.connected === false) return null;
    const list = await owner.call('endpoint.list', {}, { timeoutMs: 5000 }).catch(() => []);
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

  /** Each host manifest Chrome reads: present, pointing at this launcher, allowing Operator's extension. */
  async manifests() {
    const out = [];
    for (const dir of this.hostDirs()) {
      const file = join(dir, `${HOST_NAME}.json`);
      let m = null, problem = null;
      try { m = JSON.parse(await readFile(file, 'utf8')); } catch (e) { problem = e.code === 'ENOENT' ? 'missing' : 'unreadable'; }
      if (m) {
        if (m.name !== HOST_NAME || m.type !== 'stdio') problem = 'invalid';
        else if (m.path !== this.launcher) problem = 'points elsewhere';
        else if (!(m.allowed_origins || []).includes(`chrome-extension://${EXTENSION_ID}/`)) problem = 'does not allow Operator\'s extension';
      }
      out.push({ file, browser: dirname(dir).split('/').pop(), ok: !problem, problem, path: m?.path || null });
    }
    return out;
  }

  /**
   * Starts the launcher the way Chrome does (with --probe) and reports what it found: which app it
   * resolved, whether the host runs, and whether it reaches operatord.
   */
  async probe({ timeoutMs = 12000 } = {}) {
    if (!(await exists(this.launcher))) return { ok: false, stage: 'launcher', code: 'launcher_missing', message: 'The Chrome launcher is missing.' };
    const r = await run('/bin/sh', [this.launcher, '--probe'], { env: { ...this.env, HOME: this.home }, timeout: timeoutMs, encoding: 'latin1' });
    const raw = r.stdout;
    if (raw.length > 4 && raw.charCodeAt(0) + raw.charCodeAt(1) * 256 === raw.length - 4 && raw.slice(4).startsWith('{')) {
      try { const m = JSON.parse(raw.slice(4)); return { ok: false, stage: 'launcher', code: m.code || 'launch_failed', message: m.message }; } catch { /* fall through */ }
    }
    const line = raw.trim().split('\n').pop() || '';
    try {
      const j = JSON.parse(line);
      return j.ok ? { ok: true, stage: 'done', app: j.app, node: j.node, protocol: j.protocol, core: j.core }
        : { ok: false, stage: 'core', code: j.core?.code || 'unreachable', message: j.core?.message || 'The host could not reach Operator\'s background service.', app: j.app };
    } catch {
      return { ok: false, stage: 'host', code: 'host_failed', message: `The host did not start (${(r.stderr || r.error?.message || 'no output').trim().slice(0, 200)}).` };
    }
  }

  /**
   * One state for the whole connection, from cheap local facts (no process is started):
   * not_set_up, manifest_missing, manifest_wrong, waiting_for_extension, extension_disconnected,
   * stale, extension_outdated, connected. Repair adds launcher and core checks (probe()).
   */
  async state(status = null) {
    const st = status || await this.status();
    if (!(await this.installed())) return { state: 'not_set_up', ...ADVICE.not_set_up };
    const ms = await this.manifests();
    if (!ms.some((m) => m.ok)) return { state: ms.every((m) => m.problem === 'missing') ? 'manifest_missing' : 'manifest_wrong', ...ADVICE.manifest_wrong, evidence: ms.filter((m) => !m.ok).map((m) => `${m.file}: ${m.problem}`) };
    if (!st.connected) return st.paired.length ? { state: 'extension_disconnected', ...ADVICE.extension_disconnected } : { state: 'waiting_for_extension', ...ADVICE.waiting_for_extension };
    const info = st.endpoint?.info || {};
    if (info.protocol >= 2 && info.last_seen && Date.now() - info.last_seen > 90000) return { state: 'stale', ...ADVICE.stale, evidence: [`last heartbeat ${Math.round((Date.now() - info.last_seen) / 1000)} s ago`] };
    const want = String(this.version || '').split('-')[0];
    if (want && info.version && compareVersion(info.version, want) < 0) return { state: 'extension_outdated', ...ADVICE.extension_outdated, evidence: [`extension ${info.version}, app ${want}`] };
    return { state: 'connected', what: 'Chrome is connected.', action: null };
  }

  /** Everything Repair looks at, including starting the launcher once. */
  async diagnose() {
    const status = await this.status();
    const state = await this.state(status);
    const probe = state.state === 'not_set_up' ? null : await this.probe();
    let overall = state;
    if (probe && !probe.ok && !['connected', 'stale'].includes(state.state)) {
      overall = probe.stage === 'core' ? { state: 'core_unreachable', what: probe.message, action: ADVICE.core_unreachable.action }
        : { state: 'launcher_broken', what: probe.message, action: ADVICE.launcher_broken.action };
    }
    return { ...overall, status, manifests: await this.manifests(), probe, checked_at: Date.now() };
  }

  /**
   * Repair Chrome Connection: refreshes the extension copy, launcher and manifests, checks the
   * launcher end to end, opens the pairing window, and waits (up to waitMs) for the extension to
   * reconnect. Nothing in Chrome is changed (Chrome allows no outside changes to its extensions);
   * what still needs the owner is returned as steps. Returns {before, after, steps, fixed}.
   */
  async repair({ waitMs = 35000, pollMs = 1000, pair = true } = {}) {
    const before = await this.diagnose();
    const steps = [];
    const step = async (id, label, fn) => {
      try { const detail = await fn(); steps.push({ id, label, ok: true, ...(detail || {}) }); return detail; }
      catch (e) { steps.push({ id, label, ok: false, error: String(e.message || e).slice(0, 300) }); return null; }
    };
    await step('extension', 'Extension folder matches the app', async () => {
      let onDisk = null;
      try { onDisk = JSON.parse(await readFile(join(this.extDir, 'manifest.json'), 'utf8')); } catch { /* missing */ }
      const want = String(this.version || '').split('-')[0];
      if (onDisk && onDisk.version === want && onDisk.key === CHROME_KEY) return { changed: false };
      await installExtension({ source: this.source, dest: this.extDir, version: this.version });
      return { changed: true, detail: `${onDisk?.version || 'missing'} → ${want}` };
    });
    await step('host', 'Launcher and host manifests point at the installed Operator', async () => {
      const files = await this.#writeHost();
      return { changed: before.manifests.some((m) => !m.ok), detail: `${files.length} manifest${files.length === 1 ? '' : 's'}` };
    });
    const probe = await step('probe', 'The launcher starts the host and reaches Operator\'s background service', async () => {
      const p = await this.probe();
      if (!p.ok) throw Object.assign(Error(p.message), { probe: p });
      return { detail: p.app ? `runs from ${p.app}` : 'runs from this copy', probe: p };
    });
    // `pair: false` is the automatic repair: files only. Opening the pairing window lets a new
    // browser pair, so only the owner's Repair button does it.
    if (pair && !(await this.endpoint())) {
      await step('pairing', 'Pairing window open for this browser', async () => ({ until: await this.pairings.openWindow() }));
      if (probe) {
        await step('reconnect', 'Waiting for Chrome to reconnect', async () => {
          const end = Date.now() + waitMs;
          while (Date.now() < end) { if (await this.endpoint()) return { detail: 'reconnected' }; await new Promise((r) => setTimeout(r, pollMs)); }
          throw Error('Chrome did not reconnect yet.');
        });
      }
    }
    const after = await this.diagnose();
    return { before: { state: before.state, what: before.what }, after: { state: after.state, what: after.what, action: after.action }, steps, fixed: after.state === 'connected', diagnosis: after };
  }

  /** A call to the owner's Chrome as the owner (site authorization, downloads, tabs for the app). */
  async call(method, params = {}, { effect = 'read', timeoutMs = 30000 } = {}) {
    const owner = this.owner();
    if (!owner) throw Error('Operator core is not running.');
    return owner.callEndpoint(ENDPOINT, method, params, { effect, timeoutMs });
  }
}

export { readConfig };
