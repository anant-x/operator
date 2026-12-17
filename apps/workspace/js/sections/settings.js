// Settings: appearance, performance, shortcuts, voice, notifications, the login item, macOS
// permissions, the owner's standing rules, updates (with rollback) and where things live.
import { el, fill, btn, chip, row, empty, section, head, act, when, plural, dot, confirmSheet, toast, clip } from '../ui.js';
import { on } from '../bridge.js';

const TABS = [['general', 'General'], ['shortcuts', 'Shortcuts'], ['permissions', 'Permissions'], ['rules', 'Rules'], ['updates', 'Updates'], ['about', 'About']];
const SHORTCUTS = [['command', 'Open the command window'], ['voice', 'Push to talk (hold)'], ['stop', 'Stop every agent'], ['show', 'Show Operator']];
const KEYMAP = { Space: 'Space', Enter: 'Enter', Escape: 'Escape', Backquote: 'Backquote', Period: 'Period', Comma: 'Comma', Slash: 'Slash' };
const UPDATE_EVENTS = { downloaded: 'Downloaded', installed: 'Installed', install_started: 'Installing', rolled_back: 'Rolled back', rolled_back_by_owner: 'Went back',
  rollback_started: 'Going back', rejected: 'Refused', download_rejected: 'Download refused', install_failed: 'Install failed', check_failed: 'Check failed', aborted: 'Not installed', rollback_failed: 'Rollback failed',
  attempt_failed: 'Attempt failed', unblocked: 'Unblocked', repaired: 'Updater repaired', interrupted: 'Interrupted', installed_unverified: 'Installed (not fully checked)' };
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
let tab = 'general';

const field = (label, hint, control) => el('label', { class: 'row-field' }, el('span', {}, label, hint ? el('small', {}, hint) : null), control);
const seg = (options, value, onpick) => el('div', { class: 'seg', role: 'radiogroup' }, options.map(([v, l]) => el('button', { type: 'button', role: 'radio', 'aria-checked': String(v === value), 'aria-pressed': String(v === value), onclick: () => onpick(v) }, l)));

function describeUpdate(s) {
  const current = s.current ? `Operator ${s.current.version}` : 'Operator';
  switch (s.state) {
    case 'disabled': return s.disabled || 'Updates are off in this build.';
    case 'checking': return 'Checking for updates';
    case 'downloading': return `Downloading ${s.available?.version}, ${Math.round((s.progress || 0) * 100)}%`;
    case 'verifying': return `Checking the signature of ${s.available?.version}`;
    // The blocker is usually also the reason it waits; say it once.
    case 'ready': return `${s.ready.version} is downloaded and verified.${s.waiting ? ` Waiting: ${s.waiting.replace(/\.$/, '')}.` : ''}${s.blocker && s.blocker !== s.waiting ? ` ${s.blocker}` : ''}`;
    case 'installing': return `Installing ${s.ready?.version}. Operator restarts in a moment.`;
    case 'up_to_date': return `${current} is up to date.`;
    // A newer release that this Mac cannot install now is never reported as "up to date".
    case 'blocked': return s.blocked
      ? `Operator ${s.blocked.version} is available but ${s.blocked.can_retry ? 'could not be installed yet' : 'is blocked on this Mac'}: ${s.blocked.reason.replace(/\.$/, '')}.${s.blocked.attempts ? ` Automatic retries stopped after ${s.blocked.attempts} attempts.` : ''}${s.blocked.can_retry ? '' : ' It is not retried.'}`
      : `${current}.`;
    case 'waiting': return `${s.available ? `Operator ${s.available.version} is available. ` : ''}Waiting: ${String(s.waiting || '').replace(/\.$/, '')}.`;
    case 'error': return `${current}. ${s.error}${s.retry ? ` Attempt ${s.retry.attempt} of ${s.retry.max}; Operator tries again at ${clock(s.retry.at)}.` : ''}`;
    default: return current;
  }
}

export function accelFromEvent(e) {
  const mods = [];
  if (e.ctrlKey) mods.push('Control');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (e.metaKey) mods.push('Super');
  let key = null;
  if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
  else if (/^Digit\d$/.test(e.code)) key = e.code.slice(5);
  else if (/^F\d{1,2}$/.test(e.code)) key = e.code;
  else key = KEYMAP[e.code] || null;
  return key && mods.length ? [...mods, key].join('+') : null;
}

export async function mount(view, ctx, opts = {}) {
  if (opts.tab && TABS.some((t) => t[0] === opts.tab)) tab = opts.tab;
  const tabs = el('div', { class: 'tabs', role: 'tablist' });
  const body = el('div');
  const offs = [];
  let alive = true, updTimer = null;

  const save = (patch, label) => act(async () => { ctx.state.settings = await ctx.rpc('settings.set', patch); ctx.applyTheme(); }, label);

  async function general() {
    const s = ctx.state.settings || await ctx.rpc('settings.get');
    const login = await ctx.native('autostart', {}).catch(() => null);
    fill(body, 
      section('Appearance', [
        field('Theme', 'Obsidian is the darkest; System follows macOS.', seg([['obsidian', 'Obsidian'], ['dark', 'Graphite'], ['light', 'Light'], ['system', 'System']], s.theme, (v) => save({ theme: v }).then(general))),
        field('Reduce motion', 'Turns off the orbit and sheet animations.', el('input', { type: 'checkbox', class: 'switch', checked: s.reduceMotion, onchange: (e) => save({ reduceMotion: e.target.checked }) }))]),
      section('Performance', [
        field('Mode', s.mode === 'auto' ? `Currently ${s.effectiveMode}.` : 'How many agents run at once and how often the screen is checked.', seg([['balanced', 'Balanced'], ['battery', 'Battery'], ['performance', 'Performance'], ['auto', 'Automatic']], s.mode, (v) => save({ mode: v }, 'Mode changed; agents restarted').then(general))),
        field('Keep the separate agent browser running', 'Only for tasks that ask for a separate browser. Browser work normally happens in your own Chrome.', el('input', { type: 'checkbox', class: 'switch', checked: s.browserBackground, onchange: (e) => save({ browserBackground: e.target.checked }) }))]),
      section('Notifications', [
        field('When an approval is needed', '', el('input', { type: 'checkbox', class: 'switch', checked: s.notifyApprovals, onchange: (e) => save({ notifyApprovals: e.target.checked }) })),
        field('When a task fails', '', el('input', { type: 'checkbox', class: 'switch', checked: s.notifyFailures, onchange: (e) => save({ notifyFailures: e.target.checked }) }))]),
      section('Voice', [
        field('Voice commands', 'Hold the push-to-talk shortcut and speak. Speech is transcribed with your OpenAI key, held in the keychain.', el('input', { type: 'checkbox', class: 'switch', checked: s.voice?.enabled !== false, onchange: (e) => save({ voice: { ...s.voice, enabled: e.target.checked } }) })),
        field('Read answers aloud', 'Uses the system voice.', el('input', { type: 'checkbox', class: 'switch', checked: Boolean(s.voice?.speakReplies), onchange: (e) => save({ voice: { ...s.voice, speakReplies: e.target.checked } }) }))]),
      section('Startup', [
        field('Open at login', 'Operator starts in the menu bar without a window, so automations keep running.', login === null ? el('span', { class: 'muted' }, 'Not available here') :
          el('input', { type: 'checkbox', class: 'switch', checked: login, onchange: (e) => act(() => ctx.native('autostart', { enable: e.target.checked }), e.target.checked ? 'Operator opens at login' : 'Operator no longer opens at login') }))]));
  }

  async function shortcuts() {
    const s = ctx.state.settings || await ctx.rpc('settings.get');
    const info = await ctx.native('shell_info', {}).catch(() => ({}));
    const reg = info.shortcuts || {};
    let listening = null;
    const rows = SHORTCUTS.map(([id, label]) => {
      const b = btn(ctx.prettyKeys(s.shortcuts?.[id]), null, 'recorder', { 'aria-label': `${label}: ${ctx.prettyKeys(s.shortcuts?.[id])}. Press to change.` });
      b.addEventListener('click', () => {
        if (listening) return;
        listening = id;
        b.classList.add('listening');
        b.textContent = 'Press the new keys';
        const handler = async (e) => {
          e.preventDefault(); e.stopPropagation();
          if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.metaKey) return done();
          const accel = accelFromEvent(e);
          if (!accel) return;
          done();
          if (await save({ shortcuts: { ...s.shortcuts, [id]: accel } }, `${label}: ${ctx.prettyKeys(accel)}`)) shortcuts();
        };
        const done = () => { removeEventListener('keydown', handler, true); listening = null; b.classList.remove('listening'); b.textContent = ctx.prettyKeys(s.shortcuts?.[id]); };
        addEventListener('keydown', handler, true);
      });
      const r = reg[id];
      return field(label, r && !r.ok && r.error !== 'off' ? `Not registered: ${r.error}. Another app may use it.` : '', b);
    });
    fill(body, section('Global shortcuts', [...rows,
      el('p', { class: 'muted', style: { fontSize: 'var(--t-sm)' } }, 'These work in every app. Press a shortcut field, then the keys; Escape cancels. Inside this window: ⌘K search, ⌘1 to ⌘0 sections, ⌘, settings.')]));
  }

  async function permissions() {
    const list = await ctx.rpc('permissions.status').catch((e) => e);
    if (!alive) return;
    if (list instanceof Error) { fill(body, empty('The desktop host is not available.', list.message)); return; }
    fill(body, section('What Operator may use', el('div', {}, list.map((p) => el('div', { class: 'perm' },
      dot(p.granted === true ? 'ok' : p.granted === false ? 'bad' : 'wait'),
      el('div', {}, el('b', { style: { fontWeight: 500 } }, p.label), el('div', { class: 'muted', style: { fontSize: 'var(--t-sm)' } }, p.purpose)),
      el('div', { class: 'inline' }, el('span', { class: 'muted' }, p.granted === true ? 'Allowed' : p.granted === false ? 'Not allowed' : 'Ask macOS'),
        p.settings ? btn('Open settings', () => act(() => ctx.native('open_settings_pane', { pane: p.settings })), 'small') : null)))),
    { sub: 'macOS asks the first time each is needed', right: btn('Check again', permissions, 'ghost small') }));
  }

  async function rules() {
    const list = await ctx.core('authz.rules.list').catch((e) => e);
    if (!alive) return;
    if (list instanceof Error) { fill(body, empty('The core is not available.', list.message)); return; }
    const describe = (m) => Object.entries(m || {}).map(([k, v]) => `${k} ${typeof v === 'object' ? Object.entries(v).map(([o, x]) => `${o} ${JSON.stringify(x)}`).join(' ') : `= ${JSON.stringify(v)}`}`).join(', ');
    fill(body, section('Standing rules', list.length ? el('div', { class: 'rows' }, list.map((r) => row({
      lead: chip(r.effect === 'allow' ? 'Allow' : r.effect === 'deny' ? 'Never' : r.effect, r.effect === 'allow' ? 'ok' : r.effect === 'deny' ? 'bad' : 'wait'),
      title: r.note || describe(r.match) || 'Every action', sub: [r.note ? describe(r.match) : '', r.created_by ? `added by ${r.created_by}` : '', r.uses ? `used ${plural(r.uses, 'time')}` : '', r.expires_at ? `until ${when(r.expires_at)}` : ''].filter(Boolean).join(', '),
      meta: [btn('Remove', async () => { if (await confirmSheet('Remove this rule?', 'Operator will ask you again for actions it covered.', 'Remove', true)) act(() => ctx.core('authz.rules.remove', { id: r.id }), 'Rule removed').then(rules); }, 'ghost small')],
    }))) : empty('No standing rules.', 'Operator asks before anything consequential. Choose "Allow for this kind of agent" on an approval to add one.'),
    { sub: 'enforced by the daemon, whatever a model says' }));
  }

  async function updates() {
    clearTimeout(updTimer);
    const s = await ctx.rpc('update', { kind: 'status' }).catch((e) => e);
    if (!alive || tab !== 'updates') return;
    if (s instanceof Error) { fill(body, empty('The updater is not available.', s.message)); return; }
    const busy = ['checking', 'downloading', 'verifying', 'installing'].includes(s.state);
    const back = s.rollback;
    const doRollback = async () => {
      if (!await confirmSheet(`Go back to ${back.version}?`, 'Operator reinstalls the previous version from its saved copy, keeping your data, keys and pending tasks, and restarts.', 'Go back', true)) return;
      act(() => ctx.rpc('update', { kind: 'rollback' }), 'Going back');
    };
    fill(body, section('Updates', [
      el('p', { style: { fontSize: 'var(--t-md)', margin: '0 0 12px' } }, describeUpdate(s)),
      // What the last update did (or why it went back), on its own line so the state above stays current.
      s.notice ? el('p', { class: 'soft', style: { margin: '-6px 0 12px', maxWidth: 'var(--measure)' } }, s.notice) : null,
      s.state === 'downloading' ? el('div', { class: 'bar-meter', style: { maxWidth: '420px', marginBottom: '12px' } }, el('i', { style: { width: `${Math.round((s.progress || 0) * 100)}%` } })) : null,
      el('div', { class: 'inline' },
        btn('Check now', () => act(() => ctx.rpc('update', { kind: 'check' })).then(updates), 'small', { disabled: !s.enabled || busy }),
        (s.state === 'blocked' && s.blocked?.can_retry) || s.retry ? btn('Retry Update', () => act(() => ctx.rpc('update', { kind: 'retry' }), 'Retrying the update').then(updates), 'primary small', { disabled: busy }) : null,
        s.state === 'blocked' || s.retry || s.state === 'waiting' ? btn('Repair Updater', () => act(() => ctx.rpc('update', { kind: 'repair' }), 'Updater repaired').then(updates), 'small', { disabled: busy, title: 'Clears the updater\'s own leftovers, unblocks a release blocked by a temporary failure, then checks again. Never touches your apps, data or macOS security settings.' }) : null,
        s.ready && s.state !== 'installing' ? btn(`Install ${s.ready.version} now`, () => act(() => ctx.rpc('update', { kind: 'install' }), 'Installing'), 'primary small') : null,
        back ? btn(`Go back to ${back.version}`, doRollback, 'small', { disabled: !back.possible || busy, title: back.reason || '' }) : null),
      field('Channel', 'Nightly builds are signed the same way but change often.', seg([['stable', 'Stable'], ['nightly', 'Nightly']], s.settings?.channel || 'stable', (v) => act(() => ctx.rpc('update', { kind: 'settings', channel: v }), `Channel: ${v}`).then(updates))),
      field('Install automatically', 'Only when no agent is working and you are away. Every update is signature-checked first and rolled back if it fails to start.', el('input', { type: 'checkbox', class: 'switch', checked: s.settings?.auto !== false, disabled: !s.enabled, onchange: (e) => act(() => ctx.rpc('update', { kind: 'settings', auto: e.target.checked })).then(updates) })),
    ]), section('History', (s.history || []).length ? el('div', { class: 'stream' }, s.history.map((e) => el('div', { class: 'item' }, el('div', { class: 'when' }, when(e.at)), `${UPDATE_EVENTS[e.event] || e.event} ${e.to?.version || ''}${e.reason ? `: ${e.reason}` : ''}`))) : empty('No updates yet.')));
    if (busy) updTimer = setTimeout(updates, 1500);
    if (opts.confirm === 'rollback' && back?.possible) { opts.confirm = null; doRollback(); }
  }

  async function about() {
    const [info, shell] = await Promise.all([ctx.rpc('app.info').catch(() => ctx.state.info || {}), ctx.native('shell_info', {}).catch(() => ({}))]);
    const h = await ctx.core('health').catch(() => null);
    const dl = [['Version', info.version ? `${info.version}${info.build ? ` (build ${info.build})` : ''}` : 'Unknown'], ['Channel', info.channel], ['Core', h ? `operatord ${h.version}, schema ${h.schema}` : info.core],
      ['Uptime', h ? `${Math.round(h.uptime_ms / 60000)} min` : ''], ['Data', info.paths?.home], ['Agent browser profile', info.paths?.profile], ['Log', shell.log], ['Node', info.node]];
    fill(body, section('About Operator', [el('dl', { style: { display: 'grid', gridTemplateColumns: '180px 1fr', gap: '6px 16px' } }, dl.filter(([, v]) => v).flatMap(([k, v]) => [el('dt', { class: 'muted' }, k), el('dd', { class: k === 'Data' || k === 'Log' || k.includes('profile') ? 'code' : '', style: { margin: 0 } }, v)])),
      el('p', { class: 'muted', style: { fontSize: 'var(--t-sm)', marginTop: '16px' } }, 'Everything Operator knows is stored on this computer. Keys stay in your credential store. Quitting the window leaves the daemon and its agents running; Quit Operator from the menu bar stops the app.')]));
  }

  const RENDER = { general, shortcuts, permissions, rules, updates, about };
  function renderTabs() {
    fill(tabs, ...TABS.map(([id, l]) => el('button', { type: 'button', role: 'tab', 'aria-selected': String(id === tab), onclick: () => { tab = id; renderTabs(); RENDER[tab]().catch((e) => fill(body, empty(e.message))); } }, l)));
  }
  view.append(el('div', { class: 'view-body' }, head('Settings'), el('div', {}, tabs, body)));
  renderTabs();
  await RENDER[tab]().catch((e) => fill(body, empty(e.message)));
  offs.push(on('update', () => { if (tab === 'updates') updates(); }), on('shortcuts', () => { if (tab === 'shortcuts') shortcuts(); }));
  return {
    unmount() { alive = false; clearTimeout(updTimer); offs.forEach((f) => f()); },
    focus(o) { if (o?.tab && TABS.some((t) => t[0] === o.tab)) { tab = o.tab; if (o.confirm) opts.confirm = o.confirm; renderTabs(); RENDER[tab](); } },
  };
}
