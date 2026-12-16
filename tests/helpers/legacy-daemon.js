// The operatord of a released Operator, built from its git commit, for upgrade tests: what an
// owner's Mac still runs when the new version starts. Builds are cached (OPERATOR_LEGACY_DIR,
// default ~/.cache/operator-legacy) and need git history with the commit and a Rust toolchain;
// without them the caller skips (CI fetches the commits and requires the builds).
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

// The commits the released builds came from (operatord's sources only).
export const RELEASED = [
  { version: '16.0.0', ref: '9a5e79b' },
  { version: '17.0.0', ref: '7682551' },
  { version: '17.1.0', ref: 'fcddc2d' },
];

const cacheDir = () => process.env.OPERATOR_LEGACY_DIR || join(homedir(), '.cache/operator-legacy');

/** Path of the released operatord for `version`, building it once; null when it cannot be built here. */
export function legacyDaemon(version) {
  const rel = RELEASED.find((r) => r.version === version);
  if (!rel) throw Error(`unknown release ${version}`);
  const out = join(cacheDir(), version, 'operatord');
  if (existsSync(out)) return out;
  const has = spawnSync('git', ['-C', ROOT, 'cat-file', '-e', `${rel.ref}^{commit}`]);
  if (has.status !== 0) return null;
  if (spawnSync('cargo', ['--version']).status !== 0) return null;
  const src = mkdtempSync(join(tmpdir(), `op-legacy-${version}-`));
  try {
    execFileSync('sh', ['-c', `git -C "${ROOT}" archive ${rel.ref} native/operatord | tar -x -C "${src}"`]);
    const r = spawnSync('cargo', ['build', '--release', '--locked', '--manifest-path', join(src, 'native/operatord/Cargo.toml')], {
      env: { ...process.env, CARGO_TARGET_DIR: join(cacheDir(), 'target') }, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', timeout: 1800000,
    });
    if (r.status !== 0) throw Error(`building operatord ${version} failed: ${String(r.stderr).slice(-2000)}`);
    mkdirSync(join(cacheDir(), version), { recursive: true });
    copyFileSync(join(cacheDir(), 'target/release/operatord'), out);
    return out;
  } finally { rmSync(src, { recursive: true, force: true }); }
}

/** Why the released builds are not available here, or null. */
export function legacyUnavailable() {
  for (const r of RELEASED) {
    if (existsSync(join(cacheDir(), r.version, 'operatord'))) continue;
    if (spawnSync('git', ['-C', ROOT, 'cat-file', '-e', `${r.ref}^{commit}`]).status !== 0) return `needs git history with ${r.ref} (operatord ${r.version})`;
    if (spawnSync('cargo', ['--version']).status !== 0) return 'needs a Rust toolchain';
  }
  return null;
}
