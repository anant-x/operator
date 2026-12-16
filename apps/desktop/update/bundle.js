// What an Operator.app bundle is and whether a downloaded one may replace the running one.
// On macOS the new bundle must carry a valid code signature from the same identity as the
// installed app (its designated requirement), which also keeps macOS privacy permissions.
import { execFile } from 'node:child_process';
import { access, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { parsePlist } from './plist.js';

const run = promisify(execFile);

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

/** Unpacks an archive (made with `ditto -c -k --keepParent Operator.app`) and returns the app path. */
export async function extract(archive, dir, { platform = process.platform } = {}) {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (platform === 'darwin') await run('/usr/bin/ditto', ['-x', '-k', archive, dir], { timeout: 300000 });
  else await run('unzip', ['-q', archive, '-d', dir], { timeout: 300000 });
  const apps = (await readdir(dir)).filter((n) => n.endsWith('.app'));
  if (apps.length !== 1) throw new Error('The update archive does not contain one app.');
  return join(dir, apps[0]);
}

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
  for (const f of REQUIRED) {
    try { await access(join(next, f)); } catch { throw new Error(`The update is missing ${f}.`); }
  }
  const info = await readBundle(next);
  if (info.id !== current.id) throw new Error(`The update is for ${info.id}, not ${current.id}.`);
  if (info.build !== expect.build || info.version !== expect.version) throw new Error(`The update contains ${info.version} (${info.build}), not ${expect.version} (${expect.build}).`);
  let daemon = null, why = '';
  try { daemon = JSON.parse((await exec(info.daemon, ['build'], { timeout: 15000 })).stdout); }
  catch (e) { why = String(e.stderr || e.message || e).trim().slice(0, 200); }
  if (!daemon) {
    throw new Error(/bad cpu type|exec format|ENOEXEC/i.test(why) ? `The update is not built for this Mac's processor (${process.arch}): ${why}`
      : `The update's core does not start (${why || 'no answer'}).`);
  }
  if (String(daemon.build) !== String(expect.build)) throw new Error(`The update's core reports build ${daemon.build ?? 'unknown'}, not ${expect.build}.`);
  if (platform === 'darwin') {
    try { await exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', next], { timeout: 120000 }); }
    catch (e) { throw new Error(`The update's code signature is invalid: ${String(e.stderr || e.message).trim().slice(0, 300)}`); }
    const mine = await codeSignature(current.path, { exec });
    if (!mine.adhoc && mine.requirement) {
      try { await exec('/usr/bin/codesign', ['--verify', '-R=' + mine.requirement, next], { timeout: 60000 }); }
      catch { throw new Error('The update is signed by a different identity than this copy of Operator.'); }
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
    await exec(currentDaemon, ['backup', '--db', db, '--to', copy], { timeout: 300000 });
    let out;
    try { ({ stdout: out } = await exec(nextDaemon, ['migrate', '--db', copy], { timeout: 300000 })); }
    catch (e) {
      let reason = String(e.stdout || e.message);
      try { reason = JSON.parse(e.stdout).error; } catch { /* raw */ }
      throw new Error(`The update's database migration fails on a copy of your data: ${reason}`);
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
