// Connections: the AI providers Operator can use (keys live in the OS credential store and are
// never shown), how it routes between them with measured accuracy, latency and cost, local
// models, MCP servers, the agent browser, and the accounts its connectors watch.
import { el, fill, btn, chip, row, empty, section, head, act, money, pct, plural, dot, toast, confirmSheet, when } from '../ui.js';

const POLICY = [['quality', 'Best answer', 'The most capable model that is available'], ['balanced', 'Balanced', 'Weighs measured accuracy, speed and cost'],
  ['fast', 'Fastest', 'Lowest measured latency'], ['cheap', 'Lowest cost', 'Cheapest model that has been reliable']];
const SOURCE = { keychain: 'In your keychain', env: 'From the environment', none: 'Not set' };
const CONNECTOR_STATE = { ok: 'up to date', partial: 'partly updated', error: 'failing', auth: 'token rejected', starting: 'starting' };

export async function mount(view, ctx) {
  const { openDrawer, closeDrawer } = await import('../ui.js');
  const routing = el('div'), keys = el('div'), assistantsBox = el('div'), stats = el('div'), local = el('div'), mcpBox = el('div'), browserBox = el('div'), profilesBox = el('div'), selfBox = el('div'), accounts = el('div');
  let alive = true;

  function keySheet(p) {
    const input = el('input', { class: 'field', type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: 'Paste the API key' });
    openDrawer(`${p.label} key`, [
      el('p', { class: 'soft' }, `The key goes straight to ${ctx.state.info?.platform === 'darwin' ? 'your macOS Keychain' : 'your system credential store'}. Operator never writes it to a file or shows it again.`),
      input,
      el('div', { class: 'inline' }, btn('Save key', async () => {
        if (await act(() => ctx.rpc('providers.setKey', { provider: p.id, key: input.value }), `${p.label} key saved; agents restarted`)) { input.value = ''; closeDrawer(); renderProviders(); }
      }, 'primary'), btn('Cancel', closeDrawer, 'ghost')),
      p.env?.length ? el('p', { class: 'muted', style: { fontSize: 'var(--t-sm)' } }, `It can also come from ${p.env.join(' or ')} in Operator's environment.`) : null,
    ]);
    input.focus();
  }

  async function renderProviders() {
    let list, cfg;
    try { [list, cfg] = await Promise.all([ctx.rpc('providers.list'), ctx.rpc('providers.config')]); }
    catch (e) { fill(keys, empty('The desktop host is not available.', e.message)); return; }
    if (!alive) return;
    fill(routing, el('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Routing' }, POLICY.map(([id, l, d]) => el('button', { type: 'button', role: 'radio', 'aria-pressed': String(cfg.policy === id), 'aria-checked': String(cfg.policy === id), title: d,
      onclick: () => act(() => ctx.rpc('providers.configure', { policy: id }), `Routing: ${l}`).then(renderProviders) }, l))),
      el('p', { class: 'muted', style: { margin: '8px 0 0' } }, POLICY.find((p) => p[0] === cfg.policy)?.[2] + '. Measurements come from the daemon\'s record of every model call and refresh every ten minutes.'));
    fill(assistantsBox, el('div', { class: 'rows' }, (list.assistants || []).map((a) => {
      const conf = cfg.assistants?.[a.id] || { enabled: false };
      return row({
        lead: dot(a.path && conf.enabled ? 'ok' : ''), title: a.label,
        sub: a.path ? [conf.enabled ? 'Asked for second opinions and checks' : 'Off', conf.model ? `model ${conf.model}` : '', a.path].filter(Boolean).join(', ') : 'Not installed on this computer',
        meta: [a.path ? el('input', { type: 'checkbox', class: 'switch', checked: conf.enabled, 'aria-label': `Ask ${a.label}`, onchange: (e) => act(() => ctx.rpc('providers.configure', { provider: { id: a.id, enabled: e.target.checked } }), e.target.checked ? `${a.label} on` : `${a.label} off`).then(renderProviders) }) : null],
      });
    })), el('p', { class: 'muted', style: { fontSize: 'var(--t-sm)' } }, 'Uses your own signed-in command-line tool. It answers questions only: no tools, no files, no keys from Operator. Calls have no per-call price, so their cost shows as not recorded.'));
    fill(keys, el('div', { class: 'rows' }, list.providers.map((p) => {
      const conf = cfg.providers[p.id];
      const has = Boolean(p.source) && p.source !== 'none';
      return row({
        lead: dot(has && conf?.enabled !== false ? 'ok' : ''), title: p.label, sub: [has ? (SOURCE[p.source] || p.source) : 'No key', conf?.model ? `model ${conf.model}` : '', conf && conf.enabled === false ? 'turned off' : ''].filter(Boolean).join(', '),
        meta: [
          conf ? el('input', { type: 'checkbox', class: 'switch', checked: conf.enabled !== false, 'aria-label': `Use ${p.label}`, onchange: (e) => act(() => ctx.rpc('providers.configure', { provider: { id: p.id, enabled: e.target.checked } }), e.target.checked ? `${p.label} on` : `${p.label} off`).then(renderProviders) }) : null,
          btn(has ? 'Replace key' : 'Add key', () => keySheet(p), 'small'),
          p.source === 'keychain' ? btn('Remove', async () => { if (await confirmSheet(`Remove the ${p.label} key?`, 'It is deleted from your credential store and agents stop using this provider.', 'Remove', true)) act(() => ctx.rpc('providers.removeKey', { provider: p.id }), 'Key removed').then(renderProviders); }, 'ghost small') : null,
        ],
        menu: conf ? () => [{ label: 'Set model', run: () => modelSheet(p, conf) }] : null,
      });
    })));
    const entries = Object.entries(list.stats || {}).sort((a, b) => b[1].calls - a[1].calls);
    fill(stats, entries.length ? el('table', { class: 'data' },
      el('thead', {}, el('tr', {}, el('th', {}, 'Provider and model'), el('th', { class: 'num' }, 'Calls'), el('th', { class: 'num' }, 'Succeeded'), el('th', { class: 'num' }, 'Median'), el('th', { class: 'num' }, 'Slowest 5%'), el('th', { class: 'num' }, 'Cost'))),
      el('tbody', {}, entries.map(([k, s]) => el('tr', {}, el('td', {}, k), el('td', { class: 'num' }, s.calls), el('td', { class: 'num' }, pct(s.calls ? s.ok / s.calls : null) ?? ''),
        el('td', { class: 'num' }, s.latency?.p50_ms != null ? `${(s.latency.p50_ms / 1000).toFixed(1)} s` : ''), el('td', { class: 'num' }, s.latency?.p95_ms != null ? `${(s.latency.p95_ms / 1000).toFixed(1)} s` : ''),
        el('td', { class: 'num' }, money(s.cost_usd) ?? ''))))) : empty('No model calls in the last 7 days.'));
    const o = cfg.ollama;
    const host = el('input', { class: 'field', type: 'text', value: o.host, placeholder: 'http://127.0.0.1:11434' });
    const model = el('input', { class: 'field', type: 'text', value: o.model, placeholder: 'llama3.1' });
    fill(local, el('label', { class: 'row-field' }, el('span', {}, 'Use local models', el('small', {}, 'Ollama on this computer. Nothing leaves it.')),
      el('input', { type: 'checkbox', class: 'switch', checked: o.enabled, onchange: (e) => act(() => ctx.rpc('providers.configure', { ollama: { enabled: e.target.checked } }), e.target.checked ? 'Local models on' : 'Local models off').then(renderProviders) })),
      el('label', { class: 'row-field' }, el('span', {}, 'Address'), host), el('label', { class: 'row-field' }, el('span', {}, 'Model'), model),
      el('div', { class: 'inline', style: { marginTop: '8px' } }, btn('Save', () => act(() => ctx.rpc('providers.configure', { ollama: { host: host.value, model: model.value } }), 'Saved; agents restarted').then(renderProviders), 'small')));
  }
  function modelSheet(p, conf) {
    const m = el('input', { class: 'field', type: 'text', value: conf.model, placeholder: 'Leave empty for Operator\'s default' });
    openDrawer(`${p.label} model`, [m, el('div', { class: 'inline' }, btn('Save', () => act(() => ctx.rpc('providers.configure', { provider: { id: p.id, model: m.value } }), 'Saved; agents restarted').then(() => { closeDrawer(); renderProviders(); }), 'primary'), btn('Cancel', closeDrawer, 'ghost'))]);
  }

  async function renderMcp() {
    const list = await ctx.rpc('mcp.servers').catch((e) => e);
    if (!alive) return;
    if (list instanceof Error) { fill(mcpBox, empty('The MCP configuration could not be read.', list.message)); return; }
    fill(mcpBox, list.length ? el('div', { class: 'rows' }, list.map((s) => row({
      lead: chip('Local'), title: s.name, sub: [s.command, ...s.args].join(' ').slice(0, 160),
      meta: [btn('List tools', async () => {
        openDrawer(`${s.name} tools`, el('p', { class: 'muted' }, 'Starting the server'));
        try { const tools = await ctx.rpc('mcp.tools', { server: s.name }); openDrawer(`${s.name} tools`, tools.length ? el('div', { class: 'rows' }, tools.map((t) => el('div', { class: 'row', style: { gridTemplateColumns: '1fr' } }, el('div', { class: 'title' }, el('b', {}, t.name), el('span', {}, t.description))))) : el('p', { class: 'muted' }, 'It offers no tools.')); }
        catch (e) { openDrawer(`${s.name} tools`, el('p', { class: 'empty' }, e.message)); }
      }, 'small')],
    }))) : empty('No MCP servers configured.', 'Add servers, such as AI Council, to ~/.operator/mcp.json under "mcpServers" with an absolute command path. Operator starts each one only for the operation that needs it, with no keys in its environment.'));
  }

  async function renderBrowser() {
    const b = await ctx.rpc('browser.status').catch((e) => ({ state: 'unavailable', error: e.message }));
    if (!alive) return;
    ctx.state.browser = b;
    fill(browserBox, row({
      lead: dot(b.state === 'running' ? 'ok' : b.state === 'unavailable' || b.state === 'failed' ? 'bad' : 'wait'),
      title: b.state === 'running' ? (b.visible ? 'Running, visible' : 'Running in the background') : b.state === 'unavailable' ? 'Not available' : b.state,
      sub: [b.browser ? `${b.browser}` : '', b.profile ? 'its own profile, separate from your browser' : '', b.restarts ? `recovered from ${plural(b.restarts, 'crash', 'crashes')}` : '', b.error || ''].filter(Boolean).join(', '),
      meta: b.state === 'running' ? [b.visible ? btn('Hide', () => act(() => ctx.rpc('browser.hide'), 'Browser hidden').then(renderBrowser), 'small') : btn('Show', () => act(() => ctx.rpc('browser.show'), 'Browser shown').then(renderBrowser), 'small'),
        btn('Stop', () => act(() => ctx.rpc('browser.stop'), 'Browser stopped').then(renderBrowser), 'ghost small')] : b.state !== 'unavailable' ? [btn('Start', () => act(() => ctx.rpc('browser.show'), 'Browser started').then(renderBrowser), 'small')] : [],
    }), el('p', { class: 'muted', style: { fontSize: 'var(--t-sm)' } }, 'Sign in to sites here once; browser agents reuse the session in isolated tabs. It runs without a window unless a task needs you to see it.'));
  }

  async function renderSelf() {
    const me = await ctx.rpc('mcp.self').catch(() => null);
    if (!alive || !me) return;
    const config = JSON.stringify({ mcpServers: { operator: me } }, null, 2);
    const withMemory = JSON.stringify({ mcpServers: { operator: { ...me, args: [...me.args, '--allow-memory'] } } }, null, 2);
    const code = el('pre', { class: 'code', tabindex: '0', 'aria-label': 'MCP configuration' }, config);
    fill(selfBox, el('p', { class: 'soft', style: { marginTop: 0 } }, 'Other AI tools, such as AI Council, can give Operator tasks through MCP. They can create tasks and read their status; they cannot approve anything, change your rules or stop Operator. Add this to the tool\'s MCP configuration:'),
      code,
      el('div', { class: 'inline', style: { marginTop: '8px' } },
        btn('Copy', () => navigator.clipboard.writeText(code.textContent).then(() => toast('Copied')), 'small'),
        el('label', { class: 'inline', style: { fontSize: 'var(--t-sm)' } }, el('input', { type: 'checkbox', class: 'switch', onchange: (e) => { code.textContent = e.target.checked ? withMemory : config; } }), 'Let it search what Operator remembers about you')));
  }

  async function renderProfiles() {
    const list = await ctx.rpc('browser.profiles').catch(() => null);
    if (!alive) return;
    const name = el('input', { class: 'field', type: 'text', placeholder: 'New profile name, for example work', 'aria-label': 'New profile name', maxlength: 40, style: { maxWidth: '280px' } });
    const create = () => {
      const n = name.value.trim().toLowerCase().replace(/\s+/g, '-');
      if (!n) { name.focus(); return; }
      act(() => ctx.rpc('browser.profiles.open', { name: n }), `The ${n} profile is open. Sign in to the sites agents should use, then close it.`).then(renderProfiles);
    };
    name.addEventListener('keydown', (e) => { if (e.key === 'Enter') create(); });
    fill(profilesBox, list === null ? empty('Profiles are not available.', 'The desktop host could not read them.') : list.length ? el('div', { class: 'rows' }, list.map((p) => row({
      lead: dot(p.open ? 'gilt' : p.in_use ? 'wait' : ''), title: p.name,
      sub: [p.open ? 'Open for you to sign in' : p.in_use ? 'In use by an agent' : 'Closed', `${p.size_mb} MB`, p.modified ? `changed ${when(p.modified)}` : ''].filter(Boolean).join(', '),
      meta: [p.open ? btn('Close', () => act(() => ctx.rpc('browser.profiles.close', { name: p.name }), 'Profile closed').then(renderProfiles), 'small')
        : btn('Open to sign in', () => act(() => ctx.rpc('browser.profiles.open', { name: p.name }), 'Profile opened').then(renderProfiles), 'small', { disabled: p.in_use || undefined }),
        btn('Forget', async () => { if (await confirmSheet(`Forget the ${p.name} profile?`, 'Its cookies, sign-ins and site data are deleted from this computer. Tasks that name it start signed out.', 'Forget', true)) act(() => ctx.rpc('browser.profiles.remove', { name: p.name }), 'Profile forgotten').then(renderProfiles); }, 'ghost small', { disabled: p.open || p.in_use || undefined })],
    }))) : empty('No profiles yet.', 'Browser agents start signed out unless a task names a profile. Create one and sign in to the sites they should use.'),
    el('div', { class: 'inline', style: { marginTop: '12px' } }, name, btn('Create and open', create, 'small')));
  }

  async function renderAccounts() {
    const st = await ctx.core('kv.get', { key: 'proactive:status' }).then((r) => r?.value).catch(() => null);
    if (!alive) return;
    const names = Object.entries(st?.connectors || {});
    fill(accounts, names.length ? el('div', { class: 'rows' }, names.map(([n, s]) => row({
      lead: dot(s.state === 'ok' ? 'ok' : s.state === 'error' || s.state === 'auth' ? 'bad' : 'wait'), title: n, sub: [CONNECTOR_STATE[s.state] || s.state, s.error || ''].filter(Boolean).join(': '), meta: [s.at ? when(s.at) : ''],
    }))) : empty('No accounts connected.', 'Add GitHub, Canvas, calendars, feeds or a documents folder in ~/.operator/connectors.json; Gmail and Canvas also work through the agent browser\'s signed-in session.'));
  }

  view.append(el('div', { class: 'view-body' },
    head('Connections', 'The models, tools and accounts Operator works through. Keys stay in your system\'s credential store.'),
    section('Routing', routing), section('AI providers', keys), section('Command-line assistants', assistantsBox, { sub: 'Claude Code and Codex for second opinions' }), section('Measured performance', stats, { sub: 'last 7 days' }),
    el('div', { class: 'cols' }, section('Local models', local), section('Agent browser', browserBox)),
    section('Browser profiles', profilesBox, { sub: 'sign-ins that browser agents can use' }),
    section('MCP servers', mcpBox), section('Use Operator from other AI tools', selfBox), section('Accounts', accounts)));
  await Promise.all([renderProviders(), renderMcp(), renderBrowser(), renderProfiles(), renderSelf(), renderAccounts()]);
  return { unmount() { alive = false; } };
}
