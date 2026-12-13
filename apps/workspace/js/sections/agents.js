// Agents: the workers registered with the daemon, the processes it supervises, what each part of
// Operator costs this computer, and every task by state with its receipt.
import { el, fill, btn, chip, row, empty, section, head, act, when, clip, plural, dot } from '../ui.js';
import { taskRow } from './overview.js';

const TABS = [['active', 'In progress', ['running', 'leased', 'waiting', 'queued']], ['completed', 'Completed', ['completed']], ['failed', 'Failed', ['failed']], ['cancelled', 'Cancelled', ['cancelled']]];
const GROUP_LABEL = { app: 'Operator app', desktop: 'Desktop host and browser', daemon: 'Daemon', agents: 'Agents' };
let tab = 'active';

export async function mount(view, ctx) {
  const workersBox = el('div'), procBox = el('div'), resBox = el('div'), tasksBox = el('div'), tabs = el('div', { class: 'tabs', role: 'tablist' });
  let alive = true, timer = null;

  async function renderTop() {
    const [workers, procs, res] = await Promise.all([ctx.core('worker.list').catch(() => null), ctx.core('process.list').catch(() => null), ctx.rpc('resources.latest').catch(() => null)]);
    if (!alive) return;
    if (!workers) { fill(workersBox, empty('The core is not available.')); return; }
    fill(workersBox, workers.length ? el('div', { class: 'rows' }, workers.slice(0, 30).map((w) => row({
      lead: dot(w.status === 'online' ? 'ok' : w.status === 'stopped' ? 'bad' : ''),
      title: w.name, sub: `${(w.kinds || []).join(', ')}${w.capabilities?.length ? `; can ${w.capabilities.slice(0, 5).join(', ')}` : ''}`,
      meta: [`${w.capacity} at once`, w.status === 'online' ? 'online' : `seen ${when(w.last_seen)}`],
    }))) : el('div', {}, empty('No agents are running.', 'Agents start once a model provider has a key. Browser and desktop agents need an Anthropic key, because they use computer use.'), btn('Open Connections', () => ctx.navigate('connections'), 'small')));
    fill(procBox, procs?.length ? el('div', { class: 'rows' }, procs.map((p) => row({
      lead: dot(p.status === 'running' ? 'ok' : p.status === 'backoff' || p.status === 'starting' ? 'wait' : 'bad'),
      title: p.name, sub: [p.status, p.restarts ? `restarted ${plural(p.restarts, 'time')}` : '', p.error ? clip(p.error, 120) : ''].filter(Boolean).join(', '),
      meta: [p.pid ? `pid ${p.pid}` : ''],
    }))) : empty('No supervised processes.'));
    if (res?.groups) {
      fill(resBox, el('table', { class: 'data' }, el('thead', {}, el('tr', {}, el('th', {}, 'Part'), el('th', { class: 'num' }, 'CPU'), el('th', { class: 'num' }, 'Memory'), el('th', { class: 'num' }, 'Processes'))),
        el('tbody', {}, Object.entries(res.groups).map(([k, g]) => el('tr', {}, el('td', {}, GROUP_LABEL[k] || k),
          el('td', { class: 'num' }, g ? `${g.cpu.toFixed(1)}%` : el('span', { class: 'unknown' }, 'not running')), el('td', { class: 'num' }, g ? `${Math.round(g.rss_mb)} MB` : ''), el('td', { class: 'num' }, g ? String(g.processes) : ''))),
          el('tr', {}, el('td', {}, el('b', {}, 'Total')), el('td', { class: 'num' }, el('b', {}, `${res.cpu.toFixed(1)}%`)), el('td', { class: 'num' }, el('b', {}, `${Math.round(res.rss_mb)} MB`)), el('td')))),
        el('p', { class: 'muted', style: { fontSize: 'var(--t-sm)' } }, `Sampled ${when(res.at)}. Idle parts are sampled once a minute while the window is closed.`));
    } else fill(resBox, el('p', { class: 'muted' }, 'The process sampler has not reported yet.'));
  }

  async function renderTasks() {
    const [, , statuses] = TABS.find((t) => t[0] === tab);
    const list = await ctx.core('task.list', { status: statuses, limit: 100 }).catch((e) => e);
    if (!alive) return;
    fill(tabs, ...TABS.map(([id, label]) => el('button', { type: 'button', role: 'tab', 'aria-selected': String(id === tab), onclick: () => { tab = id; renderTasks(); } }, label)));
    if (list instanceof Error) { fill(tasksBox, empty('The core is not available.', list.message)); return; }
    const order = { running: 0, leased: 1, waiting: 2, queued: 3 };
    list.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || (b.updated_at - a.updated_at));
    fill(tasksBox, list.length ? el('div', { class: 'rows' }, list.map((t) => taskRow(t, ctx))) : empty(tab === 'active' ? 'No agent work in progress.' : 'Nothing here yet.'));
  }

  view.append(el('div', { class: 'view-body' },
    head('Agents', 'Every agent runs as a worker of the Operator daemon, which leases it tasks, journals what it does, and stops it the moment you press Stop.', [btn('Refresh', () => { renderTop(); renderTasks(); }, 'ghost small')]),
    section('Tasks', [tabs, tasksBox]),
    el('div', { class: 'cols' }, section('Workers', workersBox), section('Processes', procBox)),
    section('Resource use', resBox)));
  await Promise.all([renderTop(), renderTasks()]);
  const schedule = () => { clearTimeout(timer); timer = setTimeout(renderTasks, 300); };
  const off = ctx.subscribe((e) => { if (e.kind === 'core' && /^(task|worker)\./.test(e.data?.type || '')) { schedule(); if (e.data.type.startsWith('worker.')) renderTop(); } });
  const poll = setInterval(renderTop, 10_000);
  return { unmount() { alive = false; off(); clearInterval(poll); clearTimeout(timer); } };
}
