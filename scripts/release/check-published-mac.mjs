#!/usr/bin/env node
// Checks the exact archive that is published for macOS, as an installed Operator would get it
// (18.0.1). It downloads the release asset from its public URL, proves the bytes are the ones the
// release built (and, from the live feed, signed), unpacks it with exactly the command Operator
// 17.1 and 18.0.0 run (`ditto -x -k`) and with the current updater's unpacker, and runs the
// updater's bundle checks against the release before it, the copy an owner has installed: same
// bundle id, the promised version and build, a core that starts and reports that build, a valid
// deep code signature, and the installed copy's designated requirement. Prints a JSON report and
// exits non-zero when anything fails. macOS only (ditto, codesign).
//
//   --release-url URL --sha256 HEX --size N --version V --build B   a release being published
//                                                                    (before the feed lists it)
//   --latest                                                          the newest stable release
//                                                                    in the live signed feed
//   --feed URL --public-key KEY                                       the live feed and its key
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { extract, readBundle, runCaptured, verifyBundle } from '../../apps/desktop/update/bundle.js';
import { downloadUpdate, sha256File } from '../../apps/desktop/update/download.js';
import { fetchManifest } from '../../apps/desktop/update/manifest.js';
import { zipSummary } from '../../apps/desktop/update/zip.js';

const PRODUCT = 'dev.anant-x.operator';
const PLATFORM = 'mac-arm64';
const { values: o } = parseArgs({ options: {
  'release-url': { type: 'string' }, sha256: { type: 'string' }, size: { type: 'string' }, version: { type: 'string' }, build: { type: 'string' },
  latest: { type: 'boolean' }, feed: { type: 'string' }, 'public-key': { type: 'string' },
} });
if (process.platform !== 'darwin') { console.error('check-published-mac: macOS only'); process.exit(2); }
if (!o.feed || !o['public-key']) { console.error('check-published-mac: --feed and --public-key are required'); process.exit(2); }

const report = { platform: PLATFORM, steps: [] };
const step = (name, ok, detail = {}) => { report.steps.push({ name, ok, ...detail }); if (!ok) throw Object.assign(new Error(`${name} failed`), { reported: true }); };
const work = await mkdtemp(join(tmpdir(), 'opu-published-'));

async function download(url, dest) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, { redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { writeFile } = await import('node:fs/promises');
      await writeFile(dest, Buffer.from(await res.arrayBuffer()));
      return;
    } catch (e) { if (i >= 4) throw new Error(`could not download ${url}: ${e.message}`); await new Promise((r) => setTimeout(r, i * 5000)); }
  }
}

try {
  // The live feed, its signature checked with the release key, as every installed copy does.
  const { manifest } = await fetchManifest({ url: o.feed, publicKey: o['public-key'], product: PRODUCT });
  step('feed signature', true, { sequence: manifest.sequence, releases: manifest.releases.map((r) => `${r.version} (${r.build})`) });
  const stable = manifest.releases.filter((r) => r.channel === 'stable' && r.assets?.[PLATFORM]).sort((a, b) => b.build - a.build);
  let target;
  if (o.latest) {
    target = stable[0];
    step('a published stable release', Boolean(target));
  } else {
    if (!o['release-url'] || !o.sha256 || !o.size || !o.version || !o.build) throw new Error('--release-url, --sha256, --size, --version and --build are required');
    target = { version: o.version, build: Number(o.build), channel: 'stable', assets: { [PLATFORM]: { url: o['release-url'], sha256: o.sha256, size: Number(o.size) } } };
  }
  const asset = target.assets[PLATFORM];
  report.target = { version: target.version, build: target.build, url: asset.url };
  const archive = join(work, 'target.zip');
  if (o.latest) {
    // Exactly as the updater fetches it: size, checksum and the Ed25519 archive signature.
    await downloadUpdate({ asset, build: target.build, platform: PLATFORM, dest: archive, publicKey: o['public-key'] });
    step('download verified like the updater (size, sha256, release signature)', true, { bytes: asset.size, sha256: asset.sha256 });
  } else {
    await download(asset.url, archive);
    const got = { size: (await stat(archive)).size, sha256: await sha256File(archive) };
    step('the published asset is the archive this release built', got.size === asset.size && got.sha256 === asset.sha256, { expected: { size: asset.size, sha256: asset.sha256 }, got });
  }

  const zip = await zipSummary(archive, { names: true });
  const tops = [...new Set(zip.names.map((n) => n.split('/')[0]))];
  const unsafe = zip.names.filter((n) => n.startsWith('/') || n.split('/').includes('..'));
  step('archive layout (one top-level Operator.app, no unsafe paths)', tops.length === 1 && tops[0] === 'Operator.app' && unsafe.length === 0, { entries: zip.entries, unpacked_bytes: zip.uncompressed, top: tops, unsafe });

  // The command Operator 17.1 and 18.0.0 run, unchanged.
  const legacyDir = join(work, 'legacy');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(legacyDir, { recursive: true });
  const legacy = await runCaptured('/usr/bin/ditto', ['-x', '-k', archive, legacyDir], { timeout: 300000 });
  step('ditto -x -k (as 17.1 and 18.0.0 unpack it)', legacy.code === 0 && !legacy.signal && !legacy.timed_out, { exit_code: legacy.code, signal: legacy.signal, timed_out: legacy.timed_out, duration_ms: legacy.duration_ms, stdout_bytes: legacy.stdout_bytes, stderr_bytes: legacy.stderr_bytes, stderr: legacy.stderr.slice(-2000) });

  // The current updater's unpacker.
  const app = await extract(archive, join(work, 'current'), { platform: 'darwin' });
  step('unpacked by the current updater', true, { app });

  // The installed copy an owner has: the newest stable release older than this one, from the feed.
  const prev = stable.find((r) => r.build < target.build);
  step('the previous release is in the feed', Boolean(prev), { previous: prev ? `${prev.version} (${prev.build})` : null });
  const prevZip = join(work, 'previous.zip');
  await downloadUpdate({ asset: prev.assets[PLATFORM], build: prev.build, platform: PLATFORM, dest: prevZip, publicKey: o['public-key'] });
  const installed = await extract(prevZip, join(work, 'installed'), { platform: 'darwin' });
  const current = await readBundle(installed);
  const info = await verifyBundle(app, current, { version: target.version, build: target.build }, { platform: 'darwin' })
    .catch((e) => { step('bundle checks against the installed release', false, { stage: e.stage, code: e.code, error: e.message, diagnostics: e.diagnostics }); });
  step('bundle checks against the installed release (id, version, build, core, deep signature, designated requirement)', true, { installed: `${current.version} (${current.build})`, schema: info.schema });
  const sig = await runCaptured('/usr/bin/codesign', ['-dv', '--verbose=2', app], { timeout: 60000 });
  report.signature = (sig.stderr.match(/^(Authority|TeamIdentifier|Identifier|Format)=.*$/gm) || []);
  report.ok = true;
} catch (e) {
  report.ok = false;
  if (!e.reported) report.error = e.message;
} finally {
  await rm(work, { recursive: true, force: true }).catch(() => {});
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.ok ? 0 : 1;
}
