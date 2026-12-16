// Operator's updater. Checks the signed manifest at startup and every 15 minutes, downloads and
// verifies the newest build for the chosen channel, rehearses its database migrations on a copy,
// and installs it when Operator is idle: running tasks are handed back with their checkpoints,
// the core stops cleanly, the database and the current bundle are backed up, and an installer
// outside the bundle swaps it, starts the new version and rolls back if its health checks fail.
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { chmod, copyFile, mkdir, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { daemonPaths, ensureDaemon, stopDaemon } from '../../../packages/daemon-client/index.js';
import { archiveTxn, clearTxn, decide, readTxn, runHealthChecks, writePids } from './health.js';
import { backupDatabase, copyBundle, databaseSchema, extract, installBlocker, preflightMigrations, readBundle, verifyBundle } from './bundle.js';
import { DownloadError, downloadUpdate } from './download.js';
import { checkIdle } from './idle.js';
import { fetchManifest, platformKey, selectUpdate } from './manifest.js';
import { checkSpace, dirSize } from './space.js';
import { UpdateStore, updatePaths, writeJson } from './store.js';

export const EXIT_FOR_UPDATE = 75;
const MIN = 60 * 1000;

/**
 * Removes the hidden, unfinished copies install.sh makes beside the app (".Operator.app.new.<pid>")
 * whose installer is no longer running. Only that exact name is touched: never the installed app,
 * never ".old" copies, never anything else in the folder.
 */
async function removePartialCopies(app) {
  const dir = dirname(app);
  const base = app.slice(dir.length + 1);
  const removed = [];
  let names = [];
  try { names = await readdir(dir); } catch { return removed; }
  for (const name of names) {
    if (!name.startsWith(`.${base}.new.`)) continue;
    const pid = Number(name.slice(base.length + 6));
    if (!Number.isInteger(pid) || pid <= 0 || String(pid) !== name.slice(base.length + 6)) continue;
    try { process.kill(pid, 0); continue; } catch (e) { if (e.code === 'EPERM') continue; } // its installer still runs
    await rm(join(dir, name), { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

export class Updater extends EventEmitter {
  /**
   * @param {object} o
   * @param {string|null} o.app       the installed Operator.app (null: not running from a bundle)
   * @param {() => any} o.core        startCore's result (for tasks and the daemon)
   * @param {{busy:()=>boolean, suspend?:(reason:string)=>Promise<void>}} [o.autopilot]
   */
  constructor({ app, env = process.env, core = () => null, autopilot = { busy: () => false }, profile = null, fetchImpl = fetch,
    platform = process.platform, arch = process.arch, osVersion = null, intervalMs = 15 * MIN, startupDelayMs = 20000, idlePollMs = MIN,
    minUserIdleMs = 10 * MIN, maxDeferMs = 72 * 60 * MIN, healthTimeoutS = 180, launchCommand = null, waitPids = null, log = () => {},
    idleMs, freeSpace = null } = {}) {
    super();
    Object.assign(this, { app, env, core, autopilot, profile, fetchImpl, platform, arch, osVersion, intervalMs, startupDelayMs, idlePollMs,
      minUserIdleMs, maxDeferMs, healthTimeoutS, launchCommand, log, idleMs });
    this.spaceOptions = freeSpace ? { freeSpace } : {};
    this.waitPids = waitPids ?? [process.pid, Number(env.OPERATOR_APP_PID) || null].filter(Boolean);
    this.paths = updatePaths(env);
    this.store = new UpdateStore(this.paths);
    this.daemon = daemonPaths(env);
    this.state = 'idle';
    this.progress = null;
    this.error = null;
    this.ready = null;
    this.available = null;
    this.timers = [];
    this.working = null;
  }

  /** Reads this copy's bundle and settles what a previous install left. Returns {verify} when this launch must prove itself. */
  async init() {
    this.settings = await this.store.settings();
    if (!this.app) return this.#disable('Updates apply to the Operator app; this copy runs from source.');
    try { this.bundle = await readBundle(this.app); } catch (e) { return this.#disable(`This copy of Operator has no readable bundle (${e.message}).`); }
    const u = this.bundle.update;
    if (!u.public_key || !u.feed) return this.#disable('This build of Operator was made without update signing, so it cannot verify updates.');
    if (!(await readFile(join(this.paths.settings)).catch(() => null))) this.settings = await this.store.setSettings({ channel: this.bundle.channel === 'nightly' ? 'nightly' : 'stable' });
    this.blocker = await installBlocker(this.app);
    const txn = await readTxn(this.paths);
    if (txn) {
      const { plan, status, reason, database } = txn;
      const isNew = plan?.to?.build === this.bundle.build;
      if (isNew && ['launched', 'installing'].includes(status)) {
        // This is the version being installed: it proves itself, and the installer stops these
        // processes if it rolls back.
        await writePids(this.paths, this.#pids());
        return { verify: plan };
      }
      if (isNew && ['failed', 'rolling_back'].includes(status) && !(await this.#installerAlive())) {
        // The checks failed but the installer is gone (the Mac restarted mid-update): finish the rollback.
        await writePids(this.paths, this.#pids());
        await this.#spawnInstaller({ OPU_MODE: 'rollback' });
        this.#set('installing', { notice: `Going back to ${plan.from?.version}: ${reason || 'the update failed its checks.'}` });
        return { rollingBack: true };
      }
      if (!isNew && ['ready', 'installing'].includes(status) && !(await this.#installerAlive())) {
        // The installer stopped before the new version was in place (the Mac restarted, or it was
        // killed): this version is still installed and whole. Say so, drop the half-written copy the
        // installer was making, and offer the update again. The build is not marked bad.
        const removed = await removePartialCopies(this.app);
        const where = status === 'ready' ? 'while waiting for Operator to quit' : 'while copying the new version';
        await this.store.record({ event: 'interrupted', from: plan?.from, to: plan?.to, reason: `the installer stopped ${where}`, removed_partial_copies: removed });
        this.notice = `The update to ${plan?.to?.version || 'a new version'} was interrupted before it was installed, so Operator kept ${this.bundle.version}. It will be offered again.`;
        await archiveTxn(this.paths);
      } else if (['rolled_back', 'rollback_failed', 'aborted'].includes(status)) {
        await this.store.record({ event: status, from: plan?.from, to: plan?.to, reason, database_restored: database === 'restored' });
        if (status !== 'aborted' && plan?.to?.build) await this.store.markBad(plan.to.build);
        this.notice = status === 'aborted'
          ? `The update to ${plan?.to?.version} was not installed: ${reason}`
          : `The update to ${plan?.to?.version} failed its checks and Operator went back to ${plan?.from?.version}${reason ? `: ${reason}` : '.'}`;
        await archiveTxn(this.paths);
      } else if (status === 'committed' || (plan?.started_at && Date.now() - plan.started_at > (this.healthTimeoutS + 600) * 1000)) {
        await archiveTxn(this.paths);
      }
    }
    return {};
  }

  #disable(reason) { this.disabled = reason; this.state = 'disabled'; return {}; }
  get enabled() { return !this.disabled; }

  #pids() { return [Number(this.env.OPERATOR_APP_PID) || null, process.pid]; }

  async #installerAlive() {
    try {
      const pid = Number((await readFile(join(this.paths.txn, 'installer.pid'), 'utf8')).trim());
      if (!pid) return false;
      process.kill(pid, 0);
      return true;
    } catch (e) { return e.code === 'EPERM'; }
  }

  /** Starts install.sh (copied out of the bundle) detached, with the settings saved in the transaction. */
  async #spawnInstaller(extra = {}) {
    const opu = JSON.parse(await readFile(join(this.paths.txn, 'installer.json'), 'utf8'));
    const out = await open(join(this.paths.txn, 'install.log'), 'a', 0o600);
    try {
      const child = spawn('/bin/sh', [join(this.paths.bin, 'install.sh')], {
        detached: true, stdio: ['ignore', out.fd, out.fd],
        env: { PATH: this.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin', HOME: this.env.HOME || '', ...opu, ...extra },
      });
      child.unref();
    } finally { await out.close(); }
  }

  /** In the new version, after the core and the extension are up: health checks, then commit or fail. */
  async verifyLaunch(plan, { extensionId = null, waitMs = 30000 } = {}) {
    await writePids(this.paths, this.#pids());
    const result = await runHealthChecks({ plan, bundle: this.bundle, core: this.core(), extensionId, waitMs }).catch((e) => ({ ok: false, checks: [{ name: 'health', ok: false, detail: e.message }] }));
    const failed = result.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join('; ');
    if (!result.ok && result.external) {
      // Not this version's fault, and going back would not fix it (another process holds the
      // core, or a newer core runs): keep it, record that it was not fully checked, and say why.
      if (!(await decide(this.paths, 'committed', `Kept without a full check: ${result.external}`))) return { ok: false, checks: result.checks, late: true };
      await writeFile(join(this.paths.txn, 'outcome'), 'unverified\n');
      await this.store.record({ event: 'installed_unverified', from: plan.from, to: plan.to, checks: result.checks, reason: result.external });
      this.notice = `Operator updated to ${plan.to.version}, but could not check its background service: ${result.external} The Health Center shows what to do.`;
      await this.#cleanup();
      this.log(this.notice);
      this.emit('status', this.status());
      return { ...result, kept: true };
    }
    if (!result.ok) {
      await decide(this.paths, 'failed', `Health check failed (${failed}).`);
      this.log(`Update health check failed: ${failed}`);
      // The installer rolls back; if it is gone, start one that only rolls back.
      if (!(await this.#installerAlive())) await this.#spawnInstaller({ OPU_MODE: 'rollback' });
      return result;
    }
    if (!(await decide(this.paths, 'committed'))) return { ok: false, checks: result.checks, late: true };
    await this.store.record({ event: plan.rollback ? 'rolled_back_by_owner' : 'installed', from: plan.from, to: plan.to, checks: result.checks });
    this.notice = plan.rollback ? `Operator is back on ${plan.to.version}.` : `Operator updated to ${plan.to.version}.`;
    // The transaction stays until the next launch or update: the installer reads "committed" from it.
    await this.#cleanup();
    this.log(this.notice);
    this.emit('status', this.status());
    return result;
  }

  /** A launch that was verifying an update crashed before its checks: let the installer roll back now. */
  async failLaunch(plan, error) {
    if (plan) await decide(this.paths, 'failed', `The new version stopped while starting: ${String(error?.message || error).slice(0, 300)}`).catch(() => {});
  }

  start() {
    if (!this.enabled) return;
    const t = setTimeout(() => this.check().catch(() => {}), this.startupDelayMs);
    const i = setInterval(() => this.check().catch(() => {}), this.intervalMs);
    const p = setInterval(() => { if (this.ready && this.settings.auto) this.#maybeInstall().catch(() => {}); }, this.idlePollMs);
    for (const x of [t, i, p]) { x.unref?.(); this.timers.push(x); }
  }

  stop() { for (const t of this.timers) { clearTimeout(t); clearInterval(t); } this.timers = []; }

  #set(state, extra = {}) {
    this.state = state;
    Object.assign(this, extra);
    this.emit('status', this.status());
  }

  /** Looks for an update now; downloads, verifies and stages it. Returns the status. */
  async check({ manual = false } = {}) {
    if (!this.enabled) return this.status();
    if (this.working) { await this.working.catch(() => {}); if (!manual) return this.status(); }
    if (this.state === 'installing') return this.status();
    this.working = this.#check({ manual });
    try { await this.working; } finally { this.working = null; }
    return this.status();
  }

  async #check({ manual }) {
    this.#set('checking', { error: null });
    const state = await this.store.state();
    let candidate;
    try {
      const { manifest, stale } = await fetchManifest({ url: this.bundle.update.feed, publicKey: this.bundle.update.public_key, product: this.bundle.id, fetchImpl: this.fetchImpl, previous: state.manifest_sequence || 0 });
      await this.store.patchState({ last_check: Date.now(), ...(stale ? {} : { manifest_sequence: manifest.sequence }) });
      if (stale) { this.#set(this.ready ? 'ready' : 'up_to_date'); return; }
      candidate = selectUpdate(manifest, { channel: this.settings.channel, build: this.bundle.build, platform: platformKey(this.platform, this.arch), os: this.osVersion, bad: await this.store.badBuilds() });
    } catch (e) {
      this.#set('error', { error: e.message });
      if (manual) await this.store.record({ event: 'check_failed', reason: e.message });
      return;
    }
    if (!candidate) { this.ready = null; this.available = null; this.#set('up_to_date'); return; }
    this.available = { version: candidate.version, build: candidate.build, channel: candidate.channel, notes: candidate.notes || '', notes_url: candidate.notes_url || null, published_at: candidate.published_at || null };
    if (this.ready?.build === candidate.build) { this.#set('ready'); await this.#afterReady(); return; }
    // Room for the download and its unpacked copy, before a byte is fetched.
    const low = await checkSpace([{ path: this.paths.downloads, bytes: candidate.asset.size * 4, what: 'the download and its unpacked copy' }], this.spaceOptions).catch(() => null);
    if (low) {
      this.#set('error', { error: low.message, progress: null });
      await this.store.record({ event: 'check_failed', to: { version: candidate.version, build: candidate.build }, reason: low.message });
      return;
    }
    try {
      this.#set('downloading', { progress: 0 });
      const file = join(this.paths.downloads, `Operator-${candidate.build}-${candidate.platform}.zip`);
      const d = await downloadUpdate({ asset: candidate.asset, build: candidate.build, platform: candidate.platform, dest: file, publicKey: this.bundle.update.public_key, fetchImpl: this.fetchImpl,
        onProgress: (p) => { if (Math.abs(p - (this.progress ?? 0)) >= 0.02 || p === 1) { this.progress = p; this.emit('status', this.status()); } } });
      this.#set('verifying', { progress: null });
      const staged = await extract(file, join(this.paths.staged, String(candidate.build)), { platform: this.platform });
      const info = await verifyBundle(staged, this.bundle, candidate, { platform: this.platform });
      const preflight = await preflightMigrations({ currentDaemon: this.bundle.daemon, nextDaemon: info.daemon, db: join(this.daemon.dir, 'operator.db'), workDir: this.paths.work });
      this.ready = { build: candidate.build, version: candidate.version, channel: candidate.channel, app: staged, schema: info.schema, readyAt: Date.now(), preflight };
      await this.store.record({ event: 'downloaded', to: { version: candidate.version, build: candidate.build }, resumed: d.resumed, preflight });
      this.#set('ready');
    } catch (e) {
      this.#set('error', { error: e.message, progress: null });
      if (e instanceof DownloadError) {
        // Interrupted downloads resume at the next check; a corrupt one was deleted and starts over.
        if (e.code === 'corrupt') await this.store.record({ event: 'download_rejected', to: { version: candidate.version, build: candidate.build }, reason: e.message });
      } else {
        // A build that fails bundle verification or its migration rehearsal is never offered again.
        await this.store.record({ event: 'rejected', to: { version: candidate.version, build: candidate.build }, reason: e.message });
        await this.store.markBad(candidate.build);
        await rm(join(this.paths.staged, String(candidate.build)), { recursive: true, force: true });
      }
      return;
    }
    await this.#afterReady();
  }

  async #afterReady() { if (this.settings.auto) await this.#maybeInstall(); }

  async #maybeInstall() {
    if (!this.ready || this.state === 'installing' || this.blocker) { if (this.blocker && this.ready) this.#set('ready', { waiting: this.blocker }); return; }
    const low = await this.#installSpace(this.ready);
    if (low) { this.#set('ready', { waiting: low.message }); return; }
    const overdue = Date.now() - this.ready.readyAt > this.maxDeferMs;
    const idle = await checkIdle({ owner: this.core()?.owner, autopilotBusy: () => this.autopilot.busy(), minUserIdleMs: this.minUserIdleMs, force: overdue, ...(this.idleMs ? { idleMs: this.idleMs } : {}) });
    if (!idle.idle) { this.#set('ready', { waiting: idle.reason }); return; }
    await this.install({ reason: overdue ? 'overdue' : 'idle' });
  }

  /**
   * Installs the staged update now. `force` (the owner's Install Now) does not wait for running
   * tasks: they are handed back with their checkpoints and resume after the restart.
   */
  async install({ force = false, reason = 'manual', target = null } = {}) {
    const ready = target || this.ready;
    if (!ready) throw new Error('No update is ready to install.');
    if (this.blocker) throw new Error(this.blocker);
    if (this.state === 'installing') return this.status();
    // Checked before anything stops: a full disk leaves Operator running as it is.
    const low = await this.#installSpace(ready);
    if (low) { this.#set('ready', { waiting: low.message }); throw Object.assign(new Error(low.message), { code: 'disk' }); }
    if (this.autopilot.busy()) {
      if (!force || !this.autopilot.suspend) throw new Error('Finish or stop the Autopilot task first.');
      await this.autopilot.suspend('Operator is installing an update. Resume this task after the restart.');
    }
    this.#set('installing', { waiting: null });
    const core = this.core();
    const from = { version: this.bundle.version, build: this.bundle.build };
    const to = { version: ready.version, build: ready.build };
    let stopped = false;
    try {
      let tasks = [], hostExpected = false;
      if (core?.available) {
        tasks = (await core.owner.call('task.list', { status: ['queued', 'running', 'waiting', 'blocked'], limit: 500 })).map((t) => t.id);
        hostExpected = (await core.owner.call('process.list')).some((p) => p.name === 'agent-host' && p.status === 'running');
        // Running tasks are released with their checkpoints; the database is checkpointed and closed.
        await stopDaemon({ paths: this.daemon, client: core.owner });
        stopped = true;
      }
      const db = join(this.daemon.dir, 'operator.db');
      const backup = await backupDatabase({ daemon: this.bundle.daemon, db, to: join(this.paths.backups, `${Date.now()}-${from.build}.db`) });
      const rollbackApp = join(this.paths.rollback, 'Operator.app');
      if (!ready.rollback) {
        await copyBundle(this.app, rollbackApp, { platform: this.platform });
        // The schema this version left the database at: going back later is safe only at the same one.
        await writeJson(join(this.paths.rollback, 'info.json'), { ...from, schema: await databaseSchema({ daemon: this.bundle.daemon, db }), saved_at: Date.now() });
      }
      await mkdir(this.paths.bin, { recursive: true, mode: 0o700 });
      const installer = join(this.paths.bin, 'install.sh');
      await copyFile(this.bundle.installer, installer);
      await chmod(installer, 0o700);
      // A settled earlier transaction is kept in the archive; an unsettled one cannot be (nothing runs it).
      const prev = await readTxn(this.paths);
      if (prev && ['committed', 'rolled_back', 'rollback_failed', 'aborted'].includes(prev.status)) await archiveTxn(this.paths);
      else await clearTxn(this.paths);
      await mkdir(this.paths.txn, { recursive: true, mode: 0o700 });
      const plan = { from, to, reason, rollback: Boolean(ready.rollback), tasks, host_expected: hostExpected, extension_id: this.extensionId || null, profile: this.profile, db_backup: backup, started_at: Date.now() };
      await writeJson(join(this.paths.txn, 'plan.json'), plan);
      await writeJson(join(this.paths.txn, 'installer.json'), {
        OPU_TXN: this.paths.txn, OPU_APP: this.app, OPU_STAGED: ready.app, OPU_ROLLBACK: ready.rollback ? ready.rollback : rollbackApp,
        OPU_DAEMON_DIR: this.daemon.dir, OPU_DB: db, OPU_DB_BACKUP: backup || '', OPU_WAIT_PIDS: this.waitPids.join(','),
        OPU_HEALTH_TIMEOUT: String(this.healthTimeoutS), OPU_NEW_BUILD: String(to.build), OPU_BAD_FILE: this.paths.bad,
        ...(this.launchCommand ? { OPU_LAUNCH: this.launchCommand } : {}),
      });
      await writeFile(join(this.paths.txn, 'status'), 'ready\n');
      await this.#spawnInstaller();
      await this.store.record({ event: ready.rollback ? 'rollback_started' : 'install_started', from, to, reason, tasks_handed_back: tasks.length });
      this.emit('restart', { reason: 'update', from, to });
      return this.status();
    } catch (e) {
      // Nothing was swapped: keep Operator running on the current version.
      this.log(`Update install failed before the restart: ${e.message}`);
      await this.store.record({ event: 'install_failed', from, to, reason: e.message });
      if (stopped) await ensureDaemon({ env: this.env, paths: this.daemon, binary: this.bundle.daemon }).catch(() => {});
      this.#set('error', { error: `The update could not be installed: ${e.message}` });
      throw e;
    }
  }

  /** Room for the new bundle beside the installed one, a copy of this version and a database backup. */
  async #installSpace(ready) {
    try {
      const db = join(this.daemon.dir, 'operator.db');
      const dbBytes = (await stat(db).catch(() => null))?.size || 0;
      const wal = (await stat(db + '-wal').catch(() => null))?.size || 0;
      const needs = [
        { path: dirname(this.app), bytes: await dirSize(ready.app), what: 'the new version' },
        { path: this.paths.backups, bytes: dbBytes + wal, what: 'a backup of your data' },
      ];
      // The copy for going back replaces the one kept from the last update.
      if (!ready.rollback) needs.push({ path: this.paths.rollback, bytes: Math.max(0, (await dirSize(this.app)) - (await dirSize(join(this.paths.rollback, 'Operator.app')))), what: 'a copy of this version for going back' });
      return await checkSpace(needs, this.spaceOptions);
    } catch (e) { this.log(`Disk space check skipped: ${e.message}`); return null; }
  }

  /** Updates go to the installed Operator only: a copy elsewhere (Downloads, a second copy) does not update itself. */
  setBlocker(reason) {
    this.blocker = reason || this.blocker;
    if (this.ready) this.#set('ready', { waiting: this.blocker });
    else this.emit('status', this.status());
  }

  async #schema() {
    try {
      const s = (await this.core()?.owner.call('health'))?.schema;
      if (Number.isInteger(s)) return s;
    } catch { /* not running */ }
    return databaseSchema({ daemon: this.bundle.daemon, db: join(this.daemon.dir, 'operator.db') });
  }

  /** The previous version kept from the last update, and whether going back is safe. */
  async rollbackTarget() {
    if (!this.enabled) return null;
    let info;
    try { info = JSON.parse(await readFile(join(this.paths.rollback, 'info.json'), 'utf8')); } catch { return null; }
    if (!info?.build || info.build >= this.bundle.build) return null;
    if (!(await stat(join(this.paths.rollback, 'Operator.app')).catch(() => null))) return null;
    const schema = await this.#schema();
    const possible = info.schema !== null && schema !== null && info.schema === schema;
    return { version: info.version, build: info.build, possible, reason: possible ? null : `${info.version} uses an older database format; going back would lose recent data.` };
  }

  /** Goes back to the previous version (owner's choice). The current build is not offered again. */
  async rollback() {
    const t = await this.rollbackTarget();
    if (!t) throw new Error('There is no previous version to go back to.');
    if (!t.possible) throw new Error(t.reason);
    const staged = join(this.paths.staged, `rollback-${t.build}`);
    await copyBundle(join(this.paths.rollback, 'Operator.app'), staged, { platform: this.platform });
    // The current bundle becomes the fallback if the previous version fails its checks.
    const current = join(this.paths.staged, `current-${this.bundle.build}`);
    await copyBundle(this.app, current, { platform: this.platform });
    await this.store.markBad(this.bundle.build);
    return this.install({ force: true, reason: 'owner rollback', target: { ...t, app: staged, rollback: current } });
  }

  async setSettings(patch) {
    this.settings = await this.store.setSettings(patch);
    this.emit('status', this.status());
    if (this.enabled && patch.channel) this.check().catch(() => {});
    else if (this.enabled && patch.auto && this.ready) this.#maybeInstall().catch(() => {});
    return this.status();
  }

  async #cleanup() {
    const keep = this.bundle.build;
    for (const d of [this.paths.downloads, this.paths.staged]) {
      for (const name of await readdir(d).catch(() => [])) {
        const b = Number((/(\d+)/.exec(name) || [])[1]);
        if (!Number.isFinite(b) || b <= keep || /^(rollback|current)-/.test(name)) await rm(join(d, name), { recursive: true, force: true });
      }
    }
    const backups = (await readdir(this.paths.backups).catch(() => [])).filter((n) => n.endsWith('.db')).sort();
    for (const n of backups.slice(0, Math.max(0, backups.length - 3))) await rm(join(this.paths.backups, n), { force: true });
  }

  async history(limit = 30) { return (await this.store.history()).slice(-limit).reverse(); }

  status() {
    return {
      state: this.state,
      enabled: this.enabled,
      disabled: this.disabled || null,
      current: this.bundle ? { version: this.bundle.version, build: this.bundle.build } : null,
      settings: this.settings || null,
      available: this.available,
      ready: this.ready ? { version: this.ready.version, build: this.ready.build } : null,
      progress: this.progress,
      waiting: this.waiting || null,
      blocker: this.blocker || null,
      error: this.error,
      notice: this.notice || null,
    };
  }
}
