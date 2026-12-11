// Shared geometry helpers for Autopilot drivers.
// The model sees a downscaled screenshot; every coordinate it sends is in that
// image's pixel space and is mapped back to the real display here.

export const MAX_W = 1920;
export const MAX_H = 1200;

/** Fit a physical display size into the screenshot budget (never upscale). */
export function fitSize(width, height, maxW = MAX_W, maxH = MAX_H) {
  const scale = Math.min(1, maxW / width, maxH / height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), scale };
}

/** Screenshot pixel -> physical display coordinate. */
export function toPhysical([x, y], shot) {
  if (!shot) throw Error('Take a screenshot first.');
  if (![x, y].every(Number.isFinite)) throw Error('Invalid coordinate.');
  const cx = Math.min(Math.max(x, 0), shot.width - 1);
  const cy = Math.min(Math.max(y, 0), shot.height - 1);
  return {
    x: Math.round(shot.originX + (cx * shot.physicalWidth) / shot.width),
    y: Math.round(shot.originY + (cy * shot.physicalHeight) / shot.height),
  };
}

/** Physical display coordinate -> screenshot pixel. */
export function toShot({ x, y }, shot) {
  return [
    Math.round(((x - shot.originX) * shot.width) / shot.physicalWidth),
    Math.round(((y - shot.originY) * shot.height) / shot.physicalHeight),
  ];
}

/** Validate a zoom region [x0,y0,x1,y1] in screenshot space and return it in physical space. */
export function regionToPhysical(region, shot) {
  if (!Array.isArray(region) || region.length !== 4 || !region.every(Number.isFinite)) throw Error('Zoom needs region [x0,y0,x1,y1].');
  const [x0, y0, x1, y1] = region;
  if (x1 <= x0 || y1 <= y0) throw Error('Zoom region must have positive width and height.');
  const a = toPhysical([x0, y0], shot), b = toPhysical([x1, y1], shot);
  return { x: a.x, y: a.y, width: Math.max(1, b.x - a.x), height: Math.max(1, b.y - a.y) };
}

const ALIASES = new Map(Object.entries({
  enter: 'Return', return: 'Return', esc: 'Escape', escape: 'Escape', tab: 'Tab', space: 'space', spacebar: 'space',
  backspace: 'BackSpace', delete: 'Delete', del: 'Delete', up: 'Up', down: 'Down', left: 'Left', right: 'Right',
  arrowup: 'Up', arrowdown: 'Down', arrowleft: 'Left', arrowright: 'Right', home: 'Home', end: 'End',
  pageup: 'Page_Up', page_up: 'Page_Up', pagedown: 'Page_Down', page_down: 'Page_Down', insert: 'Insert',
  ctrl: 'ctrl', control: 'ctrl', control_l: 'ctrl', ctrl_l: 'ctrl', alt: 'alt', option: 'alt', opt: 'alt', alt_l: 'alt',
  shift: 'shift', shift_l: 'shift', cmd: 'super', command: 'super', super: 'super', super_l: 'super', meta: 'super', win: 'super', windows: 'super',
  fn: 'fn', capslock: 'Caps_Lock', caps_lock: 'Caps_Lock', minus: 'minus', equal: 'equal', plus: 'plus', comma: 'comma', period: 'period', slash: 'slash',
}));
export const MODIFIERS = new Set(['ctrl', 'alt', 'shift', 'super', 'fn']);

/** Parse "ctrl+shift+t" / "cmd+Return" into {mods, key} with canonical names. */
export function parseCombo(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 64) throw Error('Invalid key.');
  const parts = text.trim().split(/\s*\+\s*/).filter(Boolean);
  if (text.trim() === '+') return { mods: [], key: 'plus' };
  const names = parts.map((p) => {
    const lower = p.toLowerCase();
    if (ALIASES.has(lower)) return ALIASES.get(lower);
    if (/^f([1-9]|1[0-9]|20)$/i.test(p)) return p.toUpperCase();
    return p.length === 1 ? p : p.replace(/^(.)/, (c) => c.toUpperCase());
  });
  const key = names.at(-1);
  const mods = [...new Set(names.slice(0, -1))];
  if (mods.some((m) => !MODIFIERS.has(m))) throw Error('Unsupported key combination: ' + text);
  return { mods, key };
}

/** Optional held modifiers on click/scroll ("shift", "ctrl+shift"). */
export function parseMods(text) {
  if (text == null || text === '') return [];
  const { mods, key } = parseCombo(text + '+x');
  if (key !== 'x') throw Error('Invalid modifiers.');
  return mods;
}
