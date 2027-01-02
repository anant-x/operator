// A demo where the work can be seen being done: three plain-English requests on practice pages, filmed
// in the very tab the AI works in. Left: the real Operator window. Right: that tab, brought forward with
// Operator's own "Show tab" button. After each request the page is reloaded, so what is on screen is
// what the practice site's server saved. A script presses Show tab, Approve and reload.
//
//   DEMO_AI=gemini DEMO_VIDEO=demo.mp4 node scripts/demo/visible.mjs    a live model chooses every step
//   node scripts/demo/visible.mjs --rehearse                            a stand-in model, no calls spent
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright-core';
import { recorder } from './record.mjs';
import { startPracticeSite } from './practice-site.mjs';
import { until } from '../../tests/helpers/daemon.js';
import { startChromium, devtools } from '../../tests/helpers/chrome.js';
import { startHarness } from '../../tests/visual/harness.mjs';

const rehearse = process.argv.includes('--rehearse');
const W = 1440, H = 860, STRIP = 130;
const pause = (s) => new Promise((r) => setTimeout(r, s * 1000));
const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
const build = git('rev-parse', '--short', 'HEAD') + (git('status', '--porcelain') ? ' with local changes' : '');
const root = mkdtempSync(join(tmpdir(), 'operator-demo-'));
const udd = join(root, 'chrome-profile'), extDir = join(root, 'Operator', 'Chrome Extension');
mkdirSync(join(root, 'Downloads'));

const site = await startPracticeSite();
const model = rehearse ? await (await import('./stub-model.mjs')).startStubModel((await import('./stub-script.mjs')).default(site))
  : process.env.DEMO_AI === 'gemini' ? await (await import('./gemini-model.mjs')).startGeminiModel()
    : await (await import('./codex-model.mjs')).startCodexModel().then(async (m) => { const c = await import('./codex-model.mjs'); return { ...m, name: c.MODEL, config: c.localModelConfig(m.url) }; });

const TASKS = [
  { title: 'Hand in an assignment', path: '/portal', request: "I can't read Chinese. Hand in my COMP1011 Assignment 1 for me", approve: true, done: () => Boolean(site.handedIn()), say: () => `Handed in. Receipt ${site.handedIn().receipt}` },
  { title: 'Post a question', path: '/forum', request: 'Post in my class forum asking when the lab test is and which chapters it covers', approve: true, done: () => site.posts.filter((p) => p.mine).length === 1, say: () => 'The post is on the forum, exactly once' },
  { title: 'Play a game', path: '/game', request: 'Play this game of tic-tac-toe for me and try to win', approve: false, done: () => Boolean(site.over()), say: () => `Game finished: ${site.over()}` },
].filter((t) => !process.env.DEMO_ONLY || process.env.DEMO_ONLY.split(',').includes(t.path.slice(1)));

// The caption strip, by screenshot twice a second: its screencast came out cropped and without text.
const shots = (bar) => {
  let on = false, give;
  const loop = async () => { while (on) { const at = Date.now() / 1000, img = await bar.screenshot({ type: 'jpeg', quality: 92 }).catch(() => null); if (img && on) give({ data: img.toString('base64'), metadata: { timestamp: at } }); await pause(0.5); } };
  return { send: async (m) => { if (m === 'Page.startScreencast') { on = true; loop(); } if (m === 'Page.stopScreencast') on = false; }, onFrame: (f) => { give = f; } };
};
let h, ui, strip, chrome, video, cdp, side;
const results = [];
try {
  h = await startHarness({ env: { OPERATOR_CHROME_NM_DIRS: join(udd, 'NativeMessagingHosts'), OPERATOR_CHROME_EXTENSION_DIR: extDir, OPERATOR_CHROME_NO_OPEN: '1', OPERATOR_DISCOVERY: '0' },
    keys: model.keys || {}, prepare: (env) => { mkdirSync(env.OPERATOR_HOME, { recursive: true }); writeFileSync(join(env.OPERATOR_HOME, 'providers.json'), JSON.stringify(model.config)); } });
  const executablePath = process.env.OPERATOR_CHROMIUM || undefined, half = W / 2;
  ui = await chromium.launch({ headless: false, executablePath, args: ['--window-position=0,0', `--window-size=${half},${H}`, '--test-type', '--use-mock-keychain'] });
  const page = await (await ui.newContext({ viewport: null })).newPage();
  await h.attach(page);
  await page.goto(h.url + 'index.html#agents');
  strip = await chromium.launch({ headless: true, executablePath, args: ['--use-mock-keychain'] });
  const bar = await (await strip.newContext({ viewport: { width: 1920, height: STRIP } })).newPage();
  await bar.setContent(`<style>body{margin:0;height:${STRIP}px;background:#1d2b40;color:#fff;font:30px system-ui,sans-serif;display:grid;grid-template-columns:1fr auto;align-items:center;padding:0 34px;box-sizing:border-box}small{font-size:19px;color:#c3cedd}time{font-size:34px;font-variant-numeric:tabular-nums}</style>
    <div><b id="c"></b><br><small>Practice pages made for this demo, no real accounts. ${rehearse ? 'REHEARSAL: stand-in model, not AI.' : `Live AI (${model.name}) chooses every step.`} A script presses Show tab, Approve and reload. Operator build ${build}.</small></div><time id="t"></time>
    <script>setInterval(()=>{t.textContent=new Date().toLocaleTimeString('en-GB')},200)</script>`);
  const say = (text) => { console.log(new Date().toLocaleTimeString('en-GB'), text); return bar.evaluate((x) => { document.getElementById('c').textContent = x; }, text); };
  await say('Starting');
  await h.call('chrome.connect');
  chrome = await startChromium({ udd, extDir, downloads: join(root, 'Downloads'), headless: false, url: site.site + TASKS[0].path, extraArgs: [`--window-position=${half},0`, `--window-size=${half},${H}`, '--test-type', '--use-mock-keychain'] });
  await until(async () => (await h.owner.call('endpoint.list')).find((e) => e.name === 'chrome'), { timeoutMs: 40000, message: 'Chrome to connect' });
  await h.owner.callEndpoint('chrome', 'sites.grant', { origin: site.site }, { effect: 'act' });

  cdp = await devtools(udd, () => chrome.child.exitCode !== null);
  const tabs = async () => (await cdp.send('Target.getTargets')).targetInfos.filter((t) => t.type === 'page' && t.url.startsWith(site.site));
  const attach = async (targetId) => {
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    return { targetId, send: (m, p) => cdp.send(m, p, sessionId), onFrame: (f) => cdp.on((x) => { if (x.sessionId === sessionId && x.method === 'Page.screencastFrame') f(x.params); }) };
  };
  const mine = await attach((await tabs())[0].targetId); // the owner's own tab: shows each page before the work
  if (process.env.DEMO_VIDEO) {
    video = await recorder(process.env.DEMO_VIDEO, { strip: STRIP });
    const own = await page.context().newCDPSession(page);
    await video.add({ send: (m, p) => own.send(m, p), onFrame: (f) => own.on('Page.screencastFrame', f) });
    side = await video.add(mine);
    await video.add(shots(bar));
  }

  for (const [n, t] of TASKS.entries()) {
    const head = `${n + 1}. ${t.title}`, before = site.log.length, started = Date.now(), calls = model.calls.length;
    await cdp.send('Target.activateTarget', { targetId: mine.targetId });
    await mine.send('Page.navigate', { url: site.site + t.path });
    await page.goto(h.url + 'index.html#agents');
    await say(`${head}: before. You ask: "${t.request}"`);
    await pause(5);
    const known = new Set((await tabs()).map((x) => x.targetId));
    const { id } = await h.owner.call('task.create', { kind: 'browser', goal: `${t.request}: ${site.site}${t.path}`, input: {} });
    await say(`${head}: the AI is reading the request`);
    let tab = null, asked = 0, task;
    for (;;) {
      task = await h.owner.call('task.get', { id });
      if (/completed|failed|cancelled/.test(task.status)) break;
      if (Date.now() - started > 240000) throw Error(`${head}: took too long`);
      if (!tab) {
        const found = (await tabs()).find((x) => !known.has(x.targetId));
        if (found) {
          tab = await attach(found.targetId);
          if (side) await side.also(tab);
          const inFront = async () => (await tab.send('Runtime.evaluate', { expression: 'document.visibilityState' }).catch(() => null))?.result?.value === 'visible';
          await until(async () => {
            if (await inFront()) return true;
            await page.locator('button', { hasText: /^Show tab$/ }).first().click({ timeout: 2000 }).catch(() => {}); // the list redraws itself
            await pause(0.4);
            return inFront();
          }, { timeoutMs: 20000, message: "the AI's tab to come forward" });
          await say(`${head}: this is the AI's own tab, live`);
        }
      }
      const pending = (await h.owner.call('approval.list', { status: 'pending' })).find((a) => a.task_id === id);
      if (pending) {
        if (!t.approve) throw Error(`${head}: asked for something that needs no approval: ${pending.summary}`);
        if (t.done()) throw Error(`${head}: done before the approval`);
        if (++asked > 2) throw Error(`${head}: asked three times`);
        await say(`${head}: Operator stops and asks first. Nothing is saved yet`);
        await page.goto(h.url + 'index.html#overview');
        const button = page.locator('.row', { has: page.locator('.decide') }).first().getByRole('button', { name: 'Approve', exact: true });
        await button.waitFor({ timeout: 20000 });
        await button.scrollIntoViewIfNeeded();
        await pause(4);
        await button.evaluate((b) => { b.style.outline = '4px solid #f0a020'; });
        await pause(1.5);
        await button.click();
        await say(`${head}: approved`);
        await until(async () => !(await h.owner.call('approval.list', { status: 'pending' })).some((a) => a.id === pending.id), { timeoutMs: 15000, message: 'the decision' });
      }
      await pause(0.3);
    }
    const r = { task: t.title, status: task.status, done: t.done(), asked, saved: site.log.slice(before), calls: model.calls.length - calls, seconds: Math.round((Date.now() - started) / 1000), answer: String(task.result?.summary || task.error || '').slice(0, 300) };
    results.push(r);
    console.log(JSON.stringify(r));
    if (!r.done) throw Error(`${head}: not done`);
    await pause(3);
    // The proof: a fresh load of the page, from the server.
    await say(`${head}: reloading the page, to check it was really saved`);
    const open = tab && (await tabs()).some((x) => x.targetId === tab.targetId) ? tab : mine;
    await cdp.send('Target.activateTarget', { targetId: open.targetId });
    await pause(1.5);
    await open.send('Page.navigate', { url: 'about:blank' });
    await pause(0.7);
    await open.send('Page.navigate', { url: site.site + t.path });
    await page.goto(h.url + 'index.html#overview');
    await pause(1);
    await say(`${head}: still there after a reload. ${t.say()}`);
    await pause(7);
  }
  await say('Done. Every result above came from the practice site\'s own server');
  await pause(4);
  if (video) console.log('video', await video.save());
} finally {
  await chrome?.stop();
  await h?.stop();
  await ui?.close();
  await strip?.close();
  cdp?.close();
  await site.close();
  console.log('model', JSON.stringify({ name: model.name, calls: model.calls.length, errors: model.calls.filter((c) => c.error).map((c) => c.error), used: model.used }));
  model.close();
  if (process.env.DEMO_RESULTS) writeFileSync(process.env.DEMO_RESULTS, `${JSON.stringify({ build, model: model.name, results, log: site.log, model_calls: model.calls.length }, null, 2)}\n`);
  rmSync(root, { recursive: true, force: true });
}
