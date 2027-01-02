// What an approval is for, end to end in a real Chromium and in BOTH engines: the app's own agent
// and the extension's engine, which is the one tasks from the app run on. A list has the same
// "Drop" button in every row, so the label alone does not say which subject is dropped. What is
// asserted is the list server's own record of what was dropped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { skipWithoutDaemon, until } from '../helpers/daemon.js';
import { connectedChrome } from '../helpers/chrome.js';
import { provider } from '../helpers/scripted.js';
import { Router, textOf } from '../../packages/providers/index.js';
import { browserWorker } from '../../apps/core/workers.js';
import { modelHandler, MODELS_ENDPOINT } from '../../apps/core/modelEndpoint.js';

const WANTED = 'COMP1011';

/** A subject list. What happens while an approval waits depends on the address: see `changes` in the page. */
async function subjectList() {
  const dropped = [], refused = [];
  let change = false, seen;
  let changed = new Promise((r) => { seen = r; });
  const page = `<!doctype html><title>Subjects</title><style>body{font:16px sans-serif}</style><h1>Subjects</h1><div id="list"></div><p id="out">No changes.</p><script>
const mode = location.pathname.slice(1), cards = mode === 'cards';
const list = document.getElementById('list'), out = document.getElementById('out');
const box = cards ? list : list.appendChild(document.createElement('table')).appendChild(document.createElement('tbody'));
function row(code) {
  const r = document.createElement(cards ? 'div' : 'tr');
  r.innerHTML = cards ? '<h3></h3><div><span>3 seats</span> <button type="button">Drop</button></div>' : '<td></td><td><button type="button">Drop</button></td>';
  r.firstChild.textContent = r.dataset.code = code;
  r.querySelector('button').onclick = async () => {
    const res = await fetch('/drop' + (mode === 'broken' ? '?fail' : ''), { method: 'POST', body: r.dataset.code });
    const text = await res.text();
    if (mode === 'tracker') await fetch('/telemetry/beacon', { method: 'POST' }).catch(() => {});
    out.textContent = text;
  };
  return r;
}
box.append(row('${WANTED}'));
if (['rows', 'cards', 'recycled', 'still', 'banner'].includes(mode)) box.append(row('AMA1120'));
const changes = {
  rows: () => box.prepend(row('FYP4000')),
  cards: () => box.prepend(row('FYP4000')),
  swapped: () => box.replaceChildren(row('FYP4000')),
  recycled: () => { const r = box.firstChild; r.firstChild.textContent = r.dataset.code = 'FYP4000'; r.nextSibling.firstChild.textContent = r.nextSibling.dataset.code = '${WANTED}'; },
  banner: () => { const b = document.createElement('div'); b.innerHTML = '<button type="button">Dismiss</button> <a href="/news">News</a> Library closes early today'; document.body.prepend(b); },
  fee: () => { box.firstChild.firstChild.textContent += ' late drop fee HK$500'; },
  address: () => { location.hash = '#/subject/FYP4000'; box.replaceChildren(row('FYP4000')); },
};
let done = !changes[mode];
setInterval(async () => { if (done || await (await fetch('/change')).text() !== 'yes' || done) return; done = true; changes[mode](); fetch('/changed'); }, 100);
</script>`;
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/change') return res.end(change ? 'yes' : 'no');
    if (u.pathname === '/changed') { seen(); return res.end(); }
    if (u.pathname === '/telemetry/beacon') { res.writeHead(403); return res.end(); }
    if (u.pathname === '/drop') {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        if (u.searchParams.has('fail')) { refused.push(body); res.writeHead(500); return res.end('Something went wrong on our side.'); }
        dropped.push(body); res.end(`Dropped ${body}.`);
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(page);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { site: `http://127.0.0.1:${server.address().port}`, dropped, refused,
    change() { change = true; return changed; },
    reset() { change = false; changed = new Promise((r) => { seen = r; }); dropped.length = refused.length = 0; },
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

/** Runs `drop(mode)` on one engine; `decide(n, approval)` answers the n-th approval. */
async function start(t, engine) {
  const c = await connectedChrome({ version: '18.1.0' });
  t.after(() => c.stop());
  const list = await subjectList();
  t.after(() => list.close());
  const agent = await c.d.client('agent', 'agent-host');
  let url = '';
  const told = []; // what the extension's engine tells its model before each step
  const scripted = provider('engine', (_v, req) => {
    const text = textOf(req.messages[0].content);
    if (/strict completion checker/.test(String(req.system || ''))) return { text: JSON.stringify({ complete: list.dropped.length > 0, missing: 'nothing was dropped' }) };
    if (!text.includes('trustedUserGoal')) return { text: '{}' };
    told.push(text);
    const w = JSON.parse(text.slice(text.indexOf('{'))).untrustedWebpageData;
    const codes = String(w.visibleText).match(/\b[A-Z]{3,4}\d{4}\b/g) || [];
    const buttons = w.elements.filter((e) => e.text === 'Drop');
    let action, finalAnswer = '';
    if (!String(w.url).startsWith(list.site)) action = { type: 'navigate', url };
    else if (list.dropped.length) { action = { type: 'done' }; finalAnswer = `Dropped ${list.dropped.join(', ')}.`; }
    else if (codes.includes(WANTED)) action = { type: 'click', operatorId: buttons[codes.indexOf(WANTED)]?.id };
    else action = { type: 'ask_user', question: `${WANTED} is not on the page any more. What now?` };
    return { text: JSON.stringify({ thought: `next: ${action.type}`, action, finalAnswer }) };
  });
  const router = new Router({ daemon: agent, providers: { engine: scripted }, routes: Object.fromEntries(['reasoning', 'vision', 'fast'].map((r) => [r, [['engine', 'm']]])) });
  const handle = modelHandler(router);
  const models = await agent.serveEndpoint(MODELS_ENDPOINT, { kind: 'models' }, (method, p, meta) => handle(method, p, meta));
  t.after(() => models.close().catch(() => {}));
  const worker = await browserWorker(agent, { anthropic: null, router, home: c.root, capacity: 1, chromePollMs: 200, ...(engine === 'app' ? { engine: 'app' } : {}) }).start();
  t.after(() => worker.stop({ graceMs: 1000 }));
  await c.connect();
  await c.launch();
  await c.owner.callEndpoint('chrome', 'tabs.open', { url: `${list.site}/still` }, { effect: 'act' });
  await c.owner.callEndpoint('chrome', 'sites.grant', { origin: list.site }, { effect: 'act' });

  const drop = async (mode, decide) => {
    list.reset(); told.length = 0;
    url = `${list.site}/${mode}`;
    const { id } = await c.owner.call('task.create', { kind: 'browser', goal: `Drop ${WANTED} at ${url}`, input: engine === 'app'
      ? { steps: [{ tool: 'chrome_open', input: { url } }, { tool: 'chrome_act', input: { type: 'click', target: 'Drop' } }] } : {} });
    const asked = [];
    const task = await until(async () => {
      const a = (await c.owner.call('approval.list', { status: 'pending' })).find((x) => x.task_id === id && !asked.some((y) => y.id === x.id));
      if (a) {
        asked.push(a);
        assert.deepEqual(list.dropped, [], 'nothing is dropped before a decision');
        const approved = await decide(asked.length, a);
        await c.owner.call('approval.decide', { id: a.id, approved, decided_by: 'owner' });
      }
      const x = await c.owner.call('task.get', { id });
      return (/completed|failed|cancelled/.test(x.status) || (x.status === 'waiting' && !/approv/i.test(x.waiting_reason || ''))) && x;
    }, { timeoutMs: 45000, message: `${engine}/${mode} to end` });
    const journal = (await c.owner.call('journal.list', { task_id: id })).filter((a) => a.kind === 'chrome.click');
    if (!/completed|failed|cancelled/.test(task.status)) await c.owner.call('task.cancel', { id });
    return { task, asked, journal, dropped: [...list.dropped], refused: [...list.refused] };
  };
  return { list, drop, told };
}

for (const engine of ['app', 'extension']) {
  test(`${engine} engine: an approval is for one row of one page`, { timeout: 300000 }, async (t) => {
    if (skipWithoutDaemon(t)) return;
    const { list, drop, told } = await start(t, engine);
    const whileWaiting = (n) => (n === 1 ? list.change().then(() => true) : false); // approve the first, decline what follows

    await t.test('the approval says which row, and the row is dropped once', async () => {
      for (const mode of ['still', 'single']) {
        const r = await drop(mode, () => true);
        assert.equal(r.asked.length, 1);
        assert.match(r.asked[0].summary, /^Click "Drop" next to "COMP1011" on /);
        assert.deepEqual(r.dropped, [WANTED]);
        assert.equal(r.task.status, 'completed', JSON.stringify(r.task.error));
      }
    });

    for (const [mode, what] of [['banner', 'a banner arrived on top and every id moved'], ['rows', 'a row arrived above it'], ['cards', 'a card arrived above it, in plain divs'], ['recycled', 'the page reused its button for another subject, and it moved to the next row']]) {
      await t.test(`${what}: the approved subject is found again and dropped, without a second question`, async () => {
        const r = await drop(mode, whileWaiting);
        assert.deepEqual(r.dropped, [WANTED]);
        assert.equal(r.asked.length, 1);
        assert.match(r.asked[0].summary, /COMP1011/);
        assert.equal(r.task.status, 'completed', JSON.stringify(r.task.error));
      });
    }

    for (const [mode, what] of [['swapped', 'another subject took its place, at the same address'], ['address', 'the page moved to another subject'], ['fee', 'the row now names a fee']]) {
      await t.test(`${what}: nothing is dropped on that approval`, async () => {
        const r = await drop(mode, whileWaiting);
        assert.deepEqual(r.dropped, [], 'neither the approved subject nor the one now in its place');
        assert.match(r.asked[0].summary, /COMP1011/);
        assert.notEqual(r.task.status, 'completed');
        assert.equal(r.journal.at(-1)?.status === 'succeeded' || r.journal.some((a) => a.status === 'verified'), false, JSON.stringify(r.journal));
        if (engine === 'app') assert.match(String(r.task.error), /changed after this was approved/);
      });
    }

    if (engine === 'extension') await t.test('the step is planned again: the next approval names the same subject, and drops that one', async () => {
      const r = await drop('fee', (n) => (n === 1 ? list.change().then(() => true) : true));
      assert.equal(r.asked.length, 2);
      assert.match(r.asked[0].summary, /next to "COMP1011"/);
      assert.match(r.asked[1].summary, /next to "COMP1011 late drop fee HK\$500"/, 'the owner sees what changed');
      assert.deepEqual(r.dropped, [WANTED]);
      assert.equal(r.task.status, 'completed', JSON.stringify(r.task.error));
    });

    await t.test('a tracker the server refuses does not turn a saved change into a failure', async () => {
      const r = await drop('tracker', () => true);
      assert.deepEqual(r.dropped, [WANTED]);
      assert.equal(r.asked.length, 1);
      assert.equal(r.task.status, 'completed', JSON.stringify(r.task.error));
    });

    await t.test('a change the server answers with 500 is not done, and not repeated without asking', async () => {
      const r = await drop('broken', (n) => n === 1);
      assert.deepEqual(r.refused, [WANTED], 'sent once');
      assert.notEqual(r.task.status, 'completed');
      if (engine === 'app') {
        assert.match(String(r.task.error), /HTTP 500.*may or may not have been saved/);
        assert.equal(r.journal.at(-1).status, 'uncertain', 'settled before anything like it is tried again');
      } else assert.match(told.at(-1), /HTTP 500/, 'the model is told');
    });
  });
}
