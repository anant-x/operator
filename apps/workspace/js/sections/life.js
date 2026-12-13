// Life: what changed for the owner, measured (estimates beside what was confirmed), the problems
// Operator is working on, the objectives it keeps, the permissions it asks for, and decisions.
import { el, fill, btn, chip, row, empty, section, head, act, when, clip, plural, figure, confirmSheet, toast } from '../ui.js';

const DAY = 86_400_000;
const AREAS = ['university', 'career', 'communication', 'schedule', 'finance', 'travel', 'development', 'maintenance', 'retrieval', 'opportunity', 'decision', 'workflow', 'life'];
const STATUS = { detected: 'Found', triaged: 'Queued', researching: 'Researching', planned: 'Planned', awaiting_owner: 'Needs you', executing: 'Working', verifying: 'Checking',
  resolved: 'Solved', failed: 'Not solved', dismissed: 'Dismissed', cleared: 'Went away' };
const TONE = { awaiting_owner: 'wait', executing: 'gilt', verifying: 'gilt', resolved: 'ok', failed: 'bad' };
const mins = (m) => (m == null ? null : m >= 90 ? `${(m / 60).toFixed(1)} h` : `${Math.round(m)} min`);
const label = (text, control, hint) => el('label', { class: 'row-field' }, el('span', {}, text, hint ? el('small', {}, hint) : null), control);

function problemDetail(pb, ctx, refresh) {
  const plan = pb.plan || {}, o = plan.option || {};
  const open = !['resolved', 'failed', 'dismissed', 'cleared'].includes(pb.status);
  const dl = [];
  if (pb.detail) dl.push(['What', pb.detail]);
  if (o.title) dl.push(['Plan', `${o.title}${plan.consulted?.length ? ` (consulted ${plan.consulted.map((c) => c.provider).join(', ')})` : ''}`]);
  if (pb.status === 'awaiting_owner' && o.owner) dl.push(['For you', o.owner]);
  if (pb.due_at) dl.push(['Due', when(pb.due_at)]);
  if (pb.occurrences > 1) dl.push(['Came back', plural(pb.occurrences - 1, 'time')]);
  return [
    el('div', { class: 'inline' }, chip(STATUS[pb.status] || pb.status, TONE[pb.status] || ''), pb.module ? chip(pb.module) : null),
    el('dl', {}, dl.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)])),
    pb.verification?.results ? el('div', {}, el('h3', { class: 'soft', style: { font: '500 var(--t-base) var(--font-ui)' } }, 'Independent checks'),
      el('div', { class: 'rows' }, pb.verification.results.map((r) => el('div', { class: 'row' }, chip(r.ok ? 'Passed' : 'Failed', r.ok ? 'ok' : 'bad'), el('div', { class: 'title' }, el('b', {}, r.check), el('span', {}, r.detail || '')), el('span'))))) : null,
    plan.failures?.length ? el('div', {}, el('h3', { class: 'soft', style: { font: '500 var(--t-base) var(--font-ui)' } }, 'Tried'), el('ul', {}, plan.failures.map((f) => el('li', {}, `${f.title}: ${f.detail}`)))) : null,
    (pb.history || []).length ? el('div', {}, el('h3', { class: 'soft', style: { font: '500 var(--t-base) var(--font-ui)' } }, 'History'),
      el('div', { class: 'stream' }, pb.history.slice(-12).reverse().map((h) => el('div', { class: 'item' }, el('div', { class: 'when' }, when(h.at)), `${STATUS[h.to] || h.to}${h.note ? `: ${h.note}` : ''}`)))) : null,
    el('div', { class: 'inline' },
      open ? btn('Not needed', () => act(() => ctx.core('problem.dismiss', { id: pb.id, reason: 'not needed' }), 'Operator will leave this alone').then(refresh)) : null,
      !open && pb.status !== 'resolved' ? btn('Try again', () => act(() => ctx.core('problem.reopen', { id: pb.id }), 'Back in the queue').then(refresh)) : null),
  ];
}

export async function mount(view, ctx) {
  const body = el('div', { class: 'view-body' });
  const { openDrawer } = await import('../ui.js');
  let alive = true;

  const problemRow = (pb, refresh) => row({
    lead: chip(STATUS[pb.status] || pb.status, TONE[pb.status] || ''), title: pb.title,
    sub: [pb.module, pb.plan?.option?.title ? `Plan: ${pb.plan.option.title}` : pb.detail].filter(Boolean).join(': ').slice(0, 200),
    meta: [pb.due_at ? `due ${when(pb.due_at)}` : when(pb.updated_at || pb.created_at)],
    onopen: () => openDrawer(pb.title, problemDetail(pb, ctx, refresh)),
    menu: () => [{ label: 'Details', run: () => openDrawer(pb.title, problemDetail(pb, ctx, refresh)) },
      !['resolved', 'failed', 'dismissed', 'cleared'].includes(pb.status) ? { label: 'Not needed', run: () => act(() => ctx.core('problem.dismiss', { id: pb.id, reason: 'not needed' })).then(refresh) } : null],
  });

  async function render() {
    let summary, problems, recent, objectives, items, cal, status;
    try {
      [summary, problems, recent, objectives, items, cal, status] = await Promise.all([
        ctx.core('outcomes.summary', { since: Date.now() - 7 * DAY }),
        ctx.core('problem.list', { open: true, limit: 60 }),
        ctx.core('problem.list', { status: ['resolved', 'failed', 'cleared'], since: Date.now() - 7 * DAY, limit: 20 }),
        ctx.core('objective.list', {}),
        ctx.core('item.list', { kinds: ['suggestion'], status: ['open'], limit: 100 }),
        ctx.core('kv.get', { key: 'intel:calibration' }).then((r) => r?.value || {}).catch(() => ({})),
        ctx.core('kv.get', { key: 'intel:status' }).then((r) => r?.value).catch(() => null),
      ]);
    } catch (e) { fill(body, head('Life'), empty('The core is not available.', e.message)); return; }
    if (!alive) return;
    const c = summary.current, p = summary.previous, ex = c.autonomous_executions || {};
    const verdicts = Object.values(cal || {}).flat().filter((x) => x && Number.isFinite(x.f));
    const needs = problems.filter((x) => x.status === 'awaiting_owner');
    const working = problems.filter((x) => x.status !== 'awaiting_owner');
    const perms = items.filter((i) => i.data?.authorize);
    const trend = (cur, prev, better = 'up') => (prev == null || cur == null || prev === cur ? '' : `${(cur > prev) === (better === 'up') ? 'up' : 'down'} from ${prev}`);

    fill(body, 
      head('Life', status?.last_tick ? `Operator last looked at your accounts ${when(status.last_tick)}. Figures compare the last 7 days with the 7 before.` : 'The intelligence engine has not run yet. It starts with the agent host.',
        [btn('Refresh', render, 'ghost small')]),
      section('What changed', el('div', { class: 'figures' },
        figure(mins(c.time_saved?.confirmed ?? 0), 'Time saved, confirmed', { note: `${mins(c.time_saved?.estimated ?? c.time_saved_minutes)} estimated` }),
        figure(`$${(c.money?.confirmed ?? 0).toFixed(0)}`, 'Money saved, confirmed', { note: `$${(c.money?.estimated ?? c.money_saved ?? 0).toFixed(0)} estimated` }),
        figure(c.problems_resolved, 'Problems solved', { note: trend(c.problems_resolved, p.problems_resolved) }),
        figure(c.stages?.executed ?? 0, 'Done, not just prepared', { note: `${c.stages?.prepared ?? 0} prepared` }),
        figure(ex.attempted ? `${ex.verified}/${ex.attempted}` : null, 'Actions confirmed in the app'),
        figure(c.missed_deadlines, 'Missed deadlines', { note: trend(c.missed_deadlines, p.missed_deadlines, 'down') })),
        { sub: 'confirmed means seen in your accounts or confirmed by you' }),
      verdicts.length >= 5 ? el('p', { class: 'muted', style: { margin: '-16px 0 0' } }, `Forecasts: Operator expected ${Math.round(verdicts.reduce((a, x) => a + x.f, 0) / verdicts.length * 100)}% of its solutions to work; ${Math.round(verdicts.reduce((a, x) => a + x.ok, 0) / verdicts.length * 100)}% did, over ${verdicts.length}.`) : null,
      needs.length ? section('Needs you', el('div', { class: 'rows' }, needs.map((x) => problemRow(x, render)))) : null,
      perms.length ? section('Permissions Operator asks for', el('div', { class: 'rows' }, perms.map((i) => row({
        lead: chip('Asks', 'gilt'), title: i.title, sub: i.detail || '',
        meta: [btn('Allow', () => act(async () => { await ctx.core('authz.rules.add', { effect: 'allow', match: i.data.authorize.match, note: i.data.authorize.note }); await ctx.core('item.update', { id: i.id, status: 'done' }); }, 'Standing permission added').then(render), 'gilt small'),
          btn('No', () => act(() => ctx.core('item.update', { id: i.id, status: 'dismissed' }), 'Dismissed').then(render), 'ghost small')],
      }))), { sub: 'standing rules; you can remove them in Settings' }) : null,
      el('div', { class: 'cols' },
        section('Working on', working.length ? el('div', { class: 'rows' }, working.map((x) => problemRow(x, render))) : empty('Nothing open.', 'Operator is watching.')),
        section('Finished this week', recent.length ? el('div', { class: 'rows' }, recent.map((x) => problemRow(x, render))) : empty('Nothing finished this week yet.'))),
      section('Objectives', [objectiveList(objectives), objectiveForm()], { sub: 'what Operator keeps doing for you' }),
      section('Analyze a decision', decisionForm()));
  }

  function objectiveList(list) {
    const shown = list.filter((o) => o.status !== 'dropped');
    if (!shown.length) return empty('No objectives.', 'Add one below, for example "Keep my coursework on track".');
    return el('div', { class: 'rows' }, shown.map((o) => {
      const set = (status) => act(() => ctx.core('objective.upsert', { id: o.id, title: o.title, area: o.area, priority: o.priority, cadence_ms: o.cadence_ms, status }), status === 'active' ? 'Objective active' : 'Objective paused').then(render);
      const every = o.cadence_ms ? `every ${o.cadence_ms >= DAY ? `${Math.round(o.cadence_ms / DAY)} d` : `${Math.round(o.cadence_ms / 3600000)} h`}` : 'on events';
      return row({
        lead: chip(o.status === 'proposed' ? 'Proposed' : o.status === 'active' ? 'Active' : 'Paused', o.status === 'active' ? 'ok' : o.status === 'proposed' ? 'gilt' : ''),
        title: o.title, sub: [o.area, every, o.progress?.open_problems != null ? `${o.progress.open_problems} open` : '', o.detail || ''].filter(Boolean).join(', '),
        meta: [o.status !== 'active' ? btn(o.status === 'proposed' ? 'Accept' : 'Resume', () => set('active'), 'small') : btn('Pause', () => set('paused'), 'ghost small'),
          btn('Remove', async () => { if (await confirmSheet(`Remove “${o.title}”?`, 'Operator stops pursuing it.', 'Remove', true)) act(() => ctx.core('objective.remove', { id: o.id }), 'Removed').then(render); }, 'ghost small')],
      });
    }));
  }
  function objectiveForm() {
    const title = el('input', { class: 'field', type: 'text', placeholder: 'Keep my coursework on track' });
    const area = el('select', { class: 'field' }, AREAS.map((a) => el('option', { value: a, selected: a === 'life' }, a)));
    const prio = el('select', { class: 'field' }, [['0.9', 'High'], ['0.5', 'Normal'], ['0.2', 'Low']].map(([v, l]) => el('option', { value: v, selected: v === '0.5' }, l)));
    const hours = el('input', { class: 'field', type: 'number', min: 0, step: 0.25, placeholder: 'Check every N hours (empty: on events)' });
    const add = async () => {
      if (!title.value.trim()) { title.focus(); return; }
      const h = Number(hours.value) || 0;
      const r = await act(() => ctx.core('objective.upsert', { title: title.value.trim(), area: area.value, priority: Number(prio.value), cadence_ms: h ? Math.max(0.25, h) * 3600000 : 0,
        generators: AREAS.slice(0, 12).includes(area.value) ? [{ type: 'module', module: area.value }] : [] }), 'Objective added');
      if (r) { title.value = ''; hours.value = ''; render(); }
    };
    return el('div', { class: 'inline', style: { marginTop: '12px', flexWrap: 'nowrap' } }, title, area, prio, hours, btn('Add', add, 'small'));
  }
  function decisionForm() {
    const q = el('input', { class: 'field', type: 'text', placeholder: 'Which laptop should I buy for school?' });
    const options = el('input', { class: 'field', type: 'text', placeholder: 'Options, separated by commas' });
    const criteria = el('input', { class: 'field', type: 'text', placeholder: 'What matters, separated by commas' });
    const context = el('textarea', { class: 'field', rows: 2, placeholder: 'Anything Operator should know (budget, constraints)' });
    const split = (v) => v.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
    const go = async () => {
      if (!q.value.trim()) { q.focus(); return; }
      const r = await act(() => ctx.core('intel.decide', { question: q.value.trim(), options: split(options.value), criteria: split(criteria.value), context: context.value }), 'Operator is analyzing it; the report appears under Working on');
      if (r) { q.value = options.value = criteria.value = context.value = ''; setTimeout(render, 1500); }
    };
    return el('div', {}, label('Question', q), label('Options', options), label('Criteria', criteria), label('Context', context),
      el('div', { class: 'inline', style: { marginTop: '12px' } }, btn('Analyze', go, 'primary')),
      el('p', { class: 'muted', style: { fontSize: 'var(--t-sm)' } }, 'Operator researches the options, consults other AI models where configured, and writes a report with a recommendation and what would change it.'));
  }

  view.append(body);
  await render();
  let t = null;
  const off = ctx.subscribe((e) => { if (e.kind === 'core' && /^(problem|outcome|objective|item)\./.test(e.data?.type || '')) { clearTimeout(t); t = setTimeout(render, 600); } });
  return { unmount() { alive = false; off(); clearTimeout(t); } };
}
