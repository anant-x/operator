// Automations: work that runs without being asked. Schedules (from a sentence or a form), rules
// that fire on events, multi-step workflows with dependencies, retries, priorities and deadlines,
// and the automations Operator proposed. Everything is stored and enforced by the daemon.
import { describeSchedule } from '../ui.js';
import { el, fill, btn, chip, row, empty, section, head, act, when, clip, plural, confirmSheet, toast, KIND } from '../ui.js';

const EVENTS = [
  ['task.failed', 'A task fails'], ['task.completed', 'A task finishes'], ['problem.detected', 'Operator finds a problem'], ['approval.requested', 'An approval is requested'],
  ['item.created', 'A new inbox item, deadline or message arrives'], ['connector.github.review_requested', 'A GitHub review is requested'],
  ['connector.github.checks_failed', 'GitHub checks fail'], ['briefing.daily', 'The daily briefing is written'], ['journal.uncertain', 'An action\'s result is uncertain'],
  ['worker.offline', 'An agent goes offline'], ['objective.progress', 'An objective makes progress'],
];
const KINDS = ['research', 'browser', 'communication', 'development', 'api'];
let tab = 'words';


const label = (text, control, hint) => el('label', { class: 'row-field' }, el('span', {}, text, hint ? el('small', {}, hint) : null), control);
const kindSelect = (value = 'api') => el('select', { class: 'field' }, KINDS.map((k) => el('option', { value: k, selected: k === value }, KIND[k] || k)));
const modeSelect = () => el('select', { class: 'field' }, el('option', { value: 'suggest' }, 'Suggest it in my inbox each time'), el('option', { value: 'auto' }, 'Run it (my approval rules still apply)'));

export async function mount(view, ctx) {
  const tabs = el('div', { class: 'tabs', role: 'tablist' });
  const builder = el('div');
  const lists = el('div', { class: 'view-body', style: { gap: 'var(--s-6)' } });
  let alive = true;

  // ------------------------------------------------------------------ in words
  function words() {
    const input = el('input', { class: 'field', type: 'text', placeholder: 'Every weekday at 9am summarize my unread email and list what needs a reply', style: { fontSize: 'var(--t-md)', height: '36px' } });
    const preview = el('div', { style: { marginTop: '12px' } });
    let parsed = null, pt = null;
    const kind = kindSelect(), mode = modeSelect();
    async function parse() {
      const t = input.value.trim();
      if (!t) { fill(preview); parsed = null; return; }
      try {
        parsed = await ctx.rpc('schedule.parse', { text: t });
        if (KINDS.includes(parsed.route)) kind.value = parsed.route;
        fill(preview, el('div', { class: 'rows' },
          el('div', { class: 'row', style: { gridTemplateColumns: '140px 1fr' } }, el('span', { class: 'muted' }, 'When'), el('b', {}, describeSchedule(parsed.schedule))),
          el('div', { class: 'row', style: { gridTemplateColumns: '140px 1fr' } }, el('span', { class: 'muted' }, 'What'), el('span', {}, parsed.goal))),
          label('Agent', kind), label('Each time', mode, 'Running needs no confirmation; your approval rules still stop anything consequential.'),
          el('div', { class: 'inline', style: { marginTop: '12px' } }, btn('Create automation', create, 'primary')));
      } catch (e) { parsed = null; fill(preview, el('p', { class: 'muted' }, e.message)); }
    }
    async function create() {
      if (!parsed) return;
      const r = await act(() => ctx.rpc('schedule.set', { automation: { name: parsed.goal.slice(0, 80), task: { kind: kind.value, goal: parsed.goal }, mode: mode.value }, schedule: parsed.schedule }), 'Automation created');
      if (r) { input.value = ''; fill(preview); parsed = null; renderLists(); }
    }
    input.addEventListener('input', () => { clearTimeout(pt); pt = setTimeout(parse, 250); });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); parse().then(() => parsed && create()); } });
    return [el('p', { class: 'muted', style: { marginTop: 0 } }, 'Say what and when in one sentence. Operator shows how it understood it before anything is created.'), input, preview];
  }

  // ------------------------------------------------------------------ on an event
  function onEvent() {
    const name = el('input', { class: 'field', type: 'text', placeholder: 'Fix failed GitHub checks' });
    const type = el('select', { class: 'field' }, EVENTS.map(([v, l]) => el('option', { value: v }, l)));
    const field = el('input', { class: 'field', type: 'text', placeholder: 'data.repo (optional)' });
    const op = el('select', { class: 'field', style: { width: 'auto' } }, ['contains', 'eq', 'prefix', 'gte', 'lte'].map((o) => el('option', { value: o }, { contains: 'contains', eq: 'is', prefix: 'starts with', gte: 'at least', lte: 'at most' }[o])));
    const value = el('input', { class: 'field', type: 'text', placeholder: 'value' });
    const goal = el('textarea', { class: 'field', rows: 2, placeholder: 'What to do. Use {{data.title}} or {{data.error}} to include details from the event.' });
    const kind = kindSelect(), mode = modeSelect();
    const cooldown = el('input', { class: 'field', type: 'number', min: 0, max: 1440, value: 10 });
    async function create() {
      if (!name.value.trim() || !goal.value.trim()) { toast('Name the automation and say what it should do.', 'bad'); return; }
      const match = {};
      if (field.value.trim()) {
        const v = value.value.trim();
        match[field.value.trim()] = { [op.value]: ['gte', 'lte'].includes(op.value) ? Number(v) : v };
      }
      const r = await act(() => ctx.core('automation.add', { id: `auto_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`, name: name.value.trim(), event_type: type.value, match,
        task: { kind: kind.value, goal: goal.value.trim() }, mode: mode.value, cooldown_ms: Math.max(0, Number(cooldown.value) || 0) * 60000 }), 'Automation created');
      if (r) { name.value = ''; goal.value = ''; field.value = ''; value.value = ''; renderLists(); }
    }
    return [label('Name', name), label('When', type), label('Only if', el('div', { class: 'inline', style: { flexWrap: 'nowrap' } }, field, op, value), 'A field of the event and a condition. Leave empty to match every event.'),
      label('Do this', goal), label('Agent', kind), label('Each time', mode), label('Wait between runs', el('div', { class: 'inline', style: { flexWrap: 'nowrap' } }, cooldown, el('span', { class: 'muted' }, 'minutes'))),
      el('div', { class: 'inline', style: { marginTop: '12px' } }, btn('Create automation', create, 'primary'))];
  }

  // ------------------------------------------------------------------ workflow builder
  let steps = [{ ref: 's1', goal: '', kind: 'research', deps: [], retries: 2, priority: 0, deadline: '' }];
  function workflow() {
    const flow = el('div', { class: 'flow' });
    const links = el('svg', { class: 'links', 'aria-hidden': 'true' });
    const fromText = el('input', { class: 'field', type: 'text', placeholder: 'Or describe it: research flights to Lisbon, then compare hotels near the conference, then draft the itinerary' });
    function depth(i, seen = new Set()) {
      const s = steps[i];
      if (!s.deps.length || seen.has(i)) return 0;
      seen.add(i);
      return 1 + Math.max(...s.deps.map((d) => steps.findIndex((x) => x.ref === d)).filter((j) => j >= 0 && j < i).map((j) => depth(j, seen)), -1);
    }
    function draw() {
      const nodes = steps.map((s, i) => {
        const goal = el('textarea', { class: 'field', rows: 2, placeholder: `Step ${i + 1}: what to do`, value: s.goal, oninput: (e) => { s.goal = e.target.value; } });
        const kind = kindSelect(s.kind); kind.onchange = () => { s.kind = kind.value; };
        const deps = el('div', { class: 'inline', style: { gap: '4px' } }, steps.slice(0, i).map((p, j) => el('button', { type: 'button', class: `chip${s.deps.includes(p.ref) ? ' gilt' : ''}`, style: { cursor: 'pointer', background: 'none' },
          'aria-pressed': String(s.deps.includes(p.ref)), title: `Wait for step ${j + 1}`, onclick: () => { s.deps = s.deps.includes(p.ref) ? s.deps.filter((d) => d !== p.ref) : [...s.deps, p.ref]; draw(); } }, `after ${j + 1}`)));
        const retries = el('input', { class: 'field', type: 'number', min: 0, max: 9, value: s.retries, title: 'Retries', onchange: (e) => { s.retries = Number(e.target.value) || 0; } });
        const prio = el('select', { class: 'field', title: 'Priority', onchange: (e) => { s.priority = Number(e.target.value); } }, [['0', 'Normal'], ['20', 'High'], ['-20', 'Low']].map(([v, l]) => el('option', { value: v, selected: Number(v) === s.priority }, l)));
        const deadline = el('input', { class: 'field', type: 'datetime-local', value: s.deadline, title: 'Deadline', onchange: (e) => { s.deadline = e.target.value; } });
        return el('div', { class: 'step', style: { '--depth': depth(i) }, dataset: { ref: s.ref } },
          el('span', { class: 'n' }, String(i + 1)),
          el('div', { style: { display: 'grid', gap: '6px' } }, goal, deps.childNodes.length ? deps : el('span', { class: 'muted', style: { fontSize: 'var(--t-sm)' } }, i ? 'Runs in parallel with the steps before it unless you pick one to wait for.' : 'Starts first.')),
          el('div', { style: { display: 'grid', gap: '6px' } }, kind, prio),
          el('div', { style: { display: 'grid', gap: '6px' } }, el('label', { class: 'inline muted', style: { flexWrap: 'nowrap', fontSize: 'var(--t-sm)' } }, 'Retries', retries), deadline),
          btn('Remove', () => { steps = steps.filter((x) => x !== s).map((x) => ({ ...x, deps: x.deps.filter((d) => d !== s.ref) })); if (!steps.length) addStep(); draw(); }, 'ghost small', { 'aria-label': `Remove step ${i + 1}` }));
      });
      fill(flow, links, ...nodes);
      requestAnimationFrame(() => {
        const box = flow.getBoundingClientRect();
        const paths = [];
        for (const s of steps) for (const d of s.deps) {
          const a = flow.querySelector(`[data-ref="${d}"] .n`), b = flow.querySelector(`[data-ref="${s.ref}"] .n`);
          if (!a || !b) continue;
          const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
          const x1 = ra.left - box.left + ra.width / 2, y1 = ra.bottom - box.top, x2 = rb.left - box.left, y2 = rb.top - box.top + rb.height / 2;
          paths.push(el('path', { d: `M${x1},${y1} C${x1},${y2} ${x1},${y2} ${x2},${y2}` }));
        }
        fill(links, ...paths);
      });
    }
    function addStep() { const n = steps.length + 1; let ref = `s${n}`; while (steps.some((x) => x.ref === ref)) ref = `s${Number(ref.slice(1)) + 1}`; steps.push({ ref, goal: '', kind: 'api', deps: steps.length ? [steps.at(-1).ref] : [], retries: 2, priority: 0, deadline: '' }); }
    async function run() {
      if (steps.some((s) => !s.goal.trim())) { toast('Every step needs a goal.', 'bad'); return; }
      const nodes = steps.map((s) => ({ ref: s.ref, goal: s.goal.trim(), kind: s.kind, deps: s.deps, retries: s.retries, priority: s.priority, deadline: s.deadline ? new Date(s.deadline).getTime() : undefined }));
      const r = await act(() => ctx.rpc('workflow.create', { nodes }), `Workflow started with ${plural(nodes.length, 'step')}`);
      if (r) { steps = [{ ref: 's1', goal: '', kind: 'research', deps: [], retries: 2, priority: 0, deadline: '' }]; draw(); ctx.navigate('agents'); }
    }
    fromText.addEventListener('keydown', async (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const parts = fromText.value.split(/\s*(?:,?\s*\bthen\b|;|\n)\s*/i).map((x) => x.trim()).filter(Boolean).slice(0, 50);
      if (!parts.length) return;
      const kinds = await Promise.all(parts.map((p) => ctx.rpc('command.classify', { text: p }).then((r) => r.route).catch(() => 'api')));
      steps = parts.map((g, i) => ({ ref: `s${i + 1}`, goal: g[0].toUpperCase() + g.slice(1), kind: KINDS.includes(kinds[i]) ? kinds[i] : 'api', deps: i ? [`s${i}`] : [], retries: 2, priority: 0, deadline: '' }));
      fromText.value = '';
      draw();
    });
    draw();
    return [el('p', { class: 'muted', style: { marginTop: 0 } }, 'Steps run as soon as the steps they wait for have finished; independent steps run in parallel. A failed step is retried, then the steps after it are held and you are told.'),
      fromText, el('div', { style: { height: '12px' } }), flow,
      el('div', { class: 'inline', style: { marginTop: '12px' } }, btn('Add step', () => { addStep(); draw(); }, 'small'), el('span', { style: { flex: 1 } }), btn('Run workflow', run, 'primary'))];
  }

  function renderBuilder() {
    fill(tabs, ...[['words', 'In words'], ['event', 'On an event'], ['workflow', 'Workflow']].map(([id, l]) =>
      el('button', { type: 'button', role: 'tab', 'aria-selected': String(id === tab), onclick: () => { tab = id; renderBuilder(); } }, l)));
    fill(builder, ...(tab === 'words' ? words() : tab === 'event' ? onEvent() : workflow()));
  }

  // ------------------------------------------------------------------ lists
  async function renderLists() {
    let autos, schedules;
    try { [autos, schedules] = await Promise.all([ctx.core('automation.list'), ctx.rpc('schedule.list')]); }
    catch (e) { fill(lists, empty('The core is not available.', e.message)); return; }
    if (!alive) return;
    const toggle = (a) => el('input', { type: 'checkbox', class: 'switch', checked: a.enabled, 'aria-label': a.enabled ? `Turn off ${a.name}` : `Turn on ${a.name}`,
      onchange: (e) => act(() => ctx.core('automation.set_enabled', { id: a.id, enabled: e.target.checked }), e.target.checked ? 'Turned on' : 'Turned off').then(renderLists) });
    const remove = async (a) => {
      if (!await confirmSheet(`Remove “${a.name}”?`, 'It stops running. Tasks it already started are not affected.', 'Remove', true)) return;
      await act(() => schedules[a.id] ? ctx.rpc('schedule.remove', { id: a.id }) : ctx.core('automation.remove', { id: a.id }), 'Removed');
      renderLists();
    };
    const autoRow = (a, sub) => row({
      lead: toggle(a), title: a.name, sub, meta: [a.mode === 'auto' ? chip('Runs') : chip('Suggests'), a.fired_count ? `ran ${plural(a.fired_count, 'time')}` : 'not run yet', a.last_fired ? when(a.last_fired) : ''],
      menu: () => [{ label: a.enabled ? 'Turn off' : 'Turn on', run: () => act(() => ctx.core('automation.set_enabled', { id: a.id, enabled: !a.enabled })).then(renderLists) }, '-', { label: 'Remove', danger: true, run: () => remove(a) }],
    });
    const scheduled = autos.filter((a) => a.event_type === 'schedule.fired');
    const rules = autos.filter((a) => a.event_type !== 'schedule.fired' && !(a.proposed_by && !a.enabled));
    const proposed = autos.filter((a) => a.proposed_by && !a.enabled);
    const evLabel = Object.fromEntries(EVENTS);
    fill(lists, 
      proposed.length ? section('Suggested by Operator', el('div', { class: 'rows' }, proposed.map((a) => row({
        lead: chip('Proposed', 'gilt'), title: a.name, sub: `${evLabel[a.event_type] || a.event_type}: ${clip(a.task?.goal, 120)}${a.evidence?.count ? ` (seen ${plural(a.evidence.count, 'time')})` : ''}`,
        meta: [btn('Turn on', () => act(() => ctx.core('automation.set_enabled', { id: a.id, enabled: true }), 'Turned on').then(renderLists), 'gilt small'), btn('Dismiss', () => act(() => ctx.core('automation.remove', { id: a.id }), 'Dismissed').then(renderLists), 'ghost small')],
      }))), { sub: 'Operator noticed you doing these by hand' }) : null,
      section('Scheduled', scheduled.length ? el('div', { class: 'rows' }, scheduled.map((a) => autoRow(a, `${describeSchedule(schedules[a.id])}: ${clip(a.task?.goal, 120)}`)))
        : empty('Nothing scheduled.', 'Describe one above, for example "every Friday at 4pm summarize what I got done this week".')),
      section('On events', rules.length ? el('div', { class: 'rows' }, rules.map((a) => autoRow(a, `${evLabel[a.event_type] || a.event_type}: ${clip(a.task?.goal, 120)}`)))
        : empty('No event rules.', 'Rules start work the moment something happens, such as a failed check or a new deadline.')));
  }

  view.append(el('div', { class: 'view-body' },
    head('Automations', 'Scheduled, event-triggered and multi-step work. The daemon runs them even while this window is closed, and Stop pauses every one of them.'),
    section('New automation', [tabs, builder]), lists));
  renderBuilder();
  await renderLists();
  const off = ctx.subscribe((e) => { if (e.kind === 'core' && /^automation\./.test(e.data?.type || '')) renderLists(); });
  return { unmount() { alive = false; off(); } };
}
