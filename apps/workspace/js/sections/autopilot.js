// Autopilot: the desktop agent controlling this computer, live. The latest frame with the element
// being acted on marked, what it is doing and why, its questions, the queue, and the controls.
// The run itself lives in the desktop host; this view only reflects its events.
import { el, fill, btn, chip, empty, section, head, act, clock, money, duration, clip, toast } from '../ui.js';

const MODELS = [['claude-opus-5-5', 'Opus 5.5'], ['claude-sonnet-5-5', 'Sonnet 5.5'], ['claude-haiku-5-5', 'Haiku 5.5'], ['claude-fable-5-2', 'Fable 5.2']];
const live = { frame: null, point: null, stream: [], phase: 'idle', cost: 0, turns: 0, actions: 0, started: 0, ask: null, queue: [], last: null };
let installed = false;
const viewers = new Set();

function record(d) {
  const at = Date.now();
  switch (d.type) {
    case 'frame': live.frame = d; break;
    case 'status':
      live.phase = d.phase; if (d.cost != null) live.cost = d.cost; if (d.turn != null) live.turns = d.turn;
      if (d.phase === 'starting') { live.started = at; live.stream = []; live.actions = 0; live.cost = 0; live.point = null; live.last = null; live.stream.unshift({ at, kind: 'say', text: `Started: ${d.goal}` }); }
      break;
    case 'action':
      if (d.name !== 'policy' && d.name !== 'wait' && !d.error) live.actions++;
      live.point = d.point || null;
      live.stream.unshift({ at, kind: 'action', name: d.name, text: d.error ? `${d.name} failed: ${d.error}` : d.text || d.name });
      break;
    case 'thought': live.stream.unshift({ at, kind: 'thought', text: d.text }); break;
    case 'say': live.stream.unshift({ at, kind: 'say', text: d.text }); break;
    case 'file': live.stream.unshift({ at, kind: 'action', name: 'file', text: `Saved ${d.path}` }); break;
    case 'ask': live.ask = d; break;
    case 'queue': live.queue = d.queue || []; break;
    case 'done': live.phase = 'idle'; live.ask = null; live.last = { ok: true, text: d.summary, check: d.check, cost: d.cost, actions: d.actions }; live.stream.unshift({ at, kind: 'say', text: `Done and verified: ${d.summary || ''}` }); break;
    case 'stopped': live.phase = 'idle'; live.ask = null; live.last = { ok: false, text: d.reason, cost: d.cost }; live.stream.unshift({ at, kind: 'say', text: `Stopped: ${d.reason || ''}` }); break;
  }
  live.stream.length = Math.min(live.stream.length, 300);
  for (const v of viewers) v(d.type);
}

export async function mount(view, ctx) {
  if (!installed) { installed = true; ctx.subscribe((e) => { if (e.kind === 'autopilot' && e.data?.type) record(e.data); }); }
  let status = null;
  try { status = await ctx.rpc('autopilot', { kind: 'status' }); } catch (e) { view.append(el('div', { class: 'view-body' }, head('Autopilot'), empty('Autopilot is not available.', e.message))); return; }
  live.queue = status.queue || [];
  if (!status.running && live.phase !== 'idle') live.phase = 'idle';
  if (status.running && live.phase === 'idle') live.phase = 'working';

  const screen = el('div', { class: 'screen', 'aria-label': 'What Autopilot sees' });
  const now = el('div', {});
  const stream = el('div', { class: 'stream', 'aria-live': 'polite' });
  const askBox = el('div');
  const queueBox = el('div');
  const controls = el('div');
  const goal = el('textarea', { class: 'field', rows: 3, placeholder: 'Describe the task. Autopilot sees the screen and uses the keyboard and mouse, asking before anything consequential.' });
  const autonomy = el('select', { class: 'field' }, el('option', { value: 'supervised' }, 'Ask before every input'), el('option', { value: 'balanced' }, 'Ask before consequential actions'), el('option', { value: 'full', selected: true }, 'Follow my standing rules'));
  const model = el('select', { class: 'field' }, MODELS.map(([v, l]) => el('option', { value: v }, l)));
  const effort = el('select', { class: 'field' }, ['low', 'medium', 'high', 'xhigh', 'max'].map((v) => el('option', { value: v, selected: v === 'medium' }, v)));
  const minutes = el('input', { class: 'field', type: 'number', min: 1, max: 240, value: 45 });
  const cost = el('input', { class: 'field', type: 'number', min: 0.5, max: 200, step: 0.5, value: 10 });
  const hide = el('input', { type: 'checkbox', class: 'switch', checked: true });
  const fast = el('input', { type: 'checkbox', class: 'switch' });
  const message = el('input', { class: 'field', type: 'text', placeholder: 'Tell Autopilot something while it works (it reads it on its next step)' });

  const running = () => live.phase !== 'idle';
  function renderScreen() {
    const f = live.frame;
    if (!f) { fill(screen, el('span', { class: 'muted' }, running() ? 'Waiting for the first frame' : 'The screen appears here while Autopilot works.')); return; }
    const img = el('img', { src: f.image, alt: 'Latest screen frame' });
    const kids = [img];
    if (live.point && f.width && f.height) {
      const [x, y] = live.point;
      kids.push(el('div', { class: 'target', style: { left: `calc(${(x / f.width) * 100}% - 14px)`, top: `calc(${(y / f.height) * 100}% - 14px)`, width: '28px', height: '28px' } }));
    }
    fill(screen, ...kids);
  }
  function renderNow() {
    const lastAction = live.stream.find((s) => s.kind === 'action');
    const lastWhy = live.stream.find((s) => s.kind === 'say' || s.kind === 'thought');
    fill(now, 
      el('div', { class: 'inline', style: { marginBottom: '8px' } }, chip(running() ? ({ starting: 'Starting', thinking: 'Deciding', verifying: 'Checking the result' }[live.phase] || 'Working') : 'Idle', running() ? 'gilt' : ''),
        running() ? el('span', { class: 'muted' }, `${live.actions} actions, ${money(live.cost) || '$0.00'}, ${duration(Date.now() - live.started) || '0 s'}`) : null),
      lastAction && running() ? el('p', { style: { margin: '0 0 6px', fontSize: 'var(--t-md)' } }, lastAction.text) : null,
      lastWhy && running() ? el('p', { class: 'soft', style: { margin: 0 } }, clip(lastWhy.text, 280)) : null,
      !running() && live.last ? el('p', { class: live.last.ok ? '' : 'soft', style: { margin: 0 } }, live.last.ok ? 'Last run finished and was checked independently: ' : 'Last run stopped: ', live.last.text || '') : null);
  }
  function renderStream() {
    fill(stream, ...(live.stream.length ? live.stream.slice(0, 120).map((s) => el('div', { class: `item ${s.kind}` }, el('div', { class: 'when' }, clock(s.at)),
      s.kind === 'action' ? [el('b', {}, s.name), ' ', s.text] : s.text)) : [el('p', { class: 'muted' }, 'Actions, decisions and messages appear here.')]));
  }
  function renderAsk() {
    const q = live.ask;
    if (!q) { fill(askBox); return; }
    const answer = el('input', { class: 'field', type: 'text', placeholder: q.kind === 'question' ? 'Your answer' : 'Note (optional)' });
    const reply = (approved) => act(() => ctx.rpc('autopilot', { kind: 'answer', id: q.id, approved, answer: answer.value }), approved ? 'Sent' : 'Declined').then((r) => { if (r) { live.ask = null; renderAsk(); } });
    fill(askBox, el('div', { class: 'ask', role: 'alert' },
      el('b', {}, q.kind === 'question' ? 'Autopilot is asking' : `Approval needed${q.category ? ` (${q.category})` : ''}`),
      el('p', { style: { margin: 0 } }, q.text), q.details ? el('p', { class: 'soft', style: { margin: 0 } }, q.details) : null, answer,
      el('div', { class: 'inline' }, btn(q.kind === 'question' ? 'Send answer' : 'Approve', () => reply(true), 'primary'), btn(q.kind === 'question' ? 'Skip' : 'Decline', () => reply(false)))));
    answer.focus();
  }
  function renderQueue() {
    const items = [];
    if (!running() && status.interrupted) items.push(el('div', { class: 'row', style: { gridTemplateColumns: '1fr auto' } },
      el('div', { class: 'title' }, el('b', {}, 'Interrupted: ' + clip(status.interrupted.goal, 120)), el('span', {}, 'Resuming checks the screen first and does not repeat steps that already happened.')),
      el('div', { class: 'inline' }, btn('Resume', () => act(() => ctx.rpc('autopilot', { kind: 'resume' }), 'Resuming').then(refresh), 'primary small'), btn('Discard', () => act(() => ctx.rpc('autopilot', { kind: 'discard' }), 'Discarded').then(refresh), 'small'))));
    for (const q of live.queue) items.push(el('div', { class: 'row', style: { gridTemplateColumns: '1fr auto' } }, el('div', { class: 'title' }, el('b', {}, clip(q.goal, 140)), el('span', {}, 'Queued')),
      btn('Remove', () => act(() => ctx.rpc('autopilot', { kind: 'cancel', id: q.id }), 'Removed'), 'small')));
    if (!running() && live.queue.length && !status.interrupted) items.push(el('div', { class: 'inline', style: { marginTop: '8px' } }, btn('Run the queue', () => act(() => ctx.rpc('autopilot', { kind: 'resume' }), 'Running the queue'), 'gilt small')));
    fill(queueBox, ...(items.length ? [el('div', { class: 'rows' }, items)] : [el('p', { class: 'muted' }, 'Nothing queued. Tasks you start while Autopilot works wait here.')]));
  }
  function renderControls() {
    const startBtn = btn(running() ? 'Queue it' : 'Start Autopilot', () => start(), 'primary');
    fill(controls, 
      goal,
      el('div', { class: 'cols', style: { gap: '12px', marginTop: '12px', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))' } },
        el('label', {}, el('span', { class: 'muted' }, 'Asks you'), autonomy), el('label', {}, el('span', { class: 'muted' }, 'Model'), model),
        el('label', {}, el('span', { class: 'muted' }, 'Effort'), effort), el('label', {}, el('span', { class: 'muted' }, 'Time limit, minutes'), minutes),
        el('label', {}, el('span', { class: 'muted' }, 'Spending limit, USD'), cost)),
      el('div', { class: 'inline', style: { marginTop: '12px' } }, el('label', { class: 'inline' }, hide, 'Hide Operator while it works'), el('label', { class: 'inline' }, fast, 'Fast mode (Opus 5.5, Fable 5.2)'),
        el('span', { style: { flex: 1 } }), startBtn),
      running() ? el('div', { class: 'inline', style: { marginTop: '12px' } }, message, btn('Send', () => send(), 'small')) : null);
    if (status.available === false) { startBtn.disabled = true; controls.prepend(el('p', { class: 'empty' }, el('b', {}, 'Autopilot cannot run here. '), status.reason || '')); }
  }
  async function start() {
    const g = goal.value.trim();
    if (!g) { goal.focus(); return; }
    const r = await act(() => ctx.rpc('autopilot', { kind: 'start', goal: g, autonomy: autonomy.value, model: model.value, effort: effort.value,
      maxMinutes: Number(minutes.value), maxCostUsd: Number(cost.value), hide: hide.checked, fast: fast.checked }));
    if (!r) return;
    goal.value = '';
    toast(r.queued ? `Queued (position ${r.position})` : 'Autopilot started');
    if (!r.queued) live.phase = 'starting';
    renderAll();
  }
  async function send() {
    const t = message.value.trim();
    if (!t) return;
    if (await act(() => ctx.rpc('autopilot', { kind: 'message', text: t }), 'Sent to Autopilot')) message.value = '';
  }
  async function refresh() { status = await ctx.rpc('autopilot', { kind: 'status' }).catch(() => status); live.queue = status.queue || live.queue; renderAll(); }
  function renderAll() { renderScreen(); renderNow(); renderStream(); renderAsk(); renderQueue(); renderControls(); stopBtn.hidden = !running(); }

  const stopBtn = btn('Stop Autopilot', () => act(() => ctx.rpc('autopilot', { kind: 'stop' }), 'Stopping'), 'danger');
  view.append(el('div', { class: 'view-body' },
    head('Autopilot', 'Operator works on this computer the way you would: it watches the screen, then types, clicks and drags. Approvals follow your rules, and every result is checked against what is actually on screen.', [stopBtn]),
    el('div', { class: 'live' }, el('div', {}, screen), el('div', { style: { display: 'grid', gap: '16px', alignContent: 'start' } }, now, askBox, section('Live', stream))),
    el('div', { class: 'cols' }, section(running() ? 'Next task' : 'New task', controls), section('Queue', queueBox))));
  renderAll();

  let pending = new Set(), raf = 0;
  const viewer = (type) => { pending.add(type); if (!raf) raf = requestAnimationFrame(flush); };
  function flush() {
    raf = 0;
    const t = pending; pending = new Set();
    if (t.has('frame') || t.has('action')) renderScreen();
    renderNow();
    if (t.has('action') || t.has('thought') || t.has('say') || t.has('status') || t.has('file') || t.has('done') || t.has('stopped')) renderStream();
    if (t.has('ask')) renderAsk();
    if (t.has('queue') || t.has('done') || t.has('stopped')) refresh();
    if (t.has('status') || t.has('done') || t.has('stopped')) { renderControls(); stopBtn.hidden = !running(); }
  }
  viewers.add(viewer);
  const tick = setInterval(() => { if (running()) renderNow(); }, 1000);
  return { unmount() { viewers.delete(viewer); clearInterval(tick); cancelAnimationFrame(raf); } };
}
