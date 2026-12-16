// Desktop awareness: watches the selected display locally and turns what changes into semantic
// events in operatord, where automations can start workflows.
//
// Every interval (5 s by default, OPERATOR_MONITOR_SECONDS; 0 turns it off):
//   1. capture the display locally (never sent to a model or any server);
//   2. compare it with the previous frame on a small grayscale grid (caret blinks and clocks
//      do not count as change);
//   3. only when something changed, read the changed region (OCR: Vision on macOS, tesseract on
//      Linux) and the focused window's Accessibility context (macOS);
//   4. fuse that with the browser's active tab (sent by the Operator panel as screen.dom);
//   5. publish redacted, short text events: screen.app_changed, screen.text, screen.signal
//      (classified: reminder, build_failed, error, completed, dialog, security_prompt),
//      screen.idle / screen.active.
// Frames stay in memory for one tick. Text is redacted (keys, card numbers, passwords) before it
// leaves the process, and nothing is read from password fields (the helper skips them).
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gridOf, compareGrids } from '../desktop/autopilot/change.js';
import { linuxDriver } from '../desktop/autopilot/drivers.js';
import { redactText } from '../../packages/providers/index.js';

const run = promisify(execFile);
const BROWSERS = /chrome|chromium|safari|firefox|edge|brave|arc|opera|vivaldi/i;

/** Classifies a line of screen text into a signal, or null. Ordered: first match wins. */
export const SIGNALS = [
  { kind: 'security_prompt', re: /\b(enter (your )?password|verification code|two-factor|2fa code|sign in to continue)\b/i },
  { kind: 'reminder', re: /\b(meeting|call|event|standup|interview)\b.{0,40}\b(starts?|starting|begins?|in \d+\s?(min|minutes))\b|\bin \d+\s?(min|minutes)\b.{0,30}\b(meeting|call)\b/i },
  { kind: 'build_failed', re: /\b(build|deploy(ment)?|pipeline|tests?|ci|workflow|check)s?\b.{0,30}\b(failed|failing|broken|errored)\b/i },
  { kind: 'completed', re: /\b(download(ed)?|upload(ed)?|export(ed)?|build|deploy(ment)?|render(ing)?|sync)\b.{0,30}\b(complete[d]?|finished|succeeded|done)\b|\bsaved to\b/i },
  { kind: 'error', re: /\b(error|exception|crash(ed)?|not responding|failed to|unable to|permission denied|access denied)\b/i },
];

export function classify(text) {
  for (const s of SIGNALS) if (s.re.test(text)) return s.kind;
  return null;
}

const DIALOG_ROLES = /AXSheet|AXDialog|AXSystemDialog|AXFloatingWindow/;

function expand(box, margin = 0.03) {
  if (!box) return { x0: 0, y0: 0, x1: 1, y1: 1 };
  return { x0: Math.max(0, box.x0 - margin), y0: Math.max(0, box.y0 - margin), x1: Math.min(1, box.x1 + margin), y1: Math.min(1, box.y1 + margin) };
}
const norm = (s) => String(s).toLowerCase().replace(/\s+/g, ' ').trim();

export class AwarenessMonitor {
  /**
   * @param {{client:any, observer:{observe:Function, ocr?:Function, capabilities?:object}, intervalMs?:number,
   *          idleIntervalMs?:number, minFraction?:number, idleTicks?:number, maxLines?:number, log?:Function}} o
   */
  constructor({ client, observer, intervalMs = 5000, idleIntervalMs = 6 * intervalMs, minFraction = 0.01, idleTicks = 24, maxLines = 12, log = () => {} }) {
    Object.assign(this, { client, observer, intervalMs, idleIntervalMs, minFraction, idleTicks, maxLines, log });
    this.last = null;           // {grid, app, title}
    this.seen = new Map();      // app -> Set of normalized lines seen recently
    this.quiet = 0;
    this.idle = false;
    this.dom = null;            // latest browser tab from the panel
    this.stats = { ticks: 0, changed: 0, ocr: 0, events: 0, errors: 0, ms: 0 };
    this.timer = null;
  }

  async start() {
    if (this.intervalMs <= 0) return this;
    this.sub = await this.client.subscribe({ types: ['screen.dom'], since: 0 }, (e) => { this.dom = { ...e.data, at: e.ts || Date.now() }; }).catch(() => null);
    await this.publish('screen.monitor_started', { interval_ms: this.intervalMs, capabilities: this.observer.capabilities || {} });
    const loop = async () => {
      await this.tick().catch((e) => { this.stats.errors++; this.log('awareness: ' + e.message); });
      if (this.timer !== null) this.timer = setTimeout(loop, this.nextDelay());
    };
    this.timer = setTimeout(loop, 0);
    return this;
  }

  /** While the screen stays still, it is sampled less often; any change restores the normal rate. */
  nextDelay() { return this.idle ? Math.max(this.intervalMs, this.idleIntervalMs) : this.intervalMs; }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.sub?.close?.().catch(() => {});
  }

  async publish(type, data) {
    this.stats.events++;
    return this.client.call('event.publish', { type, data });
  }

  /** One observation. Returns the events published (for tests and diagnostics). */
  async tick() {
    if (this.paused) return; // the owner's global stop
    const started = Date.now();
    this.stats.ticks++;
    const events = [];
    const emit = async (type, data) => { events.push({ type, data }); await this.publish(type, data); };
    const frame = await this.observer.observe();
    const grid = gridOf(frame.image);
    const context = { app: frame.app || null, title: frame.title ? redactText(String(frame.title)).text.slice(0, 200) : null };
    if (frame.app && BROWSERS.test(frame.app) && this.dom && Date.now() - this.dom.at < 10 * 60000) {
      context.url = this.dom.url;
      context.page_title = this.dom.title;
    }
    const prev = this.last;
    this.last = { grid, app: context.app, title: context.title };
    if (!prev) return events; // first frame is the baseline

    if (prev.app !== context.app || prev.title !== context.title) {
      await emit('screen.app_changed', { ...context, previous: { app: prev.app, title: prev.title } });
      const role = frame.focus?.windowRole || frame.focus?.windowSubrole || '';
      if (DIALOG_ROLES.test(role)) await emit('screen.signal', { kind: 'dialog', ...context, text: context.title || 'A dialog opened' });
    }

    const diff = grid && prev.grid ? compareGrids(prev.grid, grid) : { fraction: 0, box: null };
    if (diff.fraction < this.minFraction) {
      this.quiet++;
      if (!this.idle && this.quiet >= this.idleTicks) { this.idle = true; await emit('screen.idle', { ...context, seconds: Math.round((this.quiet * this.intervalMs) / 1000) }); }
      this.stats.ms += Date.now() - started;
      return events;
    }
    this.stats.changed++;
    if (this.idle) { this.idle = false; await emit('screen.active', context); }
    this.quiet = 0;

    if (this.observer.ocr) {
      const region = expand(diff.box);
      const lines = (await this.observer.ocr(frame, region).catch((e) => { this.log('ocr: ' + e.message); return []; }))
        .map((l) => redactText(String(l)).text.replace(/\s+/g, ' ').trim()).filter((l) => l.length >= 3);
      this.stats.ocr++;
      const key = context.app || '?';
      const seen = this.seen.get(key) || new Set();
      const fresh = lines.filter((l) => !seen.has(norm(l)));
      for (const l of lines) seen.add(norm(l));
      if (seen.size > 2000) this.seen.set(key, new Set([...seen].slice(-1000))); else this.seen.set(key, seen);
      if (fresh.length) {
        const shown = fresh.slice(0, this.maxLines).map((l) => l.slice(0, 200));
        await emit('screen.text', { ...context, lines: shown, text: shown.join('\n'), region, changed: Math.round(diff.fraction * 1000) / 1000 });
        const signalled = new Set();
        for (const line of shown) {
          const kind = classify(line);
          if (kind && !signalled.has(kind)) { signalled.add(kind); await emit('screen.signal', { kind, ...context, text: line }); }
        }
      }
    }
    this.stats.ms += Date.now() - started;
    return events;
  }
}

const has = async (bin) => run('which', [bin]).then(() => true, () => false);

/** Linux (X11): xdotool for the active window, ImageMagick for capture/crop, tesseract for OCR. */
export async function linuxObserver({ display = process.env.DISPLAY, exec = run } = {}) {
  const driver = linuxDriver({ display });
  const env = { ...process.env, DISPLAY: display };
  const tesseract = await has('tesseract');
  const activeWindow = async () => {
    try {
      const id = (await exec('xdotool', ['getactivewindow'], { env, timeout: 3000 })).stdout.trim();
      const title = (await exec('xdotool', ['getwindowname', id], { env, timeout: 3000 })).stdout.trim();
      let app = null;
      try {
        const cls = (await exec('xprop', ['-id', id, 'WM_CLASS'], { env, timeout: 3000 })).stdout;
        app = cls.match(/"([^"]*)"\s*$/)?.[1] || null;
      } catch {
        const pid = (await exec('xdotool', ['getwindowpid', id], { env, timeout: 3000 }).catch(() => ({ stdout: '' }))).stdout.trim();
        app = pid ? (await exec('cat', [`/proc/${pid}/comm`]).catch(() => ({ stdout: '' }))).stdout.trim() || null : null;
      }
      return { app, title };
    } catch { return { app: null, title: null }; }
  };
  return {
    capabilities: { capture: true, ocr: tesseract, accessibility: false, platform: 'linux', display },
    async observe() {
      const [image, win] = await Promise.all([driver.screenshot(), activeWindow()]);
      return { image, ...win };
    },
    ocr: tesseract ? async (frame, region) => {
      const dir = await mkdtemp(join(tmpdir(), 'op-ocr-'));
      try {
        const { width, height } = frame.image;
        const w = Math.max(8, Math.round((region.x1 - region.x0) * width)), h = Math.max(8, Math.round((region.y1 - region.y0) * height));
        const x = Math.round(region.x0 * width), y = Math.round(region.y0 * height);
        await writeFile(join(dir, 'f.jpg'), Buffer.from(frame.image.data, 'base64'));
        await exec('convert', [join(dir, 'f.jpg'), '-crop', `${w}x${h}+${x}+${y}`, '+repage', '-colorspace', 'Gray', '-resize', '200%', join(dir, 'r.png')], { timeout: 10000 });
        const out = (await exec('tesseract', [join(dir, 'r.png'), '-', '--psm', '6'], { timeout: 20000, maxBuffer: 2 * 1024 * 1024 })).stdout;
        return out.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 80);
      } finally { await rm(dir, { recursive: true, force: true }); }
    } : undefined,
  };
}

/** macOS: the Swift helper's observe action (ScreenCaptureKit, Vision OCR, Accessibility). */
export function macObserver(invoke, { display } = {}) {
  return {
    capabilities: { capture: true, ocr: true, accessibility: true, platform: 'darwin' },
    async observe() {
      const r = await invoke({ action: 'observe', display });
      return {
        image: { data: r.image, mediaType: 'image/jpeg', width: r.width, height: r.height },
        app: r.app || null, title: r.focus?.windowTitle || null, focus: r.focus || {}, pid: r.pid,
      };
    },
    async ocr(_frame, region) {
      const box = [region.x0, region.y0, region.x1 - region.x0, region.y1 - region.y0].map((v) => Math.round(v * 1000));
      const r = await invoke({ action: 'observe', display, ocr: true, region: box });
      return (r.labels || []).map((l) => l.label);
    },
  };
}
