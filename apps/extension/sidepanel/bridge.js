// Today tab in everyday Chrome: the connection to the Operator app (native messaging), the sites
// Operator may use in this Chrome, and browser tasks sent to the app's shared queue. (Inside the
// desktop launcher's own browser the tab talks to the core directly; see core.js.)
const $ = (id) => document.getElementById(id);
const send = (m) => chrome.runtime.sendMessage(m);

const STATE_TEXT = {
  connected: 'Connected to the Operator app. Operator works in this Chrome on the sites below.',
  connecting: 'Connecting to the Operator app…',
  disconnected: 'The Operator app is not running. Open it and this connects by itself.',
  not_installed: 'Not connected. In the Operator app, open Connections and click Connect Chrome.',
  host_missing: 'Chrome has no connection to Operator set up. In the Operator app, open Connections and click Connect Chrome.',
  host_forbidden: 'This copy of the extension is not the one Operator set up. In the Operator app, click Connect Chrome and load the folder it shows.',
  app_missing: 'Chrome could not find the Operator app (it was moved or deleted). Open Operator from Applications, then click Repair Chrome Connection.',
  host_failed: 'Operator\'s Chrome connection stopped unexpectedly. It retries by itself; if this stays, click Repair Chrome Connection in Operator.',
  stale: 'Operator\'s Chrome connection stopped answering. Reconnecting…',
  unpaired: 'Waiting for you: in the Operator app, click Connect Chrome to allow this browser.',
  refused: 'The Operator app refused this extension. Click Connect Chrome in the app and load the folder it shows.',
};

function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) n.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return n;
}

const originOf = (url) => { try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? u.origin : null; } catch { return null; } };

let bridge = { state: 'connecting' };
let sites = {};

async function activeOrigin() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  return originOf(tab?.url || '');
}

function describe() {
  let text = STATE_TEXT[bridge.state] || STATE_TEXT.disconnected;
  if (bridge.state === 'connected') {
    if (bridge.core !== 'connected') text = bridge.core_detail?.message ? `Connected to Chrome's Operator bridge, but: ${bridge.core_detail.message}` : 'Connected to the Operator app, which is starting its core…';
    if (bridge.halted) text = `Operator is stopped in the app (${bridge.halted.reason || 'by you'}). Resume it there to let it act.`;
    if (bridge.replaced) text = 'Another Chrome profile is connected to Operator now. This one stands by.';
  }
  $('core-status').textContent = text;
}

async function render() {
  describe();
  const origin = await activeOrigin();
  const allowed = Boolean(origin && sites[origin]);
  $('bridge-site').textContent = origin ? new URL(origin).host : 'This page';
  $('bridge-site-hint').textContent = !origin ? 'Operator works on web pages only.' : allowed ? 'Operator may read and act here, in the background.' : 'Operator cannot read or act here yet.';
  const toggle = $('bridge-site-toggle');
  toggle.disabled = !origin;
  toggle.textContent = allowed ? 'Remove' : 'Allow';
  toggle.className = `btn btn-xs ${allowed ? 'btn-secondary' : 'btn-primary'}`;
  toggle.onclick = async () => {
    await send({ type: 'OPERATOR_BRIDGE_SITE', action: allowed ? 'revoke' : 'grant', url: origin });
    await load();
  };
  const rows = Object.entries(sites).sort(([a], [b]) => a.localeCompare(b)).map(([o, v]) => el('div', { class: 'core-row' },
    el('div', { class: 'core-main' }, el('strong', {}, new URL(o).host), el('span', { class: 'hint' }, v.by === 'owner' ? 'Allowed by you' : 'Allowed')),
    el('div', { class: 'core-actions' }, el('button', { class: 'btn btn-xs btn-secondary', type: 'button', onclick: async () => { await send({ type: 'OPERATOR_BRIDGE_SITE', action: 'revoke', url: o }); await load(); } }, 'Remove'))));
  $('bridge-sites').replaceChildren(...(rows.length ? rows : [el('p', { class: 'hint core-empty' }, 'No sites yet. Open a site you use, like your course site or WhatsApp Web, and click Allow.')]));
  if (bridge.state === 'connected') loadTasks();
}

async function loadTasks() {
  const r = await send({ type: 'OPERATOR_BRIDGE_REQUEST', method: 'task.list', params: { limit: 8 } }).catch(() => null);
  if (!r?.ok) return;
  const rows = (r.result || []).map((t) => el('div', { class: 'core-row' },
    el('div', { class: 'core-main' }, el('strong', {}, t.goal), el('span', { class: 'hint' }, [t.status, t.result?.summary].filter(Boolean).join(' · ').slice(0, 160)))));
  $('bridge-tasks').replaceChildren(...(rows.length ? rows : [el('p', { class: 'hint core-empty' }, 'Browser tasks you give Operator appear here.')]));
}

async function load() {
  const r = await send({ type: 'OPERATOR_BRIDGE_STATUS' }).catch(() => null);
  if (r?.ok) { bridge = r.bridge; sites = r.sites || {}; }
  await render();
}

function init() {
  if (!$('panel-today') || typeof window.operatorCore === 'function') return;
  $('bridge-card').classList.remove('hidden');
  const form = $('core-task-form');
  form.classList.remove('hidden');
  form.querySelector('select[name="kind"]')?.closest('label')?.classList.add('hidden');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(form);
    const goal = String(f.get('goal') || '').trim();
    if (!goal) return;
    const origin = await activeOrigin();
    const r = await send({ type: 'OPERATOR_BRIDGE_REQUEST', method: 'task.create', params: { goal, priority: Number(f.get('priority')) || 0, input: origin && sites[origin] ? { start_url: (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.url } : {} } }).catch((err) => ({ ok: false, error: err.message }));
    $('core-status').textContent = r?.ok ? 'Sent to Operator. It works in a background tab; you can keep browsing.' : (r?.error || 'Operator did not take the task.');
    if (r?.ok) { form.reset(); loadTasks(); }
  });
  $('core-refresh').addEventListener('click', async () => { await send({ type: 'OPERATOR_BRIDGE_RECONNECT' }).catch(() => {}); load(); });
  chrome.runtime.onMessage.addListener((m) => { if (m?.type === 'OPERATOR_BRIDGE_STATE') { bridge = m.state; render(); } });
  chrome.tabs.onActivated.addListener(render);
  chrome.tabs.onUpdated.addListener((_id, info, tab) => { if (info.status === 'complete' && tab.active) render(); });
  load();
  setInterval(() => { if (!document.hidden) load(); }, 5000);
}

init();
