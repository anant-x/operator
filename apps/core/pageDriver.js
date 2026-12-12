// An Autopilot driver for one browser page (Playwright). Each browser agent gets its own
// browser context (cookies, storage and tabs isolated from other agents and from the owner's
// profile), so many can run in parallel without touching the real mouse and keyboard.
import { parseCombo } from '../desktop/autopilot/screen.js';

const KEY = { Return: 'Enter', BackSpace: 'Backspace', Page_Up: 'PageUp', Page_Down: 'PageDown', Up: 'ArrowUp', Down: 'ArrowDown',
  Left: 'ArrowLeft', Right: 'ArrowRight', space: ' ', Caps_Lock: 'CapsLock', minus: '-', equal: '=', plus: '+', comma: ',', period: '.', slash: '/' };
const MOD = { ctrl: 'Control', alt: 'Alt', shift: 'Shift', super: 'Meta', fn: 'Meta' };

export function playwrightCombo(text) {
  const { mods, key } = parseCombo(text);
  return [...mods.map((m) => MOD[m]), KEY[key] || key].join('+');
}

export function pageDriver(page, { quality = 75 } = {}) {
  let pos = { x: 0, y: 0 };
  const size = () => page.viewportSize() || { width: 1280, height: 800 };
  const withMods = async (mods = [], fn) => {
    const keys = mods.map((m) => MOD[m]);
    for (const k of keys) await page.keyboard.down(k);
    try { return await fn(); } finally { for (const k of keys.reverse()) await page.keyboard.up(k).catch(() => {}); }
  };
  return {
    platform: 'browser',
    page,
    async screenshot() {
      const { width, height } = size();
      const buf = await page.screenshot({ type: 'jpeg', quality, timeout: 15000 });
      return { data: buf.toString('base64'), mediaType: 'image/jpeg', width, height, originX: 0, originY: 0, physicalWidth: width, physicalHeight: height };
    },
    async zoom(r) {
      const buf = await page.screenshot({ type: 'jpeg', quality: 85, clip: { x: r.x, y: r.y, width: r.width, height: r.height } });
      return { data: buf.toString('base64'), mediaType: 'image/jpeg', width: r.width, height: r.height };
    },
    async move(pt) { pos = pt; await page.mouse.move(pt.x, pt.y); },
    async click(pt, { button = 'left', count = 1, mods = [] } = {}) {
      if (pt) pos = pt;
      await withMods(mods, () => page.mouse.click(pos.x, pos.y, { button, clickCount: count, delay: 30 }));
    },
    async down() { await page.mouse.down(); },
    async up() { await page.mouse.up(); },
    async drag(from, to, mods = []) {
      await withMods(mods, async () => {
        await page.mouse.move(from.x, from.y);
        await page.mouse.down();
        await page.mouse.move(to.x, to.y, { steps: 12 });
        await page.mouse.up();
      });
      pos = to;
    },
    async scroll(pt, direction, amount, mods = []) {
      if (pt) { pos = pt; await page.mouse.move(pt.x, pt.y); }
      const d = 100 * amount;
      const [dx, dy] = { up: [0, -d], down: [0, d], left: [-d, 0], right: [d, 0] }[direction] || [0, 0];
      await withMods(mods, () => page.mouse.wheel(dx, dy));
    },
    async type(text) {
      const lines = String(text).split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]) await page.keyboard.type(lines[i], { delay: 5 });
        if (i < lines.length - 1) await page.keyboard.press('Enter');
      }
    },
    async key(combo, repeat = 1) { for (let i = 0; i < repeat; i++) await page.keyboard.press(playwrightCombo(combo)); },
    async hold(combo, seconds) {
      const keys = playwrightCombo(combo).split('+');
      for (const k of keys) await page.keyboard.down(k);
      try { await new Promise((r) => setTimeout(r, seconds * 1000)); } finally { for (const k of keys.reverse()) await page.keyboard.up(k).catch(() => {}); }
    },
    async cursor() { return pos; },
  };
}
