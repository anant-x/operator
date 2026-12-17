// Health: what works, what Operator is repairing by itself, and what needs the owner. Everything
// here comes from the desktop host's health engine, which checks the real installation,
// background service, agents, Chrome, providers, settings, tasks, updates, disk and permissions.
// Each issue says what is wrong, why, the evidence, whether Operator repairs it by itself, what the
// owner can do, and a diagnostic id that matches the repair journal and the exported report.
import { el, fill, btn, chip, row, empty, section, head, act, when, dot, toast, confirmSheet, openDrawer, closeDrawer, plural, duration } from '../ui.js';

/** Short button labels for the engine's repairs (its own labels are full sentences). */
export const REPAIR_BUTTON = {
  'core.start': 'Start the service', 'core.restart': 'Restart the service', 'core.leave_safe_mode': 'Leave safe mode',
  'agents.reload': 'Restart the agents', 'chrome.repair': 'Rewrite Chrome files', 'chrome.repair_pair': 'Repair Chrome Connection',
  'chrome.connect': 'Connect Chrome', 'install.record': 'Record installation', 'install.launch_agent': 'Fix Open at login',
  'install.open_canonical': 'Switch to the installed Operator', 'install.reveal': 'Show in Finder', 'install.install_self': 'Install in Applications',
  'install.archive': 'Archive the other copy', 'install.quit_instance': 'Quit the other copy', 'providers.discover': 'Refresh model lists',
  'config.migrate': 'Move settings', 'updates.check': 'Check for updates', 'updates.retry': 'Retry Update', 'updates.repair': 'Repair Updater',
  'permissions.open': 'Open System Settings',
};
const TONE = { ok: 'ok', degraded: 'warn', failed: 'bad', unknown: '' };
const STATUS_WORD = { ok: 'Working', degraded: 'Needs attention', failed: 'Not working', unknown: 'Not checked' };
const SEVERITY_WORD = { error: 'Not working', warning: 'Needs attention', info: 'Note' };

const hm = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
export const needsOwner = (issues = []) => issues.filter((i) => !i.automatic && i.severity !== 'info');

/** One sentence for the whole report, and a second with what could not be checked. */
export function verdict(rep) {
  const needs = needsOwner(rep.issues);
  const auto = rep.issues.filter((i) => i.automatic);
  const unknown = rep.components.filter((c) => c.status === 'unknown');
  let line;
  if (needs.length) line = `${plural(needs.length, 'thing')} ${needs.length === 1 ? 'needs' : 'need'} you.${auto.length ? ` Operator is repairing ${auto.length} more by itself.` : ''}`;
  else if (auto.length) line = `Operator is repairing ${plural(auto.length, 'thing')} by itself.`;
  else if (unknown.length) line = 'Everything Operator could check is working.';
  else line = 'Everything is working.';
  const sub = unknown.length ? `Not checked: ${unknown.map((c) => `${c.label} (${String(c.summary || 'no answer').replace(/\.$/, '')})`).join('; ')}.` : '';
  return { line, sub, tone: needs.some((i) => i.severity === 'error') ? 'bad' : needs.length ? 'warn' : auto.length ? 'wait' : 'ok' };
}

function autoNote(i) {
  const r = i.repair, b = r?.budget;
  if (i.automatic && r) {
    const next = b?.next_at > Date.now() ? `, next try at ${hm(b.next_at)}` : '';
    return `Operator repairs this by itself (${r.label.charAt(0).toLowerCase()}${r.label.slice(1)})${b ? `: ${b.left} of ${b.left + b.used} automatic tries left this hour${next}` : ''}.`;
  }
  if (r?.exhausted && b) return `Operator tried to repair this by itself ${plural(b.used, 'time')} in the last hour without success, and stopped so it does not loop. The button below tries again.`;
  return null;
}

// The redactor's counts by kind ({key: 2, email: 1}) as one line.
export function redactions(counts) {
  const e = Object.entries(counts || {}).filter(([, n]) => n > 0);
  if (!e.length) return 'Nothing needed replacing';
  return e.map(([k, n]) => `${n} ${k.replace(/_/g, ' ')}`).join(', ');
}

export async function mount(view, ctx, opts = {}) {
  let alive = true, rep = null, busy = false, timer = null;
  const top = el('div'), needsBox = el('div'), autoBox = el('div'), infoBox = el('div'), comps = el('div'), journal = el('div');
  const repairAllBtn = btn('Repair All', () => repairAll(), 'primary');
  const checkBtn = btn('Check again', () => load({ deep: true, announce: true }), '');
  const exportBtn = btn('Export diagnostic report', () => exportReport(), 'ghost');

  function setBusy(v) { busy = v; for (const b of [repairAllBtn, checkBtn]) b.disabled = v; }

  async function repair(i, id = i.repair?.id) {
    if (!id || busy) return;
    const label = REPAIR_BUTTON[id] || 'Repair';
    if (i.repair?.consequential && id === i.repair.id) {
      const ok = await confirmSheet(`${label}?`, `${i.repair.label}. ${i.owner_action || ''}`.trim(), label);
      if (!ok) return;
    }
    setBusy(true);
    const t = toast(`${label}: working`);
    try {
      const r = await ctx.rpc('health.repair', { code: i.code, repair: id, confirm: Boolean(i.repair?.consequential) });
      if (r.ok) toast(r.detail === 'Already resolved.' ? 'Already resolved' : `${label}: fixed`, 'ok');
      else toast(`${label}: not fixed. ${r.error || r.detail || ''}`.trim(), 'bad');
      if (r.report) { rep = r.report; render(); }
    } catch (e) { toast(e.message, 'bad'); }
    finally { t?.remove?.(); setBusy(false); renderJournal(); }
  }

  async function repairAll() {
    if (busy) return;
    setBusy(true);
    openDrawer('Repair All', el('p', { class: 'muted' }, 'Checking everything, then running each repair that needs no decision, in order. Chrome may take up to 15 seconds to reconnect.'));
    let r;
    try { r = await ctx.rpc('health.repairAll'); }
    catch (e) { setBusy(false); openDrawer('Repair All', el('p', { class: 'empty' }, e.message)); return; }
    setBusy(false);
    rep = r.report; render(); renderJournal();
    const list = (xs) => xs.length ? el('ul', { class: 'plain' }, xs.map((x) => el('li', {}, x.what))) : el('p', { class: 'muted' }, 'Nothing.');
    const fixed = r.before.issues.filter((b) => !r.after.issues.some((a) => a.code === b.code));
    openDrawer('Repair All', [
      el('dl', {}, el('dt', {}, 'Before'), el('dd', {}, r.before.issues.length ? plural(r.before.issues.length, 'issue') : 'No issues'),
        el('dt', {}, 'After'), el('dd', {}, r.after.issues.length ? plural(r.after.issues.length, 'issue') : 'No issues'),
        el('dt', {}, 'Fixed'), el('dd', {}, String(fixed.length))),
      el('div', {}, el('h3', { class: 'sub' }, 'What Operator did'),
        r.actions.length ? el('div', { class: 'rows' }, r.actions.map((a) => row({
          lead: chip(a.skipped ? 'Already fixed' : a.ok ? 'Fixed' : 'Not fixed', a.ok ? 'ok' : 'bad'),
          title: a.label || REPAIR_BUTTON[a.step] || a.step, sub: a.detail || '',
        }))) : el('p', { class: 'muted' }, 'No repair could run without a decision from you.')),
      r.decisions.length ? el('div', {}, el('h3', { class: 'sub' }, 'Needs your decision'),
        el('p', { class: 'muted' }, 'These change something you may want to choose yourself, so Repair All does not run them. Each has its button in Health.'),
        el('div', { class: 'rows' }, r.decisions.map((d) => row({ lead: dot('warn'), title: d.what, sub: d.repair?.label || '' })))) : null,
      el('div', {}, el('h3', { class: 'sub' }, 'Still open'), list(r.after.issues)),
      el('div', { class: 'inline' }, btn('Close', closeDrawer, 'ghost')),
    ]);
  }

  async function exportReport() {
    const t = toast('Writing the diagnostic report');
    try {
      const r = await ctx.rpc('health.export');
      t?.remove?.();
      openDrawer('Diagnostic report', [
        el('p', { class: 'soft' }, 'Saved on this computer. Nothing was sent anywhere. Keys, tokens, email addresses and your home folder\'s name are replaced before it is written; read it before you share it.'),
        el('dl', {}, el('dt', {}, 'File'), el('dd', { class: 'code' }, r.path), el('dt', {}, 'Size'), el('dd', {}, `${Math.max(1, Math.round(r.bytes / 1024))} KB`),
          el('dt', {}, 'Replaced'), el('dd', {}, redactions(r.redactions)), el('dt', {}, 'Written'), el('dd', {}, when(r.generated_at))),
        el('div', { class: 'inline' }, btn(ctx.state.info?.platform === 'darwin' ? 'Show in Finder' : 'Show the file', () => act(() => ctx.rpc('health.reveal', { path: r.path })), 'primary'),
          btn('Copy path', () => navigator.clipboard?.writeText(r.path).then(() => toast('Copied')), 'ghost')),
      ]);
    } catch (e) { t?.remove?.(); toast(e.message, 'bad'); }
  }

  function issueBlock(i) {
    const r = i.repair;
    const note = autoNote(i);
    const evidence = (i.evidence || []).filter(Boolean);
    const others = (i.ladder || []).filter((id) => id !== r?.id && REPAIR_BUTTON[id] && !['core.restart', 'install.install_self', 'install.archive', 'install.quit_instance', 'core.leave_safe_mode'].includes(id));
    return el('article', { class: `issue ${i.severity}`, 'aria-label': i.what, dataset: { code: i.code } },
      el('h3', {}, i.what),
      i.cause && !i.what.includes(i.cause) ? el('p', { class: 'soft' }, i.cause) : null,
      i.owner_action ? el('p', { class: 'todo' }, el('b', {}, 'What to do: '), i.owner_action) : null,
      note ? el('p', { class: 'auto' }, note) : null,
      r || others.length ? el('div', { class: 'inline' },
        r ? btn(i.automatic ? `${REPAIR_BUTTON[r.id] || 'Repair'} now` : REPAIR_BUTTON[r.id] || 'Repair', () => repair(i), i.automatic ? 'small' : r.consequential ? 'small' : 'gilt small', { disabled: busy || undefined }) : null,
        others.map((id) => btn(REPAIR_BUTTON[id], () => repair(i, id), 'ghost small'))) : null,
      el('details', {}, el('summary', {}, 'Evidence and history'),
        evidence.length ? el('ul', {}, evidence.map((e) => el('li', {}, String(e)))) : el('p', {}, 'No further evidence recorded.'),
        i.history?.length ? el('ul', {}, i.history.map((h) => el('li', {}, `${when(h.at)}: ${REPAIR_BUTTON[h.step] || h.step} ${h.source === 'auto' ? 'by Operator' : h.source === 'owner' ? 'by you' : ''}, ${h.ok ? 'fixed' : 'not fixed'}${h.detail ? ` (${h.detail})` : ''}`))) : null,
        el('p', { class: 'code' }, `Diagnostic id ${i.diagnostic_id}`)));
  }

  function render() {
    if (!alive || !rep) return;
    const v = verdict(rep);
    fill(top, el('div', { class: `verdict ${v.tone}` }, dot(v.tone), el('div', {}, el('p', { class: 'line' }, v.line),
      el('p', { class: 'muted' }, `Checked ${when(rep.checked_at)}${rep.deep ? ', including Chrome\'s launcher' : ''}, in ${duration(rep.duration_ms) || '0 ms'}.`, v.sub ? ` ${v.sub}` : ''))));
    const needs = needsOwner(rep.issues), auto = rep.issues.filter((i) => i.automatic), info = rep.issues.filter((i) => !i.automatic && i.severity === 'info');
    fill(needsBox, needs.length ? section('Needs you', el('div', { class: 'issues' }, needs.map(issueBlock)), { sub: plural(needs.length, 'issue') }) : null);
    fill(autoBox, auto.length ? section('Operator is handling', el('div', { class: 'issues' }, auto.map(issueBlock)), { sub: 'automatic repairs, limited to a few tries an hour' }) : null);
    fill(infoBox, info.length ? section('For your information', el('div', { class: 'issues' }, info.map(issueBlock))) : null);
    fill(comps, el('div', { class: 'rows' }, rep.components.map((c) => row({
      lead: dot(TONE[c.status]), title: c.label, sub: c.summary || '',
      meta: [chip(STATUS_WORD[c.status] || c.status, TONE[c.status])],
    }))));
    repairAllBtn.hidden = !rep.issues.some((i) => i.repair);
  }

  async function renderJournal() {
    const list = await ctx.rpc('health.journal', { limit: 30 }).catch(() => null);
    if (!alive) return;
    fill(journal, list === null ? empty('The repair journal could not be read.') : list.length ? el('div', { class: 'rows' }, list.map((e) => row({
      lead: chip(e.ok ? 'Fixed' : 'Not fixed', e.ok ? 'ok' : 'bad'),
      title: REPAIR_BUTTON[e.step] ? `${REPAIR_BUTTON[e.step]} (${e.component})` : `${e.component}: ${e.step}${e.action && e.action !== e.step ? `, ${e.action}` : ''}`,
      sub: [e.source === 'auto' ? 'by Operator' : e.source === 'owner' ? 'by you' : e.component === 'daemon' ? 'by the launcher' : '', e.failure?.kind || '', e.detail || ''].filter(Boolean).join(', '),
      meta: [when(e.at)],
    }))) : empty('No repairs yet.', 'Every repair, by Operator or by you, is recorded here with what it changed.'));
  }

  async function load({ deep = false, announce = false } = {}) {
    if (busy) return;
    if (deep) setBusy(true);
    try {
      rep = await ctx.rpc('health.report', { deep });
      render();
      if (announce) toast(rep.issues.length ? `${plural(rep.issues.length, 'issue')} found` : 'Everything is working', rep.issues.length ? '' : 'ok');
    } catch (e) {
      if (alive && !rep) fill(top, empty('The health check could not run.', e.message));
      else if (announce) toast(e.message, 'bad');
    } finally { if (deep) setBusy(false); }
  }

  view.append(el('div', { class: 'view-body health' },
    head('Health', 'Operator checks itself every minute and repairs what it safely can. What it cannot repair is listed here with what to do.', [checkBtn, exportBtn, repairAllBtn]),
    top, needsBox, autoBox, infoBox,
    section('Components', comps),
    section('Recent repairs', journal, { sub: 'from the repair journal on this computer' })));
  fill(top, el('p', { class: 'muted' }, 'Checking'));
  const off = ctx.subscribe((e) => {
    if (e.kind !== 'health' || busy) return;
    clearTimeout(timer);
    timer = setTimeout(() => { load(); if (e.data?.repair) renderJournal(); }, 400);
  });
  const poll = setInterval(() => load(), 60_000);
  await Promise.all([load({ deep: opts.deep === true }), renderJournal()]);
  if (opts.action === 'repair-all') repairAll();
  if (opts.action === 'export') exportReport();
  return {
    focus(o = {}) { if (o.action === 'repair-all') repairAll(); else if (o.action === 'export') exportReport(); },
    unmount() { alive = false; off(); clearInterval(poll); clearTimeout(timer); },
  };
}
