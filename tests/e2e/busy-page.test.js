// A page that never stops loading adverts, end to end: real daemon, extension, engine and Chrome.
// The engine must not sit out a time limit at every step, and must still wait for a slow next page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { skipWithoutDaemon, until } from '../helpers/daemon.js';
import { connectedChrome } from '../helpers/chrome.js';
import { provider } from '../helpers/scripted.js';
import { Router, textOf } from '../../packages/providers/index.js';
import { browserWorker } from '../../apps/core/workers.js';
import { modelHandler, MODELS_ENDPOINT } from '../../apps/core/modelEndpoint.js';

// The adverts come from another host, as real ones do: Chrome opens six connections to a host at most,
// and adverts that hold all six would keep the next page from ever being fetched.
const BUSY = `<!doctype html><title>Busy</title><p id="n">Count: 0</p><button type="button" onclick="n.textContent='Count: '+(++c)">Next</button> <a href="/slow">Open the next page</a>
<script>let c=0;const n=document.getElementById('n');const ad=()=>{const f=document.createElement('iframe');f.width=f.height=20;f.src='http://localhost:'+location.port+'/hang?'+Math.random();document.body.append(f)};addEventListener('load',()=>{setTimeout(ad,50);setInterval(ad,1500)})</script>`;

test('a page with endless adverts costs no waiting, and a slow next page is still waited for', { timeout: 150000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const open = new Set();
  const server = createServer((req, res) => {
    if (req.url.startsWith('/hang')) { open.add(res); return; }
    const send = (b) => res.writeHead(200, { 'content-type': 'text/html' }).end(b);
    if (req.url === '/slow') setTimeout(() => send('<!doctype html><title>Next</title><p>You arrived.</p>'), 2500);
    else send(BUSY);
  });
  await new Promise((r) => server.listen(0, r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const site = `http://127.0.0.1:${server.address().port}`;
  const c = await connectedChrome({ version: '18.1.0' });
  t.after(() => c.stop());
  const agent = await c.d.client('agent', 'agent-host');
  const turns = [];
  const engine = provider('engine', (_v, req) => {
    const text = textOf(req.messages[0].content);
    if (/strict completion checker/.test(String(req.system || ''))) return { text: JSON.stringify({ complete: true, missing: '' }) };
    if (!text.includes('trustedUserGoal')) return { text: '{}' };
    const w = JSON.parse(text.slice(text.indexOf('{'))).untrustedWebpageData;
    const count = Number(/Count: (\d+)/.exec(w.visibleText)?.[1] ?? -1), el = (re) => w.elements.find((e) => re.test(e.text || ''))?.id;
    const action = !String(w.url).startsWith(site) ? { type: 'navigate', url: `${site}/busy` } : /You arrived/.test(w.visibleText) ? { type: 'done' }
      : { type: 'click', operatorId: count < 3 ? el(/^Next$/) : el(/next page/) };
    turns.push({ at: Date.now(), count, page: /You arrived/.test(w.visibleText) ? 'next' : 'busy', action: action.type });
    return { text: JSON.stringify({ thought: 't', action, finalAnswer: action.type === 'done' ? 'Arrived.' : '' }) };
  });
  const router = new Router({ daemon: agent, providers: { engine }, routes: { reasoning: [['engine', 'm']], vision: [['engine', 'm']], fast: [['engine', 'm']] } });
  const models = await agent.serveEndpoint(MODELS_ENDPOINT, { kind: 'models' }, modelHandler(router));
  t.after(() => models.close().catch(() => {}));
  const worker = await browserWorker(agent, { anthropic: null, router, home: c.root, capacity: 1, chromePollMs: 200 }).start();
  t.after(() => worker.stop({ graceMs: 1000 }));
  await c.connect();
  await c.launch();
  await c.owner.callEndpoint('chrome', 'sites.grant', { origin: site }, { effect: 'act' });
  const { id } = await c.owner.call('task.create', { kind: 'browser', goal: `Press Next three times on ${site}/busy, then open the next page`, input: {} });
  const task = await until(async () => { const x = await c.owner.call('task.get', { id }); return /completed|failed|cancelled/.test(x.status) && x; }, { timeoutMs: 45000, message: 'the task' })
    .catch(async (e) => { const x = await c.owner.call('task.get', { id }); throw Error(`${e.message}: ${x.status} ${JSON.stringify(x.progress)}\nsteps: ${JSON.stringify(turns)}`); });
  const gaps = turns.slice(1).map((x, i) => x.at - turns[i].at);
  t.diagnostic(`seconds between steps: ${gaps.map((g) => (g / 1000).toFixed(1)).join(', ')}`);
  assert.equal(task.status, 'completed', JSON.stringify(task.error));
  assert.ok(open.size > 0, 'adverts were still loading');
  // Three presses, each seen; the slow page was waited for, not judged by the page being left.
  assert.deepEqual(turns.filter((x) => x.action === 'click').map((x) => x.count), [0, 1, 2, 3]);
  assert.equal(turns.at(-1).page, 'next');
  const pressing = turns.filter((x) => x.count > 0).map((x) => x.at - turns[turns.indexOf(x) - 1].at);
  assert.ok(Math.max(...pressing) < 5000, `a step on the busy page took ${Math.max(...pressing)} ms`);
});
