import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { autopilotBridge } from '../../apps/desktop/autopilot/bridge.js';
import { fakeDriver } from '../../apps/desktop/autopilot/drivers.js';

const { chromium } = createRequire(import.meta.url)(process.env.OPERATOR_PLAYWRIGHT || 'playwright-core');
const PIXEL = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';

test('Autopilot tab runs a task end to end through the desktop bridge, with an approval', { timeout: 90000 }, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'operator-autopilot-'));
  const ext = resolve('apps/extension');
  const browser = await chromium.launchPersistentContext(join(temp, 'profile'), {
    executablePath: process.env.OPERATOR_CHROMIUM || undefined, channel: process.env.OPERATOR_CHROMIUM ? undefined : 'chromium',
    headless: true, viewport: { width: 420, height: 900 }, args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext],
  });
  t.after(async () => { await browser.close(); await rm(temp, { recursive: true, force: true }); });
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  await worker.evaluate(() => chrome.storage.local.set({ operator_settings: { provider: 'anthropic', apiKey: 'sk-ant-test', onboardingCompleted: true, darkMode: true } }));
  const url = new URL('/sidepanel/sidepanel.html', worker.url()).href;
  const panel = await browser.newPage();

  const driver = fakeDriver({ image: PIXEL });
  const requests = [];
  const script = [
    { content: [{ type: 'text', text: 'Opening the file.' }, { type: 'tool_use', id: 'u1', toolset_name: 'computer', name: 'double_click', input: { coordinate: [100, 200] } }], stop_reason: 'tool_use', usage: { input_tokens: 5000, output_tokens: 300 } },
    { content: [{ type: 'tool_use', id: 'u2', name: 'request_approval', input: { category: 'send', action: 'Send the report to Sam', details: 'report.pdf' } }], stop_reason: 'tool_use', usage: {} },
    { content: [{ type: 'tool_use', id: 'u3', name: 'task_complete', input: { summary: 'Report sent to Sam.', evidence: 'Mail shows "Message sent" to Sam with report.pdf' } }], stop_reason: 'tool_use', usage: {} },
    { content: [{ type: 'text', text: JSON.stringify({ verified: true, reason: 'The sent confirmation is on screen.' }) }], stop_reason: 'end_turn', usage: {} },
  ];
  let keyUsed = null;
  const client = { beta: { messages: { create: async (body) => { requests.push(structuredClone(body)); return script.shift(); } } } };
  await panel.exposeBinding('operatorAutopilot', autopilotBridge(panel, url, {
    makeDriver: () => driver,
    makeClient: (key) => { keyUsed = key; return client; },
    home: temp,
    agentOptions: { settleMs: 0 },
  }));
  await panel.goto(url);
  await panel.click('.seg-tab[data-tab="autopilot"]');
  await panel.waitForFunction(() => /Ready on fake/.test(document.getElementById('ap-status').textContent));
  await panel.selectOption('#ap-autonomy', 'balanced'); // the approval path; Full (default) would not ask
  await panel.fill('#ap-goal', 'Send my report to Sam');
  await panel.click('#ap-start');
  await panel.waitForSelector('#ap-ask[open]');
  assert.match(await panel.textContent('#ap-ask-text'), /Send the report to Sam/);
  await panel.screenshot({ path: join(process.env.OPERATOR_SHOTS || temp, 'autopilot-approval.png') });
  await panel.click('#ap-ask-yes');
  await panel.waitForFunction(() => document.querySelector('.ap-done'));
  assert.match(await panel.textContent('.ap-done'), /Report sent to Sam[\s\S]*Verified: The sent confirmation is on screen/);
  assert.deepEqual(requests[3].output_config.format.type, 'json_schema', 'completion was checked by the verifier');
  assert.equal(keyUsed, 'sk-ant-test', 'Claude key from settings reaches the desktop agent');
  assert.deepEqual(driver.log.find((l) => l.op === 'click'), { op: 'click', pt: { x: 133, y: 267 }, button: 'left', count: 2, mods: [] });
  assert.match(JSON.stringify(requests[2].messages.at(-1)), /Approved by the owner/);
  assert.equal(await panel.isVisible('#ap-start'), true);
  await panel.click('#ap-handoff-open');
  await panel.waitForSelector('#ap-handoff[open]');
  const brief = await panel.locator('#ap-handoff-brief').inputValue();
  assert.match(brief, /Goal: Send my report to Sam/);
  assert.match(brief, /Completed and independently verified by Operator/);
  assert.doesNotMatch(brief, /sk-ant-test|report\.pdf|Opening the file/);
  assert.equal(await panel.locator('#ap-handoff a').getAttribute('href'), 'https://chatgpt.com/');
  await panel.click('#ap-handoff button[type=submit]');
  await panel.waitForSelector('#ap-handoff[open]', { state: 'hidden' });

  await panel.screenshot({ path: join(process.env.OPERATOR_SHOTS || temp, 'autopilot-done.png'), fullPage: true });
});
