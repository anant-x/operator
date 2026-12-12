// Desktop notifications from the persistent core: macOS Notification Center through osascript,
// Linux through notify-send. Text is passed as arguments, never spliced into a script.
import { execFile } from 'node:child_process';

const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, n);

export function systemNotifier({ platform = process.platform, exec = execFile } = {}) {
  const runQuiet = (cmd, args) => new Promise((resolve) => exec(cmd, args, { timeout: 10000 }, (e) => resolve(!e)));
  return async ({ title, body = '', urgent = false }) => {
    const t = clean(title, 120), b = clean(body, 400);
    if (platform === 'darwin') {
      return runQuiet('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', t, b]);
    }
    if (platform === 'linux') return runQuiet('notify-send', ['--app-name=Operator', `--urgency=${urgent ? 'critical' : 'normal'}`, '--', t, b]);
    return false;
  };
}
