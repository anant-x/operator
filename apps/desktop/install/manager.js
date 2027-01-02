// Operator's installation manager (v18).
//
// The failures it exists for: v16 left in Applications while v17.1 ran from Downloads, a copy
// macOS ran from a temporary AppTranslocation path, old app processes still running, a login
// item pointing at a copy that moved, and LaunchServices holding several registrations of one
// bundle id. It finds every copy and every running Operator process, decides which copy is the
// canonical installation, records it in ~/.operator/install/current.json (which the Chrome
// launcher and the health checks resolve), and repairs what it safely can.
//
// It never deletes an application: an extra copy is archived (renamed out of the way with a
// manifest, so it cannot be launched or registered, and can be restored). It only signals a
// process after re-reading its command line and confirming it runs from a bundle whose Info.plist
// carries Operator's bundle id; a process merely named "Operator" is never touched. Archiving a
// copy and quitting another copy are consequential and need the owner's confirmation.
import { execFile } from 'node:child_process';
import { access, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { constants, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { readBundle, REQUIRED } from '../update/bundle.js';
import { isNewer } from '../../../packages/daemon-client/index.js';

const run = promisify(execFile);
export const BUNDLE_ID = 'dev.anant-x.operator';
export const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** Where a copy lives, as the owner would describe it. */
export function locationOf(app, { home = homedir(), roots = defaultRoots(home) } = {}) {
  if (!app) return 'unknown';
  const p = resolve(app);
  const inside = (dir) => p.startsWith(resolve(dir) + sep);
  if (/\/AppTranslocation\//.test(p)) return 'translocated';
  if (/^\/Volumes\//.test(p) && !/^\/Volumes\/Macintosh HD\//.test(p)) return 'disk_image';
  if (inside(roots.applications) && dirname(p) === resolve(roots.applications)) return 'applications';
  if (inside(roots.userApplications) && dirname(p) === resolve(roots.userApplications)) return 'user_applications';
  if (inside(roots.downloads)) return 'downloads';
  if (inside(roots.desktop)) return 'desktop';
  if (/\/native\/app\/target\//.test(p) || /\/dist\//.test(p)) return 'development';
  return 'other';
}

export const CANONICAL_LOCATIONS = new Set(['applications', 'user_applications']);
const TEMPORARY = new Set(['translocated', 'disk_image']);

export function defaultRoots(home = homedir()) {
  return { applications: '/Applications', userApplications: join(home, 'Applications'), downloads: join(home, 'Downloads'), desktop: join(home, 'Desktop') };
}

/**
 * App Translocation mounts from `/sbin/mount` output: macOS runs a quarantined app that the owner
 * has not moved in Finder from a read-only nullfs mount under .../AppTranslocation/<id>. Each line
 * reads "<original> on <mount point> (nullfs, ...)"; the original is the app (or its folder) as it
 * was when macOS mounted it, which may since have been moved.
 */
export function translocationMounts(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    const m = /^(.+?) on (\/.*\/AppTranslocation\/[^ ]+) \((.*)\)\s*$/.exec(line.trim());
    if (m) out.push({ source: m[1], mountpoint: m[2], options: m[3] });
  }
  return out;
}

const noPrivate = (p) => String(p).replace(/^\/private(?=\/var\/|\/tmp\/)/, '');

/** Where a translocated app really is: its original path from the mount table, or null. */
export function translocationOriginal(app, mounts) {
  const p = noPrivate(resolve(app));
  for (const m of mounts) {
    const mp = noPrivate(m.mountpoint);
    if (p !== mp && !p.startsWith(mp + '/')) continue;
    const rest = p.slice(mp.length).replace(/^\/d(?=\/)/, '');   // .../AppTranslocation/<id>/d/Operator.app
    if (/\.app$/i.test(m.source) && basename(m.source) === basename(p)) return m.source;
    return join(m.source, rest.replace(/^\//, '') || basename(p));
  }
  return null;
}

/**
 * Starts `app` once process `pid` (this Operator) has exited, through LaunchServices as Finder
 * would. Opening it while this copy still runs would only bring this copy forward again (one
 * Operator per Mac), so the open waits for the exit; it gives up after a minute rather than open
 * a copy into a running one. Nothing about macOS's checks of the opened app is changed.
 */
export function openAfterExit(app, pid, { spawnFn = null, waitS = 60, open = '/usr/bin/open' } = {}) {
  const script = 'i=0; while kill -0 "$1" 2>/dev/null; do i=$((i+1)); [ "$i" -ge "$3" ] && exit 1; sleep 0.1; done; sleep 0.5; exec "$4" "$2"';
  return import('node:child_process').then(({ spawn }) => {
    const child = (spawnFn || spawn)('/bin/sh', ['-c', script, 'operator-handover', String(pid), app, String(waitS * 10), open], { detached: true, stdio: 'ignore' });
    child.unref?.();
    return { pid: child.pid ?? null };
  });
}

/** Classifies a process command line that runs from an app bundle, or null. */
export function classifyProcess(args) {
  const m = /^(.*?\.app)\/Contents\/(MacOS\/[^/\s]+|Helpers\/node|Helpers\/operatord)(?=\s|$)(.*)$/.exec(args);
  if (!m) return null;
  const [, app, exe, rest] = m;
  let role = 'other';
  if (exe.startsWith('MacOS/')) role = 'app';
  else if (exe === 'Helpers/operatord') role = 'daemon';
  else if (/apps\/desktop\/(shell|start)\.js/.test(rest)) role = 'host';
  else if (/apps\/core\/host\.js/.test(rest)) role = 'agent_host';
  else if (/apps\/chrome\/host\.js/.test(rest)) role = 'chrome_host';
  return { app, role, executable: `${app}/Contents/${exe}` };
}

/** Reads a LaunchAgent plist's ProgramArguments (the flat plist reader has no arrays). */
export function programArguments(xml) {
  const m = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(String(xml));
  if (!m) return [];
  const unesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  return [...m[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((x) => unesc(x[1]));
}

function launchAgentPlist(label, args) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n  <dict>\n  <key>Label</key>\n  <string>${esc(label)}</string>\n  <key>AssociatedBundleIdentifiers</key>\n  <array><string>${BUNDLE_ID}</string></array>\n  <key>ProgramArguments</key>\n  <array>${args.map((a) => `<string>${esc(a)}</string>`).join('')}</array>\n  <key>RunAtLoad</key>\n  <true/>\n  </dict>\n</plist>`;
}

export class InstallManager {
  /**
   * @param {object} o
   * @param {string|null} o.self   the running bundle (OPERATOR_APP_BUNDLE), null outside the app
   */
  constructor({ env = process.env, self = env.OPERATOR_APP_BUNDLE || null, home = env.HOME || homedir(), operatorHome = null, platform = process.platform,
    exec = run, roots = null, mdfind = platform === 'darwin', log = () => {} } = {}) {
    Object.assign(this, { env, self: self ? resolve(self) : null, home, platform, exec, mdfind, log });
    this.operatorHome = operatorHome || env.OPERATOR_HOME || join(home, '.operator');
    this.roots = roots || { ...defaultRoots(home), ...(env.OPERATOR_APPLICATIONS_DIR ? { applications: env.OPERATOR_APPLICATIONS_DIR } : {}) };
    this.dir = join(this.operatorHome, 'install');
    this.recordFile = join(this.dir, 'current.json');
    this.archiveDir = join(this.dir, 'archive');
  }

  where(app) { return locationOf(app, { home: this.home, roots: this.roots }); }

  /** A bundle at `app` if it is Operator's (by bundle id), else null. */
  async bundle(app) {
    try {
      const b = await readBundle(app);
      if (b.id !== BUNDLE_ID) return null;
      return { path: resolve(app), id: b.id, version: b.version, build: Number.isFinite(b.build) ? b.build : null, channel: b.channel, location: this.where(app) };
    } catch { return null; }
  }

  /** Every copy of Operator: the standard folders, Spotlight's index (macOS) and this one. */
  async copies() {
    const found = new Set();
    for (const root of Object.values(this.roots)) {
      let names = [];
      try { names = await readdir(root); } catch { continue; }
      for (const n of names) if (/^operator.*\.app$/i.test(n)) found.add(resolve(join(root, n)));
    }
    if (this.mdfind) {
      try {
        const { stdout } = await this.exec('/usr/bin/mdfind', [`kMDItemCFBundleIdentifier == '${BUNDLE_ID}'`], { timeout: 8000 });
        for (const l of stdout.split('\n')) {
          const p = l.trim();
          if (p.endsWith('.app') && !p.includes('/.Trash/') && !p.startsWith(this.archiveDir) && !/\/Contents\//.test(p)) found.add(resolve(p));
        }
      } catch { /* Spotlight off or slow: the folders above still count */ }
    }
    if (this.self) found.add(this.self);
    const list = [];
    for (const p of found) {
      const b = await this.bundle(p);
      if (b) list.push({ ...b, self: p === this.self });
    }
    return list.sort((a, b) => (isNewer(a.version, a.build, b.version, b.build) ? -1 : isNewer(b.version, b.build, a.version, a.build) ? 1 : a.path.localeCompare(b.path)));
  }

  /** Processes running from any Operator.app bundle (app, desktop host, agent host, daemon, Chrome host). */
  async instances() {
    let stdout = '';
    try { ({ stdout } = await this.exec('ps', ['-A', '-ww', '-o', 'pid=,ppid=,args='], { timeout: 8000, maxBuffer: 8 << 20 })); } catch { return []; }
    const out = [];
    for (const line of stdout.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (!m) continue;
      const c = classifyProcess(m[3]);
      if (!c) continue;
      out.push({ pid: Number(m[1]), ppid: Number(m[2]), ...c, app: resolve(c.app), self: this.self ? resolve(c.app) === this.self : false, command: m[3].slice(0, 300) });
    }
    return out;
  }

  async record() {
    try { return JSON.parse(await readFile(this.recordFile, 'utf8')); } catch { return null; }
  }

  /**
   * The canonical installation: the recorded one while it exists and is Operator, else
   * /Applications/Operator.app, else ~/Applications/Operator.app. Null when there is none.
   */
  async canonical() {
    const rec = await this.record();
    if (rec?.app && await this.bundle(rec.app)) return resolve(rec.app);
    for (const p of [join(this.roots.applications, 'Operator.app'), join(this.roots.userApplications, 'Operator.app')]) {
      if (await this.bundle(p)) return resolve(p);
    }
    return null;
  }

  /** The login item the app's "Open at login" writes, and whether it starts the canonical copy. */
  async launchAgent(canonical = null) {
    const file = join(this.home, 'Library', 'LaunchAgents', 'Operator.plist');
    let xml;
    try { xml = await readFile(file, 'utf8'); } catch { return { file, exists: false }; }
    const args = programArguments(xml);
    const exe = args[0] || null;
    const app = exe ? (/^(.*?\.app)\//.exec(exe) || [])[1] || null : null;
    let problem = null;
    if (!exe) problem = 'it has no program to start';
    else if (!existsSync(exe)) problem = `it starts ${exe}, which no longer exists`;
    else if (app && TEMPORARY.has(this.where(app))) problem = `it starts a temporary copy (${app})`;
    else if (canonical && app && resolve(app) !== canonical) problem = `it starts ${app}, not the installed copy ${canonical}`;
    return { file, exists: true, args, app, ok: !problem, problem };
  }

  /**
   * For a translocated copy: the original it was made from (from the mount table), whether that
   * is still there, and where it is. Null when this is not a translocated path or macOS says nothing.
   */
  async translocationOrigin(app = this.self) {
    if (!app || this.where(app) !== 'translocated') return null;
    let text = '';
    try { ({ stdout: text } = await this.exec('/sbin/mount', [], { timeout: 5000 })); } catch { return null; }
    const original = translocationOriginal(app, translocationMounts(text));
    if (!original) return null;
    const there = await this.bundle(original);
    return { original, exists: Boolean(there), location: this.where(original), build: there?.build ?? null, version: there?.version ?? null };
  }

  /** Whether this process runs under Rosetta on Apple silicon. */
  async translated() {
    if (this.platform !== 'darwin') return false;
    try { const { stdout } = await this.exec('/usr/sbin/sysctl', ['-n', 'sysctl.proc_translated'], { timeout: 3000 }); return stdout.trim() === '1'; } catch { return false; }
  }

  /** Files every bundle has, checked in this copy; `deep` also verifies the code signature (macOS). */
  async integrity({ deep = false } = {}) {
    if (!this.self) return { checked: false, reason: 'not running from an app bundle' };
    const missing = [];
    for (const f of REQUIRED) { try { await access(join(this.self, f)); } catch { missing.push(f); } }
    let signature = null;
    if (deep && this.platform === 'darwin') {
      try { await this.exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', this.self], { timeout: 120000 }); signature = 'valid'; }
      catch (e) { signature = `invalid: ${String(e.stderr || e.message).trim().slice(0, 200)}`; }
    }
    return { checked: true, missing, signature, ok: missing.length === 0 && (signature === null || signature === 'valid') };
  }

  /**
   * The whole picture and what is wrong with it. Every problem says what was found (evidence)
   * and what fixes it; `automatic` repairs are safe to apply without asking, `consequential`
   * ones (archiving a copy, quitting another copy) need the owner's confirmation.
   */
  async assess({ deep = false } = {}) {
    const [copies, instances, record, translated, integrity] = await Promise.all([this.copies(), this.instances(), this.record(), this.translated(), this.integrity({ deep })]);
    const canonical = await this.canonical();
    const self = this.self ? (copies.find((c) => c.path === this.self) || { path: this.self, location: this.where(this.self), version: null, build: null }) : null;
    const canon = canonical ? copies.find((c) => c.path === canonical) || await this.bundle(canonical) : null;
    const launchAgent = this.platform === 'darwin' || existsSync(join(this.home, 'Library', 'LaunchAgents', 'Operator.plist')) ? await this.launchAgent(canonical) : { exists: false };
    const problems = [];
    const add = (p) => problems.push({ severity: 'warning', automatic: false, consequential: false, ...p });
    const runningOf = (path) => instances.filter((i) => i.app === path && i.role !== 'daemon');

    let handled = false, isInstalledCopy = false;
    if (self && self.location === 'translocated') {
      // macOS runs a quarantined app the owner has not moved in Finder from a temporary read-only
      // copy. Operator never changes the quarantine or any other macOS check: it says which case
      // this is and what fixes it, and can restart from the installed copy once there is one.
      const origin = await this.translocationOrigin(self.path);
      const evidence = [`running from ${self.path}`, ...(origin ? [`macOS made it from ${origin.original}${origin.exists ? '' : ' (no longer there: it was moved)'}`] : [])];
      const installedOk = canon && canon.path !== self.path && (!self.version || !isNewer(self.version, self.build, canon.version, canon.build));
      if (origin && CANONICAL_LOCATIONS.has(origin.location) && origin.exists && (!canon || canon.path === resolve(origin.original))) {
        // The copy in Applications itself is the one macOS translocates: it was put there by
        // something other than Finder (Terminal, a script, an installer), so macOS still treats
        // it as just downloaded.
        add({ id: 'translocated', code: 'translocated_installed', severity: 'error',
          summary: 'macOS still treats Operator in Applications as just downloaded, so it runs a temporary copy of it and updates cannot be installed.',
          evidence, owner_action: 'Quit Operator from the menu bar. In Finder, drag Operator from Applications to the Desktop and back to Applications, then open it from Applications. Moving it in Finder is how macOS records that you chose to keep it; Operator never changes that itself.',
          repair: { id: 'reveal', label: 'Show in Finder', target: origin.original, automatic: false, consequential: false } });
        // It is the installed copy, run from a temporary path: it owns the core and records the real path.
        isInstalledCopy = true;
      } else if (installedOk) {
        // Already moved to Applications (or installed there): this temporary copy kept running.
        add({ id: 'translocated', code: 'translocated_moved', severity: 'error',
          summary: `Operator ${canon.version} is in ${dirname(canon.path)}, but the copy running is the temporary one macOS made before it was moved there.`,
          evidence: [...evidence, `installed: ${canon.path} (${canon.version}, build ${canon.build})`],
          owner_action: 'Switch to the installed Operator: this copy quits and the installed one opens. If this copy comes back, quit it from the menu bar and open Operator from Applications in Finder.',
          repair: { id: 'open_canonical', label: 'Switch to the installed Operator', target: canon.path, automatic: false, consequential: false } });
        handled = true;
      } else {
        const original = origin?.exists ? origin.original : copies.find((c) => c.location === 'downloads' && c.version === self.version && c.build === self.build)?.path;
        add({ id: 'translocated', code: 'translocated', severity: 'error', summary: 'macOS is running Operator from a temporary copy, so updates, the Chrome connection and Open at login cannot point at it.',
          evidence, owner_action: `Quit Operator from the menu bar, drag Operator${original ? ` from ${dirname(original)}` : ''} to Applications in Finder, then open it from Applications.`,
          repair: { id: 'reveal', label: 'Show in Finder', target: original || this.roots.downloads, automatic: false, consequential: false } });
      }
    } else if (self && self.location === 'disk_image') {
      add({ id: 'disk_image', severity: 'error', summary: 'Operator is running from the disk image.', evidence: [`running from ${self.path}`],
        owner_action: 'Drag Operator to Applications, eject the disk image, and open Operator from Applications.' });
    }
    let mayOwn = true;
    if (self && !isInstalledCopy && !CANONICAL_LOCATIONS.has(self.location) && canon && canon.path !== self.path) {
      if (!self.version || !isNewer(self.version, self.build, canon.version, canon.build)) {
        mayOwn = false;
        if (!handled) add({ id: 'not_canonical', severity: 'error', summary: `This is a copy of Operator in ${self.location.replace('_', ' ')}; Operator ${canon.version} is installed in ${dirname(canon.path)}.`,
          evidence: [`this copy: ${self.path} (${self.version ?? '?'}, build ${self.build ?? '?'})`, `installed: ${canon.path} (${canon.version}, build ${canon.build})`],
          owner_action: 'Use the installed Operator. This copy can be archived once it is closed.',
          repair: { id: 'open_canonical', label: 'Switch to the installed Operator', target: canon.path, automatic: false, consequential: false } });
      } else if (!TEMPORARY.has(self.location)) {
        add({ id: 'newer_than_installed', summary: `This copy (${self.version}) is newer than the installed Operator ${canon.version} in ${dirname(canon.path)}.`,
          evidence: [`this copy: ${self.path}`, `installed: ${canon.path}`],
          owner_action: 'Install this version in Applications; the older copy is archived, not deleted.',
          repair: { id: 'install_self', label: `Install ${self.version} in Applications`, target: canon.path, automatic: false, consequential: true } });
      }
    } else if (self && !CANONICAL_LOCATIONS.has(self.location) && !canon && !TEMPORARY.has(self.location) && self.location !== 'development') {
      add({ id: 'not_in_applications', summary: `Operator is running from ${dirname(self.path)}, not Applications.`, evidence: [`running from ${self.path}`],
        owner_action: 'Move Operator to Applications so updates and the Chrome connection keep working if this folder changes.',
        repair: { id: 'install_self', label: 'Move to Applications', target: join(this.roots.applications, 'Operator.app'), automatic: false, consequential: true } });
    }
    for (const c of copies) {
      if (c.self || c.path === canonical || TEMPORARY.has(c.location)) continue;
      const running = runningOf(c.path);
      add({ id: `duplicate:${c.path}`, kind: 'duplicate', summary: `Another copy of Operator (${c.version}, build ${c.build ?? '?'}) is in ${dirname(c.path)}${running.length ? ' and is running' : ''}.`,
        evidence: [`${c.path}`, ...running.map((r) => `pid ${r.pid} (${r.role})`)],
        owner_action: running.length ? 'Quit that copy first, then archive it.' : 'Archive it so macOS and Chrome cannot start it by mistake. It can be restored.',
        repair: running.length
          ? { id: 'quit_instance', label: 'Quit that copy', target: running.find((r) => r.role === 'app')?.pid ?? running[0].pid, automatic: false, consequential: true }
          : { id: 'archive', label: 'Archive this copy', target: c.path, automatic: false, consequential: true } });
    }
    const others = [...new Set(instances.filter((i) => !i.self && ['app', 'host'].includes(i.role)).map((i) => i.app))];
    for (const app of others) {
      if (copies.some((c) => c.path === app && !c.self && c.path !== canonical && !TEMPORARY.has(c.location))) continue; // reported with its copy above
      // On a Mac every app runs from <name>.app/Contents/MacOS: only Operator's own bundles count, and a
      // bundle that is already gone counts when its program was called Operator.
      if (!(await this.bundle(app)) && (existsSync(join(app, 'Contents', 'Info.plist')) || !/^operator.*\.app$/i.test(app.split('/').at(-1)))) continue;
      const procs = instances.filter((i) => i.app === app && ['app', 'host'].includes(i.role));
      add({ id: `instance:${app}`, kind: 'other_instance', summary: `Another copy of Operator is running from ${app}.`, evidence: procs.map((r) => `pid ${r.pid} (${r.role}): ${r.command.slice(0, 120)}`),
        owner_action: 'Quit the other copy so only one Operator manages the core.',
        repair: { id: 'quit_instance', label: 'Quit the other copy', target: (procs.find((r) => r.role === 'app') || procs[0]).pid, automatic: false, consequential: true } });
    }
    if (record?.app && !(await this.bundle(record.app))) {
      add({ id: 'stale_record', summary: `The recorded installation ${record.app} no longer exists.`, evidence: [this.recordFile],
        repair: { id: 'record', label: 'Record the current installation', automatic: true, consequential: false } });
    }
    if (launchAgent.exists && !launchAgent.ok) {
      add({ id: 'launch_agent', summary: `Open at login is set, but ${launchAgent.problem}.`, evidence: [launchAgent.file, `ProgramArguments: ${launchAgent.args.join(' ')}`],
        repair: canonical ? { id: 'launch_agent', label: 'Point Open at login at the installed copy', target: canonical, automatic: true, consequential: false } : undefined,
        owner_action: canonical ? undefined : 'Install Operator in Applications, then turn Open at login off and on again.' });
    }
    if (translated) {
      add({ id: 'rosetta', severity: 'error', summary: 'Operator is running under Rosetta instead of natively on Apple silicon.', evidence: ['sysctl.proc_translated = 1'],
        owner_action: 'Install the current Operator release; it is built for Apple silicon.' });
    }
    if (integrity.checked && !integrity.ok) {
      add({ id: 'integrity', severity: 'error', summary: 'This copy of Operator is damaged.', evidence: [...integrity.missing.map((f) => `missing ${f}`), ...(integrity.signature && integrity.signature !== 'valid' ? [`signature ${integrity.signature}`] : [])],
        owner_action: 'Download Operator again from the releases page and replace this copy.' });
    }
    return { checked_at: Date.now(), self, canonical, copies, instances, record, launchAgent, integrity, mayOwn, problems,
      status: problems.some((p) => p.severity === 'error') ? 'degraded' : problems.length ? 'degraded' : 'healthy' };
  }

  /**
   * Records the canonical installation for the Chrome launcher and health checks. Written for a
   * copy in Applications; for any other stable copy only when no installed copy of the same or a
   * newer version exists; never for a temporary (translocated or disk image) path — a
   * translocated copy records its original in Downloads when one with the same build exists.
   */
  async writeRecord({ copies = null, executable = null, node = null, daemon = null } = {}) {
    if (!this.self) return { written: false, reason: 'not running from an app bundle' };
    copies = copies || await this.copies();
    let target = copies.find((c) => c.path === this.self) || await this.bundle(this.self);
    if (!target) return { written: false, reason: 'this copy is not a valid Operator bundle' };
    const launchedFrom = target.location;
    if (TEMPORARY.has(target.location)) {
      const origin = target.location === 'translocated' ? await this.translocationOrigin(this.self) : null;
      const fromMount = origin?.exists && origin.build === target.build ? await this.bundle(origin.original) : null;
      const original = fromMount || copies.find((c) => c.location === 'downloads' && c.version === target.version && c.build === target.build);
      if (!original) return { written: false, reason: `running from a ${target.location.replace('_', ' ')} path` };
      target = original;
    }
    if (!CANONICAL_LOCATIONS.has(target.location)) {
      const installed = copies.find((c) => CANONICAL_LOCATIONS.has(c.location) && !isNewer(target.version, target.build, c.version, c.build));
      if (installed) return { written: false, reason: `Operator ${installed.version} is installed at ${installed.path}` };
    }
    const rec = { app: target.path, version: target.version, build: target.build, bundle_id: BUNDLE_ID, arch: process.arch, recorded_at: Date.now(),
      executable: executable || join(target.path, 'Contents/MacOS/Operator'), node: node || join(target.path, 'Contents/Helpers/node'),
      daemon: daemon || join(target.path, 'Contents/Helpers/operatord'), launched_from: launchedFrom };
    const prev = await this.record();
    if (prev && prev.app === rec.app && prev.version === rec.version && prev.build === rec.build) return { written: false, unchanged: true, record: prev };
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.recordFile}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(rec, null, 2) + '\n', { mode: 0o600 });
    await rename(tmp, this.recordFile);
    return { written: true, record: rec, previous: prev };
  }

  /**
   * Moves an extra copy out of the way: renamed to <archive>/<time>-<version>-<build>/Operator.app.archived
   * (no longer an app bundle, so it cannot be launched or registered) with a manifest saying
   * where it came from. Refuses this copy, a running copy and anything that is not Operator.
   */
  async archive(path, { confirm = false } = {}) {
    if (!confirm) throw new Error('Archiving a copy of Operator needs your confirmation.');
    const app = resolve(path);
    if (app === this.self) throw new Error('This is the copy that is running; it cannot archive itself.');
    const b = await this.bundle(app);
    if (!b) throw new Error(`${app} is not a copy of Operator; nothing was moved.`);
    const running = (await this.instances()).filter((i) => i.app === app);
    if (running.length) throw new Error(`That copy is running (pid ${running.map((r) => r.pid).join(', ')}). Quit it first.`);
    const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${b.version}-${b.build ?? 0}`;
    const dir = join(this.archiveDir, id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const dest = join(dir, `${basename(app)}.archived`);
    try { await rename(app, dest); }
    catch (e) {
      const why = e.code === 'EXDEV' ? 'it is on another disk' : e.code === 'EACCES' || e.code === 'EPERM' ? 'macOS did not allow moving it' : e.message;
      throw new Error(`Could not archive ${app}: ${why}. You can drag it to the Trash in Finder instead.`);
    }
    const manifest = { id, original: app, archived: dest, version: b.version, build: b.build, location: b.location, archived_at: Date.now() };
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
    if (this.platform === 'darwin') await this.exec(LSREGISTER, ['-u', app], { timeout: 30000 }).catch(() => {});
    const rec = await this.record();
    if (rec?.app === app) await rename(this.recordFile, `${this.recordFile}.replaced-${Date.now()}`).catch(() => {});
    this.log(`Archived ${app} to ${dest}.`);
    return manifest;
  }

  async archived() {
    let ids = [];
    try { ids = await readdir(this.archiveDir); } catch { return []; }
    const out = [];
    for (const id of ids.sort().reverse()) {
      try { out.push(JSON.parse(await readFile(join(this.archiveDir, id, 'manifest.json'), 'utf8'))); } catch { /* not ours */ }
    }
    return out;
  }

  /** Puts an archived copy back where it was (only if nothing is there now). */
  async restore(id) {
    const m = (await this.archived()).find((a) => a.id === id);
    if (!m) throw new Error('No archived copy with that id.');
    if (existsSync(m.original)) throw new Error(`${m.original} exists; move it first.`);
    await mkdir(dirname(m.original), { recursive: true });
    await rename(m.archived, m.original);
    await rename(join(this.archiveDir, id, 'manifest.json'), join(this.archiveDir, id, 'manifest.restored.json')).catch(() => {});
    if (this.platform === 'darwin') await this.exec(LSREGISTER, ['-f', m.original], { timeout: 30000 }).catch(() => {});
    return { restored: m.original };
  }

  /**
   * Quits another running copy. The pid's command line is read again just before the signal and
   * must still run from an Operator bundle (checked by bundle id) as its app or desktop host;
   * this process, its parent and the shared daemon are never signalled.
   */
  async quitInstance(pid, { confirm = false, waitMs = 8000 } = {}) {
    if (!confirm) throw new Error('Quitting another copy of Operator needs your confirmation.');
    pid = Number(pid);
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid) throw new Error('That process cannot be quit from here.');
    const inst = (await this.instances()).find((i) => i.pid === pid);
    if (!inst) throw new Error(`Process ${pid} is not a running copy of Operator; nothing was signalled.`);
    if (!['app', 'host'].includes(inst.role)) throw new Error(`Process ${pid} is Operator's ${inst.role.replace('_', ' ')}, which is managed separately; nothing was signalled.`);
    if (!(await this.bundle(inst.app))) throw new Error(`Process ${pid} runs from ${inst.app}, which is not an Operator bundle; nothing was signalled.`);
    if (inst.self) throw new Error('That is this copy of Operator.');
    process.kill(pid, 'SIGTERM');
    const end = Date.now() + waitMs;
    while (Date.now() < end && alive(pid)) await sleep(100);
    if (alive(pid)) return { quit: false, pid, app: inst.app, detail: 'It did not quit. Use Force Quit (Option-Command-Esc) to close it.' };
    return { quit: true, pid, app: inst.app };
  }

  /** Points "Open at login" at the canonical copy, keeping its arguments. */
  async repairLaunchAgent(canonical = null) {
    canonical = canonical || await this.canonical();
    if (!canonical) throw new Error('No installed copy of Operator to point Open at login at.');
    const la = await this.launchAgent(canonical);
    if (!la.exists) return { changed: false, reason: 'Open at login is off' };
    if (la.ok) return { changed: false };
    const args = [join(canonical, 'Contents/MacOS/Operator'), ...la.args.slice(1)];
    if (!args.includes('--background')) args.push('--background');
    const tmp = `${la.file}.${process.pid}.tmp`;
    await writeFile(tmp, launchAgentPlist('Operator', args), { mode: 0o644 });
    await rename(tmp, la.file);
    return { changed: true, file: la.file, before: la.args, after: args };
  }

  /** Re-registers the canonical copy with LaunchServices and drops registrations of archived ones. */
  async reregister() {
    if (this.platform !== 'darwin') return { skipped: 'LaunchServices is macOS only' };
    const canonical = await this.canonical();
    const done = [];
    for (const a of await this.archived()) {
      await this.exec(LSREGISTER, ['-u', a.original], { timeout: 30000 }).then(() => done.push(`unregistered ${a.original}`)).catch(() => {});
    }
    if (canonical) await this.exec(LSREGISTER, ['-f', canonical], { timeout: 30000 }).then(() => done.push(`registered ${canonical}`)).catch((e) => done.push(`register failed: ${e.message}`));
    return { done };
  }

  /**
   * Copies this copy into Applications (code signature preserved), archiving the older copy that
   * was there. Refused for a temporary path (macOS must move it in Finder) and while the older
   * copy runs. Returns the new path; the caller then opens it and quits this one.
   */
  async installSelf({ confirm = false } = {}) {
    if (!confirm) throw new Error('Installing Operator in Applications needs your confirmation.');
    if (!this.self) throw new Error('Not running from an app bundle.');
    const me = await this.bundle(this.self);
    if (!me) throw new Error('This copy is not a valid Operator bundle.');
    if (TEMPORARY.has(me.location)) throw new Error('macOS is running this copy from a temporary location. Drag Operator to Applications in Finder instead.');
    const target = join(this.roots.applications, 'Operator.app');
    try { await access(this.roots.applications, constants.W_OK); } catch { throw new Error(`Operator cannot write to ${this.roots.applications}. Drag it there in Finder instead.`); }
    let archived = null;
    if (existsSync(target)) {
      const there = await this.bundle(target);
      if (!there) throw new Error(`${target} exists and is not Operator; nothing was changed.`);
      if (there.version && me.version && !isNewer(me.version, me.build, there.version, there.build)) throw new Error(`Operator ${there.version} in Applications is not older than this copy.`);
      archived = await this.archive(target, { confirm: true });
    }
    const staging = `${target}.installing-${process.pid}`;
    if (this.platform === 'darwin') await this.exec('/usr/bin/ditto', [this.self, staging], { timeout: 600000 });
    else await this.exec('cp', ['-pR', this.self, staging], { timeout: 600000 });
    const copied = await this.bundle(staging);
    if (!copied || copied.version !== me.version || copied.build !== me.build) throw new Error('The copy in Applications did not verify; the previous copy is in the archive.');
    if (this.platform === 'darwin') {
      try { await this.exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', staging], { timeout: 120000 }); }
      catch (e) { throw new Error(`The copied app's signature did not verify (${String(e.stderr || e.message).trim().slice(0, 200)}); the previous copy is in the archive.`); }
    }
    await rename(staging, target);
    if (this.platform === 'darwin') await this.exec(LSREGISTER, ['-f', target], { timeout: 30000 }).catch(() => {});
    return { installed: target, archived };
  }
}

/** The Chrome launcher's and health checks' answer to "which Operator.app": see InstallManager.canonical. */
export async function canonicalApp(opts = {}) {
  return new InstallManager(opts).canonical();
}

export async function fileExists(p) { return Boolean(await stat(p).catch(() => null)); }

/**
 * Opens an app the way Finder would (no `-n`: a running copy is brought forward rather than a
 * second one started). When LaunchServices refuses (-600 and similar: its registration of the
 * bundle is stale), the bundle is registered again and opened once more; as a last resort its
 * executable is started directly. Returns how it was opened.
 */
export async function openApp(app, { exec = run, platform = process.platform, spawnFn = null, args = [] } = {}) {
  if (platform !== 'darwin') throw new Error('Opening apps is supported on macOS.');
  const openArgs = [app, ...(args.length ? ['--args', ...args] : [])];
  try { await exec('/usr/bin/open', openArgs, { timeout: 30000 }); return { how: 'open' }; }
  catch (e1) {
    const first = String(e1.stderr || e1.message).trim().slice(0, 300);
    await exec(LSREGISTER, ['-f', app], { timeout: 30000 }).catch(() => {});
    try { await exec('/usr/bin/open', openArgs, { timeout: 30000 }); return { how: 'open_after_register', first_error: first }; }
    catch {
      const { spawn } = await import('node:child_process');
      const child = (spawnFn || spawn)(join(app, 'Contents/MacOS/Operator'), args, { detached: true, stdio: 'ignore' });
      child.unref?.();
      return { how: 'executable', first_error: first };
    }
  }
}

/** Reveals a path in Finder. */
export async function reveal(path, { exec = run, platform = process.platform } = {}) {
  if (platform !== 'darwin') throw new Error('Showing files in Finder is supported on macOS.');
  await exec('/usr/bin/open', ['-R', path], { timeout: 15000 });
  return { ok: true };
}
