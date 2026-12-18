// What went wrong with an update attempt, and whether trying again can help (v18.0.1).
//
// Before 18.0.1 every failure after the download (unpacking, the bundle checks, the migration
// rehearsal) marked the build bad for good, so one failed unpack of 18.0.0 left Operator 17.1
// saying "up to date" while 18.0.0 was published. Now only a permanent failure blocks a build:
// the archive or app is not what the signed manifest promised, it is signed by someone else, or
// its migrations fail on a copy of the owner's data. Everything else (unpacking, a full disk, a
// core that did not answer in time, a tool that timed out) is temporary: retried a bounded number
// of times, and the owner can always retry it. A permanent bundle failure is only declared after
// it repeats on a fresh unpack, so a damaged unpack cannot pass for a bad release.

export const TEMPORARY = 'temporary';
export const PERMANENT = 'permanent';

export class UpdateFailure extends Error {
  /**
   * @param {'space'|'download'|'extract'|'verify'|'preflight'|'install'} stage
   * @param {'temporary'|'permanent'} kind
   * @param {string} code      a stable identifier (e.g. extract_failed, signature_invalid)
   * @param {string} message   what the owner reads
   * @param {object} [diagnostics]  exit codes, output, sizes, timings
   */
  constructor(stage, kind, code, message, diagnostics = null) {
    super(message);
    this.name = 'UpdateFailure';
    Object.assign(this, { stage, kind, code, diagnostics });
  }
}

/** Automatic attempts at one build before the updater stops and waits for Retry Update. */
export const MAX_AUTOMATIC_ATTEMPTS = 5;
/** The wait after the 1st, 2nd, 3rd and 4th failed attempt. */
export const BACKOFF_MS = [5, 30, 120, 480].map((m) => m * 60 * 1000);

export function nextAttemptAt(count, now = Date.now()) {
  return now + BACKOFF_MS[Math.min(Math.max(count, 1), BACKOFF_MS.length) - 1];
}

/** Any error from staging an update as an UpdateFailure. Unknown errors are temporary: never block a build on a guess. */
export function asFailure(e, stage = 'verify') {
  if (e instanceof UpdateFailure) return e;
  const message = String(e?.message || e || 'Unknown error');
  if (/ENOSPC|no space left/i.test(message)) return new UpdateFailure(stage, TEMPORARY, 'disk_full', `The disk filled up while ${stage === 'extract' ? 'unpacking' : 'checking'} the update.`, { error: message.slice(0, 2000) });
  return new UpdateFailure(stage, TEMPORARY, 'unexpected', message.slice(0, 500), { error: message.slice(0, 2000), code: e?.code ?? null });
}

/**
 * How a rejection recorded by Operator 17.x or 18.0.0 (which kept only the message) should be
 * read: 'temporary' when the message shows an unpacking, disk, timeout or start-up failure;
 * 'permanent' for anything else, including an unknown reason. Used to explain a blocked build
 * and to let Retry Update or Repair Updater unblock one that was blocked by mistake.
 */
export function legacyRejectionKind(reason) {
  const r = String(reason || '');
  if (!r) return PERMANENT;
  if (/signed by a different identity|code signature is invalid|is for [\w.-]+, not|contains .* not .*\(|reports build|migration fails|not built for this Mac/i.test(r)) {
    // A core that did not start reported "build unknown"; anything else is a real mismatch.
    if (/reports build unknown/i.test(r)) return TEMPORARY;
    return PERMANENT;
  }
  if (/ditto|unzip|does not contain one app|ENOSPC|no space left|maxBuffer|timed? ?out|ETIMEDOUT|SIGTERM|SIGKILL|EPERM|EACCES|ENOENT|Command failed|core does not start|is missing Contents\//i.test(r)) return TEMPORARY;
  return PERMANENT;
}

/** A short line for the owner: the stage and what happened. */
export function describeFailure(f) {
  const stage = { space: 'Disk space', download: 'Download', extract: 'Unpacking', verify: 'Checking', preflight: 'Migration rehearsal', install: 'Installing' }[f.stage] || 'Update';
  return `${stage}: ${f.message}`;
}
