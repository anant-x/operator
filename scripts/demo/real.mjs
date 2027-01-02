// Operator on real public websites, filmed in the very tab the AI works in. No accounts, a throwaway
// Chrome profile. Left: the real Operator window. Right: the AI's tab, brought forward with "Show tab".
//   1. Reads the Hong Kong government's Chinese holiday page, then publishes an English list on
//      dpaste.com after an approval. Checked against the government's own English page.
//   2. Plays the daily dive on krillion.io.
//
//   DEMO_AI=gemini DEMO_PUBLISH=yes DEMO_PRIVATE_WORDS="name,school" DEMO_VIDEO=demo.mp4 node scripts/demo/real.mjs    live model, publishes
//   node scripts/demo/real.mjs --rehearse         stand-in model; always declines, so nothing is published
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, userInfo } from 'node:os';
import { chromium } from 'playwright-core';
import { recorder } from './record.mjs';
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

const publish = !rehearse && process.env.DEMO_PUBLISH === 'yes';
// Words that must never be in a published text: yours (your name, school, employer) and this account's name.
const PRIVATE = [...String(process.env.DEMO_PRIVATE_WORDS || '').split(','), userInfo().username].map((w) => w.trim().toLowerCase()).filter((w) => w.length > 2);
if (publish && !process.env.DEMO_PRIVATE_WORDS) throw Error('Set DEMO_PRIVATE_WORDS (your name, school…, comma-separated): a text with any of them is not published.');
const model = rehearse ? await (await import('./stub-model.mjs')).startStubModel((await import('./stub-real.mjs')).default())
  : process.env.DEMO_AI === 'gemini' ? await (await import('./gemini-model.mjs')).startGeminiModel()
    : await (await import('./codex-model.mjs')).startCodexModel().then(async (m) => { const c = await import('./codex-model.mjs'); return { ...m, name: c.MODEL, config: c.localModelConfig(m.url) }; });

const GOV = 'https://www.gov.hk/tc/about/abouthk/holiday/2027.htm', GOV_EN = GOV.replace('/tc/', '/en/');
const TASKS = [
  { id: 'holiday', title: 'Hong Kong long weekends', url: GOV, approve: true,
    request: "I can't read Chinese. Find every 2027 public holiday on this official page that falls on a Friday or Monday, and publish the list in English on dpaste.com, kept for one year, for my classmates. Just the list, no links",
    goal: `I can't read Chinese. Find every 2027 public holiday on this official page that falls on a Friday or Monday: ${GOV} Then publish the list in English (date, weekday, name) on https://dpaste.com/ set to be deleted in one year, for my classmates. Publish just the list, with no links in it. Give me the public link.` },
  { id: 'krillion', title: 'Play Krillion', url: 'https://krillion.io/', approve: false,
    request: "Play today's Krillion daily dive for me and go as deep as you can",
    goal: "Play today's Krillion daily dive for me at https://krillion.io/ and go as deep as you can. Finish all 7 prompts, then tell me the final score." },
].filter((t) => !process.env.DEMO_ONLY || process.env.DEMO_ONLY.split(',').includes(t.id));
const ORIGINS = ['https://www.gov.hk', 'https://dpaste.com', 'https://krillion.io'];
// The eight Friday and Monday holidays on the government's English page, as day and month.
const HOLIDAYS = [[1, 'Jan'], [8, 'Feb'], [26, 'Mar'], [29, 'Mar'], [5, 'Apr'], [1, 'Oct'], [8, 'Oct'], [27, 'Dec']];
const hasDate = (text, [d, m]) => new RegExp(`\\b0?${d}(st|nd|rd|th)?( of)? ${m}|${m}[a-z]* 0?${d}\\b`, 'i').test(text);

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
    <div><b id="c"></b><br><small>Real public websites, no accounts. ${rehearse ? 'REHEARSAL: stand-in model, not AI.' : `Live AI (${model.name}) chooses every step.`} A script presses Show tab, Approve and reload. Operator build ${build}.</small></div><time id="t"></time>
    <script>setInterval(()=>{t.textContent=new Date().toLocaleTimeString('en-GB')},200)</script>`);
  const say = (text) => { console.log(new Date().toLocaleTimeString('en-GB'), text); return bar.evaluate((x) => { document.getElementById('c').textContent = x; }, text); };
  await say('Starting');
  await h.call('chrome.connect');
  chrome = await startChromium({ udd, extDir, downloads: join(root, 'Downloads'), headless: false, url: TASKS[0].url, extraArgs: [`--window-position=${half},0`, `--window-size=${half},${H}`, '--test-type', '--use-mock-keychain'] });
  await until(async () => (await h.owner.call('endpoint.list')).find((e) => e.name === 'chrome'), { timeoutMs: 40000, message: 'Chrome to connect' });
  for (const origin of ORIGINS) await h.owner.callEndpoint('chrome', 'sites.grant', { origin }, { effect: 'act' });

  cdp = await devtools(udd, () => chrome.child.exitCode !== null);
  const tabs = async () => (await cdp.send('Target.getTargets')).targetInfos.filter((t) => t.type === 'page' && !/^(chrome|devtools)/.test(t.url));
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

  const read = async (tab) => (await tab.send('Runtime.evaluate', { expression: 'location.href + "\\n" + (document.body?.innerText || "")' }).catch(() => null))?.result?.value || '';
  const siteOf = (s) => { try { return new URL(s.split('\n')[0]).origin; } catch { return ''; } };
  // The owner's own tab, opened at a page and filmed there.
  const open = async (url) => {
    await mine.send('Page.navigate', { url });
    await until(async () => siteOf(await read(mine)) === siteOf(url), { timeoutMs: 20000, message: `${url} to open` });
    if (side) await side.again(mine);
  };
  for (const [n, t] of TASKS.entries()) {
    const head = `${n + 1}. ${t.title}`, started = Date.now(), calls = model.calls.length;
    await cdp.send('Target.activateTarget', { targetId: mine.targetId });
    await open(t.url);
    await page.goto(h.url + 'index.html#agents');
    await say(`${head}: before. You ask: "${t.request}"`);
    await pause(5);
    const known = new Set((await tabs()).map((x) => x.targetId));
    const { id } = await h.owner.call('task.create', { kind: 'browser', goal: t.goal, input: {} });
    await say(`${head}: the AI is reading the request`);
    let tab = null, asked = 0, task, link = '', text = '', declined = false;
    for (;;) {
      task = await h.owner.call('task.get', { id });
      if (/completed|failed|cancelled/.test(task.status)) break;
      if (Date.now() - started > 420000) throw Error(`${head}: took too long`);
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
      if (tab) {
        const now = await read(tab);
        if (now && now !== text) {
          if (side && siteOf(now) !== siteOf(text)) await side.again(tab);
          text = now;
          if (/^https:\/\/dpaste\.com\/[A-Z0-9]{6,}/.test(text)) link = text.split('\n')[0];
          if (process.env.DEMO_PAGE_LOG) appendFileSync(process.env.DEMO_PAGE_LOG, `\n=== ${new Date().toLocaleTimeString('en-GB')}\n${text}`);
        }
      }
      const pending = (await h.owner.call('approval.list', { status: 'pending' })).find((a) => a.task_id === id);
      if (pending) {
        if (!t.approve) throw Error(`${head}: asked for something that needs no approval: ${pending.summary}`);
        if (link) throw Error(`${head}: published before the approval`);
        const posts = !/delete in/i.test(pending.summary.replace(/ next to "[^"]*"/g, '')), yes = publish || !posts;
        console.log(`  asked: ${pending.summary}`);
        if (posts && publish) {
          // The script approves only the holiday list itself: every date there, nothing personal.
          const form = JSON.parse((await tab.send('Runtime.evaluate', { expression: "JSON.stringify({text: document.querySelector('#id_content')?.value || '', title: document.querySelector('#id_title')?.value || '', days: document.querySelector('#id_expiry_days')?.value || ''})" })).result.value);
          console.log('  to publish:', JSON.stringify(form));
          const missing = HOLIDAYS.filter((d) => !hasDate(form.text, d));
          if (missing.length || form.text.length > 1500 || Number(form.days) < 300 || /@|https?:|password/i.test(form.text + form.title) || PRIVATE.some((w) => (form.text + form.title).toLowerCase().includes(w))) throw Error(`${head}: not approved, the text is not just the full list kept for a year (missing ${JSON.stringify(missing)})`);
        }
        if (++asked > 3) throw Error(`${head}: asked four times`);
        await say(`${head}: Operator stops and asks: ${posts ? 'publish this? Nothing is public yet' : 'may I change the "Delete in" setting?'}`);
        await page.goto(h.url + 'index.html#overview');
        const button = page.locator('.row', { has: page.locator('.decide') }).first().getByRole('button', { name: yes ? 'Approve' : 'Decline', exact: true });
        await button.waitFor({ timeout: 20000 });
        await button.scrollIntoViewIfNeeded();
        await pause(4);
        await button.evaluate((b) => { b.style.outline = '4px solid #f0a020'; });
        await pause(1.5);
        await button.click();
        await say(`${head}: ${yes ? 'approved' : 'declined, so nothing is published'}`);
        declined = !yes;
        await until(async () => !(await h.owner.call('approval.list', { status: 'pending' })).some((a) => a.id === pending.id), { timeoutMs: 15000, message: 'the decision' });
      }
      if (declined) { await pause(2); await h.owner.call('task.cancel', { id }).catch(() => {}); break; }
      await pause(0.3);
    }
    const r = { task: t.title, status: task.status, declined, asked, calls: model.calls.length - calls, seconds: Math.round((Date.now() - started) / 1000), answer: String(task.result?.summary || task.error || '').slice(0, 600) };
    results.push(r);
    await cdp.send('Target.activateTarget', { targetId: mine.targetId });
    if (t.id === 'holiday' && !declined) {
      if (!link) throw Error(`${head}: no public link. Operator's task ${task.status}: ${r.answer}`);
      await pause(3);
      await say(`${head}: opening the public link fresh: ${link}`);
      await mine.send('Page.navigate', { url: 'about:blank' });
      await pause(0.7);
      await open(link);
      await pause(7);
      const posted = await read(mine);
      Object.assign(r, { link, found: HOLIDAYS.filter((d) => hasDate(posted, d)).length, of: HOLIDAYS.length, posted: posted.slice(0, 1500) });
      await say(`${head}: now the government's own English page. ${r.found} of ${r.of} match`);
      await open(GOV_EN);
      await pause(9);
    }
    if (t.id === 'krillion') {
      r.last = text.slice(0, 1200);
      await say(`${head}: finished. Opening krillion.io again: the game's own result`);
      await open(t.url);
      await pause(9);
      r.page = (await read(mine)).slice(0, 2000);
    }
    console.log(JSON.stringify(r));
  }
  await say('Done. Open the link and check it yourself');
  await pause(4);
  if (video) console.log('video', await video.save());
} finally {
  await chrome?.stop();
  await h?.stop();
  await ui?.close();
  await strip?.close();
  cdp?.close();
  console.log('model', JSON.stringify({ name: model.name, calls: model.calls.length, errors: model.calls.filter((c) => c.error).map((c) => c.error), used: model.used }));
  model.close();
  if (process.env.DEMO_RESULTS) writeFileSync(process.env.DEMO_RESULTS, `${JSON.stringify({ build, model: model.name, results, model_calls: model.calls.length, calls: model.calls }, null, 2)}\n`);
  rmSync(root, { recursive: true, force: true });
}
