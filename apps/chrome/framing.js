// Chrome's native-messaging wire format: each message is UTF-8 JSON preceded by its length as a
// 32-bit integer in the machine's byte order. Chrome refuses a message to the extension larger
// than 1 MB; messages from the extension can be up to 64 MiB.
import { endianness } from 'node:os';

export const MAX_TO_CHROME = 1024 * 1024;
export const MAX_FROM_CHROME = 64 * 1024 * 1024;
const LE = endianness() === 'LE';

export function encode(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  if (body.length > MAX_TO_CHROME) throw Object.assign(Error(`A message to Chrome is limited to 1 MB (this one is ${body.length} bytes).`), { code: 'too_large' });
  const head = Buffer.alloc(4);
  if (LE) head.writeUInt32LE(body.length); else head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
}

/** Splits a byte stream into messages. A malformed frame ends the stream (`onError`). */
export class FrameReader {
  constructor(onMessage, { onError = () => {}, max = MAX_FROM_CHROME } = {}) {
    Object.assign(this, { onMessage, onError, max });
    this.buf = Buffer.alloc(0);
    this.dead = false;
  }

  push(chunk) {
    if (this.dead) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.buf.length >= 4) {
      const n = LE ? this.buf.readUInt32LE(0) : this.buf.readUInt32BE(0);
      if (n > this.max) { this.dead = true; this.onError(Error(`A message from Chrome of ${n} bytes is over the limit.`)); return; }
      if (this.buf.length < 4 + n) return;
      const body = this.buf.subarray(4, 4 + n);
      this.buf = this.buf.subarray(4 + n);
      let msg;
      try { msg = JSON.parse(body.toString('utf8')); }
      catch { this.dead = true; this.onError(Error('Chrome sent a message that is not JSON.')); return; }
      this.onMessage(msg);
    }
  }
}
