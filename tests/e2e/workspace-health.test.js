// The v18 screens in the real workspace UI, against the real desktop host and a private operatord:
// the setup checklist on Overview, the Health Center (verdict, issues with their diagnostic ids,
// the nav count, Repair All with before/after, the diagnostic export on disk), and routing mode
// and spending limits in Connections, checked in the shared configuration the agents read.
// Nothing here uses a model key: this is a new owner's first run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { skipWithoutDaemon, until } from '../helpers/daemon.js';
import { startHarness } from '../visual/harness.mjs';

test('Overview checklist, Health Center and routing limits work in the real interface', { timeout: 240000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const h = await startHarness();
  const ui = await chromium.launch(process.env.OPERATOR_CHROMIUM ? { executablePath: process.env.OPERATOR_CHROMIUM } : {});
  t.after(async () => { await ui.close().catch(() => {}); await h.stop(); });
  const page = await (await ui.newContext({ viewport: { width: 1280, height: 860 } })).newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await h.attach(page);
  await page.goto(h.url + 'index.html#overview');
  await page.waitForSelector('#boot', { state: 'detached', timeout: 30000 });

  // Setup checklist: the service runs; no provider and no Chrome yet, each with its action.
  await page.waitForSelector('.setup [data-item="core"].done', { timeout: 20000 });
  assert.equal(await page.locator('.setup [data-item="provider"].done').count(), 0);
  assert.equal(await page.locator('.setup [data-item="chrome"].done').count(), 0);
  assert.match(await page.locator('.setup [data-item="provider"]').innerText(), /Set up a provider/);
  await page.click('.setup [data-item="provider"] button');
  await page.waitForFunction(() => location.hash === '#connections');

  // Connections: no keys yet, said plainly; routing mode and limits go to the shared configuration.
  await page.waitForSelector('#providers .empty', { timeout: 20000 });
  assert.match(await page.locator('#providers').innerText(), /No AI provider has a key yet/);
  const before = await h.call('providers.config');
  assert.equal(before.source, 'daemon');
  assert.equal(await page.locator('[aria-label="Routing mode"] [aria-pressed="true"]').innerText(), before.modes.find((m) => m.id === before.mode).label);
  await page.click('[aria-label="Routing mode"] >> text=Balanced');
  await until(async () => (await h.call('providers.config')).mode === 'balanced', { timeoutMs: 10000, everyMs: 200 });
  // The section re-renders from the saved configuration; type only into the new form.
  await page.waitForSelector('[aria-label="Routing mode"] [aria-pressed="true"]:has-text("Balanced")', { timeout: 10000 });
  await page.fill('[aria-label="Monthly limit"]', '20');
  await page.press('[aria-label="Monthly limit"]', 'Tab');
  await until(async () => (await h.call('providers.config')).limits.monthly_usd === 20, { timeoutMs: 10000, everyMs: 200 });
  await page.waitForFunction(() => document.querySelector('[aria-label="Monthly limit"]')?.value === '20', null, { timeout: 10000 });
  await page.click('[aria-label="Switching to a costlier model"] >> text=Never');
  await until(async () => (await h.call('providers.config')).limits.paid_fallback === 'never', { timeoutMs: 10000, everyMs: 200 });

  // Health: the missing provider is an issue that needs the owner, with what to do and an id.
  await page.keyboard.press('Control+0');
  await page.waitForFunction(() => location.hash === '#health');
  await page.waitForSelector('.health .verdict .line', { timeout: 30000 });
  const needs = page.locator('section.block:has(h2:has-text("Needs you")) article.issue');
  await page.waitForSelector('article.issue[data-code="providers.none"]', { timeout: 30000 });
  assert.ok(await needs.count() >= 1);
  const verdict = await page.locator('.health .verdict .line').innerText();
  assert.match(verdict, new RegExp(`^${await needs.count()} things? needs? you\\.`));
  const issue = page.locator('article.issue[data-code="providers.none"]');
  assert.match(await issue.innerText(), /What to do: Add an API key/);
  await issue.locator('summary').click();
  assert.match(await issue.locator('.code').innerText(), /^Diagnostic id providers\.none#h[0-9a-z]+$/);
  // The nav count is the number of issues that need the owner.
  await until(async () => (await page.locator('[data-count="health"]').innerText()) === String(await needs.count()), { timeoutMs: 15000, everyMs: 200 });
  assert.ok(await page.locator('section.block:has(h2:has-text("Components")) .row').count() >= 8);

  // Repair All: before and after from fresh checks; a missing key is not something it can fix.
  await page.click('.view-head >> text=Repair All');
  await page.waitForSelector('#drawer h3.sub:has-text("Still open")', { timeout: 90000 });
  const drawer = await page.locator('#drawer').innerText();
  assert.match(drawer, /Before\s+\d+ issues?/);
  assert.match(drawer, /After\s+\d+ issues?/);
  assert.match(drawer, /Still open[\s\S]*No AI provider is set up\./);
  await page.keyboard.press('Escape');

  // The diagnostic report is written on this computer and is what the drawer says it is.
  await page.click('.view-head >> text=Export diagnostic report');
  await page.waitForSelector('#drawer dd.code', { timeout: 60000 });
  const path = (await page.locator('#drawer dd.code').innerText()).trim();
  assert.ok(existsSync(path), path);
  const report = JSON.parse(readFileSync(path, 'utf8'));
  assert.ok(report.health?.issues?.some((i) => i.code === 'providers.none'));
  assert.doesNotMatch(await page.locator('#drawer').innerText(), /\[object Object\]/);

  assert.deepEqual(errors, []);
});
