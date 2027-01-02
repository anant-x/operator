// Browser tasks in the owner's own Google Chrome, through the Chrome bridge (operatord's "chrome"
// endpoint, served by the native host the extension starts). The agent works in background tabs
// of the owner's everyday browser, in the sessions they are already signed in to, on the sites
// they allowed. It reads pages as structured text and acts on elements by id, so a tab does not
// need to be on screen and several agents work in parallel.
//
// The harness, not the model, decides what needs the owner: an action that sends, buys, pays,
// deletes or touches account security is authorized by the daemon's policy (the model's own label
// can only add caution); every action is journaled; each is checked on the page afterwards and
// one that shows no effect fails; a download is confirmed on disk by size and hash.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { ToolAgent, TOOL_DEFS } from './toolAgent.js';

export const CHROME = 'chrome';
const S = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const READS = new Set(['status', 'sites.list', 'sites.revoke', 'tabs.list', 'page.context', 'page.observe', 'page.read', 'page.wait', 'page.screenshot', 'downloads.get', 'downloads.wait', 'downloads.list']);

export const CHROME_TOOLS = [
  { name: 'chrome_tabs', description: 'List the tabs open in the owner\'s Chrome. You may work in tabs whose site the owner allowed (allowed: true); for the others only the site is shown.', input_schema: S({}, []) },
  { name: 'chrome_context', description: 'The page the owner is looking at in Chrome right now, and any text they selected (only on allowed sites).', input_schema: S({}, []) },
  { name: 'chrome_open', description: 'Open a page in a new background tab of the owner\'s Chrome. Their signed-in sessions apply, so do not log in again. Only sites the owner allowed. Returns the tab id and what the page shows.', input_schema: S({ url: { type: 'string' } }) },
  { name: 'chrome_observe', description: 'What a tab shows now: title, address, text and the elements you can act on, as [element-id] lines.', input_schema: S({ tab: { type: 'number' } }) },
  { name: 'chrome_read', description: 'The full text of a tab from an offset (8000 characters at a time).', input_schema: S({ tab: { type: 'number' }, offset: { type: 'number' } }, ['tab']) },
  { name: 'chrome_act', description: 'Act on an element of a tab by its id from chrome_observe: click, type (text; add press_enter to submit), select (value), press_key (key such as Enter or Escape), scroll (direction up|down), hover. consequence: send|purchase|payment|delete|account when the action sends, posts, submits, buys, pays, deletes or changes account security (Operator asks the owner\'s policy first; it also decides this itself). expect_text: what the page should show afterwards. The result says whether the page shows the action took effect.',
    input_schema: S({ tab: { type: 'number' }, type: { type: 'string', enum: ['click', 'type', 'select', 'press_key', 'scroll', 'hover'] }, element: { type: 'string' }, text: { type: 'string' }, press_enter: { type: 'boolean' }, value: { type: 'string' }, key: { type: 'string' }, direction: { type: 'string', enum: ['up', 'down'] }, consequence: { type: 'string', enum: ['none', 'send', 'purchase', 'payment', 'delete', 'account'] }, expect_text: { type: 'string' } }, ['tab', 'type']) },
  { name: 'chrome_navigate', description: 'Go to an address in a tab you are working in (allowed sites only).', input_schema: S({ tab: { type: 'number' }, url: { type: 'string' } }) },
  { name: 'chrome_wait', description: 'Wait until a tab shows some text (or has finished loading), up to timeout_seconds.', input_schema: S({ tab: { type: 'number' }, text: { type: 'string' }, timeout_seconds: { type: 'number' } }, ['tab']) },
  { name: 'chrome_download', description: 'Download a file with the owner\'s Chrome (their session applies) and confirm it arrived complete on disk. Returns its path, size and SHA-256.', input_schema: S({ url: { type: 'string' }, filename: { type: 'string' } }, ['url']) },
  { name: 'chrome_close', description: 'Close a tab you opened.', input_schema: S({ tab: { type: 'number' } }) },
];
const KEEP = new Set(['remember', 'recall', 'ask_owner', 'consult_ai', 'add_commitment', 'task_complete']);
export const chromeTools = () => [...CHROME_TOOLS, ...TOOL_DEFS.filter((t) => KEEP.has(t.name))];

export const CHROME_NOTE = `You work in the owner's own Google Chrome, in background tabs, through the chrome_* tools. The owner keeps using Chrome meanwhile: never bring a tab to the front and never touch their other tabs.
- The owner is already signed in to their sites (course sites, WhatsApp Web, email). Never log in, never type passwords or codes, never change account settings. If a page asks you to sign in, stop and tell the owner.
- You may only use sites the owner allowed. If a site is not allowed, say which one the owner should allow in Operator; do not look for a way around it.
- Read a page with chrome_observe before acting; act on elements by their id. After each action check the result: it says whether the page shows the action took effect.
- Messages, posts and submissions go out only through chrome_act with the right consequence; Operator asks the owner's policy and may wait for their approval.`;

// What the harness treats as consequential is shared with the extension's engine.
export { inferConsequence, RANK } from '../../packages/routing/consequence.js';
import { inferConsequence, isUnknownButton, RANK } from '../../packages/routing/consequence.js';
import { approvedTarget, lookAlikes, nextTo } from '../../packages/routing/target.js';

const hostOf = (u) => { try { return new URL(u).hostname; } catch { return ''; } };
const sha = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 24);
async function fileSha256(path) {
  const h = createHash('sha256');
  for await (const c of createReadStream(path)) h.update(c);
  return h.digest('hex');
}

/** The page as the model reads it. */
export function describePage(o, { maxText = 6000 } = {}) {
  if (!o) return 'The page could not be read.';
  const alike = lookAlikes(o.elements);
  const lines = (o.elements || []).slice(0, 150).map((e) => {
    const name = [e.label, e.text && e.text !== e.label ? e.text : '', e.placeholder ? `placeholder "${e.placeholder}"` : ''].filter(Boolean).join(' – ').slice(0, 100);
    const extra = [e.type && e.tag === 'input' ? e.type : '', e.value ? `value "${String(e.value).slice(0, 40)}"` : '', e.sensitive ? 'sensitive' : '', e.checked ? 'checked' : '', e.disabled ? 'disabled' : '', e.href ? `→ ${String(e.href).slice(0, 80)}` : ''].filter(Boolean).join(', ');
    return `[${e.id}] ${e.role || e.tag}${name ? ` "${name}"` : ''}${alike.has(e) ? nextTo(e, 80) : ''}${extra ? ` (${extra})` : ''}`;
  });
  return [
    `${o.title || '(no title)'} — ${o.url}`,
    o.login_required ? 'SIGNED OUT: this page asks to sign in. Stop and tell the owner; do not log in.' : '',
    o.security_challenge ? `SECURITY CHECK on this page (${o.security_challenge}): the owner must handle it.` : '',
    `TEXT:\n${String(o.text || '').slice(0, maxText)}`,
    o.has_more_below ? '(more below: scroll or chrome_read)' : '',
    `ELEMENTS:\n${lines.join('\n') || '(none)'}`,
  ].filter(Boolean).join('\n');
}

export class ChromeAgent extends ToolAgent {
  constructor(ctx, opts = {}) {
    super(ctx, { ...opts, tools: opts.tools || chromeTools(), route: opts.route || 'reasoning', systemExtra: CHROME_NOTE });
    this.pages = new Map();   // tab -> last observation (element ids are valid until the page changes)
    this.opened = new Set();  // tabs this task opened (closed at the end)
    this.locked = new Set();
    this.run_id = `${Date.now().toString(36)}`;
    this.n = 0;
    this.lastTab = null;
    this.downloads = [];
  }

  async call(method, params = {}) {
    const effect = READS.has(method) ? 'read' : 'act';
    try {
      return await this.ctx.client.callEndpoint(CHROME, method, params, { effect, timeoutMs: 120000 });
    } catch (e) {
      // An action that reached Chrome before its answer was lost may have happened: it is recorded
      // as uncertain, never as failed, so a retry of the task cannot repeat a send or a submit.
      if (effect === 'act' && mayHaveHappened(e)) e.uncertain = true;
      throw e;
    }
  }

  /** One agent at a time acts in a tab (another task waits for it). Held until the task ends. */
  async lockTab(tab) {
    if (this.locked.has(tab)) return;
    await this.ctx.lock([`chrome-tab:${tab}`], { ttlMs: 30000 });
    this.locked.add(tab);
  }

  tabOf(i) {
    const t = i.tab ?? this.lastTab;
    if (t == null) throw Error('Which tab? Open a page with chrome_open first.');
    return Number(t);
  }

  async observe(tab) {
    const r = await this.call('page.observe', { tab });
    this.pages.set(tab, r.observation);
    return r.observation;
  }

  /** An element by id, or (for scripted steps) by its visible name. */
  async element(tab, i) {
    let o = this.pages.get(tab) || await this.observe(tab);
    const find = (obs) => {
      if (i.element) return obs.elements.find((e) => e.id === i.element);
      if (!i.target) return null;
      const t = String(i.target).toLowerCase().trim();
      const names = (e) => [e.label, e.text, e.name, e.placeholder].filter(Boolean).map((x) => String(x).toLowerCase().trim());
      return obs.elements.find((e) => names(e).includes(t)) || obs.elements.find((e) => names(e).some((n) => n.includes(t)));
    };
    let el = find(o);
    if (!el) { o = await this.observe(tab); el = find(o); }
    return { el, page: o };
  }

  async execute(name, i) {
    if (!name.startsWith('chrome_')) return super.execute(name, i);
    const ctx = this.ctx;
    switch (name) {
      case 'chrome_tabs': {
        const { tabs } = await this.call('tabs.list');
        return tabs.map((t) => `tab ${t.id}: ${t.allowed ? `${t.title || ''} — ${t.url}` : `${t.origin} (not allowed)`}${t.active ? ' [on screen]' : ''}${t.opened_by_operator ? ' [opened by Operator]' : ''}`).join('\n') || 'No web pages are open.';
      }
      case 'chrome_context': {
        const c = await this.call('page.context');
        if (!c.tab) return 'No page is open.';
        if (!c.allowed) return `The owner is on ${c.tab.origin}, which they have not allowed Operator to use.`;
        this.lastTab = c.tab.id;
        return `The owner is looking at tab ${c.tab.id}: ${c.tab.title} — ${c.tab.url}${c.selection ? `\nSelected text: ${c.selection}` : ''}`;
      }
      case 'chrome_open': {
        const url = String(i.url || '');
        const done = await ctx.act('chrome.open', { describe: `Open ${url} in a background tab`, url }, () => this.call('tabs.open', { url }), { key: `${ctx.id}:chrome:${this.run_id}:${++this.n}`, consequential: false });
        const tab = done.result.tab.id;
        this.opened.add(tab);
        this.lastTab = tab;
        return `Opened tab ${tab}.\n${describePage(await this.observe(tab))}`;
      }
      case 'chrome_observe': {
        const tab = this.tabOf(i);
        this.lastTab = tab;
        return `tab ${tab}: ${describePage(await this.observe(tab))}`;
      }
      case 'chrome_read': {
        const r = await this.call('page.read', { tab: this.tabOf(i), offset: Number(i.offset) || 0 });
        return `${r.title} — ${r.url}\n(characters ${r.textOffset}–${r.textOffset + r.textSnippet.length} of ${r.totalTextLength})\n${r.textSnippet}`;
      }
      case 'chrome_act': return this.act(i);
      case 'chrome_navigate': {
        const tab = this.tabOf(i);
        await this.lockTab(tab);
        const url = String(i.url || '');
        const done = await ctx.act('chrome.navigate', { describe: `Go to ${url} in tab ${tab}`, url, tab }, () => this.call('page.navigate', { tab, url }),
          { key: `${ctx.id}:chrome:${this.run_id}:${++this.n}`, consequential: false, verify: (r) => ({ verified: r.verified, evidence: `now at ${r.url}` }) });
        this.pages.delete(tab);
        return `tab ${tab}: ${describePage(await this.observe(tab))}`;
      }
      case 'chrome_wait': {
        const tab = this.tabOf(i);
        const r = await this.call('page.wait', { tab, text: i.text || undefined, timeout_ms: Math.min(Number(i.timeout_seconds) || 15, 120) * 1000 });
        this.pages.delete(tab);
        return r.met ? `tab ${tab} shows ${i.text ? `"${i.text}"` : 'the loaded page'}: ${r.title} — ${r.url}` : `Not yet after ${Number(i.timeout_seconds) || 15} s: ${r.title} — ${r.url}`;
      }
      case 'chrome_download': return this.download(i);
      case 'chrome_close': {
        const tab = this.tabOf(i);
        await this.call('tabs.close', { tab });
        this.opened.delete(tab);
        this.pages.delete(tab);
        if (this.lastTab === tab) this.lastTab = null;
        return `Closed tab ${tab}.`;
      }
      default: throw Error('Unknown tool ' + name);
    }
  }

  async act(i) {
    const ctx = this.ctx;
    const tab = this.tabOf(i);
    const type = String(i.type);
    const needsElement = ['click', 'type', 'select', 'hover'].includes(type) || (type === 'press_key' && (i.element || i.target));
    const { el, page } = needsElement || i.element || i.target ? await this.element(tab, i) : { el: null, page: this.pages.get(tab) || await this.observe(tab) };
    // A key press without an element goes to whatever has the focus: that is what it may submit.
    const focused = type === 'press_key' && !el ? (await this.observe(tab)).elements.find((e) => e.focused) || null : null;
    const target = el || focused;
    if (needsElement && !el) throw Error(`There is no element ${i.element || `"${i.target}"`} in tab ${tab} now. Observe the page again.`);
    if (type === 'type' && el?.sensitive) throw Error('Operator does not type into password, card or code fields. Ask the owner to do that in Chrome.');
    const inferred = inferConsequence(type, target || {}, { url: page?.url, pressEnter: Boolean(i.press_enter), key: i.key, choice: i.text ?? i.value });
    const declared = RANK[i.consequence] != null ? i.consequence : 'none';
    const consequence = RANK[declared] > RANK[inferred] ? declared : inferred;
    if (consequence !== 'none' && this.openUncertain.length) {
      throw Error(`First settle the interrupted action(s) with reconcile_action: ${this.openUncertain.map((u) => `${u.id} (${u.intent?.describe || u.kind})`).join('; ')}`);
    }
    const label = (target?.label || target?.text || target?.name || target?.placeholder || (type === 'click' ? 'a button with no label' : type)).slice(0, 80);
    const host = hostOf(page?.url);
    const describe = `${type === 'type' ? `Type "${String(i.text || '').slice(0, 80)}" into` : type === 'press_key' ? `Press ${i.key || 'Enter'} in` : `${type[0].toUpperCase()}${type.slice(1)}`} "${label}"${target ? nextTo(target) : ''} on ${host}`;
    await this.lockTab(tab);
    if (consequence !== 'none') {
      const why = declared === 'none' && type === 'click' && isUnknownButton(target || {}) ? '. Operator does not know what this button does' : '';
      await this.authorize({ category: consequence, summary: `${describe}${type === 'press_key' || i.press_enter ? ` (${String(el?.value || i.text || '').slice(0, 200)})` : ''}${why}`.slice(0, 500), domain: host });
    }
    const action = { type, operatorId: el?.id, text: i.text, value: i.value, key: i.key || (type === 'press_key' ? 'Enter' : undefined), direction: i.direction, pressEnter: Boolean(i.press_enter) };
    const expect = i.expect_text ? { text: String(i.expect_text) } : {};
    // A send is one real-world effect: the same message to the same place is not sent twice. The same
    // button in another row is another place.
    const key = consequence === 'none' ? `${ctx.id}:chrome:${this.run_id}:${++this.n}` : `${ctx.id}:chrome:${consequence}:${host}:${sha([page?.url, label, i.text, el?.value, i.key, ...(target && lookAlikes(page.elements).has(target) ? [target.context] : [])].join('|'))}`;
    const done = await ctx.act(`chrome.${type}`, { describe, tab, url: page?.url, element: label, text: String(i.text || '').slice(0, 500), consequence },
      async (journaled) => {
        // What the owner approved is this element on this page: Chrome checks it is still the one before acting.
        const approved = consequence !== 'none' && target ? approvedTarget(target, page?.url, type) : undefined;
        const r = await this.call('page.act', { tab, action, expect, approved, settle_ms: 500 });
        if (consequence !== 'none' && r.evidence?.http_error) {
          // Not done, even though the page changed to say so; and not surely undone, so it is settled
          // before anything like it is tried again (a blind retry could submit twice).
          if (r.observation) this.pages.set(tab, r.observation); else this.pages.delete(tab);
          if (journaled?.id && !this.uncertain.some((u) => u.id === journaled.id)) this.uncertain.push({ ...journaled });
          throw Object.assign(Error(`The server answered with an error (${r.evidence.http_error}), so this is not done. It may or may not have been saved: check before trying again.`), { uncertain: true });
        }
        return { verified: r.verified, evidence: r.evidence, message: r.message, value: r.value, observation: r.observation };
      },
      { key, consequential: consequence !== 'none', verify: (r) => ({ verified: r.verified, evidence: JSON.stringify(r.evidence).slice(0, 1000) }) });
    if (done.duplicate) return `Not repeated: this already happened earlier in this task (${done.action.intent?.describe}).`;
    const r = done.result;
    if (r.observation) this.pages.set(tab, r.observation); else this.pages.delete(tab);
    const ev = r.evidence || {};
    const changed = [ev.url_changed && `now at ${ev.url}`, ev.title_changed && `title "${ev.title}"`, ev.text_changed && 'the page text changed', ev.value != null && `field shows "${String(ev.value).slice(0, 80)}"`].filter(Boolean).join('; ');
    return `${describe}: done and confirmed on the page${changed ? ` (${changed})` : ''}.\n${r.observation ? describePage(r.observation, { maxText: 3000 }) : ''}`;
  }

  async download(i) {
    const ctx = this.ctx;
    const url = String(i.url || '');
    const done = await ctx.act('chrome.download', { describe: `Download ${url}`, url, filename: i.filename }, async () => {
      const started = await this.call('downloads.start', { url, ...(i.filename ? { filename: String(i.filename) } : {}) });
      const w = await this.call('downloads.wait', { id: started.id, timeout_ms: 600000 });
      const d = w.download;
      if (d.state !== 'complete') throw Object.assign(Error(`The download did not finish (${d.state}${d.error ? `: ${d.error}` : ''}).`), { uncertain: d.state === 'in_progress' });
      const st = await stat(d.filename).catch(() => null);
      return { id: d.id, path: d.filename, bytes: st?.size ?? null, expected: d.total > 0 ? d.total : null, sha256: st ? await fileSha256(d.filename) : null, mime: d.mime };
    }, { key: `${ctx.id}:chrome:download:${sha(url + (i.filename || ''))}`, consequential: false,
      verify: (r) => ({ verified: r.bytes != null && r.bytes > 0 && (r.expected == null || r.expected === r.bytes), evidence: `${r.path}: ${r.bytes} bytes${r.expected != null ? ` of ${r.expected}` : ''}, sha256 ${r.sha256}` }) });
    const r = done.result;
    this.downloads.push(r);
    return `Downloaded and checked on disk: ${r.path} (${r.bytes} bytes, ${r.mime || 'unknown type'}, sha256 ${r.sha256}).`;
  }

  /** Closes the tabs this task opened and releases its tab locks. */
  async cleanup({ keepTabs = false } = {}) {
    if (!keepTabs) for (const tab of this.opened) await this.call('tabs.close', { tab }).catch(() => {});
    for (const t of this.locked) await this.ctx.unlock(`chrome-tab:${t}`).catch(() => {});
  }

  /**
   * Scripted steps, no model: [{tool: 'chrome_open', input: {url}}, {tool: 'chrome_act', input:
   * {type: 'click', target: 'Submit'}}, …]. Each runs through the same policy, journal and checks.
   */
  async runSteps(steps) {
    const out = [];
    for (const [n, s] of steps.entries()) {
      this.ctx.throwIfCancelled();
      const tool = String(s.tool || '');
      if (!tool.startsWith('chrome_') && !['remember'].includes(tool)) throw Object.assign(Error(`Step ${n + 1}: ${tool} is not a Chrome step.`), { retryable: false });
      const text = await this.execute(tool, s.input || {});
      out.push({ step: n + 1, tool, output: String(text).slice(0, 2000) });
      await this.ctx.save({ steps_done: n + 1 }, { step: n + 1, of: steps.length }).catch(() => {});
    }
    const summary = `Did ${steps.length} step${steps.length === 1 ? '' : 's'} in Chrome.`;
    return { result: { summary, steps: out, downloads: this.downloads, evidence: out.map((o) => `${o.step}. ${o.output.split('\n')[0]}`).join('\n') }, verified: true };
  }
}

/** Whether a failed call to Chrome may still have done its work (it reached Chrome first). */
export function mayHaveHappened(e) {
  return e?.code === 'interrupted' || e?.code === 'timeout' || e?.inFlight === true;
}

/** Is the owner's Chrome connected to Operator now? */
export async function chromeConnected(client) {
  const list = await client.call('endpoint.list').catch(() => []);
  return list.some((e) => e.name === CHROME);
}

export async function runChromeTask(ctx, opts = {}) {
  const input = ctx.task.input || {};
  const agent = new ChromeAgent(ctx, opts);
  try {
    if (Array.isArray(input.steps)) {
      if (input.steps.length > 200) throw Object.assign(Error('At most 200 steps.'), { retryable: false });
      return await agent.runSteps(input.steps);
    }
    if (!opts.router || !Object.keys(opts.router.providers || {}).length) {
      throw Object.assign(Error('Browser tasks in Chrome need a model provider key (Settings → Providers), or scripted steps.'), { retryable: false });
    }
    if (input.start_url && !input.context) ctx.task.input = { ...input, context: `The owner sent this from this page in Chrome: ${String(input.start_url).slice(0, 500)}` };
    const r = await agent.run();
    if (agent.downloads.length) r.result.downloads = agent.downloads;
    return r;
  } finally {
    await agent.cleanup({ keepTabs: Boolean(input.keep_tabs) });
  }
}
