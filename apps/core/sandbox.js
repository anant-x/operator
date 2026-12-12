// Sandbox for commands agents run. A command runs as the owner's user, so without isolation a
// script could read the daemon's owner token and approve its own requests, or read the OS
// keyring. Where the OS offers it, commands run with those paths hidden:
//   Linux: bubblewrap (bwrap) — read-only root, writable workspace, daemon dir and keyrings hidden;
//   macOS: sandbox-exec — file access to the daemon dir and keychains denied.
// Without either, the caller treats the command as a 'system' action (always the owner's call)
// and says that it is not sandboxed.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const has = (bin) => { try { execFileSync('which', [bin], { stdio: 'ignore' }); return true; } catch { return false; } };

/** Environment for agent commands: no daemon socket/token variables, no provider keys. */
export function cleanEnv(env = process.env, extra = {}) {
  const keep = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'USER', 'SHELL', 'NODE_PATH'];
  const out = {};
  for (const k of keep) if (env[k] !== undefined) out[k] = env[k];
  return { ...out, ...extra };
}

/**
 * @returns {{name:string, wrap:(cmd:string, args:string[]) => [string, string[]]} | null}
 */
export function commandSandbox({ platform = process.platform, home, workspace, hidden = [], available = has } = {}) {
  const secret = [...hidden, join(home, '.local', 'share', 'keyrings'), join(home, '.gnupg'), join(home, '.ssh')];
  if (platform === 'linux' && available('bwrap')) {
    return {
      name: 'bubblewrap',
      wrap(cmd, args) {
        const a = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp'];
        for (const p of secret) if (existsSync(p)) a.push('--tmpfs', p);
        a.push('--bind', workspace, workspace, '--chdir', workspace, '--unshare-pid', '--die-with-parent', '--new-session', '--', cmd, ...args);
        return ['bwrap', a];
      },
    };
  }
  if (platform === 'darwin' && existsSync('/usr/bin/sandbox-exec')) {
    const deny = [...secret, join(home, 'Library', 'Keychains')].map((p) => `(subpath ${JSON.stringify(p)})`).join(' ');
    const profile = `(version 1)(allow default)(deny file-read* file-write* ${deny})`;
    return { name: 'sandbox-exec', wrap: (cmd, args) => ['/usr/bin/sandbox-exec', ['-p', profile, cmd, ...args]] };
  }
  return null;
}
