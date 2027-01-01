// Records pages side by side from their DevTools screencasts, in real time and without cuts: every
// frame is kept with the time Chrome drew it, and ffmpeg puts them on one clock.
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const SIZE = { maxWidth: 1600, maxHeight: 1800 };

export async function recorder(file) {
  await promisify(execFile)('ffmpeg', ['-version']);
  const dir = mkdtempSync(join(tmpdir(), 'operator-video-'));
  const sides = [];
  return {
    /** @param {{ send: (method: string, params?: object) => Promise<any>, onFrame: (f: (p: any) => void) => void }} page */
    async add(page) {
      const side = { page, frames: [], n: sides.length };
      sides.push(side);
      const first = new Promise((r) => page.onFrame((p) => {
        const path = join(dir, `${side.n}-${side.frames.length}.jpg`);
        writeFileSync(path, Buffer.from(p.data, 'base64'));
        side.frames.push({ path, at: p.metadata.timestamp });
        page.send('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {});
        r();
      }));
      await page.send('Page.startScreencast', { format: 'jpeg', quality: 92, ...SIZE });
      await first;
    },
    /** Stops, writes the video and resolves to what is in it. */
    async save() {
      const end = Date.now() / 1000;
      for (const s of sides) await s.page.send('Page.stopScreencast').catch(() => {});
      const start = Math.max(...sides.map((s) => s.frames[0].at)); // the first moment every page is on screen
      const inputs = sides.flatMap((s) => {
        const from = s.frames.findLastIndex((f) => f.at <= start);
        const shown = s.frames.slice(Math.max(0, from)).map((f) => ({ ...f, at: Math.max(f.at, start) }));
        const list = shown.map((f, i) => `file '${f.path}'\nduration ${((shown[i + 1]?.at ?? end) - f.at).toFixed(4)}`);
        const path = join(dir, `${s.n}.txt`);
        writeFileSync(path, `${list.join('\n')}\nfile '${shown.at(-1).path}'\n`);
        return ['-f', 'concat', '-safe', '0', '-i', path];
      });
      const fit = sides.map((s) => `[${s.n}:v]fps=30,scale=960:1080:force_original_aspect_ratio=decrease,pad=960:1080:(ow-iw)/2:(oh-ih)/2:color=0x0d0d0f,setsar=1[v${s.n}]`);
      const graph = `${fit.join(';')};${sides.map((s) => `[v${s.n}]`).join('')}hstack=inputs=${sides.length}[v]`;
      const out = resolve(file);
      await promisify(execFile)('ffmpeg', ['-y', '-v', 'error', ...inputs, '-filter_complex', graph, '-map', '[v]', '-t', (end - start).toFixed(3), '-c:v', 'libx264', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out], { maxBuffer: 1 << 24 });
      const frames = sides.map((s) => s.frames.length);
      rmSync(dir, { recursive: true, force: true });
      return JSON.stringify({ file: out, seconds: Number((end - start).toFixed(1)), frames });
    },
  };
}
