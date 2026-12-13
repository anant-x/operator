// Command: the same composer as the floating window, with answers and the commands' tasks below.
import { el, fill, row, chip, empty, section, head, when, clip, toast, describeSchedule, KIND, STATUS_TEXT, STATUS_TONE } from '../ui.js';
import { composer, awaitAnswer } from '../composer.js';
import { taskRow } from './overview.js';

const answers = []; // this window's answers, newest first (kept while the window is open)

export async function mount(view, ctx, opts = {}) {
  const answersBox = el('div', { class: 'rows' });
  const tasksBox = el('div', { class: 'rows' });
  const c = composer({
    rpc: ctx.rpc,
    onSubmitted: async (r, text) => {
      if (r.route === 'ask') {
        const entry = { q: text, at: Date.now(), a: null };
        answers.unshift(entry);
        renderAnswers();
        entry.a = await awaitAnswer(ctx.subscribe, r.question.id) || { answer: 'No answer arrived. The intelligence engine runs in the agent host; check Agents.' };
        renderAnswers();
      } else if (r.route === 'desktop') {
        ctx.navigate('autopilot');
      } else if (r.route === 'schedule') {
        toast(`Scheduled: ${describeSchedule(r.schedule)}`);
      } else renderTasks();
    },
  });

  function renderAnswers() {
    fill(answersBox, ...(answers.length ? answers.slice(0, 8).map((x) => el('div', { class: 'row', style: { gridTemplateColumns: '1fr', gap: '6px' } },
      el('div', { class: 'title' }, el('b', {}, x.q), el('span', {}, when(x.at))),
      x.a ? el('div', { class: 'answer' }, x.a.answer || x.a.error || 'No answer.', ...(x.a.sources || []).slice(0, 4).map((s, i) => el('div', { class: 'muted', style: { fontSize: 'var(--t-sm)', marginTop: '6px' } }, `[${i + 1}] ${s.source}: ${clip(s.text, 160)}`)))
        : el('div', { class: 'muted' }, 'Looking through what Operator knows')))
      : [empty('No questions yet.', 'Questions are answered from your memory, world model and connected accounts.')]));
  }
  async function renderTasks() {
    const list = await ctx.core('task.list', { limit: 200 }).catch(() => null);
    if (!list) { fill(tasksBox, empty('The core is not available.')); return; }
    const mine = list.filter((t) => t.source === 'command' || t.source === 'workflow').slice(0, 25);
    fill(tasksBox, ...(mine.length ? mine.map((t) => taskRow(t, ctx)) : [empty('No commands run yet.', 'Each command becomes a task with its own receipt.')]));
  }

  view.append(el('div', { class: 'view-body' },
    head('Command', 'Tell Operator what to do. It picks the agent; you can choose another before running. The floating window opens anywhere with ' + ctx.prettyKeys(ctx.state.settings?.shortcuts?.command) + '.'),
    c.node,
    el('div', { class: 'cols' }, section('Answers', answersBox), section('Commands', tasksBox, { sub: 'newest first' }))));
  renderAnswers();
  await renderTasks();
  if (opts.text) c.setText(opts.text); else c.focus();
  const off = ctx.subscribe((e) => { if (e.kind === 'core' && /^task\./.test(e.data?.type || '')) renderTasks(); });
  return { unmount: off, focus: (o) => o?.text ? c.setText(o.text) : c.focus() };
}
