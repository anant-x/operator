// Real pieces for update tests: operatord builds stamped with their own version and build number,
// Operator.app bundles laid out like the Mac app, zipped and signed like a release, and a feed
// server that can cut a download off partway, ignore range requests or serve tampered bytes.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeys, keyId } from '../../apps/desktop/update/crypto.js';
import { addRelease, signArchive, signManifest } from '../../apps/desktop/update/manifest.js';
import { renderPlist } from '../../apps/desktop/update/plist.js';
import { stage } from '../../scripts/stage-bundle.js';
import { placeCopy, withBuildLock } from './build-lock.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CRATE = join(ROOT, 'native/operatord');
const VARIANTS = join(CRATE, 'target/update-variants');
export const BUNDLE_ID = 'dev.anant-x.operator';
export const PLATFORM = `${process.platform === 'darwin' ? 'mac' : process.platform}-${process.arch}`;

function newestSource() {
  let newest = 0;
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      const s = statSync(p);
      if (s.isDirectory()) walk(p); else newest = Math.max(newest, s.mtimeMs);
    }
  };
  walk(join(CRATE, 'src'));
  for (const f of ['Cargo.toml', 'Cargo.lock']) newest = Math.max(newest, statSync(join(CRATE, f)).mtimeMs);
  return newest;
}

/**
 * An operatord binary that reports `version` and `build` (and, with `schemaBump`, one more
 * migration than the code in this checkout). Cached under target/update-variants until the
 * sources change. Null without a Rust toolchain.
 */
export function daemonVariant({ version, build, schemaBump = false }) {
  const out = join(VARIANTS, 'bin', `operatord-${build}${schemaBump ? '-schema' : ''}`);
  // Other test files build variants at the same time, in the same target directory.
  return withBuildLock(VARIANTS, () => {
    if (existsSync(out) && statSync(out).mtimeMs > newestSource()) {
      try {
        const b = JSON.parse(execFileSync(out, ['build'], { encoding: 'utf8' }));
        if (b.version === version && b.build === String(build)) return out;
      } catch { /* rebuild */ }
    }
    try {
      execFileSync('cargo', ['build', '--release', '--manifest-path', join(CRATE, 'Cargo.toml'), ...(schemaBump ? ['--features', 'update-test'] : [])], {
        stdio: 'ignore', timeout: 900000,
        env: { ...process.env, CARGO_TARGET_DIR: join(VARIANTS, 'target'), OPERATOR_VERSION: version, OPERATOR_BUILD: String(build) },
      });
    } catch { return null; }
    placeCopy(join(VARIANTS, 'target/release/operatord'), out);
    return out;
  });
}

const write = (file, body, mode) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
  if (mode) chmodSync(file, mode);
};

/**
 * A code-signing identity like the one scripts/release/setup-signing.sh makes, for macOS tests:
 * {p12 (base64), password, sha1}.
 */
export function makeSigningIdentity(dir, name = 'Operator Test Signing') {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'req.cnf'), `[req]\ndistinguished_name = dn\nx509_extensions = v3\nprompt = no\n[dn]\nCN = ${name}\n[v3]\nbasicConstraints = critical,CA:false\nkeyUsage = critical,digitalSignature\nextendedKeyUsage = critical,codeSigning\n`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '30', '-nodes', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-config', join(dir, 'req.cnf')], { stdio: ['ignore', 'pipe', 'pipe'] });
  const password = 'test-' + Math.random().toString(36).slice(2);
  // As setup-signing.sh: the keychain reads LibreSSL's default or 3DES with a SHA-1 MAC, not OpenSSL's AES default.
  const libre = /^LibreSSL/.test(execFileSync('openssl', ['version'], { encoding: 'utf8' }));
  const p12 = (extra) => execFileSync('openssl', ['pkcs12', '-export', ...extra, '-inkey', join(dir, 'key.pem'), '-in', join(dir, 'cert.pem'), '-name', name, '-out', join(dir, 'cert.p12'),
    '-passout', `pass:${password}`, ...(libre ? [] : ['-keypbe', 'PBE-SHA1-3DES', '-certpbe', 'PBE-SHA1-3DES', '-macalg', 'sha1'])], { stdio: ['ignore', 'pipe', 'pipe'] });
  try { p12([]); } catch { p12(['-legacy']); }
  const sha1 = execFileSync('openssl', ['x509', '-in', join(dir, 'cert.pem'), '-noout', '-fingerprint', '-sha1'], { encoding: 'utf8' }).split('=')[1].replace(/:/g, '').trim();
  return { p12: readFileSync(join(dir, 'cert.p12')).toString('base64'), password, sha1 };
}

/** Signs a bundle with scripts/sign-mac.sh (macOS): with `identity`, or ad hoc. */
export function signBundle(app, identity = null) {
  try {
    execFileSync('bash', [join(ROOT, 'scripts/sign-mac.sh'), app], {
      stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, MAC_SIGNING_P12: identity?.p12 || '', MAC_SIGNING_PASSWORD: identity?.password || '' },
    });
  } catch (e) { throw Error(`sign-mac.sh failed (exit ${e.status}): ${String(e.stderr || '').slice(-2000)}${String(e.stdout || '').slice(-500)}`); }
}

/** Lays out an Operator.app with the real installer script and the given daemon. */
export function makeBundle(app, { version, build, daemon, channel = 'stable', publicKey, feed, extensionVersion = version }) {
  write(join(app, 'Contents/Info.plist'), renderPlist({
    CFBundleIdentifier: BUNDLE_ID, CFBundleName: 'Operator', CFBundleExecutable: 'Operator',
    CFBundleShortVersionString: version, CFBundleVersion: String(build), LSMinimumSystemVersion: '13.0',
  }));
  mkdirSync(join(app, 'Contents/Helpers'), { recursive: true });
  if (process.platform === 'darwin') {
    // Real Mach-O executables, so the bundle can be code signed like the app.
    write(join(app, 'Contents/MacOS/Operator'), readFileSync('/usr/bin/true'), 0o755);
    write(join(app, 'Contents/Helpers/OperatorMac'), readFileSync('/usr/bin/true'), 0o755);
  } else {
    write(join(app, 'Contents/MacOS/Operator'), '#!/bin/sh\nexit 0\n', 0o755);
  }
  copyFileSync(daemon, join(app, 'Contents/Helpers/operatord'));
  chmodSync(join(app, 'Contents/Helpers/operatord'), 0o755);
  write(join(app, 'Contents/Resources/update.json'), JSON.stringify({ product: BUNDLE_ID, channel, feed, public_key: publicKey }));
  write(join(app, 'Contents/Resources/package.json'), JSON.stringify({ name: 'operator', version, type: 'module' }));
  write(join(app, 'Contents/Resources/apps/desktop/start.js'), `// Operator ${version}\n`);
  write(join(app, 'Contents/Resources/apps/core/host.js'), `// Operator ${version}\n`);
  write(join(app, 'Contents/Resources/apps/extension/manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Operator', version: extensionVersion }));
  write(join(app, 'Contents/Resources/apps/desktop/update/install.sh'), readFileSync(join(ROOT, 'apps/desktop/update/install.sh')), 0o755);
  return app;
}

/**
 * A v17 Operator.app laid out as scripts/build-mac.sh lays it out: the native app (`appBinary`, a
 * build of native/app) as Contents/MacOS/Operator, a Node runtime in Contents/Helpers/node and the
 * staged host, core and extension in Resources, so launching it runs the real v17 host. Everything
 * is a real file, as in the release (staging dereferences links; an update archive need not keep them).
 */
export async function makeV17Bundle(app, { version, build, daemon, appBinary, channel = 'stable', publicKey, feed }) {
  const res = join(app, 'Contents/Resources');
  write(join(app, 'Contents/Info.plist'), renderPlist({
    CFBundleIdentifier: BUNDLE_ID, CFBundleName: 'Operator', CFBundleExecutable: 'Operator', CFBundleIconFile: 'Operator',
    CFBundleShortVersionString: version, CFBundleVersion: String(build), OperatorVersion: version, LSMinimumSystemVersion: '14.0',
  }));
  mkdirSync(join(app, 'Contents/MacOS'), { recursive: true });
  mkdirSync(join(app, 'Contents/Helpers'), { recursive: true });
  copyFileSync(appBinary, join(app, 'Contents/MacOS/Operator'));
  chmodSync(join(app, 'Contents/MacOS/Operator'), 0o755);
  copyFileSync(process.execPath, join(app, 'Contents/Helpers/node'));
  chmodSync(join(app, 'Contents/Helpers/node'), 0o755);
  if (process.platform === 'darwin') write(join(app, 'Contents/Helpers/OperatorMac'), readFileSync('/usr/bin/true'), 0o755);
  copyFileSync(daemon, join(app, 'Contents/Helpers/operatord'));
  chmodSync(join(app, 'Contents/Helpers/operatord'), 0o755);
  await stage(res, { nodeModules: true });
  const pkg = JSON.parse(readFileSync(join(res, 'package.json'), 'utf8'));
  write(join(res, 'package.json'), JSON.stringify({ ...pkg, version, build }, null, 2) + '\n');
  write(join(res, 'update.json'), JSON.stringify({ product: BUNDLE_ID, channel, feed, public_key: publicKey }));
  return app;
}

/** Zips a bundle the way the release does and returns the archive's {file, size, sha256}. */
export function zipBundle(app, file) {
  mkdirSync(dirname(file), { recursive: true });
  if (process.platform === 'darwin') execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', app, file]);
  else execFileSync('zip', ['-qry', file, 'Operator.app'], { cwd: dirname(app) });
  const bytes = readFileSync(file);
  return { file, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/**
 * A release feed on localhost. `publish()` adds a build to the signed manifest; `faults` changes
 * how the next requests are answered:
 *   cutAfter: bytes to send of the next archive download before dropping the connection
 *   ignoreRange: answer range requests with the whole file (200)
 *   tamper: flip a byte in served archives
 */
export async function startFeed({ keys = generateKeys() } = {}) {
  const files = new Map();
  let manifest = null, body = '', signature = '';
  const faults = { cutAfter: 0, cutHoldMs: 300, ignoreRange: false, tamper: false };
  let pendingCut = null;
  const requests = [];
  const server = createServer((req, res) => {
    const path = req.url.split('?')[0]; // like a CDN, query strings do not change what is served
    requests.push({ url: path, range: req.headers.range || null });
    if (path === '/manifest.json') { res.end(body); return; }
    if (path === '/manifest.json.sig') { res.end(signature); return; }
    const f = files.get(path);
    if (!f) { res.statusCode = 404; res.end(); return; }
    let bytes = readFileSync(f);
    if (faults.tamper) { bytes = Buffer.from(bytes); bytes[bytes.length >> 1] ^= 0xff; }
    const etag = '"' + createHash('sha1').update(bytes).digest('hex') + '"';
    let start = 0;
    const m = /^bytes=(\d+)-$/.exec(req.headers.range || '');
    const ifRange = req.headers['if-range'];
    if (m && !faults.ignoreRange && (!ifRange || ifRange === etag)) {
      start = Number(m[1]);
      res.statusCode = 206;
      res.setHeader('content-range', `bytes ${start}-${bytes.length - 1}/${bytes.length}`);
    }
    res.setHeader('etag', etag);
    res.setHeader('content-length', bytes.length - start);
    const slice = bytes.subarray(start);
    if (faults.cutAfter > 0) {
      // Send n bytes, then drop the connection: when the test calls cut() (once the client has
      // the bytes, so none are lost in flight) or after cutHoldMs.
      const n = faults.cutAfter;
      faults.cutAfter = 0;
      const drop = () => { clearTimeout(timer); if (pendingCut === drop) pendingCut = null; res.socket?.destroy(); };
      const timer = setTimeout(drop, faults.cutHoldMs);
      pendingCut = drop;
      res.write(slice.subarray(0, n));
      return;
    }
    res.end(slice);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const resign = () => ({ body, signature } = signManifest(manifest, keys.private));
  return {
    keys, base, faults, requests,
    /** Drops the connection held open by a cutAfter fault. */
    cut() { pendingCut?.(); },
    feed: `${base}/manifest.json`,
    get manifest() { return manifest; },
    /** Publishes a zipped bundle as `build` on `channel`. */
    publish({ archive, version, build, channel = 'stable', ci = true, minBuild, sequence }) {
      const path = `/download/${build}/Operator-${build}.zip`;
      files.set(path, archive.file);
      const asset = { url: base + path, size: archive.size, sha256: archive.sha256 };
      asset.signature = signArchive({ platform: PLATFORM, build, size: asset.size, sha256: asset.sha256 }, keys.private);
      manifest = addRelease(manifest, {
        product: BUNDLE_ID, version, build, channel, tag: `v${version}`, notes: `Changes in ${version}`, published_at: new Date().toISOString(),
        ...(minBuild ? { min_build: minBuild } : {}), assets: { [PLATFORM]: asset }, ci: { passed: ci, run_id: 1 },
      });
      manifest.key_id = keyId(keys.public);
      if (sequence !== undefined) manifest.sequence = sequence;
      resign();
      return asset;
    },
    /** Serves an arbitrary (manifest, signature) pair. */
    serveRaw(b, s) { body = b; signature = s; },
    resign,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}
