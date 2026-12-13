// Activity: the daemon's event log, live, and the journal of every side effect an agent attempted
// (with its idempotency key, status and verification). Both are read from operatord.
import { el, fill, btn, chip, empty, section, head, when, clock, clip } from '../ui.js';

let tab = 'events';
const SIDE = { verified: 'ok', succeeded: 'ok', failed: 'bad', uncertain: 'wait', executing: 'gilt', skipped: '' };

function summarize(e) {
  const d = e.data || {};
  return d.summary || d.goal || d.title || d.name || d.reason || d.error || d.text || (d.id ? String(d.id) : '');
}

export async function mount(view, ctx) {
  const tabs = el('div', { class: 'tabs', role: 'tablist' });
  const filter = el('input', { class: 'field', type: 'search', placeholder: 'Filter by type, for example task. or approval.', style: { maxWidth: '360px' } });
  const box = el('div');
  let events = [], alive = true, paused = false;

  const evRow = (e) => el('tr', { class: e.task_id ? 'clickable' : '', onclick: e.task_id ? () => ctx.showReceipt(e.task_id) : null },
    el('td', { class: 'muted', style: { whiteSpace: 'nowrap' } }, clock(e.at)), el('td', {}, e.type), el('td', {}, clip(summarize(e), 140)), el('td', { class: 'muted' }, e.source || ''));
  function renderEvents() {
    const f = filter.value.trim().toLowerCase();
    const list = (f ? events.filter((e) => e.type.toLowerCase().includes(f)) : events).slice(0, 300);
    fill(box, 
      el('div', { class: 'inline', style: { marginBottom: '12px' } }, filter, btn(paused ? 'Resume live' : 'Pause live', () => { paused = !paused; renderEvents(); }, 'small'), el('span', { class: 'muted' }, `${list.length} shown`)),
      list.length ? el('table', { class: 'data' }, el('thead', {}, el('tr', {}, el('th', {}, 'Time'), el('th', {}, 'Event'), el('th', {}, 'Detail'), el('th', {}, 'From'))), el('tbody', {}, list.map(evRow)))
        : empty('No events yet.'));
  }
  async function loadEvents() {
    try {
      const h = await ctx.core('health');
      const list = await ctx.core('event.list', { since: Math.max(0, (h.event_seq || 0) - 500), limit: 500 });
      events = list.reverse();
    } catch (e) { fill(box, empty('The core is not available.', e.message)); return; }
    if (alive && tab === 'events') renderEvents();
  }
  async function loadJournal() {
    let list;
    try { list = await ctx.core('journal.list', { limit: 1000 }); } catch (e) { fill(box, empty('The core is not available.', e.message)); return; }
    if (!alive || tab !== 'journal') return;
    const recent = list.slice(-200).reverse();
    fill(box, recent.length ? el('table', { class: 'data' },
      el('thead', {}, el('tr', {}, el('th', {}, 'When'), el('th', {}, 'Action'), el('th', {}, 'Status'), el('th', {}, 'Attempts'))),
      el('tbody', {}, recent.map((a) => el('tr', { class: a.task_id ? 'clickable' : '', onclick: a.task_id ? () => ctx.showReceipt(a.task_id) : null },
        el('td', { class: 'muted', style: { whiteSpace: 'nowrap' } }, when(a.updated_at)),
        el('td', {}, el('div', {}, clip(a.intent?.summary || a.intent?.description || a.kind, 140)), el('div', { class: 'muted', style: { fontSize: 'var(--t-sm)' } }, [a.kind, a.consequential ? 'consequential' : '', a.error ? clip(a.error, 100) : ''].filter(Boolean).join(', '))),
        el('td', {}, chip(a.status, SIDE[a.status] || '')), el('td', { class: 'num' }, a.attempts)))))
      : empty('No side effects journaled yet.', 'Every action that changes something outside Operator is written here before it runs, so a crash can never repeat it.'));
  }
  function renderTabs() {
    fill(tabs, ...[['events', 'Events'], ['journal', 'Side effects']].map(([id, l]) => el('button', { type: 'button', role: 'tab', 'aria-selected': String(id === tab), onclick: () => { tab = id; renderTabs(); (tab === 'events' ? loadEvents : loadJournal)(); } }, l)));
  }
  filter.addEventListener('input', renderEvents);
  view.append(el('div', { class: 'view-body' }, head('Activity', 'Everything the daemon records, as it happens. Select a row to open the task\'s receipt.'), section('', [tabs, box])));
  renderTabs();
  await loadEvents();
  const off = ctx.subscribe((e) => {
    if (e.kind !== 'core' || !e.data?.type || tab !== 'events' || paused) return;
    events.unshift(e.data);
    if (events.length > 1000) events.length = 1000;
    renderEvents();
  });
  return { unmount() { alive = false; off(); } };
}
