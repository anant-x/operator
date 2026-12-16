// Screenshots of every section at several window sizes, against the real host and daemon, with
// data created through the daemon's own methods. Also checks each section for runtime errors.
//   node tests/visual/screens.mjs [outDir]
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { startHarness } from './harness.mjs';

const out = process.argv[2] || '/tmp/operator-screens';
mkdirSync(out, { recursive: true });
const SECTIONS = ['overview', 'command', 'autopilot', 'agents', 'automations', 'life', 'knowledge', 'skills', 'connections', 'health', 'activity', 'settings'];
const SIZES = (process.env.SIZES || '1440x900,1100x720,880x600').split(',').map((s) => s.split('x').map(Number));

const h = await startHarness();
const errors = [];
try {
  const o = h.owner;
  const seed = (p) => p.catch((e) => console.log('seed:', e.message));
  // Real records through the daemon's methods: memories, deadlines, a problem, an objective, tasks, an approval, automations.
  await seed(o.call('memory.put', { type: 'preference', content: 'Prefers morning study sessions before 10am', source: 'owner' }));
  await seed(o.call('memory.put', { type: 'project', content: 'Capstone project: offline-first notes app in Rust, demo due January 15', source: 'canvas' }));
  await seed(o.call('item.upsert', { kind: 'deadline', source: 'canvas', title: 'Problem set 7 (Algorithms)', due_at: Date.now() + 5 * 3600000 }));
  await seed(o.call('item.upsert', { kind: 'deadline', source: 'calendar', title: 'Renew student parking permit', due_at: Date.now() - 3600000 }));
  await seed(o.call('problem.report', { module: 'university', fingerprint: 'ps7', title: 'Problem set 7 is due tonight and is not started', detail: 'Canvas shows no submission; 4 of 6 questions need the lecture 12 notes.', importance: 0.8, due_at: Date.now() + 5 * 3600000 }));
  await seed(o.call('objective.upsert', { title: 'Keep my coursework on track', area: 'university', priority: 0.9, cadence_ms: 6 * 3600000 }));
  await seed(o.call('world.upsert', { type: 'course', name: 'CS 341 Algorithms', summary: 'Tuesdays and Thursdays, problem sets weekly', importance: 0.9, source: 'owner' }));
  await seed(h.call('command.submit', { text: 'Research the best offline sync approaches for a Rust notes app', route: 'research' }));
  await seed(h.call('workflow.create', { nodes: [{ goal: 'Collect the lecture 12 notes from Canvas', kind: 'browser' }, { goal: 'Draft answers for problem set 7', kind: 'research', deps: ['s1'] }] }));
  await o.call('authz.check', { category: 'send_message', kind: 'communication', summary: 'Email Professor Lee asking for a 24-hour extension on problem set 7', create_approval: true }).catch(() => {});
  await seed(h.call('schedule.set', { automation: { name: 'Weekday inbox summary', task: { kind: 'communication', goal: 'Summarize my unread email and list what needs a reply' }, mode: 'suggest' }, schedule: { daily: '09:00', days: [1, 2, 3, 4, 5] } }));
  await seed(o.call('automation.add', { id: 'auto_checksfix', name: 'Investigate failed GitHub checks', event_type: 'connector.github.checks_failed', match: {}, task: { kind: 'development', goal: 'Find why checks failed on {{data.repo}}' }, mode: 'suggest' }));
  await new Promise((r) => setTimeout(r, 1500));

  const browser = await chromium.launch(process.env.OPERATOR_CHROMIUM ? { executablePath: process.env.OPERATOR_CHROMIUM } : {});
  for (const [w, ht] of SIZES) {
    const ctx = await browser.newContext({ viewport: { width: w, height: ht }, deviceScaleFactor: 1, colorScheme: 'dark' });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`${w}x${ht} ${page.url()}: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`${w}x${ht} console: ${m.text()}`); });
    await h.attach(page);
    await page.goto(h.url + 'index.html#overview');
    await page.waitForSelector('#boot', { state: 'detached', timeout: 20000 });
    for (const s of SECTIONS) {
      await page.evaluate((id) => { location.hash = id; }, s);
      await page.waitForTimeout(900);
      const body = await page.locator('#view').innerText();
      if (/could not open/.test(body)) errors.push(`${w}x${ht} ${s}: ${body.slice(0, 200)}`);
      await page.screenshot({ path: join(out, `${s}-${w}x${ht}.png`) });
    }
    if (w === SIZES[0][0]) {
      await page.evaluate(() => { location.hash = 'overview'; });
      await page.waitForTimeout(600);
      await page.keyboard.press('Control+k');
      await page.keyboard.type('auto');
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(out, `palette-${w}x${ht}.png`) });
      await page.keyboard.press('Escape');
      await page.click('#stop');
      await page.waitForTimeout(1200);
      await page.screenshot({ path: join(out, `halted-${w}x${ht}.png`) });
      if (await page.locator('.halt-banner').count() !== 1) errors.push('Stop all did not show the stopped banner');
      await page.click('.halt-banner .btn');
      await page.waitForTimeout(400);
      await page.click('#drawer .btn.primary');
      await page.waitForTimeout(1200);
      if (await page.locator('.halt-banner').count() !== 0 || (await page.locator('#stop-label').innerText()) !== 'Stop all') errors.push('Resume from the banner did not resume Operator');
      await page.evaluate(() => document.documentElement.dataset.theme = 'light');
      await page.evaluate(() => { location.hash = 'agents'; });
      await page.waitForTimeout(900);
      await page.screenshot({ path: join(out, `light-agents-${w}x${ht}.png`) });
      const cmd = await ctx.newPage();
      await h.attach(cmd);
      await cmd.setViewportSize({ width: 720, height: 460 });
      await cmd.goto(h.url + 'command.html');
      await cmd.waitForTimeout(800);
      await cmd.fill('textarea', 'Every weekday at 9am summarize my unread email');
      await cmd.waitForTimeout(500);
      await cmd.screenshot({ path: join(out, `command-window.png`) });
      const offered = await cmd.locator('[role=radio][aria-checked=true]').innerText().catch(() => '');
      if (!/^Schedule: Weekdays at 9:00/.test(offered)) errors.push(`The command window did not offer a schedule (selected: ${offered || 'nothing'})`);
      await cmd.keyboard.press('Control+Enter');
      await cmd.waitForTimeout(800);
      if (!/Scheduled/.test(await cmd.locator('#results').innerText())) errors.push('Scheduling from the command window did not report a schedule');
    }
    await ctx.close();
  }
  await browser.close();
} finally {
  await h.stop();
}
console.log(errors.length ? 'ERRORS:\n' + errors.join('\n') : 'no page errors');
console.log('screens in', out);
process.exit(errors.length ? 1 : 0);
