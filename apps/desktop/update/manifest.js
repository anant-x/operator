// The update manifest: every published build per channel, signed as a whole. The client trusts
// nothing in it until the signature checks out against the public key built into this copy, and
// ignores a manifest older than one it has already seen (a replayed manifest cannot downgrade).
import { archiveMessage, keyId, signBytes, verifyBytes } from './crypto.js';
import { compareOs, toBuild } from './version.js';

export const MANIFEST_SCHEMA = 1;
export const CHANNELS = ['stable', 'nightly'];

/** The platform key of assets for this machine ("mac-arm64", "linux-x64"). */
export function platformKey(platform = process.platform, arch = process.arch) {
  return `${platform === 'darwin' ? 'mac' : platform}-${arch}`;
}

export class ManifestError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** Serializes and signs a manifest. Returns {body, signature}. */
export function signManifest(manifest, privateKeyB64) {
  const body = JSON.stringify(manifest, null, 2) + '\n';
  return { body, signature: signBytes(body, privateKeyB64) };
}

/** Checks the signature and shape of a manifest's exact bytes, then parses it. */
export function verifyManifest(body, signature, publicKeyB64, { product } = {}) {
  if (!verifyBytes(Buffer.from(body), String(signature || '').trim(), publicKeyB64)) {
    throw new ManifestError('bad_signature', 'The update manifest is not signed by Operator\'s release key.');
  }
  let m;
  try { m = JSON.parse(Buffer.from(body).toString('utf8')); } catch { throw new ManifestError('bad_manifest', 'The update manifest is not valid JSON.'); }
  if (m?.schema !== MANIFEST_SCHEMA || !Array.isArray(m.releases) || !Number.isSafeInteger(m.sequence)) {
    throw new ManifestError('bad_manifest', 'The update manifest has an unknown format.');
  }
  if (product && m.product !== product) throw new ManifestError('wrong_product', `The update manifest is for ${m.product}, not ${product}.`);
  if (m.key_id && m.key_id !== keyId(publicKeyB64)) throw new ManifestError('bad_signature', 'The update manifest names a different release key.');
  return m;
}

/**
 * Fetches and verifies the manifest. `previous` is the highest sequence seen so far: an older
 * manifest (a stale cache or a replay) is reported as {stale: true} and not used.
 */
export async function fetchManifest({ url, publicKey, product, fetchImpl = fetch, previous = 0, timeoutMs = 20000 }) {
  const get = async (u) => {
    let r;
    try { r = await fetchImpl(u, { signal: AbortSignal.timeout(timeoutMs), headers: { 'cache-control': 'no-cache' } }); }
    catch (e) { throw new ManifestError('unreachable', `Could not reach the update server (${e.cause?.code || e.message}). Operator tries again in 15 minutes.`); }
    if (!r.ok) throw new ManifestError('unreachable', `Update server answered ${r.status} for ${u}`);
    return Buffer.from(await r.arrayBuffer());
  };
  const load = async (bust = '') => {
    const [body, sig] = await Promise.all([get(url + bust), get(url + '.sig' + bust)]);
    if (body.length > 4 * 1024 * 1024) throw new ManifestError('bad_manifest', 'The update manifest is too large.');
    return verifyManifest(body, sig.toString('utf8'), publicKey, { product });
  };
  let manifest;
  try { manifest = await load(); }
  catch (e) {
    // A CDN can briefly serve a new manifest with the previous signature (or the reverse): ask
    // once more past the cache before calling it a bad signature.
    if (e.code !== 'bad_signature') throw e;
    manifest = await load(`?fresh=${Date.now()}`);
  }
  return { manifest, stale: manifest.sequence < previous };
}

/**
 * The newest build this copy should move to, or null. Nightly users also get stable builds;
 * stable users only stable ones. Only builds that passed CI, are newer than this one, are not
 * marked bad on this machine, run on this OS and accept updates from this build are considered.
 */
export function selectUpdate(manifest, { channel = 'stable', build, platform = platformKey(), os = null, bad = [] }) {
  const current = toBuild(build) ?? 0;
  const allowed = channel === 'nightly' ? new Set(['stable', 'nightly']) : new Set(['stable']);
  const badSet = new Set(bad.map(Number));
  const candidates = manifest.releases.filter((r) => {
    const b = toBuild(r.build);
    const asset = r.assets?.[platform];
    return b !== null && b > current && allowed.has(r.channel) && r.ci?.passed === true && asset && asset.url && asset.signature
      && Number.isSafeInteger(asset.size) && /^[0-9a-f]{64}$/.test(asset.sha256 || '') && !badSet.has(b)
      && (toBuild(r.min_build) ?? 0) <= current && (!os || !r.min_os || compareOs(os, r.min_os) >= 0);
  });
  candidates.sort((a, b) => b.build - a.build);
  const r = candidates[0];
  return r ? { ...r, asset: r.assets[platform], platform } : null;
}

/** Adds a release to a manifest (release pipeline), keeping the newest `keep` per channel (a number, or {stable, nightly}). */
export function addRelease(manifest, release, { keep = 20, now = new Date() } = {}) {
  const base = manifest && manifest.schema === MANIFEST_SCHEMA ? manifest : { schema: MANIFEST_SCHEMA, product: release.product, sequence: 0, releases: [] };
  const releases = base.releases.filter((r) => !(r.build === release.build && r.channel === release.channel));
  const { product, ...entry } = release;
  releases.push(entry);
  releases.sort((a, b) => b.build - a.build);
  const kept = [];
  for (const ch of CHANNELS) kept.push(...releases.filter((r) => r.channel === ch).slice(0, typeof keep === 'object' ? keep[ch] ?? 20 : keep));
  kept.sort((a, b) => b.build - a.build);
  return { ...base, product: base.product || product, sequence: base.sequence + 1, generated_at: now.toISOString(), releases: kept };
}

/** The archive signature for a release asset (release pipeline). */
export function signArchive({ platform, build, size, sha256 }, privateKeyB64) {
  return signBytes(archiveMessage({ platform, build, size, sha256 }), privateKeyB64);
}
