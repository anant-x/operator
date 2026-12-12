// Drives the real extension in Chromium the way a person would: type in the side panel, scan a
// WhatsApp-style QR code, send follow-ups in the same chat, pause and resume. The model is a scripted
// stand-in served over the "backend" provider so every step is deterministic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
const { chromium } = createRequire(import.meta.url)(process.env.OPERATOR_PLAYWRIGHT || 'playwright-core');

const SHOTS = process.env.OPERATOR_SHOTS || '';

const WHATSAPP = `<title>WhatsApp</title>
<style>body{font-family:sans-serif;margin:0}#landing{padding:40px;text-align:center}canvas{border:8px solid #fff;outline:1px solid #ccc}
#app{display:flex;height:100vh}#pane-side{width:240px;border-right:1px solid #ddd;padding:8px}#main{flex:1;display:flex;flex-direction:column}
section{flex:1;padding:12px;overflow:auto}.message-out{text-align:right;color:#075e54}.message-in{color:#222}footer{padding:8px;border-top:1px solid #ddd}
[role=textbox]{min-height:32px;border:1px solid #ccc;padding:6px}</style>
<div id="landing"><h1>Log into WhatsApp Web</h1><p>Steps to log in: open WhatsApp on your phone, tap Linked devices, then scan the QR code.</p>
<canvas aria-label="Scan this QR code to link a device!" width="160" height="160"></canvas></div>
<script>
const c=document.querySelector('canvas').getContext('2d');for(let i=0;i<16;i++)for(let j=0;j<16;j++)if((i*7+j*13)%3===0)c.fillRect(i*10,j*10,10,10);
let n=0;
window.addMessage=(out,text)=>{const row=document.createElement('div');row.className=out?'message-out':'message-in';
  row.dataset.id=(out?'true_':'false_')+(++n);const span=document.createElement('span');span.className='selectable-text';span.textContent=text;
  row.append(span);document.querySelector('section').append(row);};
window.login=()=>{document.getElementById('landing').remove();document.body.insertAdjacentHTML('beforeend',
  '<div id="app"><div id="pane-side" aria-label="Chat list"><div>Ada</div></div><div id="main"><header><span title="Ada">Ada</span></header><section></section>'+
  '<footer><div contenteditable="true" role="textbox" aria-label="Type a message"></div></footer></div></div>');
  addMessage(false,'hey, are you coming tonight?');
  const box=document.querySelector('[role=textbox]');
  box.onkeydown=e=>{if(e.key==='Enter'&&box.textContent.trim()){e.preventDefault();addMessage(true,box.textContent.trim());box.textContent='';}};};
</script>`;

const LONG_JOB = `<title>Report builder</title><h1>Report builder</h1><p id="s">Building your report…</p>
<script>window.finish=()=>{document.getElementById('s').textContent='Report ready';}</script>`;

function scriptedModel(log) {
  return (state) => {
    if (/strict completion checker/.test(state.goal || '')) return { action: { type: 'done' }, extractedDataJson: '{"complete":true,"missing":""}' };
    log.push(state);
    const obs = state.observation || {};
    const url = obs.url || '';
    const last = [...(state.conversation || [])].reverse().find(m => m.role === 'user')?.text || state.goal;
    if (/report/i.test(state.goal)) {
      if (!url.includes('reports.example')) return { action: { type: 'navigate', url: 'https://reports.example/' } };
      if (!/Report ready/.test(obs.visibleText || '')) return { action: { type: 'wait_until', text: 'Report ready', waitMs: 60000 } };
      return { action: { type: 'done' }, finalAnswer: 'Your report is ready.' };
    }
    if (!url.includes('web.whatsapp.com')) return { action: { type: 'navigate', url: 'https://web.whatsapp.com/' } };
    const box = (obs.elements || []).find(e => e.role === 'textbox' || /type a message/i.test(e.label || ''));
    const sent = (obs.whatsapp?.messages || []).filter(m => m.dir === 'out').map(m => m.text);
    const wanted = /on my way/i.test(last) ? "I'm on my way" : 'hello';
    if (!box) return { action: { type: 'wait_until', until: 'changes', waitMs: 5000 } };
    if (!sent.includes(wanted)) return { action: { type: 'type', operatorId: box.operatorId, text: wanted, pressEnter: true } };
    return { action: { type: 'done' }, finalAnswer: `Sent "${wanted}" to Ada.` };
  };
}

async function state(panel) {
  return panel.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'OPERATOR_GET_STATE' })).state);
}
async function until(panel, pred, label, ms = 20000) {
  const end = Date.now() + ms;
  let s;
  while (Date.now() < end) {
    s = await state(panel);
    if (pred(s)) return s;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('Timed out waiting for ' + label + ': ' + JSON.stringify({ status: s?.currentTask?.status, phase: s?.currentTask?.currentPhaseDetail, logs: s?.currentTask?.logs?.slice(-4) }));
}

test('a person can chat with Operator: QR login, no approvals, follow-ups, pause and resume', { timeout: 120000 }, async t => {
  const temp = await mkdtemp(join(tmpdir(), 'operator-human-'));
  const log = [];
  const model = scriptedModel(log);
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/health') return res.end('{"ok":true}');
    let body = '';
    for await (const chunk of req) body += chunk;
    res.end(JSON.stringify(model(JSON.parse(body))));
  });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const ext = resolve('apps/extension');
  let browser;
  t.after(async () => { await browser?.close(); server.closeAllConnections(); server.close(); await rm(temp, { recursive: true, force: true }); });
  browser = await chromium.launchPersistentContext(join(temp, 'profile'), {
    executablePath: process.env.OPERATOR_CHROMIUM || undefined, channel: process.env.OPERATOR_CHROMIUM ? undefined : 'chromium',
    headless: true, deviceScaleFactor: SHOTS ? 2 : 1, viewport: { width: 420, height: 860 },
    args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext],
  });
  await browser.route('https://web.whatsapp.com/**', r => r.fulfill({ contentType: 'text/html', body: WHATSAPP }));
  await browser.route('https://reports.example/**', r => r.fulfill({ contentType: 'text/html', body: LONG_JOB }));
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  // Settings as an older version left them: no permission mode stored → Operator must not ask.
  await worker.evaluate(async port => chrome.storage.local.set({ operator_settings: {
    provider: 'backend', backendUrl: 'http://127.0.0.1:' + port, onboardingCompleted: true, stepDelayMs: 600, permissionMode: 'ask',
  } }), server.address().port);
  const panel = await browser.newPage();
  await panel.goto(new URL('/sidepanel/sidepanel.html', worker.url()).href);
  if (SHOTS) await mkdir(SHOTS, { recursive: true });
  const shot = async name => { if (SHOTS) await panel.waitForTimeout(400), await panel.screenshot({ path: join(SHOTS, name + '.png') }); };

  const say = async text => {
    await panel.locator('#prompt-input').fill(text);
    await panel.locator('#prompt-input').press('Enter');
  };

  // 1. One prompt. Operator opens WhatsApp, finds the QR code and waits for the human by itself.
  await say('Log in to WhatsApp Web and send Ada "hello"');
  let s = await until(panel, x => x.currentTask?.currentPhase === 'waiting_human', 'QR hand-off');
  assert.equal(s.settings.permissionMode, 'autonomous', 'old "ask" setting migrated to full autonomy');
  assert.equal(s.currentTask.status, 'running', 'still running while waiting for the scan — not parked on a question');
  assert.match(s.currentTask.messages.at(-1).text, /QR code.*0\.5 s/s);
  const waPages = () => browser.pages().filter(p => p.url().startsWith('https://web.whatsapp.com'));
  assert.equal(waPages().length, 1);
  const wa = waPages()[0];
  await panel.bringToFront();
  await shot('1-qr-handoff');

  // The person scans: Operator notices within a second and carries on with no "done" reply.
  await wa.bringToFront(); // looking at the agent's tab must not pause it
  const scannedAt = Date.now();
  await wa.evaluate(() => window.login());
  s = await until(panel, x => x.currentTask?.status === 'completed', 'first send');
  assert.ok(Date.now() - scannedAt < 8000, 'resumed quickly after login');
  assert.deepEqual(await wa.locator('.message-out').allTextContents(), ['hello']);
  assert.ok(!s.auditLog.some(a => a.decision === 'approved'), 'no approval prompt was needed');
  await panel.bringToFront();
  await shot('2-sent-hello');

  // 2. A follow-up in plain words continues the same conversation, in the same tab.
  await say("now tell her I'm on my way");
  s = await until(panel, x => x.currentTask?.status === 'completed' && x.currentTask.messages.some(m => /on my way/.test(m.text) && m.role === 'assistant'), 'follow-up');
  assert.deepEqual(await wa.locator('.message-out').allTextContents(), ['hello', "I'm on my way"]);
  assert.equal(waPages().length, 1, 'no new tab for the follow-up');
  const followUpCall = log.findLast(x => /on my way/.test(JSON.stringify(x.conversation || [])));
  assert.ok(followUpCall.conversation.some(m => /send Ada "hello"/.test(m.text)), 'the model saw the earlier chat');
  assert.ok(followUpCall.observation.url.startsWith('https://web.whatsapp.com'), 'started on the same WhatsApp tab');
  const roles = s.currentTask.messages.map(m => m.role);
  assert.ok(roles.filter(r => r === 'user').length >= 2 && roles.filter(r => r === 'assistant').length >= 2, 'whole conversation visible in one chat');
  assert.equal(s.parallelState.agents.length, 1, 'one conversation, not a pile of separate tasks');
  await shot('3-follow-up');

  // 3. New chat → a long job that waits by polling; Pause and Resume from the pill buttons.
  await panel.locator('#btn-new-chat').click();
  await until(panel, x => !x.currentTask, 'blank chat');
  await say('Build my report and tell me when it is ready');
  await until(panel, x => x.currentTask?.status === 'running' && x.currentTask.currentPhase === 'executing' && /wait_until/.test(x.currentTask.currentPhaseDetail || ''), 'polling wait');
  const callsBefore = log.length;
  await panel.waitForTimeout(1500);
  assert.equal(log.length, callsBefore, 'waiting costs no extra model calls');
  await panel.locator('#btn-pause').click();
  await until(panel, x => x.currentTask?.status === 'paused', 'paused');
  await shot('4-paused');
  const report = browser.pages().find(p => p.url().startsWith('https://reports.example'));
  await report.evaluate(() => window.finish());
  await panel.locator('#btn-resume').click();
  s = await until(panel, x => x.currentTask?.status === 'completed', 'resumed to completion');
  assert.match(s.currentTask.finalAnswer, /report is ready/);
  await shot('5-resumed-done');
});
