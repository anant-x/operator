// Perceptual screen-change detection for watch_screen.
//
// Comparing encoded screenshots byte for byte treats a blinking caret, a
// ticking menu-bar clock or a spinner as "the screen changed". Instead each
// screenshot is reduced to a small grayscale grid; a change only counts when
// enough of the grid moves past a brightness threshold, and it is reported with
// where it happened so the model knows what to look at.
import { createRequire } from 'node:module';

let jpeg = null;
try {
  // playwright-core is already loaded by the desktop launcher and bundles a JPEG decoder.
  jpeg = createRequire(import.meta.url)('playwright-core/lib/utilsBundle').jpegjs || null;
} catch { /* fall back to exact comparison below */ }

export const GRID_W = 64, GRID_H = 40;

/** Box-average RGBA pixels into a GRID_W x GRID_H grayscale grid. */
export function toGrid({ width, height, data }, w = GRID_W, h = GRID_H) {
  const sum = new Float64Array(w * h), count = new Uint32Array(w * h);
  // Sample every 2nd pixel in each direction: plenty for a 64x40 grid and 4x faster.
  for (let y = 0; y < height; y += 2) {
    const gy = Math.min(h - 1, Math.floor((y * h) / height));
    for (let x = 0; x < width; x += 2) {
      const i = (y * width + x) * 4;
      const g = gy * w + Math.min(w - 1, Math.floor((x * w) / width));
      sum[g] += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      count[g]++;
    }
  }
  const px = new Uint8Array(w * h);
  for (let i = 0; i < px.length; i++) px[i] = count[i] ? Math.round(sum[i] / count[i]) : 0;
  return { w, h, px };
}

/** Grid for a screenshot, or null when it cannot be decoded (then callers compare bytes). */
export function gridOf(shot) {
  if (shot?.grid) return shot.grid; // a driver may provide one directly
  if (!jpeg || !/jpe?g/.test(shot?.mediaType || '') || !shot.data) return null;
  try {
    const img = jpeg.decode(Buffer.from(shot.data, 'base64'), { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 1024 });
    return toGrid(img);
  } catch {
    return null;
  }
}

/**
 * @returns {{fraction:number, box:null|{x0:number,y0:number,x1:number,y1:number}}} share of grid cells that changed and
 *   their bounding box in 0..1 screen coordinates.
 */
export function compareGrids(a, b, threshold = 18) {
  if (!a || !b || a.w !== b.w || a.h !== b.h) return { fraction: 1, box: { x0: 0, y0: 0, x1: 1, y1: 1 } };
  let changed = 0, x0 = a.w, y0 = a.h, x1 = -1, y1 = -1;
  for (let y = 0; y < a.h; y++) for (let x = 0; x < a.w; x++) {
    const i = y * a.w + x;
    if (Math.abs(a.px[i] - b.px[i]) >= threshold) {
      changed++;
      if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y;
    }
  }
  return {
    fraction: changed / (a.w * a.h),
    box: changed ? { x0: x0 / a.w, y0: y0 / a.h, x1: (x1 + 1) / a.w, y1: (y1 + 1) / a.h } : null,
  };
}

/** Plain-language location of a change, for the tool result. */
export function describeChange({ fraction, box }) {
  if (!box) return 'no visible change';
  const pct = (v) => Math.round(v * 100);
  const cx = (box.x0 + box.x1) / 2, cy = (box.y0 + box.y1) / 2;
  const where = `${cy < 0.33 ? 'top' : cy > 0.66 ? 'bottom' : 'middle'}-${cx < 0.33 ? 'left' : cx > 0.66 ? 'right' : 'centre'}`;
  return `${pct(fraction)}% of the screen changed, around the ${where} (x ${pct(box.x0)}–${pct(box.x1)}%, y ${pct(box.y0)}–${pct(box.y1)}%)`;
}

/**
 * Stateful comparison against the screenshot the model last saw.
 * significant: the change covers at least minFraction of the screen (a caret or clock does not).
 * settled: two consecutive samples agree, so the model gets the finished state, not a half-loaded page.
 */
export class ChangeWatcher {
  constructor(baseline, { minFraction = 0.004 } = {}) {
    this.minFraction = minFraction;
    this.baseline = baseline;
    this.baseGrid = gridOf(baseline);
    this.prev = null;
  }

  /** @returns {{significant:boolean, settled:boolean, fraction:number, box:any, exact:boolean}} */
  sample(shot) {
    const grid = this.baseGrid ? gridOf(shot) : null;
    let result;
    if (this.baseGrid && grid) {
      const d = compareGrids(this.baseGrid, grid);
      const settled = this.prev?.grid ? compareGrids(this.prev.grid, grid).fraction < this.minFraction : false;
      result = { significant: d.fraction >= this.minFraction, settled, fraction: d.fraction, box: d.box, exact: false };
    } else {
      // Undecodable image: exact comparison, still requiring two equal samples in a row.
      const changed = shot.data !== this.baseline?.data;
      result = { significant: changed, settled: this.prev ? this.prev.data === shot.data : false, fraction: changed ? 1 : 0, box: null, exact: true };
    }
    this.prev = { grid, data: shot.data };
    return result;
  }
}
