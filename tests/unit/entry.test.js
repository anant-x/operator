// An entry point started through a path with a symlink in it (on macOS /tmp is one, and so is
// any app folder reached through a link) must still know it is the program being run. Node
// resolves the main module's real path, so comparing it with process.argv[1] as typed fails, and
// the program loads, does nothing and exits 0: the installed v17's host did exactly that.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ENTRY = pathToFileURL(join(ROOT, 'apps/core/entry.js')).href;

test('isMain is true for a program started through a symlinked path, and false when imported', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'opentry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'real'));
  symlinkSync(join(dir, 'real'), join(dir, 'link'));
  writeFileSync(join(dir, 'real/prog.mjs'), `import { isMain } from ${JSON.stringify(ENTRY)};\nexport const main = isMain(import.meta.url);\nif (main) console.log('main');\n`);
  writeFileSync(join(dir, 'real/user.mjs'), `import { main } from './prog.mjs';\nconsole.log(main ? 'imported-as-main' : 'imported');\n`);
  assert.equal(execFileSync(process.execPath, [join(dir, 'link/prog.mjs')], { encoding: 'utf8' }).trim(), 'main');
  assert.equal(execFileSync(process.execPath, [join(dir, 'real/prog.mjs')], { encoding: 'utf8' }).trim(), 'main');
  assert.equal(execFileSync(process.execPath, [join(dir, 'link/user.mjs')], { encoding: 'utf8' }).trim(), 'imported');
});

test("the app's entry points decide they are being run with isMain", () => {
  for (const f of ['apps/desktop/shell.js', 'apps/core/host.js', 'apps/core/mcpServer.js', 'apps/core/remote.js']) {
    const src = readFileSync(join(ROOT, f), 'utf8');
    assert.match(src, /if \(isMain\(import\.meta\.url\)\)/, `${f} should start through isMain`);
    assert.doesNotMatch(src, /process\.argv\[1\][^\n]*import\.meta\.url|import\.meta\.url[^\n]*process\.argv\[1\]/, `${f} still compares argv[1] with its URL`);
  }
});
