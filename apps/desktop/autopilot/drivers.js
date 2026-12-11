// Autopilot input/output drivers. Each driver exposes the same small surface:
//   screenshot() -> shot {data, mediaType, width, height, originX, originY, physicalWidth, physicalHeight}
//   zoom(regionPx, shot) -> {data, mediaType, width, height}
//   click(pt, {button, count, mods}), move(pt), down(), up(), drag(from, to, mods)
//   scroll(pt, direction, amount, mods), type(text), key(combo, repeat), hold(combo, seconds)
//   cursor() -> physical {x, y}
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fitSize, parseCombo } from './screen.js';

const run = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------------------------------------------------------- Linux (X11) */
const X_KEYS = { super: 'super', ctrl: 'ctrl', alt: 'alt', shift: 'shift', fn: 'super' };
function xCombo(text) {
  const { mods, key } = parseCombo(text);
  return [...mods.map((m) => X_KEYS[m]), key].join('+');
}

export function linuxDriver({ display = process.env.DISPLAY, exec = run } = {}) {
  if (!display) throw Error('No X display. Autopilot on Linux needs an X11 session (DISPLAY).');
  const env = { ...process.env, DISPLAY: display };
  const x = (args, opts = {}) => exec('xdotool', args, { env, timeout: 30000, ...opts });
  const grab = async (args) => {
    const { stdout } = await exec('import', ['-silent', '-window', 'root', ...args, 'jpeg:-'], {
      env, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 30000,
    });
    return Buffer.from(stdout).toString('base64');
  };
  const geometry = async () => {
    const { stdout } = await x(['getdisplaygeometry']);
    const [w, h] = String(stdout).trim().split(/\s+/).map(Number);
    if (!w || !h) throw Error('Could not read display size.');
    return { w, h };
  };
  const withMods = async (mods, fn) => {
    const keys = mods.map((m) => X_KEYS[m]);
    for (const k of keys) await x(['keydown', k]);
    try { return await fn(); } finally { for (const k of keys.reverse()) await x(['keyup', k]).catch(() => {}); }
  };
  const buttons = { left: '1', middle: '2', right: '3' };
  return {
    platform: 'linux',
    async screenshot() {
      const { w, h } = await geometry();
      const size = fitSize(w, h);
      const data = await grab(['-resize', `${size.width}x${size.height}!`, '-quality', '80']);
      return { data, mediaType: 'image/jpeg', width: size.width, height: size.height, originX: 0, originY: 0, physicalWidth: w, physicalHeight: h };
    },
    async zoom(r) {
      const size = fitSize(r.width, r.height, 1920, 1200);
      const data = await grab(['-crop', `${r.width}x${r.height}+${r.x}+${r.y}`, '+repage', '-resize', `${size.width}x${size.height}`, '-quality', '85']);
      return { data, mediaType: 'image/jpeg', width: size.width, height: size.height };
    },
    async move(pt) { await x(['mousemove', String(pt.x), String(pt.y)]); await sleep(15); },
    async click(pt, { button = 'left', count = 1, mods = [] } = {}) {
      if (pt) await this.move(pt);
      await withMods(mods, () => x(['click', '--repeat', String(count), '--delay', '70', buttons[button]]));
    },
    async down() { await x(['mousedown', '1']); },
    async up() { await x(['mouseup', '1']); },
    async drag(from, to, mods = []) {
      await this.move(from);
      await withMods(mods, async () => {
        await x(['mousedown', '1']);
        try {
          for (let i = 1; i <= 12; i++) {
            await x(['mousemove', String(Math.round(from.x + ((to.x - from.x) * i) / 12)), String(Math.round(from.y + ((to.y - from.y) * i) / 12))]);
            await sleep(10);
          }
        } finally { await x(['mouseup', '1']); }
      });
    },
    async scroll(pt, direction, amount, mods = []) {
      if (pt) await this.move(pt);
      const b = { up: '4', down: '5', left: '6', right: '7' }[direction];
      if (!b) throw Error('Scroll direction must be up, down, left or right.');
      await withMods(mods, () => x(['click', '--repeat', String(amount), '--delay', '30', b]));
    },
    async type(text) {
      // Type line by line so newlines become Return presses.
      const lines = String(text).split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]) await x(['type', '--delay', '6', '--', lines[i]]);
        if (i < lines.length - 1) await x(['key', 'Return']);
      }
    },
    async key(combo, repeat = 1) { await x(['key', '--repeat', String(repeat), '--delay', '40', '--', xCombo(combo)]); },
    async hold(combo, seconds) {
      const k = xCombo(combo);
      await x(['keydown', '--', k]);
      try { await sleep(seconds * 1000); } finally { await x(['keyup', '--', k]); }
    },
    async cursor() {
      const { stdout } = await x(['getmouselocation', '--shell']);
      const v = Object.fromEntries(String(stdout).trim().split('\n').map((l) => l.split('=')));
      return { x: Number(v.X), y: Number(v.Y) };
    },
  };
}

/* ---------------------------------------------------------------- macOS */
// Uses the existing Swift helper (apps/desktop/Mac.swift) in its "auto" mode.
export function macDriver(invoke, { display } = {}) {
  const call = (input, signal) => invoke({ action: 'auto', display, ...input }, signal);
  let bounds = null;
  return {
    platform: 'darwin',
    async screenshot() {
      const r = await call({ op: 'capture' });
      bounds = r.bounds;
      return { data: r.image, mediaType: 'image/jpeg', width: r.width, height: r.height, originX: r.bounds.x, originY: r.bounds.y, physicalWidth: r.bounds.width, physicalHeight: r.bounds.height };
    },
    async zoom(r) {
      const out = await call({ op: 'capture', region: [r.x, r.y, r.width, r.height] });
      return { data: out.image, mediaType: 'image/jpeg', width: out.width, height: out.height };
    },
    move: (pt) => call({ op: 'move', x: pt.x, y: pt.y }),
    click: (pt, { button = 'left', count = 1, mods = [] } = {}) => call({ op: 'click', ...(pt || {}), button, count, mods }),
    down: () => call({ op: 'down' }),
    up: () => call({ op: 'up' }),
    drag: (from, to, mods = []) => call({ op: 'drag', x: from.x, y: from.y, toX: to.x, toY: to.y, mods }),
    scroll: (pt, direction, amount, mods = []) => call({ op: 'scroll', ...(pt || {}), direction, amount, mods }),
    type: (text) => call({ op: 'type', text }),
    key: (combo, repeat = 1) => { const { mods, key } = parseCombo(combo); return call({ op: 'key', key, mods, repeat }); },
    hold: (combo, seconds) => { const { mods, key } = parseCombo(combo); return call({ op: 'hold', key, mods, duration: seconds }); },
    cursor: () => call({ op: 'cursor' }),
    get bounds() { return bounds; },
  };
}

/* ---------------------------------------------------------------- Test double */
export function fakeDriver({ width = 2560, height = 1440, image = 'AAAA' } = {}) {
  const log = [];
  let pos = { x: 0, y: 0 };
  const shotSize = fitSize(width, height);
  const record = (op, data = {}) => { log.push({ op, ...data }); };
  return {
    platform: 'fake', log,
    async screenshot() { record('screenshot'); return { data: image, mediaType: 'image/jpeg', ...shotSize, originX: 0, originY: 0, physicalWidth: width, physicalHeight: height }; },
    async zoom(r) { record('zoom', { r }); return { data: image, mediaType: 'image/jpeg', width: 800, height: 600 }; },
    async move(pt) { pos = pt; record('move', { pt }); },
    async click(pt, o = {}) { if (pt) pos = pt; record('click', { pt: pos, ...o }); },
    async down() { record('down'); }, async up() { record('up'); },
    async drag(from, to, mods) { pos = to; record('drag', { from, to, mods }); },
    async scroll(pt, direction, amount, mods) { record('scroll', { pt, direction, amount, mods }); },
    async type(text) { record('type', { text }); },
    async key(combo, repeat) { record('key', { combo, repeat }); },
    async hold(combo, seconds) { record('hold', { combo, seconds }); },
    async cursor() { return pos; },
  };
}
