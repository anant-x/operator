// The operatord of a released Operator, built from its git commit, for upgrade tests: what an
// owner's Mac still runs when the new version starts. Builds are cached (OPERATOR_LEGACY_DIR,
// default ~/.cache/operator-legacy) and need git history with the commit and a Rust toolchain;
// without them the caller skips (CI fetches the commits and requires the builds).
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { placeCopy, withBuildLock } from './build-lock.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

// The commits the released builds came from, and the build numbers the release stamped into them
// (OPERATOR_BUILD in release.yml; the feed's history.json lists them).
export const RELEASED = [
  { version: '16.0.0', ref: '9a5e79b', build: 64 },
  { version: '17.0.0', ref: '7682551', build: 86 },
  { version: '17.1.0', ref: 'fcddc2d', build: 95 },
  { version: '18.0.0', ref: '2a00cb3', build: 96 },
];

const cacheDir = () => process.env.OPERATOR_LEGACY_DIR || join(homedir(), '.cache/operator-legacy');

/** Path of the released operatord for `version`, building it once; null when it cannot be built here. */
export function legacyDaemon(version) {
  const rel = RELEASED.find((r) => r.version === version);
  if (!rel) throw Error(`unknown release ${version}`);
  // Named operatord, as on an owner's Mac: v18 verifies a lock holder by that name before stopping it.
  const out = join(cacheDir(), version, `build-${rel.build}`, 'operatord');
  if (existsSync(out)) return out; // put in place by a rename: present means complete
  const has = spawnSync('git', ['-C', ROOT, 'cat-file', '-e', `${rel.ref}^{commit}`]);
  if (has.status !== 0) return null;
  if (spawnSync('cargo', ['--version']).status !== 0) return null;
  // Other test files may be building a released version too, in the same target directory.
  return withBuildLock(cacheDir(), () => {
    if (existsSync(out)) return out; // built while this one waited
    const src = mkdtempSync(join(tmpdir(), `op-legacy-${version}-`));
    try {
      execFileSync('sh', ['-c', `git -C "${ROOT}" archive ${rel.ref} native/operatord | tar -x -C "${src}"`]);
      const r = spawnSync('cargo', ['build', '--release', '--locked', '--manifest-path', join(src, 'native/operatord/Cargo.toml')], {
        env: { ...process.env, CARGO_TARGET_DIR: join(cacheDir(), 'target'), OPERATOR_VERSION: version, OPERATOR_BUILD: String(rel.build) }, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', timeout: 1800000,
      });
      if (r.status !== 0) throw Error(`building operatord ${version} failed: ${String(r.stderr).slice(-2000)}`);
      placeCopy(join(cacheDir(), 'target/release/operatord'), out);
      return out;
    } finally { rmSync(src, { recursive: true, force: true }); }
  });
}

/**
 * The JavaScript of a released Operator (its apps/ and packages/, as released), to run that
 * version's own updater, installer script and launcher. Null without git history for its commit.
 */
export function legacySource(version) {
  const rel = RELEASED.find((r) => r.version === version);
  if (!rel) throw Error(`unknown release ${version}`);
  const dir = join(cacheDir(), version, 'src');
  if (existsSync(join(dir, 'apps/desktop/update/updater.js'))) return dir;
  if (spawnSync('git', ['-C', ROOT, 'cat-file', '-e', `${rel.ref}^{commit}`]).status !== 0) return null;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  execFileSync('sh', ['-c', `git -C "${ROOT}" archive ${rel.ref} apps packages package.json | tar -x -C "${dir}"`]);
  // Its few npm packages resolve from this checkout's node_modules.
  if (existsSync(join(ROOT, 'node_modules'))) symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  return dir;
}

/** Why the released builds are not available here, or null. */
export function legacyUnavailable() {
  for (const r of RELEASED) {
    if (existsSync(join(cacheDir(), r.version, `build-${r.build}`, 'operatord'))) continue;
    if (spawnSync('git', ['-C', ROOT, 'cat-file', '-e', `${r.ref}^{commit}`]).status !== 0) return `needs git history with ${r.ref} (operatord ${r.version})`;
    if (spawnSync('cargo', ['--version']).status !== 0) return 'needs a Rust toolchain';
  }
  return null;
}
