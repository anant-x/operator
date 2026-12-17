// What an Operator.app bundle is and whether a downloaded one may replace the running one.
// On macOS the new bundle must carry a valid code signature from the same identity as the
// installed app (its designated requirement), which also keeps macOS privacy permissions.
import { execFile, spawn } from 'node:child_process';
import { access, mkdir, readdir, readFile, rm, stat, statfs } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { PERMANENT, TEMPORARY, UpdateFailure } from './failure.js';
import { parsePlist } from './plist.js';
import { zipSummary } from './zip.js';

const run = promisify(execFile);

/**
 * Runs a command and keeps what it says, however much: the first 4 KB of stdout, the last 16 KB
 * of stderr and the byte counts (execFile's 1 MB buffer limit kills a chatty command). Never
 * throws for a failed command: returns {code, signal, timedOut, error, stdout, stderr, ...}.
 */
export function runCaptured(cmd, args, { timeout = 300000, cwd } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = Buffer.alloc(0), stderr = Buffer.alloc(0), outBytes = 0, errBytes = 0, timedOut = false, done = false;
    let child, timer = null;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve({ command: [cmd, ...args].join(' '), duration_ms: Date.now() - started, stdout_bytes: outBytes, stderr_bytes: errBytes, stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8'), timed_out: timedOut, ...r }); };
    try { child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { finish({ code: null, signal: null, error: e.code || e.message }); return; }
    timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeout);
    child.stdout.on('data', (d) => { outBytes += d.length; if (stdout.length < 4096) stdout = Buffer.concat([stdout, d]).subarray(0, 4096); });
    child.stderr.on('data', (d) => { errBytes += d.length; stderr = Buffer.concat([stderr, d]); if (stderr.length > 16384) stderr = stderr.subarray(stderr.length - 16384); });
    child.on('error', (e) => finish({ code: null, signal: null, error: e.code || e.message }));
    child.on('close', (code, signal) => finish({ code, signal, error: null }));
  });
}

const firstLine = (t) => String(t || '').split('\n').map((l) => l.trim()).filter(Boolean)[0] || '';

/** Files every Operator bundle has; an update missing one is refused. */
export const REQUIRED = [
  'Contents/Info.plist',
  'Contents/MacOS/Operator',
  'Contents/Helpers/operatord',
  'Contents/Resources/update.json',
  'Contents/Resources/package.json',
  'Contents/Resources/apps/desktop/start.js',
  'Contents/Resources/apps/desktop/update/install.sh',
  'Contents/Resources/apps/core/host.js',
  'Contents/Resources/apps/extension/manifest.json',
];

export async function readBundle(app) {
  const plist = parsePlist(await readFile(join(app, 'Contents/Info.plist'), 'utf8'));
  let update = {};
  try { update = JSON.parse(await readFile(join(app, 'Contents/Resources/update.json'), 'utf8')); } catch { /* not configured */ }
  return {
    path: app,
    id: plist.CFBundleIdentifier,
    version: plist.OperatorVersion || plist.CFBundleShortVersionString,
    build: Number(plist.CFBundleVersion),
    channel: update.channel || 'stable',
    update,
    daemon: join(app, 'Contents/Helpers/operatord'),
    installer: join(app, 'Contents/Resources/apps/desktop/update/install.sh'),
  };
}

/**
 * Unpacks an archive (made with `ditto -c -k --keepParent Operator.app`) into `dir` and returns
 * the app path. A failure throws a temporary UpdateFailure('extract') carrying everything needed
 * to tell why: the command, its exit code or signal, whether it timed out, what it printed, how
 * long it ran, the archive's size and entry count, and the free space where it unpacked.
 */
export async function extract(archive, dir, { platform = process.platform, timeoutMs = 600000, exec = runCaptured } = {}) {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const [cmd, args] = platform === 'darwin' ? ['/usr/bin/ditto', ['-x', '-k', archive, dir]] : ['unzip', ['-q', archive, '-d', dir]];
  const r = await exec(cmd, args, { timeout: timeoutMs });
  const context = async () => {
    const zip = await zipSummary(archive).catch((e) => ({ error: e.message }));
    const free = await statfs(dir).then((f) => f.bavail * f.bsize).catch(() => null);
    return { archive, archive_bytes: (await stat(archive).catch(() => null))?.size ?? null, archive_entries: zip.entries ?? null, unpacked_bytes: zip.uncompressed ?? null, zip_error: zip.error || null, dest: dir, free_bytes: free };
  };
  if (r.code !== 0 || r.signal || r.timed_out || r.error) {
    const diagnostics = { ...r, exit_code: r.code, ...(await context()) };
    const tool = basenameOf(cmd);
    const why = r.timed_out ? `${tool} did not finish within ${Math.round(timeoutMs / 60000)} minutes`
      : r.error ? `${tool} could not be started (${r.error})`
        : r.signal ? `${tool} was stopped by ${r.signal}`
          : `${tool} exited with code ${r.code}${firstLine(r.stderr || r.stdout) ? `: ${firstLine(r.stderr || r.stdout).slice(0, 300)}` : ''}`;
    const full = /No space left|ENOSPC/i.test(r.stderr);
    throw new UpdateFailure('extract', TEMPORARY, full ? 'disk_full' : r.timed_out ? 'extract_timeout' : 'extract_failed', `Unpacking the update failed: ${why}`, diagnostics);
  }
  const names = await readdir(dir);
  const apps = names.filter((n) => n.endsWith('.app'));
  if (apps.length !== 1) {
    throw new UpdateFailure('extract', TEMPORARY, 'no_app', `Unpacking the update left ${apps.length} apps instead of one.`, { ...r, exit_code: r.code, found: names.slice(0, 20), ...(await context()) });
  }
  return join(dir, apps[0]);
}

const basenameOf = (p) => p.split('/').pop();

export async function codeSignature(app, { exec = run } = {}) {
  const { stderr } = await exec('/usr/bin/codesign', ['-dv', '--verbose=2', app], { timeout: 60000 });
  const adhoc = /Signature=adhoc/.test(stderr);
  let requirement = null;
  if (!adhoc) {
    const { stdout } = await exec('/usr/bin/codesign', ['-d', '-r-', app], { timeout: 60000 });
    requirement = (/designated => (.+)/.exec(stdout) || [])[1]?.trim() || null;
  }
  return { adhoc, requirement, team: (/TeamIdentifier=(\S+)/.exec(stderr) || [])[1] || null };
}

/**
 * Throws unless `next` may replace `current`: same bundle id, the build the manifest promised,
 * all parts present, a daemon that reports that build, and on macOS a valid signature that
 * satisfies the installed app's designated requirement (skipped only for an ad-hoc signed
 * installed app, whose requirement names one exact build; the Ed25519 signature still applies).
 */
export async function verifyBundle(next, current, expect, { platform = process.platform, exec = run } = {}) {
  // Permanent: the unpacked app is not what the signed manifest promised, or not signed by the
  // installed app's identity. (The updater confirms these on a fresh unpack before blocking.)
  // Temporary: a check that could not run (a tool or the core timed out, or did not start).
  const bad = (code, message, diagnostics = null) => new UpdateFailure('verify', PERMANENT, code, message, diagnostics);
  const flaky = (code, message, diagnostics = null) => new UpdateFailure('verify', TEMPORARY, code, message, diagnostics);
  const detail = (e) => ({ exit_code: e?.code ?? null, signal: e?.signal ?? null, killed: Boolean(e?.killed), stderr: String(e?.stderr || '').slice(-4000), error: String(e?.message || e).slice(0, 1000) });
  for (const f of REQUIRED) {
    try { await access(join(next, f)); } catch { throw bad('missing_file', `The update is missing ${f}.`, { file: f }); }
  }
  let info;
  try { info = await readBundle(next); } catch (e) { throw bad('unreadable', `The update's Info.plist cannot be read: ${e.message}`); }
  if (info.id !== current.id) throw bad('wrong_product', `The update is for ${info.id}, not ${current.id}.`);
  if (info.build !== expect.build || info.version !== expect.version) throw bad('wrong_build', `The update contains ${info.version} (${info.build}), not ${expect.version} (${expect.build}).`);
  let daemon = null, why = '', err = null;
  try { daemon = JSON.parse((await exec(info.daemon, ['build'], { timeout: 15000 })).stdout); }
  catch (e) { err = e; why = String(e.stderr || e.message || e).trim().slice(0, 200); }
  if (!daemon) {
    if (/bad cpu type|exec format|ENOEXEC/i.test(why)) throw bad('wrong_arch', `The update is not built for this Mac's processor (${process.arch}): ${why}`, detail(err));
    throw flaky('core_no_start', `The update's core does not start (${why || 'no answer'}).`, detail(err));
  }
  if (String(daemon.build) !== String(expect.build)) throw bad('core_build_mismatch', `The update's core reports build ${daemon.build ?? 'unknown'}, not ${expect.build}.`);
  if (platform === 'darwin') {
    try { await exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', next], { timeout: 120000 }); }
    catch (e) {
      if (e?.killed || e?.code === 'ENOENT') throw flaky('codesign_unavailable', `The code signature could not be checked: ${String(e.message).slice(0, 200)}`, detail(e));
      throw bad('signature_invalid', `The update's code signature is invalid: ${String(e.stderr || e.message).trim().slice(0, 300)}`, detail(e));
    }
    let mine;
    try { mine = await codeSignature(current.path, { exec }); }
    catch (e) { throw flaky('codesign_unavailable', `This copy's own signature could not be read: ${String(e.stderr || e.message).trim().slice(0, 200)}`, detail(e)); }
    if (!mine.adhoc && mine.requirement) {
      try { await exec('/usr/bin/codesign', ['--verify', '-R=' + mine.requirement, next], { timeout: 60000 }); }
      catch (e) {
        if (e?.killed) throw flaky('codesign_unavailable', 'The signing identity check timed out.', detail(e));
        throw bad('identity_mismatch', 'The update is signed by a different identity than this copy of Operator.', detail(e));
      }
    }
  }
  return { ...info, schema: daemon.schema };
}

export async function describe(daemon, exec = run) {
  try {
    const { stdout } = await exec(daemon, ['build'], { timeout: 15000 });
    return JSON.parse(stdout);
  } catch { return null; }
}

/** Copies a bundle preserving signatures, links and attributes. */
export async function copyBundle(from, to, { platform = process.platform } = {}) {
  await rm(to, { recursive: true, force: true });
  await mkdir(dirname(to), { recursive: true, mode: 0o700 });
  if (platform === 'darwin') await run('/usr/bin/ditto', [from, to], { timeout: 600000 });
  else await run('cp', ['-pR', from, to], { timeout: 600000 });
}

/** Why Operator cannot replace itself where it is, or null. */
export async function installBlocker(app) {
  if (/\/AppTranslocation\//.test(app)) return 'macOS is running Operator from a temporary copy. Move Operator to Applications and open it from there to get automatic updates.';
  if (/^\/Volumes\//.test(app) && !/^\/Volumes\/Macintosh HD\//.test(app)) return 'Operator is running from a disk image. Copy it to Applications to get automatic updates.';
  try { await access(dirname(app), constants.W_OK); } catch { return `Operator cannot replace itself in ${dirname(app)}. Move it to a folder you can write to, such as Applications.`; }
  return null;
}

/**
 * Applies the new build's migrations to a copy of the live database, so an update whose
 * migrations would fail is never installed. Uses the installed daemon to take the copy (safe
 * while it runs) and the new daemon to migrate it.
 */
export async function preflightMigrations({ currentDaemon, nextDaemon, db, workDir, exec = run }) {
  if (!(await stat(db).catch(() => null))) return { skipped: 'no database yet' };
  await mkdir(workDir, { recursive: true, mode: 0o700 });
  const copy = join(workDir, `preflight-${Date.now()}.db`);
  try {
    // Copying the data can fail for passing reasons (disk, a busy database): temporary.
    try { await exec(currentDaemon, ['backup', '--db', db, '--to', copy], { timeout: 300000 }); }
    catch (e) {
      throw new UpdateFailure('preflight', TEMPORARY, /ENOSPC|no space/i.test(String(e.stderr || e.message)) ? 'disk_full' : 'backup_failed',
        `A copy of your data for the migration rehearsal could not be made: ${String(e.stderr || e.message).trim().slice(0, 300)}`, { exit_code: e?.code ?? null, signal: e?.signal ?? null, killed: Boolean(e?.killed), stderr: String(e?.stderr || '').slice(-4000) });
    }
    let out;
    try { ({ stdout: out } = await exec(nextDaemon, ['migrate', '--db', copy], { timeout: 300000 })); }
    catch (e) {
      if (e?.killed) throw new UpdateFailure('preflight', TEMPORARY, 'migration_timeout', 'The migration rehearsal did not finish in time.', { killed: true });
      // The new core could not be started at all (missing, not executable, stopped by a signal):
      // that says nothing about its migrations, so it is not a verdict on the release.
      if (typeof e?.code === 'string' || e?.signal) {
        throw new UpdateFailure('preflight', TEMPORARY, 'migration_unavailable', `The migration rehearsal could not run: ${String(e.stderr || e.message).trim().slice(0, 300)}`,
          { exit_code: e?.code ?? null, signal: e?.signal ?? null, stderr: String(e?.stderr || '').slice(-4000) });
      }
      let reason = String(e.stdout || e.message);
      try { reason = JSON.parse(e.stdout).error; } catch { /* raw */ }
      throw new UpdateFailure('preflight', PERMANENT, 'migration_failed', `The update's database migration fails on a copy of your data: ${reason}`, { exit_code: e?.code ?? null, stderr: String(e?.stderr || '').slice(-4000) });
    }
    return JSON.parse(out);
  } finally {
    for (const f of [copy, copy + '-wal', copy + '-shm', copy.replace(/\.db$/, '.partial')]) await rm(f, { force: true });
  }
}

/** The schema version of a database file (0 when it does not exist yet), or null when unreadable. */
export async function databaseSchema({ daemon, db, exec = run }) {
  try {
    const { stdout } = await exec(daemon, ['schema', '--db', db], { timeout: 30000 });
    return JSON.parse(stdout).user_version ?? null;
  } catch (e) {
    try { return JSON.parse(e.stdout).user_version ?? null; } catch { return null; }
  }
}

export async function backupDatabase({ daemon, db, to, exec = run }) {
  if (!(await stat(db).catch(() => null))) return null;
  await mkdir(dirname(to), { recursive: true, mode: 0o700 });
  await exec(daemon, ['backup', '--db', db, '--to', to], { timeout: 300000 });
  return to;
}
