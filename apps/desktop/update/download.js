// Downloads an update archive and proves it is the one the manifest describes before anything
// uses it. An interrupted download keeps what arrived and resumes with an HTTP range request;
// a corrupt or tampered one is deleted.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { archiveMessage, verifyBytes } from './crypto.js';

export class DownloadError extends Error {
  constructor(code, message, { retryable = true } = {}) { super(message); this.code = code; this.retryable = retryable; }
}

export async function sha256File(file) {
  const h = createHash('sha256');
  await pipeline(createReadStream(file), h);
  return h.digest('hex');
}

/** Verifies a complete archive against its manifest entry. Throws DownloadError('corrupt'). */
export async function verifyArchive(file, { size, sha256, signature, platform, build }, publicKey) {
  const s = await stat(file);
  if (s.size !== size) throw new DownloadError('corrupt', `The update is ${s.size} bytes, expected ${size}.`);
  const digest = await sha256File(file);
  if (digest !== sha256) throw new DownloadError('corrupt', 'The update does not match its published checksum.');
  if (!verifyBytes(archiveMessage({ platform, build, size, sha256: digest }), signature, publicKey)) {
    throw new DownloadError('corrupt', 'The update is not signed by Operator\'s release key.');
  }
  return digest;
}

/**
 * Fetches `asset` ({url, size, sha256, signature}) for `build` on `platform` into `dest`.
 * Returns {file, resumed, bytes}. Safe to call again after any failure.
 */
export async function downloadUpdate({ asset, build, platform, dest, publicKey, fetchImpl = fetch, onProgress = () => {}, signal, timeoutMs = 30 * 60 * 1000 }) {
  const want = { size: asset.size, sha256: asset.sha256, signature: asset.signature, platform, build };
  // Already here and intact (a previous run finished).
  if (await stat(dest).catch(() => null)) {
    try { await verifyArchive(dest, want, publicKey); return { file: dest, resumed: false, bytes: 0 }; }
    catch { await rm(dest, { force: true }); }
  }
  await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
  const part = dest + '.part', meta = dest + '.part.json';
  let info = null;
  try { info = JSON.parse(await readFile(meta, 'utf8')); } catch { /* none */ }
  let offset = (await stat(part).catch(() => null))?.size ?? 0;
  if (!info || info.url !== asset.url || info.size !== asset.size || info.sha256 !== asset.sha256 || offset > asset.size) {
    await rm(part, { force: true });
    offset = 0;
    info = { url: asset.url, size: asset.size, sha256: asset.sha256, etag: null };
  }
  const headers = {};
  if (offset > 0 && offset < asset.size) {
    headers.range = `bytes=${offset}-`;
    if (info.etag) headers['if-range'] = info.etag;
  }
  let res;
  const abort = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
  if (offset < asset.size) {
    try { res = await fetchImpl(asset.url, { headers, redirect: 'follow', signal: abort }); }
    catch (e) { throw new DownloadError('network', `Could not reach the update server: ${e.message}`); }
    let append = false;
    if (res.status === 206) {
      const m = /bytes (\d+)-(\d+)\/(\d+|\*)/.exec(res.headers.get('content-range') || '');
      if (!m || Number(m[1]) !== offset) throw new DownloadError('network', 'The update server resumed at the wrong place.');
      append = true;
    } else if (res.status === 200) {
      offset = 0; // the server ignored the range: start over
    } else {
      throw new DownloadError('network', `The update server answered ${res.status}.`, { retryable: res.status >= 500 || res.status === 429 || res.status === 416 });
    }
    info.etag = res.headers.get('etag') || info.etag;
    await writeFile(meta, JSON.stringify(info), { mode: 0o600 });
    // Each chunk is on disk before the next one is read, so an interruption keeps everything
    // that was received and the next attempt resumes from there.
    const out = await open(part, append ? 'a' : 'w', 0o600);
    let received = offset;
    try {
      const reader = res.body.getReader();
      for (;;) {
        let chunk;
        try { chunk = await reader.read(); } catch {
          throw new DownloadError('interrupted', `The download was interrupted at ${Math.round((received / asset.size) * 100)}%; it will resume.`);
        }
        if (chunk.done) break;
        received += chunk.value.length;
        if (received > asset.size) {
          await reader.cancel().catch(() => {});
          throw new DownloadError('corrupt', 'The update is larger than published.');
        }
        await out.write(chunk.value);
        onProgress(received / asset.size);
      }
    } catch (e) {
      await out.close().catch(() => {});
      if (e instanceof DownloadError && e.code === 'corrupt') { await rm(part, { force: true }); await rm(meta, { force: true }); }
      throw e instanceof DownloadError ? e : new DownloadError('interrupted', `The download was interrupted: ${e.message}; it will resume.`);
    }
    await out.close();
    if (received !== asset.size) throw new DownloadError('interrupted', `The download stopped at ${received} of ${asset.size} bytes; it will resume.`);
  }
  try {
    await verifyArchive(part, want, publicKey);
  } catch (e) {
    await rm(part, { force: true }); await rm(meta, { force: true });
    throw e;
  }
  await rename(part, dest);
  await rm(meta, { force: true });
  return { file: dest, resumed: headers.range !== undefined && res?.status === 206, bytes: asset.size - (headers.range ? Number(headers.range.slice(6, -1)) : 0) };
}
