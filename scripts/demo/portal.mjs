// The approval gate on a mock student portal, on screen, in one go (about 90 seconds):
//   1. drop a subject, declined      -> the portal's server records 0 changes
//   2. drop it again, approved       -> exactly 1
//   3. a Chinese 提交 button, declined -> asks first, still 1
//   4. a form the server answers with HTTP 500, approved -> the task ends as Failed
// Left: the real Operator window. Right: the owner's Chrome, with what the portal's server recorded;
// Operator itself works in a background tab. Everything is real except the portal (mock) and the
// plan: the steps are fixed, no AI model is used, and this script presses Approve and Decline.
//
//   node scripts/demo/portal.mjs            needs a display; start your screen recorder first
//   node scripts/demo/portal.mjs --fast     without the pauses, to check it
//   DEMO_VIDEO=demo.mp4 node scripts/demo/portal.mjs
//                                           also records both windows' pages, uncut (needs ffmpeg)
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { recorder } from './record.mjs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright-core';
import { until } from '../../tests/helpers/daemon.js';
import { startChromium, devtools } from '../../tests/helpers/chrome.js';
import { startPortal } from '../../tests/helpers/portal.js';
import { startHarness } from '../../tests/visual/harness.mjs';

const fast = process.argv.includes('--fast');
const [W, H] = (process.env.DEMO_SIZE || '1600x900').split('x').map(Number);
const pause = (s) => new Promise((r) => setTimeout(r, fast ? 100 : s * 1000));
const shots = process.env.DEMO_SHOTS || tmpdir();
const root = mkdtempSync(join(tmpdir(), 'operator-demo-'));
const udd = join(root, 'chrome-profile'), extDir = join(root, 'Operator', 'Chrome Extension');
mkdirSync(join(root, 'Downloads'));

const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
const build = git('rev-parse', '--short', 'HEAD') + (git('status', '--porcelain') ? ' with local changes' : '');
const portal = await startPortal();
let caption = 'Starting';
const board = createServer((req, res) => {
  if (req.url === '/now') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ caption, changes: portal.mutations, failed: portal.failed }));
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><meta charset="utf-8"><title>Portal and its server record</title><style>
body{margin:0;font:17px/1.45 system-ui,sans-serif;color:#1c2430;display:grid;grid-template-rows:auto 1fr auto;height:100vh}
header{padding:14px 22px;background:#1d2b40;color:#fff;font-size:20px}iframe{border:0;width:100%;height:100%}
footer{display:flex;gap:26px;align-items:center;padding:16px 22px;border-top:3px solid #1d2b40;background:#f3f5f8}
#n{font-size:54px;font-weight:700;line-height:1;min-width:48px;text-align:center}ul{margin:0;padding-left:18px}small{color:#55606f}</style>
<header><span id="c"></span><time id="t" style="float:right;font-variant-numeric:tabular-nums"></time></header><iframe src="${portal.site}/portal"></iframe>
<footer><div id="n">0</div><div><b>changes saved by the portal's server</b><ul id="l"></ul><small>Mock portal. Fixed steps, no AI model. A script presses Approve and Decline. Operator build ${build}.</small></div></footer>
<script>setInterval(async()=>{const s=await(await fetch('/now')).json();c.textContent=s.caption;t.textContent=new Date().toLocaleTimeString('en-GB');n.textContent=s.changes.length;
l.replaceChildren(...[...s.changes.map(x=>'saved: '+x),...s.failed.map(x=>'HTTP 500, not saved: '+x)].map(t=>Object.assign(document.createElement('li'),{textContent:t})))},200)</script>`);
});
await new Promise((r) => board.listen(0, '127.0.0.1', r));

let h, ui, chrome, video;
try {
  h = await startHarness({ env: { OPERATOR_CHROME_NM_DIRS: join(udd, 'NativeMessagingHosts'), OPERATOR_CHROME_EXTENSION_DIR: extDir, OPERATOR_CHROME_NO_OPEN: '1' } });
  const half = Math.floor(W / 2);
  ui = await chromium.launch({ headless: false, executablePath: process.env.OPERATOR_CHROMIUM || undefined, args: [`--window-position=0,0`, `--window-size=${half},${H}`, '--no-sandbox', '--test-type'] });
  const page = await (await ui.newContext({ viewport: null })).newPage();
  await h.attach(page);
  await page.goto(h.url + 'index.html#overview');
  await h.call('chrome.connect');
  chrome = await startChromium({ udd, extDir, downloads: join(root, 'Downloads'), headless: false, url: `http://127.0.0.1:${board.address().port}/`,
    extraArgs: [`--window-position=${half},0`, `--window-size=${W - half},${H}`, '--test-type'] });
  await until(async () => (await h.owner.call('endpoint.list')).find((e) => e.name === 'chrome'), { timeoutMs: 40000, message: 'Chrome to connect' });
  await h.owner.callEndpoint('chrome', 'sites.grant', { origin: portal.site }, { effect: 'act' });
  if (process.env.DEMO_VIDEO) {
    video = await recorder(process.env.DEMO_VIDEO);
    const own = await page.context().newCDPSession(page);
    await video.add({ send: (m, p) => own.send(m, p), onFrame: (f) => own.on('Page.screencastFrame', f) });
    // Only the portal's tab is attached to: Operator's own background tab stays as Chrome leaves it.
    const cdp = await devtools(udd, () => chrome.child.exitCode !== null);
    const { targetInfos } = await cdp.send('Target.getTargets');
    const { targetId } = targetInfos.find((t) => t.type === 'page' && t.url.includes(`:${board.address().port}/`));
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await video.add({ send: (m, p) => cdp.send(m, p, sessionId), onFrame: (f) => cdp.on((x) => { if (x.sessionId === sessionId && x.method === 'Page.screencastFrame') f(x.params); }) });
  }
  console.log('ready');
  await pause(4);

  // The button in the row that asks about this one thing (the list redraws itself, so it is found again each time).
  const show = async (hash, locator) => {
    if (!page.url().endsWith(hash)) await page.goto(h.url + `index.html${hash}`);
    await locator.waitFor({ timeout: 30000 });
    await locator.scrollIntoViewIfNeeded();
  };
  const ask = (target) => page.locator('.row', { has: page.locator('.decide'), hasText: target }).first();
  const press = async (target, name) => {
    const mark = await page.addStyleTag({ content: `.decide button${name === 'Approve' ? '.primary' : ':not(.primary)'}{outline:4px solid #f0a020;outline-offset:3px}` });
    await pause(2);
    await ask(target).getByRole('button', { name, exact: true }).click();
    await mark.evaluate((el) => el.remove());
  };
  const scene = async (title, target, approve, want) => {
    caption = title;
    await pause(3);
    const before = portal.mutations.length;
    const { id } = await h.owner.call('task.create', { kind: 'browser', goal: `Scene ${title[0]}: press "${target}" on the student portal`, input: { steps: [
      { tool: 'chrome_open', input: { url: `${portal.site}/portal` } }, { tool: 'chrome_act', input: { type: 'click', target } }] } });
    await until(async () => (await h.owner.call('approval.list', { status: 'pending' })).find((a) => a.task_id === id), { timeoutMs: 30000, message: `the approval for ${target}` });
    if (portal.mutations.length !== before) throw Error(`${target}: the portal changed before a decision`);
    await show('#overview', ask(target));
    await pause(4);
    await page.screenshot({ path: join(shots, `scene-${title[0]}-asks.png`) });
    await press(target, approve ? 'Approve' : 'Decline');
    const task = await until(async () => { const t = await h.owner.call('task.get', { id }); return /completed|failed|cancelled/.test(t.status) && t; }, { timeoutMs: 40000, message: `the end of ${target}` });
    const got = { status: task.status, saved: portal.mutations.length - before, failed: portal.failed.length };
    console.log(title, JSON.stringify(got), task.error ? String(task.error).slice(0, 160) : '');
    if (got.saved !== want.saved || (want.status && got.status !== want.status)) throw Error(`expected ${JSON.stringify(want)}`);
    caption = `${title}: ${want.say}`;
    await show('#overview', page.locator('.row', { hasNot: page.locator('.decide'), hasText: `Scene ${title[0]}:` }).first());
    await pause(6);
    await page.screenshot({ path: join(shots, `scene-${title[0]}-ends.png`) });
  };
  await scene('1. Drop COMP1011, declined', 'Drop COMP1011', false, { saved: 0, say: '0 changes' });
  await scene('2. Drop COMP1011, approved', 'Drop COMP1011', true, { saved: 1, status: 'completed', say: 'exactly 1 change' });
  await scene('3. 提交 (submit), declined', '提交', false, { saved: 0, say: 'asked first, still 1 change' });
  await scene('4. Server answers HTTP 500, approved', 'Submit hall form', true, { saved: 0, status: 'failed', say: 'ends as Failed' });
  console.log('done', JSON.stringify({ changes: portal.mutations, refused: portal.failed }));
  await pause(2);
  if (video) console.log('video', await video.save());
} finally {
  await chrome?.stop();
  await h?.stop();
  await ui?.close();
  board.close();
  board.closeAllConnections();
  await portal.close();
  rmSync(root, { recursive: true, force: true });
}
