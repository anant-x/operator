// Reads a zip archive's central directory (no unpacking): how many entries it has and how many
// bytes they take unpacked, so the updater can check for room before it unpacks (v18.0.1).
import { open } from 'node:fs/promises';

const EOCD = 0x06054b50, CDH = 0x02014b50, EOCD64 = 0x06064b50, LOC64 = 0x07064b50;

/** {entries, uncompressed, names?} for a zip file. Throws on a file that is not a readable zip. */
export async function zipSummary(file, { names = false } = {}) {
  const fh = await open(file, 'r');
  try {
    const { size } = await fh.stat();
    const tailLen = Math.min(size, 65535 + 22);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);
    let at = -1;
    for (let i = tailLen - 22; i >= 0; i--) if (tail.readUInt32LE(i) === EOCD) { at = i; break; }
    if (at < 0) throw new Error('not a zip archive (no end of central directory)');
    let entries = tail.readUInt16LE(at + 10);
    let cdSize = tail.readUInt32LE(at + 12);
    let cdOffset = tail.readUInt32LE(at + 16);
    if (entries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      const loc = at - 20;
      if (loc < 0 || tail.readUInt32LE(loc) !== LOC64) throw new Error('zip64 archive without its locator');
      const off64 = Number(tail.readBigUInt64LE(loc + 8));
      const rec = Buffer.alloc(56);
      await fh.read(rec, 0, 56, off64);
      if (rec.readUInt32LE(0) !== EOCD64) throw new Error('zip64 end record not found');
      entries = Number(rec.readBigUInt64LE(32));
      cdSize = Number(rec.readBigUInt64LE(40));
      cdOffset = Number(rec.readBigUInt64LE(48));
    }
    if (cdOffset + cdSize > size) throw new Error('the central directory lies outside the file');
    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);
    let p = 0, uncompressed = 0, count = 0;
    const list = [];
    while (p + 46 <= cd.length && cd.readUInt32LE(p) === CDH) {
      let usize = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28), extraLen = cd.readUInt16LE(p + 30), commentLen = cd.readUInt16LE(p + 32);
      if (usize === 0xffffffff) {
        // The real size is in the zip64 extra field (id 1), first value.
        let e = p + 46 + nameLen;
        const end = e + extraLen;
        while (e + 4 <= end) {
          const id = cd.readUInt16LE(e), len = cd.readUInt16LE(e + 2);
          if (id === 1 && len >= 8) { usize = Number(cd.readBigUInt64LE(e + 4)); break; }
          e += 4 + len;
        }
      }
      uncompressed += usize;
      if (names) list.push(cd.toString('utf8', p + 46, p + 46 + nameLen));
      count += 1;
      p += 46 + nameLen + extraLen + commentLen;
    }
    if (count !== entries) throw new Error(`the central directory lists ${count} of ${entries} entries`);
    return { entries: count, uncompressed, ...(names ? { names: list } : {}) };
  } finally { await fh.close(); }
}
