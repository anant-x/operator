// Skills: procedures Operator learned from solved problems, and the connectors it built for apps
// it could not use. Each connector's operations are listed with what they may change; only the
// owner can enable one, and every changing call is still checked against the owner's rules.
import { el, fill, btn, chip, row, empty, section, head, act, clip, plural } from '../ui.js';

const SKILL_TONE = { active: 'ok', degraded: 'wait', proposed: 'gilt', retired: '' };
const CONN_TONE = { enabled: 'ok', tested: 'gilt', failed: 'bad', disabled: '', proposed: 'wait', rejected: '' };

export async function mount(view, ctx) {
  const { openDrawer, closeDrawer } = await import('../ui.js');
  const skillsBox = el('div'), connBox = el('div');
  let alive = true;

  function skillDetail(s) {
    const rate = s.runs ? `${Math.round((s.successes / s.runs) * 100)}% of ${plural(s.runs, 'run')}` : 'Not used yet';
    openDrawer(`${s.name}`, [
      el('div', { class: 'inline' }, chip(s.status, SKILL_TONE[s.status] || ''), chip(`version ${s.version}`), s.module ? chip(s.module) : null),
      el('p', { class: 'soft' }, rate),
      el('div', {}, el('h3', { class: 'soft', style: { font: '500 var(--t-base) var(--font-ui)' } }, 'Steps'), el('ol', {}, (s.steps || []).map((st) => el('li', {}, `${st.kind}: ${clip(st.goal, 300)}`)))),
      s.prerequisites?.length ? el('p', {}, el('b', {}, 'Needs: '), s.prerequisites.join('; ')) : null,
      s.failure_conditions?.length ? el('p', {}, el('b', {}, 'Known failures: '), s.failure_conditions.join('; ')) : null,
      s.recovery?.length ? el('p', {}, el('b', {}, 'Recovery: '), s.recovery.join('; ')) : null,
      el('div', { class: 'inline' },
        s.status !== 'active' ? btn('Use again', () => act(() => ctx.core('skill.set_status', { id: s.id, version: s.version, status: 'active' }), 'Skill active').then(() => { closeDrawer(); render(); }), 'primary') : null,
        s.status !== 'retired' ? btn('Retire', () => act(() => ctx.core('skill.set_status', { id: s.id, version: s.version, status: 'retired' }), 'Skill retired').then(() => { closeDrawer(); render(); })) : null),
    ]);
  }
  function connDetail(c) {
    const ops = c.spec?.operations || [];
    const failed = (c.tests?.results || []).filter((r) => !r.ok);
    const set = (status, label) => act(() => ctx.core('connector.set_status', { id: c.id, status }), label).then(() => { closeDrawer(); render(); });
    let host = '';
    try { host = new URL(c.spec?.base_url).host; } catch {}
    openDrawer(c.name, [
      el('div', { class: 'inline' }, chip(c.status, CONN_TONE[c.status] || ''), chip(`version ${c.version}`), host ? chip(host) : null),
      c.purpose ? el('p', { class: 'soft' }, c.purpose) : null,
      el('table', { class: 'data' }, el('thead', {}, el('tr', {}, el('th', {}, 'Operation'), el('th', {}, 'Request'), el('th', {}, 'Effect'))),
        el('tbody', {}, ops.map((o) => el('tr', {}, el('td', {}, o.id), el('td', { class: 'code' }, `${o.method} ${o.path}`),
          el('td', {}, o.category === 'read' ? 'Reads only' : `Changes something (${o.category}); checked against your rules each time`))))),
      c.spec?.credential ? el('p', { class: 'muted' }, `Its key is read from your credential store as ${c.spec.credential}. Operator never stores it elsewhere.`) : null,
      failed.length ? el('div', {}, el('h3', { class: 'soft', style: { font: '500 var(--t-base) var(--font-ui)' } }, 'Test failures'), el('ul', {}, failed.map((r) => el('li', {}, `${r.operation}: ${r.detail}`)))) : null,
      el('div', { class: 'inline' },
        c.status === 'tested' || (c.status === 'disabled' && c.tests?.ok) ? btn('Enable', () => set('enabled', `${c.name} enabled`), 'primary') : null,
        c.status === 'enabled' ? btn('Disable', () => set('disabled', `${c.name} disabled`)) : null,
        !['rejected', 'enabled'].includes(c.status) ? btn('Reject', () => set('rejected', `${c.name} rejected`), 'danger') : null),
    ]);
  }

  async function render() {
    let skills, conns;
    try { [skills, conns] = await Promise.all([ctx.core('skill.list', {}), ctx.core('connector.list', {}).catch(() => [])]); }
    catch (e) { fill(skillsBox, empty('The core is not available.', e.message)); return; }
    if (!alive) return;
    const order = { proposed: 0, degraded: 1, active: 2, retired: 3 };
    skills.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || (b.runs || 0) - (a.runs || 0));
    fill(skillsBox, skills.length ? el('div', { class: 'rows' }, skills.map((s) => row({
      lead: chip(s.status, SKILL_TONE[s.status] || ''), title: s.name, sub: [s.module, `${plural((s.steps || []).length, 'step')}`, s.runs ? `${Math.round((s.successes / s.runs) * 100)}% of ${plural(s.runs, 'run')} succeeded` : 'not used yet'].filter(Boolean).join(', '),
      meta: [`v${s.version}`], onopen: () => skillDetail(s),
      menu: () => [{ label: 'Details', run: () => skillDetail(s) }, s.status !== 'retired' ? { label: 'Retire', run: () => act(() => ctx.core('skill.set_status', { id: s.id, version: s.version, status: 'retired' }), 'Skill retired').then(render) } : null],
    }))) : empty('No skills yet.', 'Each problem Operator solves and verifies teaches it a reusable procedure.'));
    const shown = conns.filter((c) => c.status !== 'rejected');
    fill(connBox, shown.length ? el('div', { class: 'rows' }, shown.map((c) => row({
      lead: chip(c.status === 'tested' ? 'Waiting for you' : c.status, CONN_TONE[c.status] || ''), title: c.name, sub: clip(c.purpose || '', 160),
      meta: [`${plural((c.spec?.operations || []).length, 'operation')}`], onopen: () => connDetail(c),
    }))) : empty('No connectors built.', 'When work needs an app Operator cannot reach, it builds and tests a connector here for you to approve.'));
  }

  view.append(el('div', { class: 'view-body' },
    head('Skills', 'What Operator has learned to do, and the connectors it built. Nothing Operator builds can widen its own permissions: you enable each connector, and your rules apply to every call.', [btn('Refresh', () => render(), 'ghost small')]),
    section('Learned skills', skillsBox), section('Connectors Operator built', connBox)));
  await render();
  const off = ctx.subscribe((e) => { if (e.kind === 'core' && /^(skill|connector)\./.test(e.data?.type || '')) render(); });
  return { unmount() { alive = false; off(); } };
}
