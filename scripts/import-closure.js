// Follows relative ES module imports (static, re-exports and literal dynamic imports) from entry
// files and returns every local file reached plus any import that does not resolve. Bare package
// imports (playwright-core, @anthropic-ai/sdk) are listed separately: they come from node_modules.
import { readFileSync, existsSync, statSync } from 'node:fs';
import { resolve, dirname } from 'node:path';

const IMPORT = /(?:\bimport\s[^'"`;]*?\sfrom\s*|\bexport\s[^'"`;]*?\sfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])([^'"]+)\1/g;

export function importClosure(entries) {
  const files = new Set(), missing = new Set(), packages = new Set();
  const stack = entries.map((e) => resolve(e));
  while (stack.length) {
    const file = stack.pop();
    if (files.has(file)) continue;
    if (!existsSync(file)) { missing.add(file); continue; }
    files.add(file);
    const src = readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, '');
    for (const m of src.matchAll(IMPORT)) {
      const spec = m[2];
      if (spec.startsWith('node:')) continue;
      if (!spec.startsWith('.') && !spec.startsWith('/')) { packages.add(spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/')); continue; }
      let target = resolve(dirname(file), spec);
      if (existsSync(target) && statSync(target).isDirectory()) target = resolve(target, 'index.js');
      if (!existsSync(target)) { missing.add(`${target} (imported by ${file})`); continue; }
      if (/\.(m?js)$/.test(target)) stack.push(target); else files.add(target);
    }
  }
  return { files: [...files].sort(), missing: [...missing].sort(), packages: [...packages].sort() };
}
