// Knowledge: what Operator remembers (searchable, correctable, forgettable) and what it knows
// about the owner's world (people, courses, projects, goals), from the daemon's stores.
import { el, fill, btn, chip, row, empty, section, head, act, when, clip, plural, confirmSheet } from '../ui.js';

const TYPES = ['person', 'goal', 'project', 'course', 'organization', 'preference', 'skill', 'interest', 'circumstance'];
const PRED = { goal: 'has_goal', skill: 'has_skill', interest: 'interested_in', preference: 'prefers', circumstance: 'has_circumstance', course: 'takes', project: 'works_on', organization: 'member_of' };

export async function mount(view, ctx, opts = {}) {
  const { openDrawer, closeDrawer } = await import('../ui.js');
  const q = el('input', { class: 'field', type: 'search', placeholder: 'Search memories', value: opts.query || '', style: { height: '34px', fontSize: 'var(--t-md)' } });
  const results = el('div'), stats = el('div'), world = el('div'), worldQ = el('input', { class: 'field', type: 'search', placeholder: 'Search people, courses, projects' });
  let alive = true;

  function correct(m) {
    const text = el('textarea', { class: 'field', rows: 4, value: m.content });
    openDrawer('Correct a memory', [el('p', { class: 'soft' }, 'The old version is kept as superseded, so Operator knows it changed.'), text,
      el('div', { class: 'inline' }, btn('Save correction', async () => { if (await act(() => ctx.core('memory.correct', { id: m.id, content: text.value.trim() }), 'Corrected')) { closeDrawer(); search(); } }, 'primary'), btn('Cancel', closeDrawer, 'ghost'))]);
  }
  async function forget(m) {
    if (!await confirmSheet('Forget this memory?', clip(m.content, 300), 'Forget', true)) return;
    await act(() => ctx.core('memory.forget', { id: m.id }), 'Forgotten');
    search();
  }
  async function search() {
    const text = q.value.trim();
    const list = await ctx.core('memory.search', { query: text, limit: text ? 40 : 25 }).catch((e) => e);
    if (!alive) return;
    if (list instanceof Error) { fill(results, empty('The core is not available.', list.message)); return; }
    fill(results, list.length ? el('div', { class: 'rows' }, list.map((m) => row({
      lead: chip(m.type), title: clip(m.content, 180), sub: [m.source, m.confidence < 0.6 ? 'low confidence' : '', m.uses ? `used ${plural(m.uses, 'time')}` : ''].filter(Boolean).join(', '),
      meta: [when(m.observed_at || m.created_at)],
      onopen: () => openDrawer('Memory', [el('p', {}, m.content), el('dl', {}, ['Type', m.type, 'Source', m.source, 'Confidence', `${Math.round(m.confidence * 100)}%`, 'Seen', when(m.observed_at), 'Used', plural(m.uses || 0, 'time')]
        .reduce((a, x, i, all) => (i % 2 ? a : [...a, el('dt', {}, x), el('dd', {}, all[i + 1])]), [])),
        el('div', { class: 'inline' }, btn('Correct', () => correct(m)), btn('Forget', () => forget(m), 'danger'))]),
      menu: () => [{ label: 'Correct', run: () => correct(m) }, { label: 'Copy', run: () => navigator.clipboard?.writeText(m.content) }, '-', { label: 'Forget', danger: true, run: () => forget(m) }],
    }))) : empty(text ? 'Nothing matches.' : 'No memories yet.', text ? '' : 'Operator remembers what it learns while working, and what you tell it.'));
  }
  async function renderStats() {
    const s = await ctx.core('memory.stats').catch(() => null);
    if (!s || !alive) return;
    const active = s.filter((x) => x.status === 'active');
    const by = {};
    for (const x of active) by[x.type] = (by[x.type] || 0) + x.count;
    const total = Object.values(by).reduce((a, b) => a + b, 0);
    fill(stats, el('table', { class: 'data' }, el('tbody', {}, Object.entries(by).sort((a, b) => b[1] - a[1]).map(([k, v]) => el('tr', {}, el('td', {}, k), el('td', { class: 'num' }, v.toLocaleString()))),
      el('tr', {}, el('td', {}, el('b', {}, 'Active memories')), el('td', { class: 'num' }, el('b', {}, total.toLocaleString()))))));
  }
  async function renderWorld() {
    const text = worldQ.value.trim();
    let rows, counts = null;
    try {
      if (text) rows = await ctx.core('world.search', { query: text, limit: 30 });
      else { const o = await ctx.core('world.overview', { per_type: 5 }); counts = o; rows = Object.values(o.top).flat().sort((a, b) => b.importance - a.importance).slice(0, 30); }
    } catch (e) { fill(world, empty('The core is not available.', e.message)); return; }
    if (!alive) return;
    fill(world, 
      counts ? el('p', { class: 'muted', style: { marginTop: 0 } }, Object.entries(counts.counts).map(([k, v]) => `${v} ${k}${v === 1 ? '' : 's'}`).join(', ') + (counts.relations ? `, ${counts.relations} connections` : '') || 'Operator does not know much about you yet.') : null,
      rows.length ? el('div', { class: 'rows' }, rows.map((e) => row({
        lead: chip(e.type), title: e.name, sub: [e.owner_confirmed ? 'confirmed by you' : e.source, e.summary || ''].filter(Boolean).join(', '),
        menu: () => [{ label: 'Forget', danger: true, run: async () => { if (await confirmSheet(`Forget ${e.name}?`, 'Operator removes it and its connections from what it knows about you.', 'Forget', true)) act(() => ctx.core('world.forget', { id: e.id }), 'Forgotten').then(renderWorld); } }],
        meta: [btn('Forget', async () => { if (await confirmSheet(`Forget ${e.name}?`, 'Operator removes it and its connections from what it knows about you.', 'Forget', true)) act(() => ctx.core('world.forget', { id: e.id }), 'Forgotten').then(renderWorld); }, 'ghost small')],
      }))) : empty(text ? 'Nothing found.' : 'Nothing yet.', text ? '' : 'Connect Canvas, Gmail, GitHub or a calendar, or tell Operator about yourself below.'),
      tellForm());
  }
  function tellForm() {
    const type = el('select', { class: 'field', style: { width: 'auto' } }, TYPES.map((t) => el('option', { value: t }, t)));
    const name = el('input', { class: 'field', type: 'text', placeholder: 'Name, for example "CS 341" or "Run a half marathon"' });
    const summary = el('input', { class: 'field', type: 'text', placeholder: 'Details (optional)' });
    const add = async () => {
      if (!name.value.trim()) { name.focus(); return; }
      const t = type.value;
      const r = await act(() => ctx.core('world.upsert', { type: t, name: name.value.trim(), summary: summary.value.trim() || undefined, importance: 0.8,
        relations: t === 'person' ? [] : [{ predicate: PRED[t] || 'related_to', direction: 'in', to: { type: 'person', key: 'me', name: 'Me' } }] }), 'Operator will remember that');
      if (r) { name.value = ''; summary.value = ''; renderWorld(); }
    };
    return el('div', { class: 'inline', style: { marginTop: '12px', flexWrap: 'nowrap' } }, type, name, summary, btn('Tell Operator', add, 'small'));
  }

  let t1 = null, t2 = null;
  q.addEventListener('input', () => { clearTimeout(t1); t1 = setTimeout(search, 250); });
  worldQ.addEventListener('input', () => { clearTimeout(t2); t2 = setTimeout(renderWorld, 300); });
  view.append(el('div', { class: 'view-body' },
    head('Knowledge', 'Everything Operator remembers lives in one local database on this computer. Correct anything that is wrong; forget anything you do not want kept.'),
    q, el('div', { class: 'cols', style: { gridTemplateColumns: 'minmax(0, 2fr) minmax(240px, 1fr)' } }, section('Memories', results), section('By type', stats)),
    section('Your world', [worldQ, el('div', { style: { height: '8px' } }), world])));
  await Promise.all([search(), renderStats(), renderWorld()]);
  return { unmount() { alive = false; }, focus: (o) => { if (o?.query) { q.value = o.query; search(); } q.focus(); } };
}
