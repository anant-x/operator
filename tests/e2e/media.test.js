import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.OPERATOR_PLAYWRIGHT || 'playwright-core');

test('chat renders a real clip and attaches it to a simulated Studio upload dialog after approval', { timeout: 65000 }, async t => {
  const temp = await mkdtemp(join(tmpdir(), 'operator-browser-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const source = join(temp, 'source.webm');
  execFileSync('ffmpeg', ['-loglevel','error','-f','lavfi','-i','testsrc=size=160x90:rate=15','-f','lavfi','-i','sine=frequency=440','-t','2','-c:v','libvpx','-c:a','libopus',source]);
  let verified = false;
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/health') return res.end('{"ok":true}');
    let body = '';
    for await (const chunk of req) body += chunk;
    const state = JSON.parse(body);
    if (state.goal.startsWith('You are a strict completion checker')) {
      verified = state.observation.visibleText.includes('Upload received');
      return res.end(JSON.stringify({ extractedDataJson: JSON.stringify({ complete: verified }) }));
    }
    const obs = state.observation;
    const action = !state.clip ? { type: 'make_clip', start: 0.3, end: 1.5 }
      : !obs.url.startsWith('https://studio.youtube.com/') ? { type: 'navigate', url: 'https://studio.youtube.com/' }
      : obs.visibleText.includes('Upload received') ? { type: 'done' } : { type: 'attach_clip' };
    res.end(JSON.stringify({ action, finalAnswer: action.type === 'done' ? 'Upload received in test Studio.' : '' }));
  });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const ext = resolve('apps/extension');
  const browser = await chromium.launchPersistentContext(join(temp, 'profile'), {
    executablePath: process.env.OPERATOR_CHROMIUM || undefined, channel: process.env.OPERATOR_CHROMIUM ? undefined : 'chromium',
    headless: true, args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--no-first-run'],
  });
  t.after(() => browser.close());
  await browser.route('https://studio.youtube.com/**', route => route.fulfill({ contentType: 'text/html',
    body: '<title>Studio fixture</title><input type="file"><output>Select video</output><script>document.querySelector("input").onchange = e => { window.upload = e.target.files[0]; document.querySelector("output").textContent = "Upload received " + upload.size + " Video saved Visibility: Private https://youtu.be/abcdefghijk"; };</script>' }));
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker', { timeout: 12000 });
  await worker.evaluate(async port => {
    await chrome.storage.local.set({ operator_settings: { onboardingCompleted: true, provider: 'backend', backendUrl: 'http://127.0.0.1:' + port, stepDelayMs: 1, useVision: false } });
  }, server.address().port);
  const panel = await browser.newPage();
  const errors = [];
  panel.on('pageerror', err => errors.push(err.message));
  await panel.goto(new URL('/sidepanel/sidepanel.html', worker.url()).href);
  await panel.locator('#clip-source').setInputFiles(source);
  await panel.waitForFunction(() => document.getElementById('media-state').textContent.includes('Attached'), { timeout: 7000 });
  await panel.locator('#prompt-input').fill('Trim my attached video and upload it to YouTube.');
  await panel.locator('#btn-send').click();
  let approved = false;
  let task;
  for (let i = 0; i < 80; i++) {
    task = await panel.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'OPERATOR_GET_STATE' })).state.currentTask);
    if (task?.status === 'waiting_approval') {
      if (task.pendingApproval.decision.action.type === 'attach_clip') approved = true;
      await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'OPERATOR_APPROVE_ACTION' }));
    }
    if (['completed','failed','waiting_user_input'].includes(task?.status)) break;
    await new Promise(ok => setTimeout(ok, 250));
  }
  assert.equal(task?.status, 'completed', JSON.stringify({ error: task?.error, logs: task?.logs?.slice(-5), errors }));
  assert.ok(approved && verified);
  const studio = browser.pages().find(p => p.url().startsWith('https://studio.youtube.com/'));
  const upload = await studio.evaluate(async () => ({ size: upload.size, name: upload.name, head: [...new Uint8Array(await upload.slice(0,4).arrayBuffer())] }));
  assert.match(upload.name, /\.webm$/);
  assert.deepEqual(upload.head, [0x1a,0x45,0xdf,0xa3]);
  assert.ok(upload.size > 1000);
  const output = join(temp,'rendered.webm');
  await writeFile(output, Buffer.from(await studio.evaluate(async () => Array.from(new Uint8Array(await window.upload.arrayBuffer())))));
  const probe = JSON.parse(execFileSync('ffprobe',['-v','error','-show_streams','-show_packets','-of','json',output]));
  assert.ok(probe.streams.some(track => track.codec_type === 'video'));
  assert.ok(probe.streams.some(track => track.codec_type === 'audio'));
  const last = Math.max(...probe.packets.map(packet => Number(packet.pts_time) + Number(packet.duration_time || 0)));
  assert.ok(Math.abs(last-1.2) < 0.35, 'Unexpected clip length ' + last);
  assert.deepEqual(errors, []);
});
