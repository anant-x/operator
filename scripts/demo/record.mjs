// Records pages side by side from their DevTools screencasts, in real time and without cuts: every
// frame is kept with the time Chrome drew it, and ffmpeg puts them on one clock.
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const SIZE = { maxWidth: 1600, maxHeight: 1800 };

/** `strip`: the last page added is a caption strip across the top, this many pixels high. */
export async function recorder(file, { strip = 0 } = {}) {
  await promisify(execFile)('ffmpeg', ['-version']);
  const dir = mkdtempSync(join(tmpdir(), 'operator-video-'));
  const sides = [];
  return {
    /** @param {{ send: (method: string, params?: object) => Promise<any>, onFrame: (f: (p: any) => void) => void }} page */
    async add(page) {
      const side = { page, frames: [], n: sides.length };
      sides.push(side);
      let got;
      const first = new Promise((r) => { got = r; });
      const keep = (from) => from.onFrame((p) => {
        const path = join(dir, `${side.n}-${side.frames.length}.jpg`);
        writeFileSync(path, Buffer.from(p.data, 'base64'));
        side.frames.push({ path, at: p.metadata.timestamp });
        from.send('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {});
        got();
      });
      const start = (from) => from.send('Page.startScreencast', { format: 'jpeg', quality: 92, ...SIZE });
      const again = async (from) => { await from.send('Page.stopScreencast').catch(() => {}); await start(from).catch(() => {}); };
      keep(page);
      await start(page);
      await first;
      // Another tab of the same window: Chrome only draws the tab in front, so the two never mix.
      // `again`: after a move to another site, where Chrome draws the tab from a new process and the old stream ends.
      return { again, also: async (tab) => { keep(tab); await start(tab); } };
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
      const halves = strip ? sides.slice(0, -1) : sides, h = 1080 - strip;
      const box = (s, w, hh) => `[${s.n}:v]fps=30,scale=${w}:${hh}:force_original_aspect_ratio=decrease,pad=${w}:${hh}:(ow-iw)/2:(oh-ih)/2:color=0x0d0d0f,setsar=1[v${s.n}]`;
      const fit = [...halves.map((s) => box(s, 960, h)), ...(strip ? [box(sides.at(-1), 1920, strip)] : [])];
      const row = `${halves.map((s) => `[v${s.n}]`).join('')}hstack=inputs=${halves.length}`;
      const graph = `${fit.join(';')};${row}${strip ? `[row];[v${sides.at(-1).n}][row]vstack` : ''}[v]`;
      const out = resolve(file);
      await promisify(execFile)('ffmpeg', ['-y', '-v', 'error', ...inputs, '-filter_complex', graph, '-map', '[v]', '-t', (end - start).toFixed(3), '-c:v', 'libx264', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out], { maxBuffer: 1 << 24 });
      const frames = sides.map((s) => s.frames.length);
      rmSync(dir, { recursive: true, force: true });
      return JSON.stringify({ file: out, seconds: Number((end - start).toFixed(1)), frames });
    },
  };
}
