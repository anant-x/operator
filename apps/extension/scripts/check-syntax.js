// @ts-check
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '.git' || entry === 'artifacts') continue;
    const full = join(dir, entry);
    // Build caches (Cargo's target folders carry CACHEDIR.TAG) hold generated files, not source.
    if (statSync(full).isDirectory()) { if (!existsSync(join(full, 'CACHEDIR.TAG'))) out.push(...walk(full)); }
    else if (full.endsWith('.js')) out.push(full);
  }
  return out;
}

const files = walk('.');
for (const file of files) {
  execFileSync(process.execPath, ["--check",file], { stdio: 'inherit' });
}
console.log(`Syntax OK (${files.length} JS files checked).`);
