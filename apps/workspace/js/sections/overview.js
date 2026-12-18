// Overview: what Operator is doing right now (the orbit), what needs the owner, and what the last
// day produced, measured. Every figure comes from the daemon or the host's process sampler.
import { el, fill, btn, chip, row, empty, figure, section, act, when, money, pct, plural, clip, KIND, STATUS_TEXT, spark } from '../ui.js';
import { taskStatus } from '../taskStatus.js';

const hostOf = (o) => { try { return new URL(o).hostname.replace(/^www\./, ''); } catch { return String(o || ''); } };
import { renderSetup } from '../setup.js';

const DAY = 86_400_000;
const C = 130, R = 106;

function arcPath(a0, a1, r = R) {
  const p = (a) => [C + r * Math.cos(a), C + r * Math.sin(a)];
  const [x0, y0] = p(a0), [x1, y1] = p(a1);
  return `M ${x0.toFixed(2)} ${y0.toFixed(2)} A ${r} ${r} 0 ${a1 - a0 > Math.PI ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}

/** The instrument: each arc is a task in flight (waiting ones dimmer); the gilt node is the current focus. */
function orbit(tasks, ctx, { halted, approvals }) {
  const live = tasks.slice(0, 12);
  const n = live.length;
  const start = -Math.PI / 2 + 0.5;
  const gap = n > 1 ? 0.16 : 0;
  const span = n ? (Math.PI * 2 - 0.9 - gap * (n - 1)) / n : 0;
  const arcs = live.map((t, i) => {
    const a0 = start + i * (span + gap), a1 = a0 + span;
    const a = el('path', { class: `arc${t.status === 'waiting' ? ' waiting' : ''}`, d: arcPath(a0, a1), tabindex: 0, role: 'button',
      'aria-label': `${STATUS_TEXT[t.status] || t.status}: ${clip(t.goal, 100)}` }, el('title', {}, clip(t.goal, 140)));
    a.addEventListener('click', () => ctx.showReceipt(t.id));
    a.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); ctx.showReceipt(t.id); } });
    return a;
  });
  // The node sits where the ring opens when idle, and at the head of the first arc when working.
  const na = n ? start + span : -Math.PI / 2 + 0.5 - 0.45;
  const node = el('g', { class: 'node-group' }, el('circle', { class: 'node', cx: (C + R * Math.cos(na)).toFixed(2), cy: (C + R * Math.sin(na)).toFixed(2), r: 9 }));
  const svg = el('svg', { viewBox: '0 0 260 260', role: 'img', 'aria-label': n ? `${plural(n, 'task')} in progress` : 'No tasks in progress' },
    el('defs', {}, el('linearGradient', { id: 'giltGrad', x1: 0, y1: 0, x2: 1, y2: 1 }, el('stop', { offset: 0, 'stop-color': '#F2DC9B' }), el('stop', { offset: 1, 'stop-color': '#B8893A' }))),
    el('circle', { class: 'bezel', cx: C, cy: C, r: 124 }),
    el('path', { class: 'track', d: arcPath(-Math.PI / 2 + 0.5, -Math.PI / 2 + 0.5 + Math.PI * 2 - 0.9) }),
    arcs, node);
  const working = live.filter((t) => t.status === 'running' || t.status === 'leased');
  const waiting = live.filter((t) => t.status === 'waiting');
  const headline = halted ? 'Stopped' : working.length ? `${plural(working.length, 'agent')} working` : waiting.length ? `${plural(waiting.length, 'task')} waiting` : 'All quiet';
  const focus = working[0] || waiting[0];
  return el('div', { class: `orbit${halted ? ' halted' : working.length ? ' working' : ''}` }, svg,
    el('div', {},
      el('p', { class: 'now' }, headline),
      el('p', { class: 'now-sub' }, halted ? 'Nothing acts until you resume.' : focus ? clip(focus.goal, 180) : 'Operator is watching your connected accounts and will start work when something needs doing.'),
      approvals ? el('p', { class: 'focus' }, el('b', {}, plural(approvals, 'decision')), approvals === 1 ? 'is waiting for you below.' : 'are waiting for you below.') : null));
}

function approvalRow(a, ctx, refresh) {
  const isQuestion = a.category === 'question';
  const answer = el('input', { class: 'field', type: 'text', placeholder: isQuestion ? 'Your answer' : 'Note (optional)', 'aria-label': 'Answer' });
  const remember = el('select', { class: 'field', 'aria-label': 'Remember this decision' },
    el('option', { value: '' }, 'Just this once'), el('option', { value: 'task' }, 'Allow for this task'), el('option', { value: 'kind' }, 'Allow for this kind of agent'));
  const decide = (approved) => act(() => ctx.core('approval.decide', { id: a.id, approved, answer: answer.value || undefined,
    ...(approved && remember.value && !isQuestion ? { remember: { scope: remember.value } } : {}) }), approved ? (isQuestion ? 'Answer sent' : 'Approved') : (isQuestion ? 'Skipped' : 'Declined')).then(refresh);
  return el('div', { class: 'row', style: { gridTemplateColumns: '1fr auto' } },
    el('div', { class: 'title' }, el('b', {}, a.summary), el('span', {}, [a.category, KIND[a.kind] || a.kind, a.context?.reason].filter(Boolean).join(', '))),
    el('div', { class: 'decide' }, answer, isQuestion || ['purchase', 'credentials'].includes(a.category) ? null : remember,
      el('span', { class: 'pair' }, btn(isQuestion ? 'Send' : 'Approve', () => decide(true), 'primary small'), btn(isQuestion ? 'Skip' : 'Decline', () => decide(false), 'small'))));
}

export function taskRow(t, ctx) {
  const st = taskStatus(t);
  // The tab a browser agent controls, which the owner can bring forward; a site it waits for.
  const live = st.tab || st.site ? el('span', { class: 'task-live' },
    st.tab ? [`Controlling tab: ${clip(st.tab.title || st.tab.host || `tab ${st.tab.id}`, 60)}${st.tab.host && st.tab.title ? ` (${st.tab.host})` : ''} `,
      btn('Show tab', () => act(() => ctx.rpc('chrome.showTab', { tab: st.tab.id }), 'Brought the tab forward'), 'ghost small')] : null,
    st.site ? btn(`Allow ${hostOf(st.site)}`, () => act(() => ctx.rpc('chrome.allowSite', { origin: st.site }), `Agents can use ${hostOf(st.site)} in your Chrome`), 'small') : null) : null;
  return row({
    lead: chip(st.label, st.tone), title: clip(t.goal, 140),
    sub: [[KIND[t.kind] || t.kind, st.detail].filter(Boolean).join(': ').slice(0, 220), live ? [' ', live] : null],
    meta: [when(t.finished_at || t.started_at || t.created_at)],
    onopen: () => ctx.showReceipt(t.id),
    menu: () => [
      { label: 'Open receipt', run: () => ctx.showReceipt(t.id) },
      ['queued', 'running', 'waiting', 'leased'].includes(t.status) ? { label: 'Cancel', danger: true, run: () => act(() => ctx.core('task.cancel', { id: t.id }), 'Cancelling') } : null,
      { label: 'Copy goal', run: () => navigator.clipboard?.writeText(t.goal) },
    ],
  });
}

export async function mount(view, ctx) {
  // The setup checklist sits above the rest and renders on its own: it matters most when the core is down.
  const setupBox = el('div'), body = el('div');
  view.append(el('div', { class: 'view-body' }, setupBox, body));
  let timer = null, setupTimer = null, alive = true;
  const setup = () => { if (alive && ctx.state.info) renderSetup(setupBox, ctx).catch(() => {}); };

  async function render() {
    if (!ctx.state.info && !ctx.rpc) return;
    let b, metrics, outcomes, res, hist;
    try {
      [b, metrics, outcomes, res, hist] = await Promise.all([
        ctx.core('briefing'),
        ctx.core('metrics.summary', { since: Date.now() - DAY }),
        ctx.core('outcomes.summary', { since: Date.now() - 7 * DAY }).catch(() => null),
        ctx.rpc('resources.latest').catch(() => null),
        ctx.rpc('resources.history', { n: 60 }).catch(() => []),
      ]);
    } catch (e) {
      fill(body, el('div', { class: 'view-head' }, el('h1', {}, 'Overview')), empty('Operator\'s core is not available.', e.message));
      return;
    }
    if (!alive) return;
    const approvals = b.needs_you.approvals || [];
    const inflight = [...b.running, ...b.needs_you.waiting_tasks];
    const queued = await ctx.core('task.list', { status: ['queued', 'leased'], limit: 20 }).catch(() => []);
    const done = b.completed_last_24h, failed = b.failed_last_24h;
    const verified = done.filter((t) => t.verified === true).length;
    const t = metrics.tasks || {};
    const cur = outcomes?.current;
    const probs = outcomes?.problems || {};
    const probTotal = Object.values(probs).reduce((a, x) => a + x, 0);
    const commitments = [...b.overdue, ...b.due_today].filter((v, i, all) => all.findIndex((x) => x.id === v.id) === i);

    fill(body, 
      orbit([...inflight, ...queued], ctx, { halted: ctx.state.halted, approvals: approvals.length }),
      approvals.length || b.needs_you.waiting_tasks.length ? section('Needs you', el('div', { class: 'rows' },
        approvals.map((a) => approvalRow(a, ctx, render)), b.needs_you.waiting_tasks.map((x) => taskRow(x, ctx))), { sub: plural(approvals.length + b.needs_you.waiting_tasks.length, 'item') }) : null,
      section('Last 24 hours', el('div', { class: 'figures' },
        figure(done.length, 'Tasks completed', { note: done.length ? `${verified} verified independently` : '' }),
        figure(failed.length, 'Failed'),
        figure(t.success_rate != null && t.finished ? pct(t.success_rate) : null, 'Success rate', { note: t.finished ? `of ${t.finished}` : '' }),
        figure(money(metrics.cost_usd ?? null), 'Model spend', { note: Object.keys(metrics.providers || {}).length ? `${Object.values(metrics.providers).reduce((a, p) => a + p.calls, 0)} calls` : '' }),
        figure(cur ? cur.problems_resolved : null, 'Problems solved this week', { note: probTotal ? `${probTotal} found in all` : '' }),
      ), { sub: 'measured by the daemon' }),
      el('div', { class: 'cols' },
        section('Outcomes', done.length || failed.length ? el('div', { class: 'rows' }, [...failed, ...done].sort((a, x) => (x.finished_at || 0) - (a.finished_at || 0)).slice(0, 10).map((x) => taskRow(x, ctx)))
          : empty('Nothing finished in the last day.', 'Give Operator something to do from the command window.'), { right: btn('All agents', () => ctx.navigate('agents'), 'ghost small') }),
        section('Due', commitments.length ? el('div', { class: 'rows' }, commitments.slice(0, 10).map((i) => row({
          lead: chip(i.due_at < Date.now() ? 'Overdue' : 'Today', i.due_at < Date.now() ? 'bad' : 'gilt'), title: i.title, sub: [i.kind, i.source].filter(Boolean).join(', '), meta: [when(i.due_at)],
        }))) : empty('No deadlines today.', 'Operator reads them from your connected calendars, courses and mail.'))),
      section('This computer', el('div', { class: 'cols' },
        el('div', { class: 'figures' },
          figure(res ? res.cpu.toFixed(1) : null, 'Operator CPU', { unit: '%', note: '100% is one full core' }),
          figure(res ? Math.round(res.rss_mb) : null, 'Memory', { unit: 'MB' }),
          figure(ctx.state.counts.running, 'Agents running')),
        el('div', {}, spark(hist.map((h) => h.cpu), { label: 'Operator CPU, recent samples' }), el('p', { class: 'muted', style: { margin: '6px 0 0', fontSize: 'var(--t-sm)' } }, res ? `Sampled ${when(res.at)} across the app, desktop host, daemon and agents.` : 'The process sampler has not reported yet.'))),
      ),
    );
  }

  const schedule = () => { clearTimeout(timer); timer = setTimeout(render, 400); };
  const scheduleSetup = () => { clearTimeout(setupTimer); setupTimer = setTimeout(setup, 600); };
  const off = ctx.subscribe((e) => {
    if (e.kind === 'halted') schedule();
    if (e.kind === 'core' && /^(task|approval|item|problem|control)\./.test(e.data?.type || '')) schedule();
    if ((e.kind === 'core' && /^(endpoint|providers?|config|chrome)\./.test(e.data?.type || '')) || e.kind === 'health') scheduleSetup();
  });
  const poll = setInterval(render, 20_000);
  await Promise.all([render(), setup()]);
  return { unmount() { alive = false; off(); clearInterval(poll); clearTimeout(timer); clearTimeout(setupTimer); } };
}
