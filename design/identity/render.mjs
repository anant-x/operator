#!/usr/bin/env node
// Renders Operator's identity artwork into every raster the app needs:
//   native/app/icons/          window icons for Tauri, the menu-bar template images
//   native/app/icons/Operator.iconset + Operator.icns   the macOS application icon
//   apps/workspace/assets/     the interface's copies
// node design/identity/render.mjs   (uses the Chromium that Playwright provides)
import { chromium } from 'playwright-core';
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const icons = join(root, 'native', 'app', 'icons');
const iconset = join(icons, 'Operator.iconset');
const assets = join(root, 'apps', 'workspace', 'assets');

async function render(page, svgFile, size) {
  const svg = await readFile(join(here, svgFile), 'utf8');
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<!doctype html><html><body style="margin:0;background:transparent">
    <img id="i" width="${size}" height="${size}" src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}"></body></html>`);
  await page.waitForFunction(() => document.getElementById('i').complete);
  return page.locator('#i').screenshot({ omitBackground: true, type: 'png' });
}

// The ICNS container: 'icns', total length, then (type, length, PNG) entries. Every type below
// takes PNG data on macOS 10.7 and later.
function icns(entries) {
  const parts = entries.map(([type, png]) => {
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii');
    head.writeUInt32BE(png.length + 8, 4);
    return Buffer.concat([head, png]);
  });
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'ascii');
  head.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([head, body]);
}

// The project's Playwright may expect a different build than the one installed: OPERATOR_CHROMIUM picks one.
const browser = await chromium.launch({ executablePath: process.env.OPERATOR_CHROMIUM || undefined,
  // Exact sRGB output: GPU raster and colour management band dark gradients and tint them blue.
  args: ['--force-color-profile=srgb', '--disable-gpu', '--disable-gpu-rasterization', '--disable-features=Vulkan'] });
const page = await browser.newPage({ deviceScaleFactor: 1 });
await mkdir(iconset, { recursive: true });
await mkdir(assets, { recursive: true });
const png = {};
// Up to 64 px the small-size artwork; above, the master.
for (const size of [16, 32, 64, 128, 256, 512, 1024]) png[size] = await render(page, size <= 64 ? 'icon-small.svg' : 'icon.svg', size);

// macOS iconset (iconutil -c icns reads this folder; build-mac.sh prefers it when available).
const names = [[16, 'icon_16x16'], [32, 'icon_16x16@2x'], [32, 'icon_32x32'], [64, 'icon_32x32@2x'], [128, 'icon_128x128'],
  [256, 'icon_128x128@2x'], [256, 'icon_256x256'], [512, 'icon_256x256@2x'], [512, 'icon_512x512'], [1024, 'icon_512x512@2x']];
for (const [size, name] of names) await writeFile(join(iconset, `${name}.png`), png[size]);
await writeFile(join(icons, 'Operator.icns'), icns([
  ['icp4', png[16]], ['icp5', png[32]], ['icp6', png[64]], ['ic07', png[128]], ['ic08', png[256]], ['ic09', png[512]],
  ['ic10', png[1024]], ['ic11', png[32]], ['ic12', png[64]], ['ic13', png[256]], ['ic14', png[512]],
]));

// Tauri's window icons.
await writeFile(join(icons, '32x32.png'), png[32]);
await writeFile(join(icons, '128x128.png'), png[128]);
await writeFile(join(icons, '128x128@2x.png'), png[256]);
await writeFile(join(icons, 'icon.png'), png[512]);

// Menu bar (template images: macOS tints them) at 44 px, shown at 22 pt.
await writeFile(join(icons, 'tray-template.png'), await render(page, 'tray-template.svg', 44));
await writeFile(join(icons, 'tray-active-template.png'), await render(page, 'tray-active-template.svg', 44));

// The interface's copies.
await writeFile(join(assets, 'icon-256.png'), png[256]);
await copyFile(join(here, 'mark.svg'), join(assets, 'mark.svg'));
await copyFile(join(here, 'icon.svg'), join(assets, 'icon.svg'));
await browser.close();
console.log('rendered', Object.keys(png).join(', '), 'px icons, ICNS, tray templates');
