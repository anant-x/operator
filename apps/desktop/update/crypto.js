// Ed25519 signing for updates. The release pipeline signs with the private key (a CI secret);
// every installed copy of Operator carries the public key and verifies with it.
//   Keys are 32 raw bytes, base64: the private key is the seed, the public key the point.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';

// DER prefixes that wrap a raw Ed25519 seed / public key as PKCS#8 / SPKI.
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI = Buffer.from('302a300506032b6570032100', 'hex');

const raw32 = (b64, what) => {
  const b = Buffer.from(String(b64 || '').trim(), 'base64');
  if (b.length !== 32) throw new Error(`${what} must be 32 bytes of base64 (got ${b.length})`);
  return b;
};

export function privateKey(seedB64) {
  return createPrivateKey({ key: Buffer.concat([PKCS8, raw32(seedB64, 'private key')]), format: 'der', type: 'pkcs8' });
}

export function publicKey(pubB64) {
  return createPublicKey({ key: Buffer.concat([SPKI, raw32(pubB64, 'public key')]), format: 'der', type: 'spki' });
}

/** The public key (base64) that belongs to a private key (base64 seed). */
export function publicFromPrivate(seedB64) {
  return createPublicKey(privateKey(seedB64)).export({ format: 'der', type: 'spki' }).subarray(SPKI.length).toString('base64');
}

export function generateKeys() {
  const { privateKey: priv, publicKey: pub } = generateKeyPairSync('ed25519');
  return {
    private: priv.export({ format: 'der', type: 'pkcs8' }).subarray(PKCS8.length).toString('base64'),
    public: pub.export({ format: 'der', type: 'spki' }).subarray(SPKI.length).toString('base64'),
  };
}

/** Short fingerprint of a public key, shown in manifests and logs. */
export function keyId(pubB64) {
  return createHash('sha256').update(raw32(pubB64, 'public key')).digest('hex').slice(0, 16);
}

export function signBytes(bytes, seedB64) {
  return sign(null, Buffer.from(bytes), privateKey(seedB64)).toString('base64');
}

export function verifyBytes(bytes, signatureB64, pubB64) {
  try {
    const sig = Buffer.from(String(signatureB64 || ''), 'base64');
    if (sig.length !== 64) return false;
    return verify(null, Buffer.from(bytes), publicKey(pubB64), sig);
  } catch {
    return false;
  }
}

/**
 * What an archive signature covers: the archive's SHA-256 and size, bound to the platform and
 * build it was published for, so a valid archive cannot be passed off as a different build.
 */
export function archiveMessage({ platform, build, size, sha256 }) {
  return `operator-update:v1:${platform}:${build}:${size}:${String(sha256).toLowerCase()}`;
}
