#!/usr/bin/env node
// Maintains the signed update feed (the `updates` branch: manifest.json, manifest.json.sig and
// history.json). The private key comes only from the environment (a CI secret), never a file.
//   add     --dir D --archive F --platform mac-arm64 --version V --build N --channel C --tag T --url U
//           [--notes-file F] [--notes-url U] [--run-id N] [--run-url U] [--min-os 14.0]
//   verify  --dir D [--public-key B64]
//   check   checks OPERATOR_UPDATE_PRIVATE_KEY and OPERATOR_UPDATE_PUBLIC_KEY before a release is built
//   keys    prints a new key pair as JSON (for setup-signing.sh)
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeys, keyId, publicFromPrivate } from '../../apps/desktop/update/crypto.js';
import { addRelease, MANIFEST_SCHEMA, signArchive, signManifest, verifyManifest } from '../../apps/desktop/update/manifest.js';

export const PRODUCT = 'dev.anant-x.operator';
export const KEEP = { stable: 20, nightly: 10 };

const readJson = (f, fallback) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return fallback; } };

/** Adds one build to the feed in `dir` and re-signs it. Returns the new manifest. */
export function publish({ dir, archive, platform, version, build, channel, tag, url, notes = '', notesUrl = null, runId = null, runUrl = null, minOs = null, privateKey, publicKey = null, now = new Date() }) {
  if (!privateKey) throw new Error('OPERATOR_UPDATE_PRIVATE_KEY is not set');
  const derived = publicFromPrivate(privateKey);
  if (publicKey && publicKey.trim() !== derived) throw new Error('OPERATOR_UPDATE_PUBLIC_KEY does not belong to OPERATOR_UPDATE_PRIVATE_KEY: installed copies could not verify this build');
  const bytes = readFileSync(archive);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const size = bytes.length;
  const asset = { url, size, sha256, signature: signArchive({ platform, build, size, sha256 }, privateKey) };
  mkdirSync(dir, { recursive: true });
  const previous = readJson(join(dir, 'manifest.json'), null);
  const release = {
    product: PRODUCT, version, build: Number(build), channel, tag, notes: String(notes).slice(0, 4000), notes_url: notesUrl,
    published_at: now.toISOString(), ...(minOs ? { min_os: minOs } : {}), assets: { [platform]: asset },
    ci: { passed: true, run_id: runId ? Number(runId) : null, run_url: runUrl },
  };
  const manifest = { ...addRelease(previous, release, { keep: KEEP, now }), key_id: keyId(derived) };
  const { body, signature } = signManifest(manifest, privateKey);
  writeFileSync(join(dir, 'manifest.json'), body);
  writeFileSync(join(dir, 'manifest.json.sig'), signature + '\n');
  const history = readJson(join(dir, 'history.json'), []);
  history.push({ version, build: Number(build), channel, tag, sha256, size, published_at: release.published_at, run_url: runUrl });
  writeFileSync(join(dir, 'history.json'), JSON.stringify(history.slice(-500), null, 2) + '\n');
  return manifest;
}

/**
 * Checks the update signing settings before anything is built or published: a build published without them, or with a
 * public key that does not belong to the private key, could never verify or install an update. Returns {key_id}.
 */
export function checkSigning({ privateKey, publicKey }) {
  if (!privateKey?.trim()) throw new Error('the secret OPERATOR_UPDATE_PRIVATE_KEY is not set');
  if (!publicKey?.trim()) throw new Error('the variable OPERATOR_UPDATE_PUBLIC_KEY is not set');
  let derived;
  try { derived = publicFromPrivate(privateKey.trim()); } catch (e) { throw new Error(`OPERATOR_UPDATE_PRIVATE_KEY is not an Ed25519 key: ${e.message}`); }
  if (publicKey.trim() !== derived) throw new Error('OPERATOR_UPDATE_PUBLIC_KEY does not belong to OPERATOR_UPDATE_PRIVATE_KEY: installed copies could not verify updates');
  // The same round trip installed copies make: sign a manifest, then verify its bytes with the public key alone.
  const { body, signature } = signManifest({ schema: MANIFEST_SCHEMA, product: PRODUCT, sequence: 0, releases: [], key_id: keyId(derived) }, privateKey.trim());
  verifyManifest(body, signature, publicKey.trim(), { product: PRODUCT });
  return { key_id: keyId(derived) };
}

export function verifyFeed(dir, publicKey) {
  const body = readFileSync(join(dir, 'manifest.json'));
  const sig = readFileSync(join(dir, 'manifest.json.sig'), 'utf8');
  return verifyManifest(body, sig, publicKey, { product: PRODUCT });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd] = process.argv.slice(2);
  const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
  if (cmd === 'keys') {
    console.log(JSON.stringify(generateKeys()));
  } else if (cmd === 'add') {
    const m = publish({
      dir: arg('dir'), archive: arg('archive'), platform: arg('platform', 'mac-arm64'), version: arg('version'), build: arg('build'), channel: arg('channel'),
      tag: arg('tag'), url: arg('url'), notes: arg('notes-file') && existsSync(arg('notes-file')) ? readFileSync(arg('notes-file'), 'utf8') : '',
      notesUrl: arg('notes-url', null), runId: arg('run-id', null), runUrl: arg('run-url', null), minOs: arg('min-os', null),
      privateKey: process.env.OPERATOR_UPDATE_PRIVATE_KEY, publicKey: process.env.OPERATOR_UPDATE_PUBLIC_KEY || null,
    });
    console.log(`manifest sequence ${m.sequence}: ${m.releases.map((r) => `${r.channel} ${r.version} (${r.build})`).join(', ')}`);
  } else if (cmd === 'check') {
    try {
      const { key_id } = checkSigning({ privateKey: process.env.OPERATOR_UPDATE_PRIVATE_KEY, publicKey: process.env.OPERATOR_UPDATE_PUBLIC_KEY });
      console.log(`update signing key ${key_id} signs and verifies`);
    } catch (e) { console.error(`Release signing is not ready: ${e.message}`); process.exit(1); }
  } else if (cmd === 'verify') {
    const m = verifyFeed(arg('dir'), arg('public-key') || process.env.OPERATOR_UPDATE_PUBLIC_KEY);
    console.log(`verified manifest sequence ${m.sequence} with ${m.releases.length} releases`);
  } else {
    console.error('usage: manifest.js add|verify|check|keys …');
    process.exit(2);
  }
}
