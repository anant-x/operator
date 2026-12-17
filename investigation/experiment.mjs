// Runs the PUBLISHED Operator 17.1.0's own updater code (imported from the installed app's bundle,
// on its bundled Node) against the real public feed, as on the owner's Mac, plus the conditions
// that could make its ditto extraction fail. Investigation only: automatic install is off.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const [W, scenario] = process.argv.slice(2);
const APP = join(W, 'Applications/Operator.app');
const R = join(APP, 'Contents/Resources');
const { Updater } = await import(join(R, 'apps/desktop/update/updater.js'));
const { extract } = await import(join(R, 'apps/desktop/update/bundle.js'));

function home(name) {
  const h = join(W, name);
  rmSync(h, { recursive: true, force: true });
  mkdirSync(join(h, '.operator/updates'), { recursive: true });
  // Automatic install off: the updater downloads, unpacks and verifies, and stops there.
  writeFileSync(join(h, '.operator/updates/settings.json'), JSON.stringify({ channel: 'stable', auto: false }));
  return h;
}
function report(label, h, u) {
  const dir = join(h, '.operator/updates');
  const hist = existsSync(join(dir, 'history.json')) ? JSON.parse(readFileSync(join(dir, 'history.json'), 'utf8')) : [];
  const bad = existsSync(join(dir, 'bad-builds')) ? readFileSync(join(dir, 'bad-builds'), 'utf8').trim() : '(none)';
  const s = u.status();
  console.log(`\n### ${label}\nstate=${s.state} available=${s.available?.build ?? '-'} ready=${s.ready?.build ?? '-'} error=${JSON.stringify(s.error)}`);
  console.log(`bad-builds: ${bad}`);
  for (const e of hist) console.log(`history: ${e.event} ${e.to ? e.to.version + ' ' + e.to.build : ''} ${e.reason ? '| ' + JSON.stringify(e.reason).slice(0, 1500) : ''}`);
}
async function updater(h, app = APP, extra = {}) {
  const u = new Updater({ app, env: { ...process.env, HOME: h, OPERATOR_HOME: join(h, '.operator') }, platform: 'darwin', arch: 'arm64', log: (m) => console.log('log:', m), ...extra });
  await u.init();
  return u;
}

if (scenario === 'real') {
  // E1: one 17.1 copy in Applications, the real feed, the published 18.0.0 archive.
  const h = home('h-real');
  const u = await updater(h);
  const t = Date.now();
  await u.check({ manual: true });
  report(`E1 published 17.1 updater, real feed (${((Date.now() - t) / 1000).toFixed(1)} s)`, h, u);
  await u.check({ manual: true });
  report('E1b second check (what the menu shows afterwards)', h, u);
  // E1c: Operator relaunched: a new updater (nothing ready in memory) re-extracts over the staged copy.
  const again = await updater(h);
  await again.check({ manual: true });
  report('E1c after a relaunch (re-extracts over the staged copy)', h, again);
}

if (scenario === 'two-copies') {
  // E2: two 17.1 copies running at once (Applications + a second copy), one home, both checking.
  const second = join(W, 'Downloads/Operator.app');
  if (!existsSync(second)) { mkdirSync(join(W, 'Downloads'), { recursive: true }); spawnSync('/usr/bin/ditto', [APP, second]); }
  for (let i = 1; i <= 3; i++) {
    const h = home(`h-two-${i}`);
    const a = await updater(h), b = await updater(h, second);
    await Promise.all([a.check({ manual: true }), b.check({ manual: true })]);
    report(`E2.${i} two copies checking at once: copy A (Applications)`, h, a);
    report(`E2.${i} two copies checking at once: copy B (second copy)`, h, b);
  }
}

if (scenario === 'two-extracts') {
  // E3: two extractions of the published archive into the same folder at once (17.1's extract()).
  const zip = join(W, 'pub/Operator-v18-mac-arm64.zip');
  for (let i = 1; i <= 3; i++) {
    const dir = join(W, `x-two-${i}`);
    const r = await Promise.allSettled([extract(zip, dir, { platform: 'darwin' }), extract(zip, dir, { platform: 'darwin' })]);
    console.log(`\n### E3.${i} two extracts into one folder`);
    for (const x of r) console.log(x.status, x.status === 'rejected' ? JSON.stringify({ message: x.reason.message.slice(0, 1500), code: x.reason.code, signal: x.reason.signal, killed: x.reason.killed }) : x.value);
  }
}

if (scenario === 'full-disk') {
  // E4: the updater's home on a volume without room for the unpacked app.
  const h = home('vol/h-full');
  const u = await updater(h);
  await u.check({ manual: true });
  report('E4 small volume (download fits, unpacked app does not)', h, u);
}

if (scenario === 'quarantine') {
  // E5: the downloaded archive carries a quarantine flag (as a browser download would).
  const zip = join(W, 'pub/q/Operator-v18-mac-arm64.zip');
  const dir = join(W, 'x-q');
  try { const app = await extract(zip, dir, { platform: 'darwin' }); console.log('\n### E5 quarantined archive: extracted', app); }
  catch (e) { console.log('\n### E5 quarantined archive: FAILED', JSON.stringify({ message: e.message.slice(0, 1500), code: e.code, signal: e.signal })); }
}
