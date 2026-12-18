#!/usr/bin/env node
// Copies what the desktop app runs into an app bundle's Resources folder:
//   node scripts/stage-bundle.js <Resources dir> [--no-node-modules]
// BUNDLE must cover the import closure of the app's entry points (the desktop host the native app
// starts, v16's launcher script, which an update from v16 requires in the bundle, the agent host
// the daemon supervises and the MCP server other AI tools start); tests/unit/bundle.test.js
// stages it and checks that every import resolves inside the staged copy. The workspace
// interface (apps/workspace) is not staged: it is built into the native app's binary.
import { cp, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const ENTRIES = ['apps/desktop/shell.js', 'apps/desktop/start.js', 'apps/core/host.js', 'apps/core/remote.js', 'apps/core/mcpServer.js', 'apps/chrome/host.js'];
export const BUNDLE = [
  'package.json',
  'apps/desktop/shell.js', 'apps/desktop/shell', 'apps/desktop/start.js', 'apps/desktop/bridge.js', 'apps/desktop/core', 'apps/desktop/autopilot', 'apps/desktop/update', 'apps/desktop/install', 'apps/desktop/health',
  'apps/core',
  'apps/chrome',
  'apps/extension',
  'packages/contracts', 'packages/daemon-client', 'packages/providers', 'packages/routing',
];

export async function stage(dest, { nodeModules = true, root = ROOT } = {}) {
  const items = nodeModules ? [...BUNDLE, 'node_modules'] : BUNDLE;
  for (const item of items) {
    const to = join(dest, item);
    await mkdir(dirname(to), { recursive: true });
    await cp(join(root, item), to, { recursive: true, dereference: true, filter: (src) => !/\/\.DS_Store$|\/test-results\//.test(src) });
  }
  return items;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const dest = process.argv[2];
  if (!dest) { console.error('usage: stage-bundle.js <Resources dir> [--no-node-modules]'); process.exit(2); }
  stage(resolve(dest), { nodeModules: !process.argv.includes('--no-node-modules') })
    .then((items) => console.log(`Staged ${items.length} paths into ${dest}`))
    .catch((e) => { console.error(e); process.exit(1); });
}
