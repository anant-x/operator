// Connections: the AI providers Operator can use (keys live in the OS credential store and are
// never shown), how it routes between them with measured accuracy, latency and cost, local
// models, MCP servers, your everyday Google Chrome (Connect Chrome), the optional dedicated agent
// browser, and the accounts its connectors watch.
import { el, fill, btn, chip, row, empty, section, head, act, money as money$, pct, plural, dot, toast, confirmSheet, when } from '../ui.js';

// What each routing mode does (the labels come from the configuration).
const MODE_HINT = {
  max_intelligence: 'The most capable model that is available.', balanced: 'Weighs measured accuracy, speed and cost.',
  fastest: 'The model with the lowest measured latency.', lowest_cost: 'The cheapest model that has been reliable.',
  local_first: 'Your local model first; other providers only when it is off or cannot do the task.',
  preferred: 'The model you choose first, then the others in order.', custom: 'Routes per kind of work, from the settings file.',
};
const FALLBACK = [['ask', 'Ask me'], ['allow', 'Allow'], ['never', 'Never']];
const REACH = { ok: 'Answers', failed: 'Not answering', unknown: 'Not checked yet' };
const AUTH = { ok: 'Accepted', failed: 'Refused', unknown: 'Not checked yet', not_needed: 'Not needed' };
const AVAIL = { yes: 'available', not_offered: 'not offered to this account', retired: 'retired', cooling_down: 'paused after errors', unknown: 'not checked yet' };
const SOURCE = { keychain: 'In your keychain', env: 'From the environment', none: 'Not set' };
const CONNECTOR_STATE = { ok: 'up to date', partial: 'partly updated', error: 'failing', auth: 'token rejected', starting: 'starting' };

export async function mount(view, ctx, opts = {}) {
  const { openDrawer, closeDrawer } = await import('../ui.js');
  const chromeBox = el('div'), routing = el('div'), keys = el('div'), assistantsBox = el('div'), stats = el('div'), local = el('div'), mcpBox = el('div'), browserBox = el('div'), profilesBox = el('div'), selfBox = el('div'), accounts = el('div');
  let alive = true;

  function keySheet(p) {
    const input = el('input', { class: 'field', type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: 'Paste the API key' });
    openDrawer(`${p.label} key`, [
      el('p', { class: 'soft' }, `The key goes straight to ${ctx.state.info?.platform === 'darwin' ? 'your macOS Keychain' : 'your system credential store'}. Operator never writes it to a file or shows it again.`),
      input,
      el('div', { class: 'inline' }, btn('Save key', async () => {
        if (await act(() => ctx.rpc('providers.setKey', { provider: p.id, key: input.value }), `${p.label} key saved`)) { input.value = ''; closeDrawer(); renderProviders(); }
      }, 'primary'), btn('Cancel', closeDrawer, 'ghost')),
      p.env?.length ? el('p', { class: 'muted', style: { fontSize: 'var(--t-sm)' } }, `It can also come from ${p.env.join(' or ')} in Operator's environment.`) : null,
    ]);
    input.focus();
  }

  function fact(label, value, tone = '') { return el('div', {}, dot(tone), el('span', {}, label), el('b', { title: value }, value)); }

  async function testProvider(p) {
    const t = toast(`Asking ${p.label} for one word`);
    let r;
    try { r = await ctx.rpc('providers.test', { provider: p.id }); } catch (e) { t?.remove?.(); toast(e.message, 'bad'); return; }
    t?.remove?.();
    if (r.ok) toast(`${p.label} answered with ${r.model} in ${(r.latency_ms / 1000).toFixed(1)} s`, 'ok');
    else openDrawer(`${p.label} test`, [
      el('p', { style: { margin: 0, fontSize: 'var(--t-md)' } }, r.advice?.what || r.message),
      r.advice?.action ? el('p', { class: 'soft' }, el('b', {}, 'What to do: '), r.advice.action) : null,
      el('dl', {}, el('dt', {}, 'Model'), el('dd', {}, r.model), el('dt', {}, 'Kind'), el('dd', {}, r.kind), r.status ? [el('dt', {}, 'HTTP status'), el('dd', {}, String(r.status))] : null,
        el('dt', {}, 'Provider said'), el('dd', { class: 'code' }, r.message || '')),
      r.replacement ? el('div', { class: 'inline' }, btn(`Use ${r.replacement}`, () => useModel(p, r.replacement).then(closeDrawer), 'primary')) : null,
    ]);
    renderProviders();
  }
  async function refreshModels(p) {
    const r = await act(() => ctx.rpc('providers.discover', { provider: p.id }));
    if (!r) return;
    const res = r.results?.[0];
    if (!res) toast(`${p.label} has no model list to read (no key, or turned off).`, 'bad');
    else toast(res.ok ? `${p.label} lists ${plural(res.count, 'model')} for this account` : `${p.label}: ${res.error?.message || 'the model list could not be read'}`, res.ok ? 'ok' : 'bad');
    renderProviders();
  }
  async function useModel(p, model) {
    if (await act(() => ctx.rpc('providers.configure', { provider: { id: p.id, model } }), `${p.label} now uses ${model}`)) renderProviders();
  }
  const saved = (next) => (next?.source === 'daemon' ? 'Saved; agents use it from their next request' : 'Saved; agents restarted');

  async function renderProviders() {
    let list, cfg, st;
    try { [list, cfg, st] = await Promise.all([ctx.rpc('providers.list'), ctx.rpc('providers.config'), ctx.rpc('providers.status').catch(() => null)]); }
    catch (e) { fill(keys, empty('The desktop host is not available.', e.message)); return; }
    if (!alive) return;
    const configure = async (patch, done) => { const next = await act(() => ctx.rpc('providers.configure', patch)); if (next) { toast(done ? `${done}. ${saved(next)}` : saved(next)); renderProviders(); } };

    // Routing: the mode, and the limits the router enforces (monthly in the router, per task in tool agents).
    const modes = cfg.modes || [];
    const prefSel = el('select', { class: 'field', style: { maxWidth: '260px' }, 'aria-label': 'Preferred provider',
      onchange: (e) => configure({ mode: 'preferred', preferred: e.target.value ? { provider: e.target.value } : null }, 'Preferred model set') },
      el('option', { value: '' }, 'Choose a provider'),
      (st?.providers || []).filter((p) => p.enabled).map((p) => el('option', { value: p.id, selected: cfg.preferred?.provider === p.id || undefined }, `${p.label}${p.model?.id ? `, ${p.model.id}` : ''}`)));
    const money = (k, label, hint) => {
      const f = el('input', { class: 'field', type: 'number', min: '0', step: '0.5', inputmode: 'decimal', value: cfg.limits?.[k] ?? '', placeholder: 'No limit', 'aria-label': label, style: { maxWidth: '140px' } });
      f.addEventListener('change', () => configure({ limits: { [k]: f.value === '' ? null : Number(f.value) } }, `${label} ${f.value === '' ? 'removed' : `set to $${Number(f.value).toFixed(2)}`}`));
      return el('label', { class: 'row-field' }, el('span', {}, label, el('small', {}, hint)), f);
    };
    fill(routing,
      el('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Routing mode', style: { flexWrap: 'wrap' } }, modes.filter((m) => m.id !== 'custom' || cfg.mode === 'custom').map((m) => el('button', {
        type: 'button', role: 'radio', 'aria-pressed': String(cfg.mode === m.id), 'aria-checked': String(cfg.mode === m.id), title: MODE_HINT[m.id] || '',
        onclick: () => { if (m.id === 'preferred' && !cfg.preferred) { prefSel.focus(); toast('Choose the preferred provider first'); return; } configure({ mode: m.id }, `Routing: ${m.label}`); } }, m.label))),
      el('p', { class: 'muted', style: { margin: '8px 0 0' } }, `${MODE_HINT[cfg.mode] || ''} Speed, success and cost come from the daemon's record of every model call.`),
      el('label', { class: 'row-field', style: { marginTop: '10px' } }, el('span', {}, 'Preferred model', el('small', {}, 'Used first in Preferred model mode.')), prefSel),
      money('monthly_usd', 'Monthly limit', 'Paid models stop for the month when model spend reaches it; local models keep working.'),
      money('per_task_usd', 'Limit per task', 'A task stops before it spends more on models than this.'),
      el('label', { class: 'row-field' }, el('span', {}, 'When a model is retired', el('small', {}, 'Whether Operator may switch to a replacement that costs more, or whose price it does not know. Cheaper replacements are always used.')),
        el('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Switching to a costlier model' }, FALLBACK.map(([id, l]) => el('button', { type: 'button', role: 'radio', 'aria-pressed': String((cfg.limits?.paid_fallback || 'ask') === id),
          onclick: () => configure({ limits: { paid_fallback: id } }, `Costlier replacements: ${l.toLowerCase()}`) }, l)))),
      cfg.source !== 'daemon' ? el('p', { class: 'muted', style: { fontSize: 'var(--t-sm)' } }, 'Saved in providers.json because the background service is not running; agents restart to read it.') : null);

    fill(assistantsBox, el('div', { class: 'rows' }, (list.assistants || []).map((a) => {
      const conf = cfg.assistants?.[a.id] || { enabled: false };
      return row({
        lead: dot(a.path && conf.enabled ? 'ok' : ''), title: a.label,
        sub: a.path ? [conf.enabled ? 'Asked for second opinions and checks' : 'Off', conf.model ? `model ${conf.model}` : '', a.path].filter(Boolean).join(', ') : 'Not installed on this computer',
        meta: [a.path ? el('input', { type: 'checkbox', class: 'switch', checked: conf.enabled, 'aria-label': `Ask ${a.label}`, onchange: (e) => configure({ provider: { id: a.id, enabled: e.target.checked } }, e.target.checked ? `${a.label} on` : `${a.label} off`) }) : null],
      });
    })), el('p', { class: 'muted', style: { fontSize: 'var(--t-sm)' } }, 'Uses your own signed-in command-line tool. It answers questions only: no tools, no files, no keys from Operator. Calls have no per-call price, so their cost shows as not recorded.'));

    // Provider cards: each fact on its own, so a refused key does not look like an outage.
    const byId = Object.fromEntries((st?.providers || []).map((p) => [p.id, p]));
    const keyed = list.providers.filter((p) => p.id !== 'github' && p.source && p.source !== 'none');
    const unkeyed = list.providers.filter((p) => !keyed.includes(p));
    const card = (p) => {
      const s = byId[p.id], conf = cfg.providers[p.id];
      const on = conf?.enabled !== false;
      const m = s?.model || {};
      const tone = !on ? '' : s?.problem ? (['auth', 'no_model', 'model_unavailable', 'quota'].includes(s.problem.kind) ? 'bad' : 'warn') : s?.authenticated === 'ok' ? 'ok' : 'wait';
      return el('div', { class: 'provider', dataset: { provider: p.id } },
        el('div', { class: 'head' }, dot(tone), el('b', {}, p.label), !on ? chip('Turned off') : null,
          el('div', { class: 'meta' }, conf ? el('input', { type: 'checkbox', class: 'switch', checked: on, 'aria-label': `Use ${p.label}`, onchange: (e) => configure({ provider: { id: p.id, enabled: e.target.checked } }, e.target.checked ? `${p.label} on` : `${p.label} off`) }) : null)),
        s ? el('div', { class: 'facts' },
          fact('Key', SOURCE[p.source] || p.source, 'ok'),
          fact('Server', REACH[s.reachable] || s.reachable, s.reachable === 'ok' ? 'ok' : s.reachable === 'failed' ? 'bad' : ''),
          fact('Key accepted', AUTH[s.authenticated] || s.authenticated, s.authenticated === 'ok' ? 'ok' : s.authenticated === 'failed' ? 'bad' : ''),
          fact('Model', m.id ? `${m.id}, ${AVAIL[m.available] || m.available}` : 'None chosen', m.available === 'yes' ? 'ok' : ['retired', 'not_offered'].includes(m.available) ? 'bad' : m.available === 'cooling_down' ? 'warn' : ''),
          fact('Can use tools', m.capabilities?.tools === true ? `Yes${m.capabilities.vision ? ', reads images' : ''}` : m.capabilities?.tools === false ? 'No' : 'Not reported', m.capabilities?.tools === true ? 'ok' : m.capabilities?.tools === false ? 'warn' : '')) : null,
        s?.problem ? el('p', { class: 'problem' }, el('b', {}, s.problem.what), s.problem.action ? ` ${s.problem.action}` : '') : null,
        el('p', { class: 'muted', style: { margin: '6px 0 0', fontSize: 'var(--t-sm)' } }, [
          s?.discovered_at ? `Model list read ${when(s.discovered_at)}${s.models_listed != null ? ` (${s.models_listed} models)` : ''}` : 'Model list not read yet',
          s?.discovery_error ? `last read failed: ${s.discovery_error.message || s.discovery_error.kind}` : '', m.latency_ms ? `median ${(m.latency_ms / 1000).toFixed(1)} s` : '',
          m.success_rate != null ? `${pct(m.success_rate)} of calls succeeded` : ''].filter(Boolean).join(', ')),
        el('div', { class: 'inline actions' },
          m.replacement ? btn(`Use ${m.replacement}`, () => useModel(p, m.replacement), 'gilt small') : null,
          btn('Test', () => testProvider(p), 'small', { title: 'Sends one tiny request (a fraction of a cent on paid providers)', disabled: !on || undefined }),
          btn('Refresh models', () => refreshModels(p), 'small', { title: 'Reads the provider\'s model list; free, no model call' }),
          conf ? btn('Set model', () => modelSheet(p, conf), 'ghost small') : null,
          btn('Replace key', () => keySheet(p), 'ghost small'),
          p.source === 'keychain' ? btn('Remove key', async () => { if (await confirmSheet(`Remove the ${p.label} key?`, 'It is deleted from your credential store and agents stop using this provider.', 'Remove', true)) act(() => ctx.rpc('providers.removeKey', { provider: p.id }), 'Key removed').then(renderProviders); }, 'ghost small') : null));
    };
    fill(keys,
      keyed.length ? el('div', { class: 'rows' }, keyed.map(card)) : el('p', { class: 'empty' }, el('b', {}, 'No AI provider has a key yet.'), ' Operator needs one to think. Add a key for any provider below; Anthropic, OpenAI and Gemini can all use tools.'),
      !st && keyed.length ? el('p', { class: 'muted', style: { fontSize: 'var(--t-sm)' } }, 'Provider checks are not available right now; only the keys are shown.') : null,
      el('details', { style: { marginTop: '12px' }, open: !keyed.length || undefined }, el('summary', { class: 'soft', style: { cursor: 'pointer' } }, `${keyed.length ? 'Other providers' : 'Providers'} (${unkeyed.length})`),
        el('div', { class: 'rows', style: { marginTop: '8px' } }, unkeyed.map((p) => row({
          lead: dot(''), title: p.label, sub: p.id === 'github' ? 'For GitHub workflows, not a model provider' : p.env?.length ? `No key. It can also come from ${p.env.join(' or ')}.` : 'No key',
          meta: [btn('Add key', () => keySheet(p), 'small')],
        })))));
    const entries = Object.entries(list.stats || {}).sort((a, b) => b[1].calls - a[1].calls);
    fill(stats, entries.length ? el('table', { class: 'data' },
      el('thead', {}, el('tr', {}, el('th', {}, 'Provider and model'), el('th', { class: 'num' }, 'Calls'), el('th', { class: 'num' }, 'Succeeded'), el('th', { class: 'num' }, 'Median'), el('th', { class: 'num' }, 'Slowest 5%'), el('th', { class: 'num' }, 'Cost'))),
      el('tbody', {}, entries.map(([k, s]) => el('tr', {}, el('td', {}, k), el('td', { class: 'num' }, s.calls), el('td', { class: 'num' }, pct(s.calls ? s.ok / s.calls : null) ?? ''),
        el('td', { class: 'num' }, s.latency?.p50_ms != null ? `${(s.latency.p50_ms / 1000).toFixed(1)} s` : ''), el('td', { class: 'num' }, s.latency?.p95_ms != null ? `${(s.latency.p95_ms / 1000).toFixed(1)} s` : ''),
        el('td', { class: 'num' }, money$(s.cost_usd) ?? ''))))) : empty('No model calls in the last 7 days.'));
    const o = cfg.ollama;
    const host = el('input', { class: 'field', type: 'text', value: o.host, placeholder: 'http://127.0.0.1:11434' });
    const model = el('input', { class: 'field', type: 'text', value: o.model, placeholder: 'llama3.1' });
    fill(local, el('label', { class: 'row-field' }, el('span', {}, 'Use local models', el('small', {}, 'Ollama on this computer. Nothing leaves it.')),
      el('input', { type: 'checkbox', class: 'switch', checked: o.enabled, onchange: (e) => configure({ ollama: { enabled: e.target.checked } }, e.target.checked ? 'Local models on' : 'Local models off') })),
      el('label', { class: 'row-field' }, el('span', {}, 'Address'), host), el('label', { class: 'row-field' }, el('span', {}, 'Model'), model),
      el('div', { class: 'inline', style: { marginTop: '8px' } }, btn('Save', () => configure({ ollama: { host: host.value, model: model.value } }), 'small')));
  }
  function modelSheet(p, conf) {
    const m = el('input', { class: 'field', type: 'text', value: conf.model, placeholder: 'Leave empty for Operator\'s default' });
    openDrawer(`${p.label} model`, [m, el('p', { class: 'muted', style: { fontSize: 'var(--t-sm)' } }, 'Use the model\'s id as the provider lists it. Refresh models first to see what this account is offered.'),
      el('div', { class: 'inline' }, btn('Save', async () => { const next = await act(() => ctx.rpc('providers.configure', { provider: { id: p.id, model: m.value } })); if (next) { toast(saved(next)); closeDrawer(); renderProviders(); } }, 'primary'), btn('Cancel', closeDrawer, 'ghost'))]);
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
    }), el('p', { class: 'muted', style: { fontSize: 'var(--t-sm)' } }, 'Optional. Only for tasks that name a profile or ask for a separate browser, and, if you choose, while Chrome is closed. It has its own profile, separate from your Chrome.'));
  }

  // Google Chrome, the owner's everyday browser: agents work in its signed-in tabs through the
  // companion extension, over an authenticated native-messaging bridge to operatord.
  let connecting = false;
  async function connectChrome() {
    if (connecting) return;
    connecting = true;
    try {
      const r = await ctx.rpc('chrome.connect');
      if (r.connected) toast('Chrome is connected', 'ok');
      renderChrome(r);
    } catch (e) { toast(e.message, 'bad'); }
    finally { connecting = false; }
  }
  // Repair Chrome Connection: files, launcher and pairing checked and fixed, then a wait for Chrome.
  let repairing = false;
  async function repairChrome() {
    if (repairing) return;
    repairing = true;
    openDrawer('Repair Chrome Connection', el('p', { class: 'soft' }, 'Checking the extension folder, Chrome\'s connection files and the launcher, then waiting up to 35 seconds for Chrome to reconnect. Keep Chrome open.'));
    let r;
    try { r = await ctx.rpc('chrome.repair'); }
    catch (e) { repairing = false; openDrawer('Repair Chrome Connection', el('p', { class: 'empty' }, e.message)); return; }
    repairing = false;
    renderChrome();
    const evidence = r.diagnosis?.evidence || [];
    openDrawer('Repair Chrome Connection', [
      el('p', { style: { margin: 0, fontSize: 'var(--t-md)' } }, r.fixed ? 'Chrome is connected.' : r.after.what),
      !r.fixed && r.after.action ? el('p', { class: 'soft' }, el('b', {}, 'What to do: '), r.after.action) : null,
      el('dl', {}, el('dt', {}, 'Before'), el('dd', {}, r.before.what), el('dt', {}, 'After'), el('dd', {}, r.after.what)),
      el('div', {}, el('h3', { class: 'sub' }, 'Steps'), el('div', { class: 'rows' }, r.steps.map((x) => row({
        lead: chip(!x.ok ? 'Failed' : x.changed ? 'Changed' : 'Checked', !x.ok ? 'bad' : x.changed ? 'gilt' : 'ok'),
        title: x.label, sub: x.error || x.detail || (x.until ? `until ${new Date(x.until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : ''),
      })))),
      evidence.length ? el('details', {}, el('summary', { class: 'soft' }, 'Evidence'), el('ul', { class: 'plain code' }, evidence.map((e) => el('li', {}, String(e))))) : null,
      el('div', { class: 'inline' }, btn('Close', closeDrawer, 'ghost')),
    ]);
  }

  const host = (o) => { try { return new URL(o).host; } catch { return o; } };
  async function renderChrome(given) {
    const c = given || await ctx.rpc('chrome.status').catch((e) => ({ error: e.message }));
    if (!alive) return;
    ctx.state.chrome = c;
    ctx.renderState?.();
    if (c.error && c.installed === undefined) { fill(chromeBox, empty('Chrome status is not available.', c.error)); return; }
    const ep = c.endpoint;
    const sites = Object.entries(c.sites || {}).sort((a, b) => (b[1].granted_at || 0) - (a[1].granted_at || 0));
    // The detailed state from the Chrome link (not set up, files wrong, extension off, stale, outdated...).
    const healthy = c.connected && (!c.state || c.state === 'connected');
    // A short state for the title; the diagnosis and what to do go underneath.
    const LABEL = { not_set_up: 'Not connected', manifest_missing: 'Needs repair', manifest_wrong: 'Needs repair', waiting_for_extension: 'Waiting for the extension',
      extension_disconnected: 'Not running', stale: 'Not answering', extension_outdated: 'Extension out of date', launcher_broken: 'Needs repair', core_unreachable: 'Needs repair' };
    const state = healthy ? 'Connected' : c.pairing_until && !c.connected ? 'Waiting for Chrome' : LABEL[c.state] || (c.installed ? 'Not running' : 'Not connected');
    const sub = healthy
      ? [ep?.info?.browser || 'Google Chrome', ep?.info?.version ? `extension ${ep.info.version}` : '', ep?.info?.profile ? `profile ${ep.info.profile}` : ''].filter(Boolean).join(', ')
      : c.pairing_until && !c.connected ? `Load the extension in Chrome; pairing stays open until ${new Date(c.pairing_until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`
      : c.chrome_found === false ? 'Google Chrome was not found on this computer.'
      : c.state === 'not_set_up' || (!c.state && !c.installed) ? 'Agents use the tabs and sign-ins in your own Chrome, on sites you allow.'
      : [c.what, c.action].filter(Boolean).join(' ') || 'Chrome is closed, or the Operator extension is turned off in it. It reconnects by itself when Chrome opens.';
    const steps = !c.connected && (c.steps?.length || c.pairing_until) ? el('ol', { class: 'steps', style: { margin: '10px 0 0', paddingLeft: '20px' } }, (c.steps || []).map((s) => el('li', {}, s))) : null;
    const field = el('input', { class: 'field', type: 'text', placeholder: 'canvas.yourschool.edu', 'aria-label': 'Site to allow', dataset: { field: 'site' }, style: { maxWidth: '280px' } });
    const allow = async (value) => {
      const v = String(value || '').trim();
      if (!v) { field.focus(); return; }
      const origin = /^https?:\/\//i.test(v) ? v : `https://${v}`;
      if (await act(() => ctx.rpc('chrome.allowSite', { origin }), `Agents can use ${host(origin)} in your Chrome`)) { field.value = ''; renderChrome(); }
    };
    field.addEventListener('keydown', (e) => { if (e.key === 'Enter') allow(field.value); });
    const suggest = ['https://web.whatsapp.com'].filter((o) => !c.sites?.[o]);
    fill(chromeBox,
      row({
        lead: dot(healthy ? 'ok' : c.connected ? 'warn' : c.pairing_until || c.installed ? 'wait' : ''), title: state, sub,
        meta: [
          c.installed ? btn('Repair Chrome Connection', repairChrome, healthy ? 'ghost small' : 'primary', { 'data-action': 'repair-chrome' }) : null,
          !c.installed || c.connected ? btn(c.connected ? 'Reconnect' : 'Connect Chrome', connectChrome, c.connected ? 'small' : 'primary', { 'data-action': 'connect-chrome', disabled: c.chrome_found === false && !c.installed ? true : undefined }) : null,
          c.installed ? btn('Disconnect', async () => { if (await confirmSheet('Disconnect Chrome?', 'Chrome can no longer reach Operator and every pairing is forgotten. Your tabs, sign-ins and the extension stay; Connect Chrome again to resume.', 'Disconnect', true)) act(() => ctx.rpc('chrome.disconnect'), 'Chrome disconnected').then(() => renderChrome()); }, 'ghost small') : null,
        ],
      }),
      steps,
      !healthy && c.evidence?.length ? el('p', { class: 'muted code', style: { margin: '8px 0 0' } }, c.evidence.join('; ')) : null,
      c.connected ? el('div', { style: { marginTop: '14px' } },
        el('p', { class: 'soft', style: { margin: '0 0 6px' } }, 'Sites agents may use'),
        sites.length ? el('div', { class: 'rows' }, sites.map(([o, r]) => row({
          lead: dot('ok'), title: host(o), sub: [r.subdomains ? 'and its subdomains' : '', r.granted_at ? `allowed ${when(r.granted_at)}` : ''].filter(Boolean).join(', '),
          meta: [btn('Remove', () => act(() => ctx.rpc('chrome.removeSite', { origin: o }), `${host(o)} removed`).then(() => renderChrome()), 'ghost small')],
        }))) : el('p', { class: 'muted', style: { margin: 0 } }, 'None yet. Agents only open and read sites you allow here or from the extension\'s side panel.'),
        el('div', { class: 'inline', style: { marginTop: '10px' } }, field, btn('Allow site', () => allow(field.value), 'small'),
          ...suggest.map((o) => btn(`Allow ${host(o)}`, () => allow(o), 'ghost small')))) : null,
      el('label', { class: 'row-field', style: { marginTop: '14px' } },
        el('span', {}, 'When Chrome is closed', el('small', {}, c.fallback === 'isolated' ? 'Browser tasks run in Operator\'s own separate browser (signed out of your sites).' : 'Browser tasks wait until Chrome is open again.')),
        el('select', { class: 'field', style: { maxWidth: '220px' }, 'aria-label': 'When Chrome is closed',
          onchange: (e) => act(() => ctx.rpc('settings.set', { browserFallback: e.target.value }), 'Saved; agents restarted').then(() => renderChrome()) },
          el('option', { value: 'wait', selected: c.fallback !== 'isolated' || undefined }, 'Wait for Chrome'),
          el('option', { value: 'isolated', selected: c.fallback === 'isolated' || undefined }, 'Use a separate browser'))));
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
    section('Google Chrome', chromeBox, { sub: 'your everyday browser', id: 'chrome' }),
    section('AI providers', keys, { id: 'providers', sub: 'each fact checked on its own' }), section('Routing and limits', routing), section('Command-line assistants', assistantsBox, { sub: 'Claude Code and Codex for second opinions' }), section('Measured performance', stats, { sub: 'last 7 days' }),
    el('div', { class: 'cols' }, section('Local models', local), section('Separate agent browser', browserBox)),
    section('Browser profiles', profilesBox, { sub: 'sign-ins for the separate agent browser' }),
    section('MCP servers', mcpBox), section('Use Operator from other AI tools', selfBox), section('Accounts', accounts)));
  let t = null;
  const off = ctx.subscribe((e) => {
    const type = e.kind === 'core' ? e.data?.type || '' : '';
    if (/^endpoint\./.test(type) || /^chrome\.(site|bridge)/.test(type) || e.kind === 'settings') { clearTimeout(t); t = setTimeout(() => renderChrome(), 300); }
  });
  await Promise.all([renderChrome(), renderProviders(), renderMcp(), renderBrowser(), renderProfiles(), renderSelf(), renderAccounts()]);
  const focus = (o = {}) => {
    if (o.action === 'connect-chrome') { chromeBox.scrollIntoView?.({ block: 'start' }); connectChrome(); }
    else if (o.action === 'repair-chrome') { chromeBox.scrollIntoView?.({ block: 'start' }); repairChrome(); }
    else if (o.action === 'sites') { chromeBox.scrollIntoView?.({ block: 'start' }); chromeBox.querySelector('[data-field="site"]')?.focus(); }
    else if (o.action === 'providers') keys.scrollIntoView?.({ block: 'start' });
  };
  focus(opts);
  return { focus, unmount() { alive = false; off?.(); clearTimeout(t); } };
}
