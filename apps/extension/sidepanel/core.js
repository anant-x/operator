// Today tab: Operator's persistent core (operatord + agent host) as seen from the panel.
// Talks to it through window.operatorCore(method, params), which the desktop launcher exposes
// to this panel only, with an allowlist of owner methods. Without the launcher the tab says so.
const $ = (id) => document.getElementById(id);
const core = (method, params = {}) => window.operatorCore(method, params);
const available = () => typeof window.operatorCore === 'function';

const KIND_LABEL = { research: 'Research', api: 'API', communication: 'Communication', development: 'Development', browser: 'Browser', desktop: 'Desktop' };
const fmtWhen = (ms) => {
  if (!ms) return '';
  const d = new Date(ms), now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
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

function list(id, rows, empty) {
  const box = $(id);
  box.replaceChildren(...(rows.length ? rows : [el('p', { class: 'hint core-empty' }, empty)]));
}

/** Turns "do this every time" into an owner automation that starts the task on the connector's event. */
function preauthorize(item) {
  const a = item.data.always;
  return core('automation.add', { id: `always:${a.event_type}`, name: a.name, event_type: a.event_type, match: a.match || {}, mode: 'auto',
    task: a.task, cooldown_ms: a.cooldown_ms ?? 600000 });
}

function itemRow(item) {
  const data = item.data || {};
  const accept = data.task
    ? el('button', { class: 'btn btn-xs btn-primary', type: 'button', title: data.task.goal, onclick: () => act(() => core('item.accept', { id: item.id }), 'Started') }, 'Do it')
    : null;
  const always = data.always?.event_type
    ? el('button', { class: 'btn btn-xs btn-secondary', type: 'button', title: `From now on, start this automatically: ${data.always.name}`,
      onclick: () => act(() => preauthorize(item), 'Operator will do this automatically from now on') }, 'Always')
    : null;
  const open = /^https:\/\//.test(data.url || '') ? el('a', { class: 'core-link', href: data.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open') : null;
  const done = el('button', { class: 'btn btn-xs btn-secondary', type: 'button', onclick: () => act(() => core('item.update', { id: item.id, status: 'done' }), 'Marked done') }, 'Done');
  return el('div', { class: 'core-row' },
    el('div', { class: 'core-main' },
      el('strong', {}, item.title),
      el('span', { class: 'hint' }, [item.kind, item.due_at ? 'due ' + fmtWhen(item.due_at) : '', item.source].filter(Boolean).join(' · '))),
    el('div', { class: 'core-actions' }, open, accept, always, done));
}

function approvalRow(a) {
  const isQuestion = a.category === 'question';
  const answer = el('input', { type: 'text', class: 'core-answer', placeholder: isQuestion ? 'Your answer' : 'Note (optional)', 'aria-label': 'Answer' });
  const remember = el('select', { class: 'core-remember', 'aria-label': 'Remember' },
    el('option', { value: '' }, 'Just this once'),
    el('option', { value: 'task' }, 'Allow for this task'),
    el('option', { value: 'kind' }, 'Allow for this kind of agent'));
  const decide = (approved) => act(() => core('approval.decide', {
    id: a.id, approved, answer: answer.value || undefined,
    ...(approved && remember.value && !isQuestion ? { remember: { scope: remember.value } } : {}),
  }), approved ? 'Approved' : 'Declined');
  return el('div', { class: 'core-row core-approval' },
    el('div', { class: 'core-main' },
      el('strong', {}, a.summary),
      el('span', { class: 'hint' }, [a.category, a.kind ? KIND_LABEL[a.kind] || a.kind : '', a.reason].filter(Boolean).join(' · '))),
    answer,
    isQuestion || ['purchase', 'credentials'].includes(a.category) ? null : remember,
    el('div', { class: 'core-actions' },
      el('button', { class: 'btn btn-xs btn-primary', type: 'button', onclick: () => decide(true) }, isQuestion ? 'Send' : 'Approve'),
      el('button', { class: 'btn btn-xs btn-secondary', type: 'button', onclick: () => decide(false) }, isQuestion ? 'Skip' : 'Decline')));
}

function taskRow(t) {
  const live = ['queued', 'running', 'waiting'].includes(t.status);
  return el('div', { class: 'core-row' },
    el('div', { class: 'core-main' },
      el('strong', {}, t.goal.length > 140 ? t.goal.slice(0, 140) + '…' : t.goal),
      el('span', { class: 'hint' }, [KIND_LABEL[t.kind] || t.kind, t.status, t.waiting_reason || t.error || (t.result?.summary ?? '')].filter(Boolean).join(' · ').slice(0, 240))),
    live ? el('div', { class: 'core-actions' }, el('button', { class: 'btn btn-xs btn-secondary', type: 'button', onclick: () => act(() => core('task.cancel', { id: t.id }), 'Cancelling') }, 'Cancel')) : null);
}

let refreshing = false;
async function refresh() {
  if (!available() || refreshing) return;
  refreshing = true;
  try {
    const [b, procs, metrics] = await Promise.all([core('briefing'), core('process.list'), core('metrics.summary', {})]);
    const c = b.counts;
    $('core-status').textContent = `${c.approvals} need you · ${c.overdue} overdue · ${c.due_today} due today · ${c.completed} done in 24h${c.unverified_completions ? ` (${c.unverified_completions} unverified)` : ''}`;
    list('core-approvals', b.needs_you.approvals.map(approvalRow), 'Nothing is waiting for you.');
    list('core-commitments', [...b.overdue, ...b.due_today, ...b.due_this_week, ...b.commitments.filter((i) => !i.due_at), ...b.suggestions]
      .filter((v, i, all) => all.findIndex((x) => x.id === v.id) === i).slice(0, 40).map(itemRow), 'No commitments or deadlines yet.');
    list('core-tasks', [...b.running, ...b.needs_you.waiting_tasks, ...b.failed_last_24h.slice(0, 5), ...b.completed_last_24h.slice(0, 8)].map(taskRow), 'No agent work in the last day.');
    renderBriefing().catch(() => {});
    const host = procs.find((p) => p.name === 'agent-host');
    const cost = metrics.cost_usd ? ` · $${metrics.cost_usd.toFixed(2)} this week` : '';
    $('core-agents').textContent = host ? `Agent host ${host.status}${host.restarts ? ` (restarted ${host.restarts}×)` : ''}${cost}` : 'Agent host not running.' + cost;
  } catch (e) {
    $('core-status').textContent = 'Operator core unavailable: ' + e.message;
  } finally { refreshing = false; }
}

const CONNECTOR_STATE = { ok: 'up to date', partial: 'partly updated', error: 'failing', auth: 'token rejected', starting: 'starting' };
async function renderBriefing() {
  const [{ value: brief }, { value: status }] = await Promise.all([core('kv.get', { key: 'briefing:latest' }), core('kv.get', { key: 'proactive:status' })]);
  const names = Object.entries(status?.connectors || {});
  $('core-briefing-card').classList.toggle('hidden', !brief && !names.length);
  $('core-briefing').textContent = brief ? brief.text : 'No briefing yet today.';
  $('core-connectors').textContent = names.length
    ? 'Connected: ' + names.map(([n, s]) => `${n} ${CONNECTOR_STATE[s.state] || s.state}${s.state === 'error' && s.error ? ` (${s.error})` : ''}`).join(' · ')
    : 'No connectors set up. Add GitHub, Canvas, calendars, feeds or a documents folder in ~/.operator/connectors.json.';
}

// What the extension already knows (Canvas through your session, Gmail through its connector)
// goes to the core as items, with the same ids its own connectors use.
let lastCanvas = '';
async function forwardCanvas(state) {
  const list = state?.canvasData?.assignments;
  if (!Array.isArray(list) || !list.length) return;
  const records = list.slice(0, 300).map((a) => ({ id: a.id, title: a.title, courseName: a.courseName, dueAt: a.dueAt, url: a.url, pointsPossible: a.pointsPossible,
    submitted: Boolean(a.submitted) || ['submitted', 'graded'].includes(a.status), instructions: String(a.instructions || '').slice(0, 3500) }));
  const key = JSON.stringify(records);
  if (key === lastCanvas) return;
  lastCanvas = key;
  await core('connector.ingest', { source: 'canvas', records }).catch(() => { lastCanvas = ''; });
}

async function forwardMail() {
  const r = await chrome.runtime.sendMessage({ type: 'OPERATOR_MAIL_DIGEST' }).catch(() => null);
  if (r?.ok && Array.isArray(r.messages) && r.messages.length) await core('connector.ingest', { source: 'gmail', records: r.messages }).catch(() => {});
}

async function act(fn, label) {
  try { await fn(); $('core-status').textContent = label + '.'; } catch (e) { $('core-status').textContent = e.message; }
  refresh();
}

/** The active browser tab, for the desktop monitor's context (address and title only). */
async function reportTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab?.url && /^https?:/i.test(tab.url)) await core('awareness.dom', { url: tab.url, title: tab.title || '' });
  } catch { /* the core may be restarting */ }
}

function init() {
  if (!$('panel-today')) return;
  if (!available()) {
    $('core-status').textContent = 'Open Operator from the desktop launcher to use background agents, approvals and your commitments.';
    $('core-task-form').classList.add('hidden');
    return;
  }
  $('core-task-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const goal = String(f.get('goal') || '').trim();
    if (!goal) return;
    act(() => core('task.create', { kind: f.get('kind'), goal, priority: Number(f.get('priority')) || 0 }), 'Task queued');
    e.target.reset();
  });
  $('core-refresh').addEventListener('click', refresh);
  $('core-briefing-now').addEventListener('click', () => act(() => core('briefing.request'), 'Writing your briefing'));
  chrome.runtime.onMessage.addListener((message) => { if (message?.type === 'OPERATOR_STATE_UPDATED') forwardCanvas(message.state); });
  chrome.runtime.sendMessage({ type: 'OPERATOR_GET_STATE' }).then((r) => forwardCanvas(r?.state)).catch(() => {});
  forwardMail();
  setInterval(forwardMail, 10 * 60000);
  chrome.tabs.onActivated.addListener(reportTab);
  chrome.tabs.onUpdated.addListener((_id, info, tab) => { if (info.status === 'complete' && tab.active) reportTab(); });
  reportTab();
  refresh();
  setInterval(() => { if (!document.hidden) refresh(); }, 5000);
}

init();
