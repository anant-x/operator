// Life tab: Operator's personal intelligence layer as the owner sees and steers it. What changed
// in their life (outcomes), what Operator is working on (problems), what it keeps doing for them
// (objectives, automations, skills), what it knows about them (world model), and a place to ask
// it anything or have it analyze a decision. Talks to operatord through window.operatorCore
// (owner methods on an allowlist), like the Today tab.
const $ = (id) => document.getElementById(id);
const core = (method, params = {}) => window.operatorCore(method, params);
const available = () => typeof window.operatorCore === 'function';
const DAY = 86400000;
const AREAS = ['university', 'career', 'communication', 'schedule', 'finance', 'travel', 'development', 'maintenance', 'retrieval', 'opportunity', 'decision', 'workflow', 'life'];
const STATUS = { detected: 'found', triaged: 'queued', researching: 'researching', planned: 'planned', awaiting_owner: 'needs you', executing: 'working', verifying: 'checking',
  resolved: 'solved', failed: 'not solved', dismissed: 'dismissed', cleared: 'went away' };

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
const btn = (label, onclick, primary = false, title) => el('button', { class: `btn btn-xs ${primary ? 'btn-primary' : 'btn-secondary'}`, type: 'button', onclick, title }, label);
const when = (ms) => (ms ? new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' }) : '');
const list = (id, rows, empty) => $(id).replaceChildren(...(rows.length ? rows : [el('p', { class: 'hint core-empty' }, empty)]));

async function act(fn, label) {
  try { await fn(); $('life-status').textContent = label + '.'; } catch (e) { $('life-status').textContent = e.message; }
  refresh();
}

// ------------------------------------------------------------------------------- outcomes

function delta(cur, prev, { better = 'up', fmt = (x) => x } = {}) {
  if (cur == null) return '—';
  if (prev == null || prev === cur) return fmt(cur);
  const up = cur > prev;
  const good = better === 'up' ? up : !up;
  return el('span', {}, fmt(cur), el('small', { class: good ? 'life-good' : 'life-bad' }, ` ${up ? '▲' : '▼'} from ${fmt(prev)}`));
}

/**
 * What changed, measured: estimates next to what was confirmed in the world (a refund on the
 * statement, a reply that arrived), work done versus only prepared, and how often Operator's own
 * forecasts held. Nothing here counts a file Operator wrote as a solved problem.
 */
function renderOutcomes(s, cal = {}) {
  const c = s.current, p = s.previous;
  const pct = (x) => (x == null ? '—' : `${Math.round(x * 100)}%`);
  const mins = (m) => (m >= 90 ? `${(m / 60).toFixed(1)} h` : `${Math.round(m)} min`);
  const pair = (est, conf, fmt) => el('span', {}, fmt(est ?? 0), el('small', { class: 'hint' }, ` (${fmt(conf ?? 0)} confirmed)`));
  const ex = c.autonomous_executions || {};
  const tiles = [
    ['Time saved (estimated)', pair(c.time_saved?.estimated ?? c.time_saved_minutes, c.time_saved?.confirmed, mins)],
    ['Money saved (estimated)', pair(c.money?.estimated ?? c.money_saved, c.money?.confirmed, (x) => `$${x.toFixed(0)}`)],
    ['Problems solved', delta(c.problems_resolved, p.problems_resolved)],
    ['Done, not just prepared', el('span', {}, String(c.stages?.executed ?? 0), el('small', { class: 'hint' }, ` done · ${c.stages?.prepared ?? 0} prepared`))],
    ['Actions confirmed in the app', el('span', {}, ex.attempted ? `${ex.verified}/${ex.attempted}` : '—', el('small', { class: 'hint' }, ex.attempted ? ` (${pct(ex.rate)})` : ''))],
    ['Interruptions', el('span', {}, String(c.interruptions), el('small', { class: 'hint' }, ` (${c.unnecessary_interruptions} unnecessary, ${c.interruptions_avoided ?? 0} avoided)`))],
    ['Missed deadlines', delta(c.missed_deadlines, p.missed_deadlines, { better: 'down' })],
    ['Recurring failures', delta(c.recurring_failures, p.recurring_failures, { better: 'down' })],
  ];
  $('life-outcomes').replaceChildren(...tiles.map(([label, value]) => el('div', { class: 'life-tile' }, el('b', {}, value), el('small', {}, label))));
  const missed = (c.missed || []).map((m) => `${m.title} (${when(m.due_at)})`);
  const verdicts = Object.values(cal || {}).flat().filter((x) => x && Number.isFinite(x.f));
  const forecast = verdicts.length >= 5
    ? `Forecasts: Operator expected ${pct(verdicts.reduce((a, x) => a + x.f, 0) / verdicts.length)} of its solutions to work; ${pct(verdicts.reduce((a, x) => a + x.ok, 0) / verdicts.length)} did (${verdicts.length})` : '';
  $('life-outcomes-note').textContent = [
    forecast,
    c.automations_created ? `${c.automations_created} automation${c.automations_created === 1 ? '' : 's'} created` : '',
    missed.length ? `Missed: ${missed.slice(0, 3).join('; ')}` : '',
    (s.chronic_problems || []).length ? `Keeps coming back: ${s.chronic_problems.slice(0, 3).map((x) => x.title).join('; ')}` : '',
  ].filter(Boolean).join(' · ') || 'Last 7 days compared with the 7 before. Estimates are Operator\'s; confirmed figures were seen in your accounts.';
}

// ------------------------------------------------------------------------------- problems

function problemRow(pb) {
  const plan = pb.plan || {};
  const o = plan.option || {};
  const lines = [];
  if (pb.detail) lines.push(pb.detail);
  if (o.title) lines.push(`Plan: ${o.title}${plan.consulted?.length ? ` (consulted ${plan.consulted.map((c) => c.provider).join(', ')})` : ''}`);
  if (pb.status === 'awaiting_owner' && o.owner) lines.push(`For you: ${o.owner}`);
  if (pb.verification?.results) lines.push('Checks: ' + pb.verification.results.map((r) => `${r.ok ? '✓' : '✗'} ${r.check} — ${r.detail}`).join('; '));
  if (plan.failures?.length) lines.push('Tried: ' + plan.failures.map((f) => `${f.title} (${f.detail})`).join('; '));
  const history = (pb.history || []).slice(-6).map((h) => `${when(h.at)} ${STATUS[h.to] || h.to}${h.note ? ` — ${h.note}` : ''}`).join(' · ');
  const open = !['resolved', 'failed', 'dismissed', 'cleared'].includes(pb.status);
  return el('details', { class: 'core-row life-problem' },
    el('summary', {},
      el('strong', {}, pb.title),
      el('span', { class: 'hint' }, [pb.module, STATUS[pb.status] || pb.status, pb.kind !== 'problem' ? pb.kind : '', pb.due_at ? `due ${when(pb.due_at)}` : '',
        pb.occurrences > 1 ? `came back ${pb.occurrences - 1}×` : ''].filter(Boolean).join(' · '))),
    ...lines.map((l) => el('p', { class: 'hint' }, l)),
    history ? el('p', { class: 'hint' }, history) : null,
    el('div', { class: 'core-actions' },
      open ? btn('Not needed', () => act(() => core('problem.dismiss', { id: pb.id, reason: 'not needed' }), 'Operator will leave this alone'), false, 'Operator stops working on this and weighs problems like it lower') : null,
      !open && pb.status !== 'resolved' ? btn('Try again', () => act(() => core('problem.reopen', { id: pb.id }), 'Back in the queue')) : null));
}

// ----------------------------------------------------------------------------- objectives

function objectiveRow(o) {
  const set = (status) => act(() => core('objective.upsert', { id: o.id, title: o.title, area: o.area, priority: o.priority, cadence_ms: o.cadence_ms, status }), status === 'active' ? 'Objective active' : 'Objective updated');
  const every = o.cadence_ms ? `every ${o.cadence_ms >= DAY ? `${Math.round(o.cadence_ms / DAY)} d` : `${Math.round(o.cadence_ms / 3600000)} h`}` : 'on events';
  const progress = o.progress?.open_problems != null ? `${o.progress.open_problems} open` : '';
  return el('div', { class: 'core-row' },
    el('div', { class: 'core-main' }, el('strong', {}, o.title),
      el('span', { class: 'hint' }, [o.area, o.status === 'proposed' ? 'proposed by Operator' : o.status, `priority ${o.priority}`, every, progress, o.detail || ''].filter(Boolean).join(' · '))),
    el('div', { class: 'core-actions' },
      o.status !== 'active' ? btn(o.status === 'proposed' ? 'Accept' : 'Resume', () => set('active'), true) : btn('Pause', () => set('paused')),
      btn('Remove', () => confirm(`Remove the objective "${o.title}"?`) && act(() => core('objective.remove', { id: o.id }), 'Removed'))));
}

// ----------------------------------------------------------------- automations and rules

function suggestionRow(item) {
  const a = item.data.authorize;
  return el('div', { class: 'core-row' },
    el('div', { class: 'core-main' }, el('strong', {}, item.title), el('span', { class: 'hint' }, item.detail || '')),
    el('div', { class: 'core-actions' },
      btn('Allow', () => act(async () => {
        await core('authz.rules.add', { effect: 'allow', match: a.match, note: a.note });
        await core('item.update', { id: item.id, status: 'done' });
      }, 'Standing authorization added'), true),
      btn('No', () => act(() => core('item.update', { id: item.id, status: 'dismissed' }), 'Dismissed'))));
}

function automationRow(a) {
  return el('div', { class: 'core-row' },
    el('div', { class: 'core-main' }, el('strong', {}, a.name),
      el('span', { class: 'hint' }, [`on ${a.event_type}`, a.enabled ? 'on' : 'waiting for your OK', a.evidence?.repeats ? `seen ${a.evidence.repeats}×` : '', a.fired_count ? `ran ${a.fired_count}×` : ''].filter(Boolean).join(' · '))),
    el('div', { class: 'core-actions' },
      btn(a.enabled ? 'Turn off' : 'Turn on', () => act(() => core('automation.set_enabled', { id: a.id, enabled: !a.enabled }), a.enabled ? 'Automation off' : 'Automation on'), !a.enabled),
      btn('Remove', () => act(() => core('automation.remove', { id: a.id }), 'Removed'))));
}

function skillRow(s) {
  const rate = s.runs ? `${Math.round((s.successes / s.runs) * 100)}% of ${s.runs} runs` : 'not used yet';
  return el('details', { class: 'core-row' },
    el('summary', {}, el('strong', {}, `${s.name} v${s.version}`), el('span', { class: 'hint' }, [s.module, s.status, rate].join(' · '))),
    el('ol', { class: 'hint' }, ...(s.steps || []).map((st) => el('li', {}, `${st.kind}: ${String(st.goal || '').slice(0, 300)}`))),
    s.prerequisites?.length ? el('p', { class: 'hint' }, 'Needs: ' + s.prerequisites.join('; ')) : null,
    s.failure_conditions?.length ? el('p', { class: 'hint' }, 'Known failures: ' + s.failure_conditions.join('; ')) : null,
    s.recovery?.length ? el('p', { class: 'hint' }, 'Recovery: ' + s.recovery.join('; ')) : null,
    el('div', { class: 'core-actions' },
      s.status !== 'active' ? btn('Use again', () => act(() => core('skill.set_status', { id: s.id, version: s.version, status: 'active' }), 'Skill active')) : null,
      btn('Retire', () => act(() => core('skill.set_status', { id: s.id, version: s.version, status: 'retired' }), 'Skill retired'))));
}

function connectorRow(c) {
  const ops = c.spec?.operations || [];
  const failed = (c.tests?.results || []).filter((r) => !r.ok);
  const state = c.status === 'tested' ? 'tests passed — waiting for you' : c.status === 'failed' && failed.every((r) => /^No key for /.test(r.detail || '') || r.status === 401)
    ? `needs its key: store it as ${c.spec?.credential} in your credential store` : c.status;
  return el('details', { class: 'core-row' },
    el('summary', {}, el('strong', {}, `${c.name} v${c.version}`), el('span', { class: 'hint' }, [new URL(c.spec?.base_url || 'https://x').host, state].join(' · '))),
    c.purpose ? el('p', { class: 'hint' }, c.purpose) : null,
    el('ul', { class: 'hint' }, ...ops.map((o) => el('li', {}, `${o.id}: ${o.method} ${o.path} — ${o.category === 'read' ? 'reads' : `changes something (${o.category}), checked against your rules each time`}`))),
    failed.length ? el('p', { class: 'hint' }, 'Test failures: ' + failed.map((r) => `${r.operation}: ${r.detail}`).join('; ')) : null,
    el('div', { class: 'core-actions' },
      c.status === 'tested' || (c.status === 'disabled' && c.tests?.ok) ? btn('Enable', () => act(() => core('connector.set_status', { id: c.id, status: 'enabled' }), `${c.name} enabled`), true) : null,
      c.status === 'enabled' ? btn('Disable', () => act(() => core('connector.set_status', { id: c.id, status: 'disabled' }), `${c.name} disabled`)) : null,
      !['rejected', 'enabled'].includes(c.status) ? btn('Reject', () => act(() => core('connector.set_status', { id: c.id, status: 'rejected' }), `${c.name} rejected`)) : null));
}

// ------------------------------------------------------------------------------ world model

function entityRow(e) {
  const facts = Object.entries(e.attrs || {}).filter(([k, v]) => !k.startsWith('_') && v !== null && v !== '' && typeof v !== 'object')
    .map(([k, v]) => `${k.replace(/_/g, ' ')}: ${/(_at|deadline|contact|start|end)$/.test(k) && Number(v) > 1e12 ? when(v) : v}`).slice(0, 6);
  return el('div', { class: 'core-row' },
    el('div', { class: 'core-main' }, el('strong', {}, `${e.name}`),
      el('span', { class: 'hint' }, [e.type, e.owner_confirmed ? 'confirmed by you' : e.source, e.summary || '', ...facts].filter(Boolean).join(' · '))),
    el('div', { class: 'core-actions' }, btn('Forget', () => confirm(`Forget ${e.name}?`) && act(() => core('world.forget', { id: e.id }), 'Forgotten'))));
}

async function renderWorld() {
  const q = $('life-world-q').value.trim();
  if (q) {
    const rows = await core('world.search', { query: q, limit: 30 });
    return list('life-world', rows.map(entityRow), 'Nothing found.');
  }
  const o = await core('world.overview', { per_type: 4 });
  $('life-world-counts').textContent = Object.entries(o.counts).map(([k, v]) => `${v} ${k}${v === 1 ? '' : 's'}`).join(' · ') + (o.relations ? ` · ${o.relations} connections` : '') || 'Operator does not know much about you yet.';
  list('life-world', Object.values(o.top).flat().sort((a, b) => b.importance - a.importance).slice(0, 24).map(entityRow), 'Connect Canvas, Gmail, GitHub or a calendar, or tell Operator about yourself below.');
}

// --------------------------------------------------------------------------------- refresh

let refreshing = false;
async function refresh() {
  if (!available() || refreshing || !$('panel-life')?.classList.contains('active')) return;
  refreshing = true;
  try {
    const [summary, problems, recent, objectives, items, automations, skills, status, connectors] = await Promise.all([
      core('outcomes.summary', { since: Date.now() - 7 * DAY }),
      core('problem.list', { open: true, limit: 60 }),
      core('problem.list', { status: ['resolved', 'failed', 'cleared'], since: Date.now() - 7 * DAY, limit: 20 }),
      core('objective.list', {}),
      core('item.list', { kinds: ['suggestion'], status: ['open'], limit: 100 }),
      core('automation.list', {}),
      core('skill.list', { status: ['active', 'degraded', 'proposed'] }),
      core('kv.get', { key: 'intel:status' }).then((r) => r?.value).catch(() => null),
      core('connector.list', {}).catch(() => []),
    ]);
    renderOutcomes(summary, await core('kv.get', { key: 'intel:calibration' }).then((r) => r?.value).catch(() => ({})));
    const counts = summary.problems || {};
    $('life-status').textContent = status?.last_tick
      ? `${Object.values(counts).reduce((a, b) => a + b, 0)} problems tracked · last look ${new Date(status.last_tick).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}${status.errors?.length ? ` · last issue: ${status.errors.at(-1).error}` : ''}`
      : 'The intelligence engine has not run yet (it starts with the agent host).';
    const needsYou = problems.filter((p) => p.status === 'awaiting_owner');
    list('life-needs', needsYou.map(problemRow), 'Nothing needs you.');
    list('life-working', problems.filter((p) => p.status !== 'awaiting_owner').map(problemRow), 'Nothing open. Operator is watching.');
    list('life-recent', recent.map(problemRow), 'Nothing finished this week yet.');
    list('life-objectives', objectives.filter((o) => o.status !== 'dropped').map(objectiveRow), 'No objectives.');
    list('life-suggestions', [
      ...items.filter((i) => i.data?.authorize).map(suggestionRow),
      ...automations.filter((a) => a.proposed_by).map(automationRow),
    ], 'No suggestions. Operator proposes automations when it sees the same work repeated.');
    list('life-skills', skills.map(skillRow), 'No skills learned yet. Each solved problem teaches one.');
    list('life-connectors', connectors.filter((c) => c.status !== 'rejected').map(connectorRow), 'None yet. When your work needs an app Operator cannot use, it builds a connector here for you to approve.');
    await renderWorld();
  } catch (e) {
    $('life-status').textContent = 'Operator core unavailable: ' + e.message;
  } finally { refreshing = false; }
}

// --------------------------------------------------------------------------- ask and decide

async function ask(question) {
  const id = Math.random().toString(36).slice(2);
  $('life-answer').textContent = 'Looking through what Operator knows…';
  const { seq } = await core('intel.ask', { id, question });
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 750));
    const events = await core('event.list', { since: seq, types: ['intel.answer'], limit: 20 });
    const e = events.find((x) => x.data?.id === id);
    if (!e) continue;
    const a = e.data;
    $('life-answer').replaceChildren(el('p', {}, a.answer || a.error || 'No answer.'),
      ...(a.sources || []).slice(0, 5).map((s, n) => el('p', { class: 'hint' }, `[${n + 1}] ${s.source}: ${String(s.text || '').slice(0, 200)}`)));
    return;
  }
  $('life-answer').textContent = 'No answer yet. Is the agent host running?';
}

function init() {
  if (!$('panel-life')) return;
  if (!available()) {
    $('life-status').textContent = 'Open Operator from the desktop launcher to see what it is doing for you.';
    return;
  }
  for (const a of AREAS) $('life-obj-area').add(new Option(a, a, false, a === 'life'));
  $('life-refresh').addEventListener('click', refresh);
  document.querySelector('.seg-tab[data-tab="life"]')?.addEventListener('click', () => setTimeout(refresh, 0));
  $('life-ask').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = $('life-ask-q').value.trim();
    if (q) ask(q).catch((err) => { $('life-answer').textContent = err.message; });
  });
  $('life-decide').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const split = (v) => String(v || '').split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
    const question = String(f.get('question') || '').trim();
    if (!question) return;
    act(() => core('intel.decide', { question, options: split(f.get('options')), criteria: split(f.get('criteria')), context: String(f.get('context') || '') }),
      'Operator is analyzing it; the report appears under Problems');
    e.target.reset();
  });
  $('life-obj-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const area = String(f.get('area'));
    const hours = Number(f.get('hours')) || 0;
    act(() => core('objective.upsert', { title: String(f.get('title')).trim(), area, priority: Number(f.get('priority')) || 0.5, cadence_ms: hours ? Math.max(0.25, hours) * 3600000 : 0,
      detail: String(f.get('detail') || '') || undefined, generators: AREAS.slice(0, 12).includes(area) ? [{ type: 'module', module: area }] : [] }), 'Objective added');
    e.target.reset();
  });
  $('life-me-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const name = String(f.get('name') || '').trim();
    if (!name) return;
    const type = String(f.get('type'));
    act(() => core('world.upsert', { type, name, summary: String(f.get('summary') || '') || undefined, importance: 0.8,
      relations: type === 'person' ? [] : [{ predicate: { goal: 'has_goal', skill: 'has_skill', interest: 'interested_in', preference: 'prefers', circumstance: 'has_circumstance', course: 'takes', project: 'works_on', organization: 'member_of' }[type] || 'related_to',
        direction: 'in', to: { type: 'person', key: 'me', name: 'Me' } }] }), 'Operator will remember that');
    e.target.reset();
  });
  let t;
  $('life-world-q').addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => renderWorld().catch(() => {}), 300); });
  setInterval(() => { if (!document.hidden) refresh(); }, 15000);
}

init();
