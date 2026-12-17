// The workspace shell: navigation, the search palette, themes, the global stop, receipts, and the
// event stream that keeps each section live. Sections live in ./sections and read real data only.
import { rpc, core, native, on, connected, platform } from './bridge.js';
import { el, fill, $, btn, toast, act, openDrawer, closeDrawer, drawerOpen, closeMenu, when, clock, duration, money, KIND, STATUS_TEXT, STATUS_TONE, chip, clip, confirmSheet } from './ui.js';

const ICON = {
  overview: 'M3 12a9 9 0 1 0 9-9M12 3v4M21 12h-4',
  command: 'M5 7l5 5-5 5M12 17h7',
  autopilot: 'M4 5h16v11H4zM9 20h6M12 16v4',
  agents: 'M8 8a3 3 0 1 0 0-.01M16 9a2.5 2.5 0 1 0 0-.01M3 19c.6-3 2.6-5 5-5s4.4 2 5 5M14 14.5c2.4-.4 4.6 1.2 5.5 4.5',
  automations: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4',
  life: 'M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z',
  knowledge: 'M5 4h10l4 4v12H5zM15 4v4h4M8 12h8M8 16h6',
  skills: 'M12 3l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.4 6.8 19.1l1-5.8L3.5 9.2l5.9-.9z',
  connections: 'M9 15l6-6M8 11l-2 2a3 3 0 0 0 4.2 4.2l2-2M16 13l2-2a3 3 0 0 0-4.2-4.2l-2 2',
  health: 'M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6zM9 12l2 2 4-4',
  activity: 'M3 12h4l3-7 4 14 3-7h4',
  settings: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM19 12l2-1-1-3-2 .3-1.4-1.4.3-2-3-1-1 2h-1.8l-1-2-3 1 .3 2L6 7.3 4 7 3 10l2 1v2l-2 1 1 3 2-.3 1.4 1.4-.3 2 3 1 1-2h1.8l1 2 3-1-.3-2 1.4-1.4 2 .3 1-3-2-1z',
};
export const SECTIONS = [
  ['overview', 'Overview'], ['command', 'Command'], ['autopilot', 'Autopilot'], ['agents', 'Agents'], ['automations', 'Automations'],
  ['life', 'Life'], ['knowledge', 'Knowledge'], ['skills', 'Skills'], ['connections', 'Connections'], ['health', 'Health'], ['activity', 'Activity'], ['settings', 'Settings'],
];
const LABEL = Object.fromEntries(SECTIONS);
const mac = platform === 'macos';
document.body.classList.add(`platform-${platform}`);

// --------------------------------------------------------------------------------- state

export const state = {
  info: null, settings: null, halted: false, haltReason: '', host: connected ? 'starting' : 'absent',
  counts: { approvals: 0, running: 0, waiting: 0 }, browser: null, ready: false,
};
const listeners = new Set();
/** Sections subscribe to the event stream for as long as they are shown. */
export function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function dispatch(ev) { for (const fn of [...listeners]) { try { fn(ev); } catch (e) { console.error(e); } } }

// --------------------------------------------------------------------------------- themes

const systemDark = matchMedia('(prefers-color-scheme: dark)');
export function applyTheme(theme = state.settings?.theme || 'obsidian') {
  const t = theme === 'system' ? (systemDark.matches ? 'obsidian' : 'light') : theme;
  document.documentElement.dataset.theme = t;
  document.documentElement.classList.toggle('reduce-motion', Boolean(state.settings?.reduceMotion));
}
systemDark.addEventListener('change', () => applyTheme());

/** Shows an accelerator ("Alt+Shift+Space") the way the platform writes it. */
export function prettyKeys(accel = '') {
  if (!accel) return 'Not set';
  const map = mac ? { Alt: '⌥', Option: '⌥', Shift: '⇧', Super: '⌘', Command: '⌘', Cmd: '⌘', CmdOrCtrl: '⌘', Control: '⌃', Ctrl: '⌃' }
    : { Super: 'Super', CmdOrCtrl: 'Ctrl', Command: 'Super', Cmd: 'Super', Option: 'Alt' };
  return accel.split('+').map((k) => map[k] ?? k).join(mac ? '' : '+');
}

// --------------------------------------------------------------------------------- navigation

const nav = $('#nav');
for (const [i, [id, label]] of SECTIONS.entries()) {
  if (id === 'settings') nav.append(el('div', { class: 'gap' }));
  // ⌘1–⌘9 and ⌘0 for the first ten sections, ⌘, for Settings; the rest by click or the palette.
  const key = id === 'settings' ? (mac ? '⌘,' : 'Ctrl+,') : i < 9 ? `${mac ? '⌘' : 'Ctrl+'}${i + 1}` : i === 9 ? `${mac ? '⌘' : 'Ctrl+'}0` : null;
  nav.append(el('a', { href: `#${id}`, dataset: { section: id }, title: key ? `${label} (${key})` : label },
    el('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' }, el('path', { d: ICON[id] })),
    el('span', {}, label), el('span', { class: 'count', hidden: true, dataset: { count: id } })));
}

let current = null, mounted = null, mountSeq = 0;
export async function navigate(id, opts = {}) {
  if (!LABEL[id]) id = 'overview';
  if (current === id && !opts.force) { mounted?.focus?.(opts); return; }
  current = id;
  if (location.hash !== `#${id}`) history.replaceState(null, '', `#${id}`);
  for (const a of nav.querySelectorAll('a')) a.toggleAttribute('aria-current', a.dataset.section === id) || a.removeAttribute('aria-current');
  nav.querySelector(`a[data-section="${id}"]`)?.setAttribute('aria-current', 'page');
  $('#crumb').textContent = LABEL[id];
  document.title = `${LABEL[id]} · Operator`;
  const seq = ++mountSeq;
  try { mounted?.unmount?.(); } catch {}
  mounted = null;
  const view = $('#view');
  fill(view);
  view.scrollTop = 0;
  try {
    const mod = await import(`./sections/${id}.js`);
    if (seq !== mountSeq) return;
    mounted = await mod.mount(view, ctx, opts) || {};
    if (seq !== mountSeq) { mounted.unmount?.(); return; }
    if (!opts.keepFocus) view.focus({ preventScroll: true });
  } catch (e) {
    if (seq === mountSeq) fill(view, el('p', { class: 'empty' }, el('b', {}, `${LABEL[id]} could not open.`), ' ', e.message));
  }
}
nav.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-section]');
  if (!a) return;
  e.preventDefault();
  navigate(a.dataset.section);
});
addEventListener('hashchange', () => navigate(location.hash.slice(1)));

function setCount(id, n, quiet = false) {
  const c = nav.querySelector(`[data-count="${id}"]`);
  if (!c) return;
  c.hidden = !n;
  c.textContent = n > 99 ? '99+' : String(n || '');
  c.classList.toggle('quiet', quiet);
}

// --------------------------------------------------------------------------------- receipts

/** The execution receipt of one task: what was asked, what happened, what was verified, measured cost. */
export async function showReceipt(id) {
  openDrawer('Receipt', el('p', { class: 'muted' }, 'Reading the journal'));
  let r;
  try { r = await rpc('receipt.get', { id }); } catch (e) { openDrawer('Receipt', el('p', { class: 'empty' }, e.message)); return; }
  const m = r.measured || {};
  const tone = { verified: 'ok', reported: 'gilt', failed: 'bad', unverified: 'wait', running: 'gilt', waiting: 'wait', cancelled: '' }[r.outcome] || '';
  const dl = (pairs) => el('dl', {}, pairs.filter(([, v]) => v !== undefined && v !== '').flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v ?? el('span', { class: 'unknown' }, 'Not recorded'))]));
  const live = ['queued', 'running', 'waiting', 'leased'].includes(r.status);
  openDrawer('Receipt', [
    el('div', {}, el('p', { style: { margin: '0 0 8px', fontSize: 'var(--t-md)' } }, r.goal), el('div', { class: 'inline' }, chip(r.outcome_text, tone), chip(KIND[r.kind] || r.kind))),
    dl([
      ['Asked', when(r.created_at)], ['Started', r.started_at ? when(r.started_at) : null], ['Finished', r.finished_at ? when(r.finished_at) : live ? 'Still running' : null],
      ['Took', duration(r.duration_ms)], ['Attempts', r.attempts != null ? `${r.attempts}` : null], ['Deadline', r.deadline ? when(r.deadline) : ''],
    ]),
    r.result?.summary || r.error ? el('div', {}, el('h3', { class: 'soft', style: { font: '500 var(--t-base) var(--font-ui)', margin: '0 0 6px' } }, r.error ? 'Error' : 'Result'), el('p', { class: 'answer' }, r.error || r.result.summary)) : null,
    el('div', {}, el('h3', { class: 'soft', style: { font: '500 var(--t-base) var(--font-ui)', margin: '0 0 6px' } }, 'Measured'),
      dl([['Model calls', String(m.model_calls ?? 0)], ['Model cost', money(m.cost_usd)],
        ['Tokens', m.input_tokens != null || m.output_tokens != null ? `${(m.input_tokens ?? 0).toLocaleString()} in, ${(m.output_tokens ?? 0).toLocaleString()} out` : null],
        ['Model time', duration(m.model_latency_ms)], ['Models', m.models?.length ? m.models.join(', ') : '']]),
      el('p', { class: 'muted', style: { margin: '6px 0 0', fontSize: 'var(--t-sm)' } }, 'Recorded by the daemon as the work ran. Missing values were not recorded; nothing here is estimated.')),
    el('div', {}, el('h3', { class: 'soft', style: { font: '500 var(--t-base) var(--font-ui)', margin: '0 0 6px' } }, `Side effects (${r.side_effects.total})`),
      r.actions.length ? el('div', { class: 'rows' }, r.actions.map((a) => el('div', { class: 'row' },
        chip(a.verified ? 'Verified' : a.status, a.verified ? 'ok' : a.status === 'failed' ? 'bad' : a.status === 'uncertain' ? 'wait' : ''),
        el('div', { class: 'title' }, el('b', {}, a.summary || a.kind), el('span', {}, [a.kind, a.consequential ? 'consequential' : ''].filter(Boolean).join(', '))),
        el('div', { class: 'meta' }, when(a.at))))) : el('p', { class: 'muted' }, 'No journaled side effects.')),
    r.approvals.length ? el('div', {}, el('h3', { class: 'soft', style: { font: '500 var(--t-base) var(--font-ui)', margin: '0 0 6px' } }, 'Approvals'),
      el('div', { class: 'rows' }, r.approvals.map((a) => el('div', { class: 'row' }, chip(a.type === 'approval.requested' ? 'Asked' : a.approved ? 'Approved' : 'Declined', a.type === 'approval.requested' ? 'wait' : a.approved ? 'ok' : 'bad'),
        el('div', { class: 'title' }, el('b', {}, a.summary || 'Approval')), el('div', { class: 'meta' }, when(a.at)))))) : null,
    r.timeline?.length ? el('details', {}, el('summary', { class: 'soft' }, `Timeline (${r.timeline.length} events)`),
      el('div', { class: 'stream', style: { marginTop: '8px' } }, r.timeline.map((e) => el('div', { class: 'item' }, el('div', { class: 'when' }, clock(e.at)), e.type)))) : null,
    live ? el('div', { class: 'inline' }, btn('Cancel task', () => act(() => core('task.cancel', { id: r.id }), 'Cancelling').then(closeDrawer), 'danger')) : null,
    el('p', { class: 'code' }, r.id),
  ]);
}

// --------------------------------------------------------------------------------- palette

const palette = $('#palette'), pin = $('#palette-input'), plist = $('#palette-list');
let pitems = [], psel = 0, psearch = 0;
const ACTIONS = () => [
  { label: state.halted ? 'Resume Operator' : 'Stop every agent now', kind: 'Action', run: () => toggleStop() },
  { label: 'Open the command window', kind: 'Action', run: () => native('command_window', { open: true }) },
  { label: 'Check for updates', kind: 'Action', run: () => act(() => rpc('update', { kind: 'check' }), 'Checking for updates') },
  { label: 'Connect Chrome', kind: 'Action', run: () => navigate('connections', { action: 'connect-chrome', force: true }) },
  { label: 'Repair Chrome Connection', kind: 'Action', run: () => navigate('connections', { action: 'repair-chrome', force: true }) },
  { label: 'Open Health', kind: 'Action', run: () => navigate('health') },
  { label: 'Repair All', kind: 'Action', run: () => navigate('health', { action: 'repair-all' }) },
  { label: 'Export a diagnostic report', kind: 'Action', run: () => navigate('health', { action: 'export' }) },
  { label: 'Show the separate agent browser', kind: 'Action', run: () => act(() => rpc('browser.show'), 'Browser shown') },
  { label: 'New window', kind: 'Action', run: () => native('open_window', {}) },
  { label: 'Theme: obsidian', kind: 'Theme', run: () => setTheme('obsidian') },
  { label: 'Theme: dark', kind: 'Theme', run: () => setTheme('dark') },
  { label: 'Theme: light', kind: 'Theme', run: () => setTheme('light') },
];
async function setTheme(theme) {
  state.settings = { ...(state.settings || {}), theme };
  applyTheme(theme);
  if (connected) await act(() => rpc('settings.set', { theme }));
}
function renderPalette() {
  fill(plist, ...pitems.map((it, i) => el('li', { role: 'option', id: `p-${i}`, 'aria-selected': String(i === psel), onclick: () => runItem(i), onmousemove: () => { if (psel !== i) { psel = i; renderPalette(); } } },
    el('span', {}, it.label), el('span', { class: 'kind' }, it.kind))));
  pin.setAttribute('aria-activedescendant', pitems.length ? `p-${psel}` : '');
  plist.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
}
function filterPalette() {
  const q = pin.value.trim().toLowerCase();
  const base = [...SECTIONS.map(([id, label]) => ({ label, kind: 'Section', run: () => navigate(id) })), ...ACTIONS()];
  pitems = q ? base.filter((x) => x.label.toLowerCase().includes(q)) : base;
  psel = 0;
  renderPalette();
  const seq = ++psearch;
  if (q.length >= 3 && connected) {
    setTimeout(async () => {
      if (seq !== psearch) return;
      const hits = await core('memory.search', { query: q, limit: 6 }).catch(() => []);
      if (seq !== psearch || !hits?.length) return;
      pitems = [...pitems, ...hits.map((h) => ({ label: clip(h.content, 90), kind: 'Memory', run: () => navigate('knowledge', { query: q, force: current === 'knowledge' }) }))];
      renderPalette();
    }, 180);
  }
}
function runItem(i) { const it = pitems[i]; closePalette(); it?.run(); }
export function openPalette() { closeMenu(); palette.hidden = false; pin.value = ''; filterPalette(); pin.focus(); }
function closePalette() { palette.hidden = true; }
pin.addEventListener('input', filterPalette);
pin.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') { e.preventDefault(); psel = Math.min(pitems.length - 1, psel + 1); renderPalette(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); psel = Math.max(0, psel - 1); renderPalette(); }
  else if (e.key === 'Enter') { e.preventDefault(); runItem(psel); }
  else if (e.key === 'Escape') { e.preventDefault(); closePalette(); }
});
palette.addEventListener('focusout', (e) => { if (!palette.contains(e.relatedTarget)) setTimeout(() => { if (!palette.contains(document.activeElement)) closePalette(); }, 0); });
$('#find').addEventListener('click', openPalette);

// --------------------------------------------------------------------------------- keyboard

addEventListener('keydown', (e) => {
  const mod = mac ? e.metaKey : e.ctrlKey;
  if (e.key === 'Escape') { if (!palette.hidden) closePalette(); else if (drawerOpen()) closeDrawer(); return; }
  if (!mod || e.altKey) return;
  if (e.key === 'k') { e.preventDefault(); palette.hidden ? openPalette() : closePalette(); }
  else if (e.key === ',') { e.preventDefault(); navigate('settings'); }
  else if (/^[0-9]$/.test(e.key) && !e.shiftKey) {
    e.preventDefault();
    const i = e.key === '0' ? 9 : Number(e.key) - 1;
    navigate(SECTIONS[i][0]);
  } else if (e.key === 'Enter' && e.shiftKey) { e.preventDefault(); native('command_window', { open: true }).catch(() => {}); }
});
$('#scrim').addEventListener('click', closeDrawer);
$('#drawer-close').addEventListener('click', closeDrawer);
$('#drawer').addEventListener('keydown', (e) => {
  if (e.key !== 'Tab') return;
  const f = [...$('#drawer').querySelectorAll('button, input, select, textarea, a[href], [tabindex="0"]')].filter((x) => !x.disabled && x.offsetParent);
  if (!f.length) return;
  if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f.at(-1).focus(); }
  else if (!e.shiftKey && document.activeElement === f.at(-1)) { e.preventDefault(); f[0].focus(); }
});

// --------------------------------------------------------------------------------- global stop

async function toggleStop() {
  if (state.halted) {
    const ok = await confirmSheet('Resume Operator?', 'Agents, automations, the intelligence engine and the scheduler start again. Tasks that were stopped resume from their last checkpoint.', 'Resume');
    if (!ok) return;
    await act(() => native('global_stop', { stop: false }));
  } else {
    // Stopping never asks: it must be one press.
    setHalted(true, 'Stopped by you.');
    await act(() => native('global_stop', { stop: true, reason: 'Stopped from the Operator window.' }));
  }
}
$('#stop').addEventListener('click', toggleStop);
$('#open-command').addEventListener('click', () => native('command_window', { open: true }).catch((e) => toast(e.message, 'bad')));

function setHalted(halted, reason = '') {
  state.halted = halted;
  state.haltReason = reason;
  $('#stop-label').textContent = halted ? 'Resume' : 'Stop all';
  $('#stop').title = halted ? 'Resume Operator' : 'Stop every agent now';
  renderBanners();
  renderState();
  dispatch({ kind: 'halted', halted });
}

// --------------------------------------------------------------------------------- banners and status

function renderBanners() {
  const b = [];
  if (state.host === 'absent') b.push(el('div', { class: 'host-banner' }, 'This page is running outside the Operator app, so it has no connection to your agents. Open Operator from Applications.'));
  else if (state.host === 'failed' || state.host === 'restarting') b.push(el('div', { class: 'host-banner' }, state.host === 'restarting' ? 'Operator\'s desktop host stopped and is restarting. Agents in the daemon keep running.' : 'Operator\'s desktop host could not start. The log is in ~/Library/Logs/Operator/host.log.'));
  if (state.halted) b.push(el('div', { class: 'halt-banner', role: 'alert' },
    el('p', {}, el('b', {}, 'Operator is stopped. '), 'No agent, automation or scheduled task will act until you resume. ', state.haltReason ? el('span', { class: 'muted' }, state.haltReason) : null),
    btn('Resume', toggleStop, 'gilt')));
  fill($('#banners'), b);
}

function renderState() {
  const lines = [];
  const coreOk = state.info?.core === 'running';
  lines.push(el('div', { class: 'line' }, el('span', { class: `dot ${state.halted ? 'bad' : coreOk ? 'ok' : state.host === 'starting' ? 'wait' : 'bad'}` }),
    state.halted ? 'Stopped' : coreOk ? (state.counts.running ? `${state.counts.running} working` : 'Ready') : state.host === 'starting' ? 'Starting' : 'Core unavailable'));
  if (state.counts.approvals) lines.push(el('div', { class: 'line' }, el('span', { class: 'dot gilt' }), `${state.counts.approvals} ${state.counts.approvals === 1 ? 'decision' : 'decisions'} waiting`));
  // The owner's Chrome, where browser tasks run (Connections → Connect Chrome sets it up once).
  if (state.chrome) lines.push(el('a', { class: 'line', href: '#connections', style: { color: 'inherit', textDecoration: 'none' }, title: 'Google Chrome, where browser tasks run' },
    el('span', { class: `dot ${state.chrome.connected ? 'ok' : state.chrome.installed ? 'wait' : ''}` }),
    state.chrome.connected ? 'Chrome connected' : state.chrome.installed ? 'Chrome not running' : 'Connect Chrome'));
  // The separate agent browser only when it runs (it is optional since v17.1).
  if (state.browser?.state === 'running') lines.push(el('div', { class: 'line' }, el('span', { class: 'dot ok' }),
    `Separate browser ${state.browser.visible ? 'visible' : 'in background'}`));
  if (state.info?.version) lines.push(el('div', { class: 'line muted' }, `Version ${state.info.version}${state.info.channel && state.info.channel !== 'stable' ? ` (${state.info.channel})` : ''}`));
  fill($('#state'), lines);
  setCount('overview', state.counts.approvals);
  setCount('agents', state.counts.running, true);
  setCount('health', state.health ? state.health.needs : 0);
}

// The Health count: issues that need the owner (Operator's own repairs and notes are not counted).
function noteHealth(h) {
  if (!h?.issues) return;
  state.health = { overall: h.overall, checked_at: h.checked_at, needs: h.issues.filter((i) => !i.automatic && i.severity !== 'info').length };
  renderState();
}

let chromeTimer = null;
async function refreshChrome() {
  if (!connected) return;
  state.chrome = await rpc('chrome.status').catch(() => state.chrome);
  renderState();
}

async function refreshCounts() {
  if (!connected) return;
  const h = await core('health').catch(() => null);
  if (!h) return;
  state.counts = { approvals: h.pending_approvals || 0, running: h.tasks?.running || 0, waiting: h.tasks?.waiting || 0 };
  if (Boolean(h.halted) !== state.halted) setHalted(Boolean(h.halted), state.haltReason);
  renderState();
}

// --------------------------------------------------------------------------------- the event stream

let countTimer = null;
on('event', (msg) => {
  const ev = { kind: msg?.channel, data: msg?.data };
  if (ev.kind === 'core') {
    const t = ev.data?.type || '';
    if (t === 'control.halted') setHalted(true, ev.data?.data?.reason || '');
    else if (t === 'control.resumed') setHalted(false);
    if (/^(task|approval)\./.test(t)) { clearTimeout(countTimer); countTimer = setTimeout(refreshCounts, 250); }
    if (/^endpoint\./.test(t)) { clearTimeout(chromeTimer); chromeTimer = setTimeout(refreshChrome, 300); }
  }
  if (ev.kind === 'health' && ev.data?.issues) noteHealth(ev.data);
  dispatch(ev);
});
on('halted', (p) => { setHalted(Boolean(p?.halted), p?.reason || ''); refreshCounts(); });
on('tray', (p) => { if (typeof p?.running === 'number') { state.counts.running = p.running; renderState(); } });
on('navigate', (p) => { if (p?.section) navigate(p.section, { ...p, force: Boolean(p.tab || p.confirm) }); });
on('menu', (p) => { if (p?.id === 'search') openPalette(); });
on('update', (p) => dispatch({ kind: 'update', data: p }));
on('settings', (s) => { state.settings = s; applyTheme(); updateCommandKey(); dispatch({ kind: 'settings', data: s }); });
on('host', (p) => { state.host = p?.state || 'failed'; renderBanners(); renderState(); });
on('ready', (p) => { state.host = 'ready'; boot(p); });

function updateCommandKey() { $('#command-key').textContent = prettyKeys(state.settings?.shortcuts?.command); }

document.addEventListener('visibilitychange', () => { if (connected) rpc('ui.visible', { visible: !document.hidden }).catch(() => {}); });

// --------------------------------------------------------------------------------- start

export const ctx = { rpc, core, native, on, state, navigate, subscribe, renderState, showReceipt, applyTheme, prettyKeys, refreshCounts, setTheme, sections: SECTIONS,
  STATUS_TEXT, STATUS_TONE };

let booted = false;
async function boot(ready) {
  if (booted) { if (ready?.browser) { state.browser = ready.browser; renderState(); } return; }
  try {
    const [info, settings] = await Promise.all([rpc('app.info'), rpc('settings.get')]);
    booted = true;
    state.info = info;
    state.settings = settings;
    state.host = 'ready';
    if (ready?.browser) state.browser = ready.browser;
    else state.browser = await rpc('browser.status').catch(() => null);
    state.chrome = await rpc('chrome.status').catch(() => null);
    applyTheme();
    updateCommandKey();
    setHalted(Boolean(info.halted));
    await refreshCounts();
    // A light check for the Health count; the engine repeats it every minute and sends changes.
    rpc('health.report').then(noteHealth).catch(() => {});
    rpc('ui.visible', { visible: !document.hidden }).catch(() => {});
    finishBoot();
    navigate(location.hash.slice(1) || 'overview', { force: true });
  } catch (e) {
    $('#boot-text').textContent = 'Waiting for Operator to start';
  }
}
function finishBoot() { $('#boot').classList.add('done'); setTimeout(() => $('#boot').remove(), 700); }

applyTheme('obsidian');
if (!connected) {
  finishBoot();
  renderBanners();
  renderState();
  navigate(location.hash.slice(1) || 'overview', { force: true });
} else {
  boot();
  // The host may still be starting: the ready event calls boot again; until then, retry quietly.
  const retry = setInterval(() => { if (booted) clearInterval(retry); else boot(); }, 1500);
  setInterval(refreshCounts, 30_000);
}
