// Small DOM and formatting helpers shared by the sections. Text always goes in as text nodes.

export function el(tag, attrs = {}, ...children) {
  const n = document.createElementNS(SVG_TAGS.has(tag) ? 'http://www.w3.org/2000/svg' : 'http://www.w3.org/1999/xhtml', tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') n.setAttribute('class', v);
    else if (k === 'style' && typeof v === 'object') for (const [p, x] of Object.entries(v)) { if (p.startsWith('--')) n.style.setProperty(p, String(x)); else n.style[p] = x; }
    else if (k === 'dataset') Object.assign(n.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
    else if (k === 'value' && 'value' in n) n.value = v;
    else if (k === 'checked' && 'checked' in n) n.checked = Boolean(v);
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) if (c !== null && c !== undefined && c !== false) n.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return n;
}
// replaceChildren() writes null and false out as text; fill() drops them like el() does.
export function fill(node, ...children) {
  node.replaceChildren(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false).map((c) => (c instanceof Node ? c : document.createTextNode(String(c)))));
  return node;
}
const SVG_TAGS = new Set(['svg', 'path', 'circle', 'g', 'defs', 'linearGradient', 'stop', 'line', 'rect', 'title', 'polyline']);

export const $ = (sel, root = document) => root.querySelector(sel);
export const btn = (label, onclick, cls = '', attrs = {}) => el('button', { type: 'button', class: `btn ${cls}`.trim(), onclick, ...attrs }, label);
export const chip = (text, tone = '') => el('span', { class: `chip ${tone}`.trim() }, text);
export const empty = (strong, rest = '') => el('p', { class: 'empty' }, strong ? el('b', {}, strong) : null, strong && rest ? ' ' : '', rest);

// ------------------------------------------------------------------------------- formatting

export function when(ms) {
  if (!ms) return '';
  const d = new Date(ms), now = new Date();
  const diff = Date.now() - ms;
  if (diff >= 0 && diff < 45_000) return 'just now';
  if (diff >= 0 && diff < 3_600_000) return `${Math.round(diff / 60_000)} min ago`;
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'yesterday ' + d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toLocaleDateString([], { month: 'short', day: 'numeric', ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) });
}
export const clock = (ms) => (ms ? new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' }) : '');
export function duration(ms) {
  if (ms == null || !Number.isFinite(ms)) return null;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${String(s % 60).padStart(2, '0')} s`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}
export const money = (x) => (x == null ? null : x < 0.01 && x > 0 ? '<$0.01' : `$${x.toFixed(x >= 100 ? 0 : 2)}`);
export const pct = (x) => (x == null || !Number.isFinite(x) ? null : `${Math.round(x * 100)}%`);
export const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
export const clip = (s, n = 160) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export function describeSchedule(s) {
  if (!s) return 'No schedule';
  if (s.once) return `Once, ${new Date(s.once).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
  if (s.every_minutes) { const m = s.every_minutes; return m % 1440 === 0 ? `Every ${plural(m / 1440, 'day')}` : m % 60 === 0 ? `Every ${m === 60 ? 'hour' : plural(m / 60, 'hour')}` : `Every ${m} minutes`; }
  if (s.daily) {
    const [h, mm] = s.daily.split(':').map(Number);
    const t = new Date(2000, 0, 1, h, mm).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const d = s.days?.length ? (s.days.join() === '1,2,3,4,5' ? 'Weekdays' : s.days.join() === '0,6' ? 'Weekends' : s.days.map((x) => DAYS[x]).join(', ')) : 'Every day';
    return `${d} at ${t}`;
  }
  if (s.cron) return `Cron ${s.cron}`;
  return 'Custom';
}

export const KIND = { research: 'Research', api: 'Tools', communication: 'Communication', development: 'Development', browser: 'Browser', desktop: 'Desktop', ask: 'Question' };
export const STATUS_TONE = { running: 'gilt', leased: 'gilt', queued: '', waiting: 'wait', completed: 'ok', failed: 'bad', cancelled: '', blocked: 'wait' };
export const STATUS_TEXT = { running: 'Working', leased: 'Starting', queued: 'Queued', waiting: 'Needs you', completed: 'Done', failed: 'Failed', cancelled: 'Cancelled', blocked: 'Blocked' };

// ------------------------------------------------------------------------------- feedback

export function toast(text, tone = '') {
  const box = $('#toasts');
  const t = el('div', { class: `toast ${tone}`.trim() }, text);
  box.append(t);
  setTimeout(() => t.remove(), tone === 'bad' ? 7000 : 3500);
  return t;
}

/** Runs an action, reports its result in the toast area, and returns its value (or null). */
export async function act(fn, done) {
  try {
    const r = await fn();
    if (done) toast(done);
    return r ?? true;
  } catch (e) {
    toast(e.message || String(e), 'bad');
    return null;
  }
}

/** A confirmation in the interface's own sheet (window.confirm is not available in every webview). */
export function confirmSheet(title, body, okLabel = 'Confirm', danger = false) {
  return new Promise((resolve) => {
    // Resolve before closing: closing runs onClose, which would otherwise settle the promise as a cancel.
    const close = (v) => { resolve(v); closeDrawer(); };
    openDrawer(title, [
      el('p', { class: 'soft' }, body),
      el('div', { class: 'inline' }, btn(okLabel, () => close(true), danger ? 'danger' : 'primary'), btn('Cancel', () => close(false), 'ghost')),
    ], { onClose: () => resolve(false) });
  });
}

// ------------------------------------------------------------------------------- drawer

let drawerClose = null, drawerReturn = null;
export function openDrawer(title, content, { onClose } = {}) {
  const d = $('#drawer');
  drawerReturn = document.activeElement;
  $('#drawer-title').textContent = title;
  fill($('#drawer-body'), content);
  drawerClose = onClose || null;
  d.hidden = false;
  requestAnimationFrame(() => { d.classList.add('open'); $('#scrim').classList.add('open'); d.querySelector('button, input, select, textarea, [tabindex]')?.focus(); });
}
export function closeDrawer() {
  const d = $('#drawer');
  if (d.hidden) return;
  d.classList.remove('open');
  $('#scrim').classList.remove('open');
  const fn = drawerClose; drawerClose = null;
  setTimeout(() => { if (!d.classList.contains('open')) d.hidden = true; }, 240);
  fn?.();
  drawerReturn?.focus?.();
}
export const drawerOpen = () => !$('#drawer').hidden;

// ------------------------------------------------------------------------------- context menus

let menuEl = null;
export function contextMenu(x, y, items) {
  closeMenu();
  menuEl = el('div', { class: 'menu', role: 'menu' }, items.filter(Boolean).map((it) => it === '-'
    ? el('hr')
    : el('button', { type: 'button', role: 'menuitem', class: it.danger ? 'danger' : '', onclick: () => { closeMenu(); it.run(); } }, it.label)));
  document.body.append(menuEl);
  const r = menuEl.getBoundingClientRect();
  menuEl.style.left = `${Math.min(x, innerWidth - r.width - 8)}px`;
  menuEl.style.top = `${Math.min(y, innerHeight - r.height - 8)}px`;
  menuEl.querySelector('button')?.focus();
  menuEl.addEventListener('keydown', (e) => {
    const bs = [...menuEl.querySelectorAll('button')];
    const i = bs.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); bs[(i + 1) % bs.length].focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); bs[(i - 1 + bs.length) % bs.length].focus(); }
    if (e.key === 'Escape') closeMenu();
  });
}
export function closeMenu() { menuEl?.remove(); menuEl = null; }
addEventListener('pointerdown', (e) => { if (menuEl && !menuEl.contains(e.target)) closeMenu(); });
addEventListener('blur', closeMenu);

/** Gives a row a context menu (right click, or Shift+F10 / the menu key when focused). */
export function withMenu(node, items) {
  node.addEventListener('contextmenu', (e) => { e.preventDefault(); contextMenu(e.clientX, e.clientY, items()); });
  node.addEventListener('keydown', (e) => {
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      const r = node.getBoundingClientRect();
      contextMenu(r.left + 24, r.bottom - 4, items());
    }
  });
  return node;
}

/** A focusable, clickable ruled row. */
export function row({ lead = null, title, sub = '', meta = [], onopen, menu, attrs = {} }) {
  const n = el('div', { class: `row${onopen ? ' clickable' : ''}`, tabindex: onopen || menu ? 0 : null, role: onopen ? 'button' : null, ...attrs },
    lead ?? el('span'),
    el('div', { class: 'title' }, el('b', {}, title), sub ? el('span', {}, sub) : null),
    el('div', { class: 'meta' }, meta));
  if (onopen) {
    n.addEventListener('click', (e) => { if (!e.target.closest('button, a, input, select')) onopen(); });
    n.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target === n) onopen(); });
  }
  if (menu) withMenu(n, menu);
  return n;
}

export const dot = (tone) => el('span', { class: `dot ${tone || ''}`.trim(), 'aria-hidden': 'true' });

/** A small line chart of a numeric series (no axes; the figure beside it carries the value). */
export function spark(values, { label = '' } = {}) {
  const v = values.filter((x) => Number.isFinite(x));
  if (v.length < 2) return el('span', { class: 'muted' }, 'Collecting samples');
  const max = Math.max(...v, 1e-9), w = 200, h = 36;
  const pts = v.map((x, i) => [i / (v.length - 1) * w, h - 2 - (x / max) * (h - 6)]);
  const d = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');
  return el('svg', { class: 'spark', viewBox: `0 0 ${w} ${h}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': label },
    el('path', { class: 'area', d: `${d}L${w},${h}L0,${h}Z` }), el('path', { class: 'line', d }));
}

export function figure(value, label, { unit = '', note = '' } = {}) {
  return el('div', { class: 'figure' },
    el('div', { class: 'v' }, value == null ? el('span', { class: 'unknown' }, 'Not recorded') : [String(value), unit ? el('small', {}, unit) : null]),
    el('div', { class: 'k' }, label, note ? [' ', el('em', {}, note)] : null));
}

export function section(title, body, { sub = '', right = null, id } = {}) {
  return el('section', { class: 'block', id }, el('h2', {}, title, sub ? el('small', {}, sub) : null, right ? el('span', { class: 'right' }, right) : null), body);
}

export function head(title, intro, actions = []) {
  return el('div', { class: 'view-head' }, el('div', {}, el('h1', {}, title), intro ? el('p', {}, intro) : null), actions.length ? el('div', { class: 'actions' }, actions) : null);
}
