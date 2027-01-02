// The row an element is in, as the extension reads it from real pages (content/domObserver.js):
// an approval must end when it would act on something else, and hold when only the page's own
// life went on around it. Everything runs in Chromium; no site is contacted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { approvedTarget, findApproved, nextTo } from '../../packages/routing/target.js';

const at = (p) => readFileSync(new URL(`../../apps/extension/content/${p}`, import.meta.url), 'utf8');
const messages = Array.from({ length: 15 }, (_, i) => `<div>message number ${i} about the plan for tonight</div>`).join('');
const chat = `<div id="main"><header><span title="Mira" id="who">Mira</span> <span id="state">online</span></header><div id="log">${messages}</div>
  <footer><div contenteditable="true" role="textbox" aria-label="Type a message">See you at 7</div><button>Send</button></footer></div>`;
const row = (name) => `<div><button>${name}</button><button>Drop</button></div>`;
const set = (text) => `document.getElementById('v').textContent = ${JSON.stringify(text)}`;

// what the page shows · the button or box · how it is named to the owner · what happens while the approval waits · still the same?
const CASES = [
  ['a subject in a table', '<table><tr><td id="v">COMP1011</td><td><button>Drop</button></td></tr></table>', 'Drop', 'COMP1011', set('FYP4000'), false],
  ['a time slot', '<table><tr><td id="v">10:30</td><td><button>Book</button></td></tr></table>', 'Book', '10:30', set('11:30'), false],
  ['a name that is itself a button', `<div>${row('COMP1011').replace('<button>', '<button id="v">')}${row('AMA1120')}</div>`, 'Drop', 'COMP1011', set('FYP4000'), false],
  ['a long page about another subject', `<section><h2 id="v">COMP1011</h2>${messages}<button>Drop</button></section>`, 'Drop', 'COMP1011', set('FYP4000'), false],
  ['rows with nothing but their age to tell them apart', '<ul><li><span id="v">2 minutes ago</span><button>Delete</button></li><li>5 minutes ago<button>Delete</button></li></ul>', 'Delete', '2 minutes ago', set('3 minutes ago'), false],
  ['rows alike in every way, one added', '<ul id="v"><li>Draft<button>Delete</button></li><li>Draft<button>Delete</button></li></ul>', 'Delete', 'Draft (1 of 2)', "v.insertAdjacentHTML('afterbegin', v.firstChild.outerHTML)", false],
  ['a named row whose age ticks on', '<table><tr><td>COMP1011</td><td id="v">saved 2 minutes ago</td><td><button>Drop</button></td></tr></table>', 'Drop', 'COMP1011 saved', set('saved 3 minutes ago'), true],
  ['a countdown', '<form><p>Time left <span id="v">00:29:59</span></p><button>Submit</button></form>', 'Submit', 'Time left', set('00:29:12'), true],
  ['a counter far down a long page', `<section><h2>COMP1011</h2>${messages}<p id="v">12 people viewing</p><button>Drop</button></section>`, 'Drop', 'COMP1011', set('13 people viewing'), true],
  ['a row after rows went away above it', '<ul><li id="v">AMA1120<button>Drop</button></li><li>COMP1011<button>Drop</button></li></ul>', 'Drop', 'COMP1011', 'v.remove()', true, 1],
  ['rows that swapped places', '<ul id="v"><li>COMP1011<button>Drop</button></li><li>AMA1120<button>Drop</button></li></ul>', 'Drop', 'COMP1011', 'v.append(v.firstChild)', true],
  ['seats filling up', '<table><tr><td>COMP1011</td><td id="v">12 seats left</td><td><button>Enrol</button></td></tr></table>', 'Enrol', 'COMP1011', set('11 seats left'), true],
  ['a price', '<table><tr><td>COMP1011</td><td id="v">HK$120</td><td><button>Buy</button></td></tr></table>', 'Buy', 'COMP1011 HK$120', set('HK$150'), false],
  ['a number of tickets to buy', '<form><p id="v">2 tickets</p><button>Buy</button></form>', 'Buy', '2 tickets', set('3 tickets'), false],
  ['rows alike in every way, nothing new', '<ul><li>Draft<button>Delete</button></li><li>Draft<button>Delete</button></li></ul><p id="v">a</p>', 'Delete', 'Draft (1 of 2)', set('b'), true],
  ['rows alike in every way, the first replaced by a new one at the end', '<ul id="v"><li>Draft<button>Delete</button></li><li>Draft<button>Delete</button></li></ul>', 'Delete', 'Draft (1 of 2)', "v.append(v.firstChild.cloneNode(true)); v.firstChild.remove()", false],
  ['rows alike but for a hidden id, the button reused for another record', '<ul><li id="v" data-id="1">Draft<button>Delete</button></li><li data-id="2">Draft<button>Delete</button></li></ul>', 'Delete', 'Draft (1 of 2)', "v.dataset.id = '3'", false],
  ['rows alike but for a hidden id, drawn anew', '<ul id="v"><li data-id="1">Draft<button>Delete</button></li><li data-id="2">Draft<button>Delete</button></li></ul>', 'Delete', 'Draft (1 of 2)', 'v.innerHTML = v.innerHTML', true, 0, true],
  ['a chat: someone else is opened', chat, 'Type a message', 'Mira', "who.textContent = who.title = 'Noah'", false],
  ['a chat: they go offline and write', chat, 'Type a message', 'Mira', "state.textContent = 'last seen today at 9:10'; log.append('ok, see you')", true],
];

test('an approval ends when the row changed, and only then', { timeout: 60000 }, async (t) => {
  const browser = await chromium.launch(process.env.OPERATOR_CHROMIUM ? { executablePath: process.env.OPERATOR_CHROMIUM } : {});
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.route('**/*', (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>Test</title>' }));
  for (const [name, html, label, near, change, same, nth = 0, redrawn = false] of CASES) {
    await t.test(name, async () => {
      const page = await context.newPage();
      await page.goto(html === chat ? 'https://web.whatsapp.com/' : 'https://portal.example/');
      await page.evaluate((h) => { document.body.innerHTML = h; }, html);
      await page.addScriptTag({ content: at('domObserver.js') });
      const look = () => page.evaluate(() => { const o = window.__operator.observePage(); return { url: o.url, elements: o.elements }; });
      const before = await look();
      const el = before.elements.filter((e) => e.label === label || e.text === label)[nth];
      assert.equal(nextTo(el), ` next to "${near}"`);
      const approved = approvedTarget(el, before.url, 'click');
      const again = await look();
      assert.ok(findApproved(approved, again.elements, again.url, el.operatorId), 'nothing changed');
      const button = await page.evaluateHandle((id) => window.__operator.elementMap.get(id), el.operatorId);
      await page.evaluate(change);
      const after = await look();
      const now = findApproved(approved, after.elements, after.url, el.operatorId);
      assert.equal(Boolean(now), same);
      // It is the very button that was approved, not only one that reads like it.
      if (now && !redrawn) assert.equal(await page.evaluate(([id, b]) => window.__operator.elementMap.get(id) === b, [now.operatorId, button]), true);
      await page.close();
    });
  }
});
