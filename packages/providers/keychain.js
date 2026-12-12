// API keys come from the environment or the OS credential store, never from Operator's files.
// macOS: Keychain (`security`), Linux: Secret Service (`secret-tool`).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const SERVICE = 'operator';

export const ENV_KEYS = {
  anthropic: ['ANTHROPIC_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  github: ['GITHUB_TOKEN', 'GH_TOKEN'],
  canvas: ['CANVAS_TOKEN'],
  sync: ['OPERATOR_SYNC_TOKEN'],
};

export async function readSecret(account, { platform = process.platform, exec = run } = {}) {
  try {
    if (platform === 'darwin') {
      const { stdout } = await exec('/usr/bin/security', ['find-generic-password', '-s', SERVICE, '-a', account, '-w'], { timeout: 10000 });
      return String(stdout).trim() || null;
    }
    if (platform === 'linux') {
      const { stdout } = await exec('secret-tool', ['lookup', 'service', SERVICE, 'account', account], { timeout: 10000 });
      return String(stdout).trim() || null;
    }
  } catch { /* not stored, or no credential store */ }
  return null;
}

/** Stores a secret in the OS credential store. The value is passed on stdin where possible. */
export async function writeSecret(account, value, { platform = process.platform } = {}) {
  if (!/^[\w.-]{1,64}$/.test(account)) throw Error('Invalid account name.');
  if (platform === 'darwin') {
    // -U updates an existing item. `security` takes the password as an argument; it is not logged.
    await run('/usr/bin/security', ['add-generic-password', '-U', '-s', SERVICE, '-a', account, '-w', value], { timeout: 10000 });
    return true;
  }
  if (platform === 'linux') {
    await new Promise((resolve, reject) => {
      const child = execFile('secret-tool', ['store', '--label', `Operator ${account}`, 'service', SERVICE, 'account', account], { timeout: 10000 }, (e) => e ? reject(e) : resolve());
      child.stdin.end(value);
    });
    return true;
  }
  throw Error('No supported credential store on this platform.');
}

/** Environment first, then the credential store. */
export async function resolveKey(provider, { env = process.env, read = readSecret } = {}) {
  for (const name of ENV_KEYS[provider] || []) if (env[name]) return env[name];
  return read(provider);
}
