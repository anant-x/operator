// When Operator may restart without getting in anyone's way: no agent is working on a task, no
// Autopilot run is open in the panel, and (on macOS) nobody has touched the keyboard or mouse
// for a while.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const ACTIVE_STATUSES = ['running', 'waiting'];

/** Milliseconds since the last keyboard or mouse input (macOS), or null when unknown. */
export async function userIdleMs({ platform = process.platform, exec = run } = {}) {
  if (platform !== 'darwin') return null;
  try {
    const { stdout } = await exec('/usr/sbin/ioreg', ['-c', 'IOHIDSystem', '-d', '4', '-k', 'HIDIdleTime'], { timeout: 5000 });
    const m = /"HIDIdleTime"\s*=\s*(\d+)/.exec(stdout);
    return m ? Math.floor(Number(m[1]) / 1e6) : null;
  } catch { return null; }
}

/**
 * {idle, reason, active}. `force` (an install the owner asked for, or one deferred too long)
 * skips the task and keyboard checks: running tasks are then handed back with their checkpoints.
 */
export async function checkIdle({ owner, autopilotBusy = () => false, minUserIdleMs = 10 * 60 * 1000, force = false, idleMs = userIdleMs } = {}) {
  if (autopilotBusy()) return { idle: false, reason: 'An Autopilot task is running in the panel.' };
  let active = [];
  if (owner) {
    try { active = await owner.call('task.list', { status: ACTIVE_STATUSES, limit: 50 }); }
    catch { active = []; }
  }
  if (force) return { idle: true, active };
  if (active.length) return { idle: false, reason: `${active.length} task${active.length === 1 ? ' is' : 's are'} running.`, active };
  const since = await idleMs();
  if (since !== null && since < minUserIdleMs) return { idle: false, reason: 'You are using the computer.', active };
  return { idle: true, active };
}
