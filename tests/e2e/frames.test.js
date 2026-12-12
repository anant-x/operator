import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
const { chromium } = createRequire(import.meta.url)(process.env.OPERATOR_PLAYWRIGHT || 'playwright-core');

test('the browser agent can read cross-origin iframe content, but never payment frames', { timeout: 80000 }, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'operator-frames-'));
  const seen = [];
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/health') return res.end('{"ok":true}');
    let body = '';
    for await (const chunk of req) body += chunk;
    const state = JSON.parse(body);
    if (/lms\.example/.test(state.observation?.url || '')) seen.push(state.observation);
    res.end(JSON.stringify({ action: { type: 'done' }, finalAnswer: 'The quiz has 3 questions.' }));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const ext = resolve('apps/extension');
  let browser;
  t.after(async () => { await browser?.close(); server.closeAllConnections(); server.close(); await rm(temp, { recursive: true, force: true }); });
  browser = await chromium.launchPersistentContext(join(temp, 'profile'), {
    executablePath: process.env.OPERATOR_CHROMIUM || undefined, channel: process.env.OPERATOR_CHROMIUM ? undefined : 'chromium',
    headless: true, args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext],
  });
  await browser.route('https://lms.example/**', (r) => r.fulfill({ contentType: 'text/html', body: `<title>Course</title><h1>Week 3</h1>
    <iframe src="https://player.example/quiz" width="600" height="300"></iframe>
    <iframe src="https://js.stripe.com/v3/elements-inner-card.html" width="300" height="80"></iframe>` }));
  await browser.route('https://player.example/**', (r) => r.fulfill({ contentType: 'text/html', body: `<title>Quiz player</title>
    <p>Quiz 3 has 3 questions. Time limit: 20 minutes.</p><label>Answer <input name="a1"></label><button>Submit quiz</button>` }));
  await browser.route('https://js.stripe.com/**', (r) => r.fulfill({ contentType: 'text/html', body: '<p>Card number SECRET-PAYMENT</p><input aria-label="Card number"><button>Pay</button>' }));
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  await worker.evaluate(async (port) => chrome.storage.local.set({ operator_settings: {
    provider: 'backend', backendUrl: 'http://127.0.0.1:' + port, stepDelayMs: 0, onboardingCompleted: true, permissionMode: 'ask', autonomyMigrated: true,
  } }), server.address().port);
  const panel = await browser.newPage();
  await panel.goto(new URL('/sidepanel/sidepanel.html', worker.url()).href);
  const page = await browser.newPage();
  await page.goto('https://lms.example/course');
  await page.frameLocator('iframe[src*="player"]').locator('button').waitFor();
  const result = await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'OPERATOR_START_TASK', goal: 'How many questions are in the quiz on https://lms.example/course ?' }));
  assert.ok(!result?.error, result?.error);
  for (let i = 0; i < 200 && !seen.length; i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(seen.length, 'the agent observed the course page');
  const obs = seen[0];
  assert.equal(obs.iframeCount, 2);
  assert.equal(obs.frames?.length, 1, JSON.stringify(obs.frames));
  assert.equal(obs.frames[0].url, 'https://player.example/quiz');
  assert.match(obs.frames[0].text, /3 questions/);
  assert.ok(obs.frames[0].controls.includes('Submit quiz'));
  assert.doesNotMatch(JSON.stringify(obs), /SECRET-PAYMENT/, 'payment frame never read');
});
