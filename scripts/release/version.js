#!/usr/bin/env node
// Decides the version, build number and tag of a release.
//   node scripts/release/version.js --channel stable|nightly [--github-output]
// Builds are the number of commits on main, so every build is newer than the last on both
// channels. Stable versions come from package.json when it names a version that has no release
// yet (a deliberate bump), otherwise the patch number goes up from the latest stable release.
// Nightly versions are the next stable version with "-nightly.<build>".
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { bumpPatch, compareVersions, parseVersion } from '../../apps/desktop/update/version.js';

/** Pure: {version, build, channel, tag, prerelease}. `tags` are git tag names. */
export function planVersion({ pkgVersion, tags, build, channel }) {
  if (!['stable', 'nightly'].includes(channel)) throw new Error(`unknown channel ${channel}`);
  if (!Number.isSafeInteger(build) || build <= 0) throw new Error('the build number must be a positive integer');
  const stable = tags.map((t) => /^v(\d+\.\d+\.\d+)$/.exec(t)?.[1]).filter(Boolean).sort(compareVersions);
  const latest = stable.at(-1) || null;
  const pkg = parseVersion(pkgVersion) && !parseVersion(pkgVersion).pre.length ? pkgVersion : null;
  if (!pkg) throw new Error(`package.json version ${pkgVersion} is not a release version`);
  // The next stable version: package.json if it is ahead of every release, else the next patch.
  const next = !latest || compareVersions(pkg, latest) > 0 ? pkg : bumpPatch(latest);
  const version = channel === 'stable' ? next : `${next}-nightly.${build}`;
  return { version, build, channel, tag: `v${version}`, prerelease: channel === 'nightly', previous: latest };
}

/** True when commits landed since the latest stable release (the weekly stable needs some). */
export function changedSince(tag, git = gitOut) {
  if (!tag) return true;
  try { return Number(git(['rev-list', '--count', `${tag}..HEAD`])) > 0; } catch { return true; }
}

function gitOut(args) { return execFileSync('git', args, { encoding: 'utf8' }).trim(); }

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
  const channel = arg('channel', 'nightly');
  const pkgVersion = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
  if (gitOut(['rev-parse', '--is-shallow-repository']) === 'true') throw new Error('build numbers need the full history (actions/checkout with fetch-depth: 0)');
  const build = Number(gitOut(['rev-list', '--count', 'HEAD']));
  const plan = planVersion({ pkgVersion, tags: gitOut(['tag', '--list', 'v*']).split('\n').filter(Boolean), build, channel });
  plan.changed = changedSince(plan.previous ? `v${plan.previous}` : null);
  if (process.argv.includes('--github-output') && process.env.GITHUB_OUTPUT) {
    for (const [k, v] of Object.entries(plan)) appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v ?? ''}\n`);
  }
  console.log(JSON.stringify(plan));
}
