// Desktop awareness: the monitor's change gating, OCR, redaction, context fusion and semantic
// events (with a scripted observer), then the real pipeline on an X display: Xvfb + ImageMagick
// capture + tesseract OCR → screen.signal in operatord → an automation starts a task.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AwarenessMonitor, classify, linuxObserver } from '../../apps/core/awareness.js';
import { startDaemon, skipWithoutDaemon, until } from '../helpers/daemon.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const has = (bin) => { try { execFileSync('which', [bin], { stdio: 'ignore' }); return true; } catch { return false; } };

/** A 64x40 grid, optionally with a bright block in a 0..1 box. */
function grid(box) {
  const px = new Uint8Array(64 * 40).fill(30);
  if (box) for (let y = Math.floor(box[1] * 40); y < Math.ceil(box[3] * 40); y++) for (let x = Math.floor(box[0] * 64); x < Math.ceil(box[2] * 64); x++) px[y * 64 + x] = 230;
  return { w: 64, h: 40, px };
}

function fakeClient() {
  const published = [];
  let onDom = null;
  return {
    published,
    dom: (data) => onDom?.({ data, ts: Date.now() }),
    async call(method, params) { if (method === 'event.publish') published.push(params); return { seq: published.length }; },
    async subscribe(_filter, cb) { onDom = cb; return { close: async () => {} }; },
  };
}

test('screen text is classified into signals', () => {
  assert.equal(classify('Build failed on main'), 'build_failed');
  assert.equal(classify('CI checks failing for #42'), 'build_failed');
  assert.equal(classify('Team standup starts in 5 min'), 'reminder');
  assert.equal(classify('Download complete'), 'completed');
  assert.equal(classify('Error: permission denied'), 'error');
  assert.equal(classify('Enter your password to continue'), 'security_prompt');
  assert.equal(classify('Quarterly report draft'), null);
});

test('the monitor reads only changed regions, redacts, fuses context and emits semantic events', async () => {
  const client = fakeClient();
  const frames = [];
  const ocrCalls = [];
  const observer = {
    capabilities: { ocr: true },
    async observe() { return frames.shift(); },
    async ocr(_frame, region) { ocrCalls.push(region); return this.next || []; },
  };
  const m = new AwarenessMonitor({ client, observer, intervalMs: 5000, idleTicks: 2 });
  await m.start(); // subscribes for browser context; the timer is stopped right away
  m.stop();
  client.published.length = 0;
  const step = async (frame, ocr) => { frames.push(frame); observer.next = ocr; return (await m.tick()).map((e) => e.type + (e.data.kind ? ':' + e.data.kind : '')); };

  assert.deepEqual(await step({ image: { grid: grid() }, app: 'Terminal', title: 'zsh' }), [], 'first frame is the baseline');
  assert.deepEqual(await step({ image: { grid: grid() }, app: 'Terminal', title: 'zsh' }), [], 'no change, no OCR');
  assert.equal(ocrCalls.length, 0);

  const secret = 'sk-ant-api03-' + 'x'.repeat(40);
  assert.deepEqual(await step({ image: { grid: grid([0.6, 0.0, 1, 0.3]) }, app: 'Terminal', title: 'zsh' }, ['Build failed on main', `export ANTHROPIC_API_KEY=${secret}`]),
    ['screen.text', 'screen.signal:build_failed']);
  assert.equal(ocrCalls.length, 1);
  assert.ok(ocrCalls[0].x0 > 0.5 && ocrCalls[0].y1 < 0.4, `OCR limited to the changed region: ${JSON.stringify(ocrCalls[0])}`);
  const text = client.published.find((e) => e.type === 'screen.text').data;
  assert.doesNotMatch(JSON.stringify(text), new RegExp(secret), 'the key never leaves the process');
  assert.match(text.text, /Build failed on main/);

  // The same text again is not news.
  assert.deepEqual(await step({ image: { grid: grid([0.6, 0.3, 1, 0.6]) }, app: 'Terminal', title: 'zsh' }, ['Build failed on main']), []);

  // Switching to the browser: the panel's active tab is attached.
  client.dom({ url: 'https://calendar.example.com/day', title: 'Calendar' });
  const switched = await step({ image: { grid: grid([0, 0, 1, 1]) }, app: 'Google Chrome', title: 'Calendar' }, ['Team standup starts in 5 min']);
  assert.deepEqual(switched, ['screen.app_changed', 'screen.text', 'screen.signal:reminder']);
  const reminder = client.published.find((e) => e.data.kind === 'reminder').data;
  assert.equal(reminder.url, 'https://calendar.example.com/day');
  assert.equal(reminder.app, 'Google Chrome');

  // Idle after two quiet ticks, active again on the next change; a dialog is a signal. While the
  // screen stays still it is sampled every 30 s instead of every 5 s (battery), and at the normal
  // rate again as soon as it changes.
  const still = { image: { grid: grid([0, 0, 1, 1]) }, app: 'Google Chrome', title: 'Calendar' };
  assert.equal(m.nextDelay(), 5000);
  assert.deepEqual(await step({ ...still }, []), []);
  assert.deepEqual(await step({ ...still }, []), ['screen.idle']);
  assert.equal(m.nextDelay(), 30000, 'a still screen is sampled less often');
  assert.deepEqual(await step({ image: { grid: grid([0.2, 0.2, 0.5, 0.5]) }, app: 'Finder', title: 'Delete “Taxes”?', focus: { windowSubrole: 'AXDialog' } }, []),
    ['screen.app_changed', 'screen.signal:dialog', 'screen.active']);
  assert.equal(m.nextDelay(), 5000, 'back to the normal rate once the screen changes');
});

const xReady = process.platform === 'linux' && ['Xvfb', 'xdotool', 'import', 'display', 'convert', 'tesseract'].every(has);
test('on a real display, text that appears becomes a signal that starts an automation', { skip: !xReady && 'needs Xvfb, xdotool, ImageMagick and tesseract', timeout: 60000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  const dir = await mkdtemp(join(tmpdir(), 'op-aware-'));
  const display = ':' + (60 + Math.floor(Math.random() * 9));
  const xvfb = spawn('Xvfb', [display, '-screen', '0', '1280x800x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
  let viewer;
  t.after(async () => { viewer?.kill(); xvfb.kill(); await d.stop(); await rm(dir, { recursive: true, force: true }); });
  await sleep(700);

  const owner = await d.client('owner', 'owner');
  const agent = await d.client('agent', 'agent-host');
  await owner.call('automation.add', {
    name: 'Investigate failed builds', event_type: 'screen.signal', match: { 'data.kind': { eq: 'build_failed' } }, mode: 'auto',
    task: { kind: 'development', goal: 'Find out why: {{data.text}}', dedupe: '{{data.text}}' },
  });

  const observer = await linuxObserver({ display });
  assert.equal(observer.capabilities.ocr, true);
  const monitor = new AwarenessMonitor({ client: agent, observer, intervalMs: 5000 });
  await monitor.tick(); // baseline: an empty screen

  const image = join(dir, 'alert.png');
  execFileSync('convert', ['-size', '900x200', 'xc:white', '-fill', 'black', '-pointsize', '56', '-annotate', '+30+120', 'Build failed on main', image]);
  viewer = spawn('display', ['-geometry', '+120+160', image], { env: { ...process.env, DISPLAY: display }, stdio: 'ignore' });
  await sleep(1500);
  const events = await monitor.tick();
  const textEvent = events.find((e) => e.type === 'screen.text');
  assert.ok(textEvent, `screen.text emitted: ${JSON.stringify(events)}`);
  assert.match(textEvent.data.text, /Build failed on main/i);
  assert.ok(events.some((e) => e.type === 'screen.signal' && e.data.kind === 'build_failed'));

  // The daemon ran the owner's automation in the same transaction as the event.
  const tasks = await until(async () => (await owner.call('task.list', { kind: 'development' })).filter((x) => /Build failed on main/i.test(x.goal)), { message: 'automation task' });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].input.event.data.kind, 'build_failed');
  assert.match(tasks[0].source, /^automation:/);

  // Nothing new on screen: no OCR, no events.
  const before = monitor.stats.ocr;
  assert.deepEqual(await monitor.tick(), []);
  assert.equal(monitor.stats.ocr, before);
});
