// @ts-check
// The extension's half of the Chrome bridge: a native-messaging port to the Operator app's host
// (apps/chrome/host.js), which joins operatord. Through it the app and Operator's agents use this
// Chrome (its signed-in sessions, existing tabs, downloads) in the background, and the extension
// sends work and memories the other way.
//
// What the bridge may touch is the owner's decision, made here in Chrome or in the app:
//   * a page is read or acted on only on a site the owner allowed (sites.grant);
//   * calls that act are refused while Operator is stopped (in the app, or here) and a call that
//     says it only reads may not act;
//   * only Operator's own background tabs and downloads are closed or cancelled by an agent;
//   * typing into password, card and code fields is the owner's alone.
// Each action is checked afterwards and the answer says what changed (verified actions).
import { pickFrames, frameSnapshot } from '../shared/frames.js';
import { httpErrorSince } from '../shared/httpErrors.js';
import { wakeTab, answered } from '../shared/frozenTab.js';

export const HOST_NAME = 'dev.anant_x.operator';
export const PROTOCOL = 2;
const HEARTBEAT_MS = 25000;   // a ping while connected (also keeps the service worker's port busy)
const PONG_TIMEOUT_MS = 10000; // no pong by then: the host is stuck; reconnect

/**
 * What Chrome's disconnect message means, as a state the owner can act on.
 *   host_missing    Chrome has no host manifest: Operator's Connect Chrome was never run, or removed
 *   host_forbidden  the manifest does not allow this extension's ID (a different copy of the extension)
 *   app_missing     the launcher could not find Operator (moved, deleted, or only in Downloads)
 *   host_failed     the host started but died (Chrome: "Native host has exited")
 */
export function disconnectState(error, launchFailure = null) {
  const e = String(error || '');
  if (launchFailure) return launchFailure.code === 'app_missing' ? 'app_missing' : 'host_failed';
  if (/not found/i.test(e)) return 'host_missing';
  if (/forbidden/i.test(e)) return 'host_forbidden';
  if (/exited|failed to start|communicating/i.test(e)) return 'host_failed';
  return 'disconnected';
}
const ID_KEY = 'operator_bridge_identity';
const SITES_KEY = 'operator_bridge_sites';
const OWNED_KEY = 'operator_bridge_owned';
const RELOAD_KEY = 'operator_bridge_reloaded_for';
const MEMORY_SYNC_KEY = 'operator_bridge_memory_synced';
const HOLD_KEY = 'operator_emergency_v10';
const ALARM = 'operator_bridge';
const SCRIPTS = ['content/domObserver.js', 'content/actionExecutor.js', 'content/chatAdapters.js', 'content/contentScript.js', 'media/upload.js'];
const TOP = { frameId: 0 };

/** read: looks only. act: changes something. Unknown methods are refused. */
export const METHODS = Object.freeze({
  'status': 'read', 'sites.list': 'read', 'sites.grant': 'act', 'sites.revoke': 'read',
  'tabs.list': 'read', 'tabs.open': 'act', 'tabs.close': 'act', 'tabs.activate': 'act',
  'page.context': 'read', 'page.observe': 'read', 'page.read': 'read', 'page.wait': 'read', 'page.screenshot': 'read',
  'page.act': 'act', 'page.navigate': 'act',
  'downloads.start': 'act', 'downloads.get': 'read', 'downloads.wait': 'read', 'downloads.list': 'read', 'downloads.cancel': 'act',
  // The browser engine this extension runs (the side panel's agents), for tasks started in the app.
  // Stopping a task and declining an action are always possible, so they are not 'act' (like
  // sites.revoke): a pause in Chrome must not keep a task from being stopped.
  'agent.start': 'act', 'agent.get': 'read', 'agent.list': 'read', 'agent.approve': 'act', 'agent.cancel': 'read', 'agent.reject': 'read',
});
/** What this extension offers beyond the v17.1 methods (read by the app from `status`). */
export const CAPABILITIES = Object.freeze(['agent', 'models']);
const OWNER_ONLY = new Set(['sites.grant', 'tabs.activate']);
const ACTIONS = new Set(['click', 'hover', 'right_click', 'find_text', 'type', 'select', 'scroll', 'press_key', 'extract']);

const fail = (code, message) => Object.assign(new Error(message), { code });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** "https://lms.example.edu" for any http(s) URL; null for everything else (chrome://, files, data). */
export function originOf(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null;
  } catch { return null; }
}

/** The owner's grant covers the origin itself and, with `subdomains`, its subdomains. */
export function siteAllowed(sites, url) {
  const o = originOf(url);
  if (!o) return false;
  if (sites[o]) return true;
  const host = new URL(o).hostname;
  return Object.entries(sites).some(([k, v]) => v?.subdomains && host.endsWith('.' + new URL(k).hostname) && new URL(k).protocol === new URL(o).protocol);
}

/** "Google Chrome 140" from the user-agent brands (skipping the placeholder brand Chrome adds). */
export function browserName(brands = []) {
  const real = (brands || []).filter((b) => b?.brand && !/not.?a.?brand/i.test(b.brand));
  const b = real.find((x) => x.brand !== 'Chromium') || real[0];
  return b ? `${b.brand} ${b.version}` : '';
}

export function compareVersions(a, b) {
  const pa = String(a || '0').split('.').map(Number), pb = String(b || '0').split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

/** What an observation tells an agent, without the parts it does not need. */
export function compactObservation(o, { maxText = 20000 } = {}) {
  if (!o) return null;
  return {
    url: o.url, title: o.title, page_type: o.pageType,
    // Signed out: a QR or sign-in screen the observer recognised, or a password field on the page.
    login_required: Boolean(o.loginRequired?.detected || (o.elements || []).some((e) => String(e.type).toLowerCase() === 'password')),
    login_hint: o.loginRequired?.detected ? o.loginRequired.hint : undefined,
    security_challenge: o.securityChallenge?.detected ? o.securityChallenge.type : null,
    has_more_below: Boolean(o.hasMoreBelow), has_modal: Boolean(o.hasModal),
    headings: (o.headings || []).slice(0, 30),
    text: String(o.visibleText || '').slice(0, maxText),
    tables: (o.tables || []).slice(0, 5),
    elements: (o.elements || []).map((e) => ({
      id: e.operatorId, tag: e.tag, role: e.role || undefined, type: e.type || undefined,
      text: e.text || undefined, label: e.label || undefined, placeholder: e.placeholder || undefined,
      name: e.name || undefined, value: e.redacted ? undefined : (e.value || undefined), sensitive: e.redacted || undefined,
      href: e.href || undefined, checked: e.checked || undefined, disabled: e.disabled || undefined,
      options: e.options, focused: e.isFocused || undefined, in_modal: e.inModal || undefined,
    })),
    whatsapp: o.whatsapp?.isWhatsApp ? o.whatsapp : undefined,
  };
}

const digest = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return (h >>> 0).toString(36); };

/** Is this still the element and the page the owner approved? Element ids are renumbered when a page changes. */
export function sameTarget(approved, target, url) {
  const page = (u) => String(u || '').split('#')[0];
  return Boolean(target) && page(approved.url) === page(url) && ['tag', 'type', 'text', 'label', 'href'].every((k) => String(approved[k] || '') === String(target[k] || ''));
}

/**
 * What an action changed, from observations before and after. An action counts as verified when
 * the page shows its effect: the typed or chosen value is in the field, or (for a click or key)
 * the URL, title, text or the element's own state changed. `expect` adds the caller's own checks.
 */
export function verifyAction(action, before, after, expect = {}) {
  const el = (o) => (o?.elements || []).find((e) => e.operatorId === action.operatorId);
  const b = el(before), a = el(after);
  const evidence = {
    url_changed: before?.url !== after?.url, title_changed: before?.title !== after?.title,
    text_changed: digest(String(before?.visibleText || '')) !== digest(String(after?.visibleText || '')),
    url: after?.url, title: after?.title,
  };
  const httpError = httpErrorSince(before, after);
  if (httpError) evidence.http_error = httpError;
  let verified;
  if (action.type === 'type') {
    const want = String(action.text ?? '');
    if (a?.redacted) { evidence.value = 'hidden (sensitive field)'; verified = Boolean(a); }
    else { evidence.value = a?.value ?? null; verified = Boolean(a) && (String(a.value ?? '').includes(want) || (a.isFocused && evidence.text_changed && String(after?.visibleText || '').includes(want))); }
  } else if (action.type === 'select') {
    evidence.value = a?.value ?? null;
    verified = Boolean(a) && (a.value === action.value || a.value === action.text || (a.options || []).some((o) => o.value === a.value && (o.text === action.text || o.text === action.value)));
  } else if (action.type === 'extract' || action.type === 'find_text' || action.type === 'scroll' || action.type === 'hover') {
    verified = true; // nothing on the page is meant to change
  } else {
    const elChanged = Boolean(b) && (!a || a.checked !== b.checked || a.value !== b.value || a.isFocused !== b.isFocused || a.text !== b.text);
    evidence.element_changed = elChanged;
    verified = evidence.url_changed || evidence.title_changed || evidence.text_changed || elChanged || Boolean(after?.hasModal && !before?.hasModal);
  }
  const checks = [];
  if (expect.text) checks.push(['text', String(after?.visibleText || '').toLowerCase().includes(String(expect.text).toLowerCase())]);
  if (expect.url_includes) checks.push(['url_includes', String(after?.url || '').includes(String(expect.url_includes))]);
  if (expect.title_includes) checks.push(['title_includes', String(after?.title || '').toLowerCase().includes(String(expect.title_includes).toLowerCase())]);
  if (checks.length) { evidence.expect = Object.fromEntries(checks); verified = checks.every(([, ok]) => ok); }
  return { verified: Boolean(verified), evidence };
}

export class NativeBridge {
  /** @param {{ chrome?: any, log?: (m: string) => void, heartbeatMs?: number, pongTimeoutMs?: number }} [o] */
  constructor({ chrome: c = globalThis.chrome, log = (m) => console.info(`[Operator bridge] ${m}`), heartbeatMs = HEARTBEAT_MS, pongTimeoutMs = PONG_TIMEOUT_MS } = {}) {
    this.c = c;
    this.log = log;
    this.heartbeatMs = heartbeatMs;
    this.pongTimeoutMs = pongTimeoutMs;
    this.port = null;
    // disconnected | connecting | host_missing | host_forbidden | app_missing | host_failed | unpaired | refused | stale | connected
    this.state = 'disconnected';
    this.core = 'waiting';
    this.coreDetail = null;     // why the app's core cannot be reached, from the host
    this.coreConfig = null;     // the shared model configuration, from the app
    this.agents = null;         // the browser engine's agents (set by the service worker)
    this.onSiteAllowed = null;  // (origin) => void, after the owner allows a site
    this.hostProtocol = null;
    this.launchFailure = null;  // the launcher's own explanation when it could not start the host
    this.heartbeat = null;
    this.lastPong = 0;
    this.onConfig = null;
    this.halted = null;
    this.replaced = false;
    this.error = '';
    this.delay = 1000;
    this.timer = null;
    this.pending = new Map();
    this.seq = 0;
    this.tabLocks = new Map();
    this.listeners = new Set();
    this.group = null;
  }

  // ---- connection ----

  async identity() {
    const got = (await this.c.storage.local.get(ID_KEY))[ID_KEY];
    if (got?.instance) return got;
    const fresh = { instance: crypto.randomUUID(), secret: '' };
    await this.c.storage.local.set({ [ID_KEY]: fresh });
    return fresh;
  }

  start() {
    this.c.alarms?.create(ALARM, { periodInMinutes: 0.5 });
    this.c.alarms?.onAlarm.addListener((a) => { if (a.name === ALARM && !this.port) this.connect(); });
    this.c.downloads?.onChanged?.addListener((d) => this.#onDownload(d).catch(() => {}));
    this.c.tabs?.onRemoved?.addListener((id) => this.#forgetTab(id).catch(() => {}));
    this.c.storage?.onChanged?.addListener((ch, area) => {
      if (area === 'local' && ch[SITES_KEY]) this.#sendInfo().catch(() => {});
      if (area === 'local' && ch[HOLD_KEY]) this.#emit();
    });
    this.connect();
    return this;
  }

  connect() {
    if (this.port) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.state = 'connecting';
    this.launchFailure = null;
    let port;
    try { port = this.c.runtime.connectNative(HOST_NAME); } catch (e) { this.#closed(String(e?.message || e)); return; }
    this.port = port;
    port.onMessage.addListener((m) => this.#onMessage(m).catch((e) => this.log(`message failed: ${e.message}`)));
    port.onDisconnect.addListener(() => { if (this.port === port) this.#closed(this.c.runtime.lastError?.message || ''); });
    this.identity().then((id) => this.#post({
      type: 'hello', id: this.c.runtime.id, version: this.c.runtime.getManifest().version, protocol: PROTOCOL,
      instance: id.instance, secret: id.secret || undefined,
      browser: browserName(navigator.userAgentData?.brands) || navigator.userAgent.slice(0, 120),
    })).catch((e) => this.log(`hello failed: ${e.message}`));
  }

  #closed(error) {
    this.port = null;
    this.#stopHeartbeat();
    for (const p of this.pending.values()) p.reject(fail('unavailable', 'The Operator app disconnected.'));
    this.pending.clear();
    const next = disconnectState(error, this.launchFailure);
    if (['host_missing', 'host_forbidden', 'app_missing'].includes(next)) { this.state = next; this.delay = 30000; }
    else if (this.state === 'refused') this.delay = 60000;
    else if (this.state !== 'stale') this.state = next;
    this.error = this.launchFailure?.message || error;
    this.core = 'waiting';
    this.#emit();
    const wait = this.delay;
    this.delay = Math.min(this.delay * 2, 30000);
    this.timer = setTimeout(() => this.connect(), wait);
  }

  // Heartbeat: a host that stops answering (stuck, or its process suspended) is replaced by a
  // fresh one instead of leaving the bridge looking connected.
  #startHeartbeat() {
    this.#stopHeartbeat();
    this.lastPong = Date.now();
    this.heartbeat = setInterval(() => {
      if (!this.port) return this.#stopHeartbeat();
      if (Date.now() - this.lastPong > this.heartbeatMs + this.pongTimeoutMs) {
        this.log('the Operator host stopped answering; reconnecting');
        const port = this.port;
        this.state = 'stale';
        try { port.disconnect(); } catch { /* already gone */ }
        if (this.port === port) this.#closed('The Operator host stopped answering.');
        return;
      }
      try { this.#post({ type: 'ping', t: Date.now() }); } catch { /* closed */ }
    }, this.heartbeatMs);
  }
  #stopHeartbeat() { clearInterval(this.heartbeat); this.heartbeat = null; }

  #post(msg) {
    if (!this.port) throw fail('unavailable', 'The Operator app is not connected.');
    this.port.postMessage(msg);
  }

  /** A request to Operator (queue a task, search memory…). */
  request(method, params = {}, timeoutMs = 30000) {
    if (!this.port || this.state !== 'connected') return Promise.reject(fail('unavailable', 'The Operator app is not connected.'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(fail('timeout', `Operator did not answer ${method}.`)); }, timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.#post({ type: 'request', id, method, params });
    });
  }

  event(name, data) { try { this.#post({ type: 'event', name, data }); } catch { /* not connected */ } }

  async #onMessage(m) {
    if (!m || typeof m !== 'object') return;
    switch (m.type) {
      case 'launch_failed': this.launchFailure = { code: String(m.code || 'failed'), message: String(m.message || '').slice(0, 300) }; return;
      case 'pong': this.lastPong = Date.now(); if (m.core && m.core !== this.core) { this.core = m.core; this.#emit(); } return;
      case 'config': {
        this.coreConfig = { revision: m.revision, mode: m.mode || null, providers: m.providers && typeof m.providers === 'object' ? m.providers : {} };
        try { this.onConfig?.(this.coreConfig); } catch (e) { this.log(`config: ${e.message}`); }
        this.#emit();
        return;
      }
      case 'unpaired': this.state = 'unpaired'; this.error = m.message || ''; this.#emit(); return;
      case 'refused': this.state = 'refused'; this.error = m.message || ''; this.#emit(); return;
      case 'paired': {
        await this.c.storage.local.set({ [ID_KEY]: { instance: m.instance, secret: m.secret } });
        this.log('paired with the Operator app');
        return;
      }
      case 'welcome': {
        this.state = 'connected';
        this.error = '';
        this.delay = 1000;
        this.hostProtocol = Number(m.protocol) || 1;
        if (this.hostProtocol >= 2) this.#startHeartbeat();
        this.#emit();
        const mine = this.c.runtime.getManifest().version;
        if (m.extension_on_disk && compareVersions(m.extension_on_disk, mine) > 0) {
          const done = (await this.c.storage.local.get(RELOAD_KEY))[RELOAD_KEY];
          if (done !== m.extension_on_disk) {
            await this.c.storage.local.set({ [RELOAD_KEY]: m.extension_on_disk });
            this.log(`reloading to update ${mine} → ${m.extension_on_disk}`);
            this.c.runtime.reload();
            return;
          }
        }
        this.#sendInfo().catch(() => {});
        this.syncMemories().catch((e) => this.log(`memory sync: ${e.message}`));
        return;
      }
      case 'status': this.core = m.core; this.coreDetail = m.core_detail || null; this.halted = m.halted || null; this.replaced = Boolean(m.replaced); this.#emit(); return;
      case 'control': this.halted = m.halted || null; this.#emit(); return;
      case 'response': {
        const p = this.pending.get(m.id);
        if (!p) return;
        this.pending.delete(m.id);
        if (m.ok) p.resolve(m.result); else p.reject(fail(m.error?.code || 'failed', m.error?.message || 'Operator refused.'));
        return;
      }
      case 'call': {
        let reply;
        try { reply = { type: 'result', id: m.id, ok: true, result: await this.handle(m.method, m.params || {}, { role: m.role, effect: m.effect, source: m.source }) }; }
        catch (e) { reply = { type: 'result', id: m.id, ok: false, error: { code: e.code || 'failed', message: String(e.message || e).slice(0, 1000) } }; }
        try { this.#post(reply); } catch { /* the port closed meanwhile */ }
        return;
      }
      default:
    }
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  #emit() { for (const fn of this.listeners) { try { fn(this.snapshot()); } catch { /* listener gone */ } } }
  snapshot() {
    return { state: this.state, core: this.core, core_detail: this.coreDetail, halted: this.halted, replaced: this.replaced, error: this.error,
      protocol: this.hostProtocol, config_revision: this.coreConfig?.revision ?? null, last_pong: this.lastPong || null };
  }

  // ---- the browser engine, for tasks started in the app ----

  /** May the app's agents use this page? (the same rule as every other bridge method) */
  async allows(url) {
    const origin = originOf(url);
    return { origin, allowed: Boolean(origin) && siteAllowed(await this.sites(), url) };
  }

  /** A task summary for the app: a page's address and title only on sites the owner allowed. */
  async #agentView(v, role) {
    if (!v) return v;
    const tab = v.tab;
    if (tab?.url && role !== 'owner' && !(await this.allows(tab.url)).allowed) v.tab = { id: tab.id, origin: originOf(tab.url), allowed: false };
    return v;
  }

  async #agentCall(method, p, role) {
    const a = this.agents;
    const id = String(p.task_id || '').slice(0, 80);
    switch (method) {
      case 'agent.start': {
        const goal = String(p.goal || '').trim().slice(0, 4000);
        if (!goal) throw fail('bad_request', 'A task needs a goal.');
        if (!/^[\w-]{1,80}$/.test(id)) throw fail('bad_request', 'agent.start needs the app task id (task_id).');
        return this.#agentView(await a.start(goal, { coreTaskId: id, route: p.route ? String(p.route).slice(0, 40) : null,
          tabId: Number.isInteger(p.tab) ? p.tab : null, keepTabs: p.keep_tabs === true,
          continueFromId: typeof p.continue_from === 'string' ? p.continue_from.slice(0, 80) : null }), role);
      }
      case 'agent.get': return this.#agentView(await a.get(id), role);
      case 'agent.list': return { agents: await Promise.all((await a.list()).map((v) => this.#agentView(v, role))) };
      case 'agent.approve':
        if (typeof p.approval !== 'string' || !p.approval) throw fail('bad_request', 'agent.approve names the approval it answers.');
        return this.#agentView(await a.approve(id, { approval: p.approval.slice(0, 200) }), role);
      case 'agent.reject': return this.#agentView(await a.reject(id, String(p.reason || 'Declined in Operator.').slice(0, 300), { approval: typeof p.approval === 'string' ? p.approval.slice(0, 200) : null }), role);
      case 'agent.cancel': return this.#agentView(await a.cancel(id), role);
      default: throw fail('bad_request', `Chrome does not offer ${method}.`);
    }
  }

  // ---- what the bridge may touch ----

  async sites() { return (await this.c.storage.local.get(SITES_KEY))[SITES_KEY] || {}; }
  // Read-modify-write of the allowed sites, one at a time: two changes at once must not undo each
  // other (a site just removed would come back, or one just allowed would be lost).
  #sitesChain = Promise.resolve();
  #updateSites(fn) {
    const next = this.#sitesChain.then(async () => { const s = await this.sites(); fn(s); await this.c.storage.local.set({ [SITES_KEY]: s }); return s; });
    this.#sitesChain = next.catch(() => {});
    return next;
  }
  async grant(url, { subdomains = false, by = 'owner' } = {}) {
    const o = originOf(url);
    if (!o) throw fail('bad_request', 'Only http and https sites can be allowed.');
    const s = await this.#updateSites((x) => { x[o] = { granted_at: Date.now(), by, subdomains: Boolean(subdomains) }; });
    this.event('site.allowed', { origin: o });
    try { this.onSiteAllowed?.(o); } catch { /* a listener never breaks a grant */ }
    return { origin: o, sites: s };
  }
  async revoke(url) {
    const o = originOf(url) || String(url);
    let had = false;
    const s = await this.#updateSites((x) => { had = Boolean(x[o]); delete x[o]; });
    if (had) this.event('site.removed', { origin: o });
    return { origin: o, removed: had, sites: s };
  }

  async #owned() { return (await this.c.storage.local.get(OWNED_KEY))[OWNED_KEY] || { tabs: [], downloads: [] }; }
  // Read-modify-write of the owned list, one at a time (agents open tabs concurrently).
  #ownedChain = Promise.resolve();
  #updateOwned(fn) {
    const next = this.#ownedChain.then(async () => { const o = await this.#owned(); if (fn(o) !== false) await this.c.storage.local.set({ [OWNED_KEY]: o }); });
    this.#ownedChain = next.catch(() => {});
    return next;
  }
  #own(kind, id) { return this.#updateOwned((o) => { if (o[kind].includes(id)) return false; o[kind] = [...o[kind], id].slice(-500); }); }
  #forgetTab(id) { return this.#updateOwned((o) => { if (!o.tabs.includes(id)) return false; o.tabs = o.tabs.filter((t) => t !== id); }); }

  async #allowedTab(tabId, role) {
    const tab = await this.c.tabs.get(Number(tabId)).catch(() => null);
    if (!tab) throw fail('not_found', `There is no tab ${tabId}.`);
    if (!siteAllowed(await this.sites(), tab.url || tab.pendingUrl)) {
      throw fail('not_authorized', `Operator is not allowed on ${originOf(tab.url) || 'this page'}. Allow the site in Operator first.`);
    }
    return tab;
  }

  /** One action at a time on a tab, whoever asks. */
  async #locked(tabId, fn) {
    const prev = this.tabLocks.get(tabId) || Promise.resolve();
    let release;
    const mine = new Promise((r) => { release = r; });
    const chain = prev.then(() => mine);
    this.tabLocks.set(tabId, chain);
    await prev;
    try { return await fn(); } finally { release(); if (this.tabLocks.get(tabId) === chain) this.tabLocks.delete(tabId); }
  }

  // ---- calls from the app and agents ----

  async handle(method, p, { role = 'agent', effect = 'act' } = {}) {
    const kind = METHODS[method];
    if (!kind) throw fail('bad_request', `Chrome does not offer ${method}.`);
    if (OWNER_ONLY.has(method) && role !== 'owner') throw fail('forbidden', `Only you can ${method === 'sites.grant' ? 'allow a site' : 'bring a tab to the front'}.`);
    if (kind === 'act' && effect === 'read') throw fail('forbidden', `${method} acts on the page; it cannot be called as a read.`);
    if (kind === 'act' && (await this.c.storage.local.get(HOLD_KEY))[HOLD_KEY]) throw fail('halted', 'Operator is paused in Chrome. Unpause it in the side panel first.');
    switch (method) {
      case 'status': return { ...this.snapshot(), version: this.c.runtime.getManifest().version, sites: Object.keys(await this.sites()), owned: await this.#owned(), capabilities: this.agents ? [...CAPABILITIES] : [] };
      case 'agent.start': case 'agent.get': case 'agent.list': case 'agent.approve': case 'agent.cancel': case 'agent.reject':
        if (!this.agents) throw fail('unavailable', 'The browser engine is starting. Try again in a moment.');
        return this.#agentCall(method, p || {}, role);
      case 'sites.list': return { sites: await this.sites() };
      case 'sites.grant': return this.grant(p.origin || p.url, { subdomains: p.subdomains, by: 'owner' });
      case 'sites.revoke': return this.revoke(p.origin || p.url);
      case 'tabs.list': return this.#tabsList(role);
      case 'tabs.open': return this.#tabsOpen(p, role);
      case 'tabs.close': return this.#tabsClose(p, role);
      case 'tabs.activate': { const t = await this.c.tabs.update(Number(p.tab), { active: true }); await this.c.windows.update(t.windowId, { focused: true }); return { tab: this.#tabInfo(t, true) }; }
      case 'page.context': return this.#context(role);
      case 'page.observe': { const t = await this.#allowedTab(p.tab, role); return { tab: t.id, observation: compactObservation(await this.#observe(t.id), { maxText: Math.min(Number(p.max_text) || 20000, 200000) }), frames: p.frames ? await this.#frames(t.id) : undefined }; }
      case 'page.read': return this.#read(p, role);
      case 'page.wait': return this.#wait(p, role);
      case 'page.screenshot': return this.#screenshot(p, role);
      case 'page.act': return this.#act(p, role);
      case 'page.navigate': return this.#navigate(p, role);
      case 'downloads.start': return this.#download(p, role);
      case 'downloads.get': return { download: await this.#downloadInfo(Number(p.id), role) };
      case 'downloads.wait': return this.#downloadWait(p, role);
      case 'downloads.list': return this.#downloadList(p, role);
      case 'downloads.cancel': return this.#downloadCancel(p, role);
      default: throw fail('bad_request', `Chrome does not offer ${method}.`);
    }
  }

  #tabInfo(t, allowed) {
    const o = originOf(t.url || t.pendingUrl);
    const base = { id: t.id, window: t.windowId, active: Boolean(t.active), origin: o, allowed, status: t.status, discarded: Boolean(t.discarded) || undefined, operator: this.group != null && t.groupId === this.group };
    return allowed ? { ...base, url: t.url || t.pendingUrl, title: t.title } : base;
  }

  async #tabsList(role) {
    const sites = await this.sites();
    const tabs = await this.c.tabs.query({});
    const owned = (await this.#owned()).tabs;
    // The owner (the app) sees every tab; an agent sees where it may work and only the origin elsewhere.
    return { tabs: tabs.filter((t) => originOf(t.url || t.pendingUrl)).map((t) => ({ ...this.#tabInfo(t, role === 'owner' || siteAllowed(sites, t.url || t.pendingUrl)), allowed: siteAllowed(sites, t.url || t.pendingUrl), opened_by_operator: owned.includes(t.id) || undefined })) };
  }

  async #ensureGroup(tabId, windowId) {
    if (!this.c.tabGroups || !this.c.tabs.group) return;
    try {
      if (this.group != null) {
        const g = await this.c.tabGroups.get(this.group).catch(() => null);
        if (g && g.windowId === windowId) { await this.c.tabs.group({ tabIds: [tabId], groupId: this.group }); return; }
      }
      this.group = await this.c.tabs.group({ tabIds: [tabId], createProperties: { windowId } });
      await this.c.tabGroups.update(this.group, { title: 'Operator', color: 'grey', collapsed: false }); // Chrome freezes the tabs of a collapsed group
    } catch { /* tab groups are a convenience */ }
  }

  async #complete(tabId, timeoutMs = 30000) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const t = await this.c.tabs.get(tabId).catch(() => null);
      if (!t) throw fail('not_found', 'The tab was closed.');
      if (t.status === 'complete') return t;
      if (Date.now() > end) return t;
      await sleep(150);
    }
  }

  async #tabsOpen(p, role) {
    const url = String(p.url || '');
    if (!originOf(url)) throw fail('bad_request', 'Operator opens http and https pages only.');
    if (role !== 'owner' && !siteAllowed(await this.sites(), url)) throw fail('not_authorized', `Operator is not allowed on ${originOf(url)}. Allow the site in Operator first.`);
    const win = await this.c.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
    const tab = await this.c.tabs.create({ url, active: Boolean(p.active && role === 'owner'), ...(win?.id ? { windowId: win.id } : {}) });
    if (role !== 'owner') await this.#own('tabs', tab.id); // the owner's own tabs stay out of the agents' reach
    if (!p.active) await this.#ensureGroup(tab.id, tab.windowId);
    const done = await this.#complete(tab.id, Number(p.timeout_ms) || 30000);
    this.event('tab.opened', { tab: tab.id, origin: originOf(url) });
    return { tab: this.#tabInfo(done, siteAllowed(await this.sites(), done.url)) };
  }

  async #tabsClose(p, role) {
    const id = Number(p.tab);
    if (role !== 'owner' && !(await this.#owned()).tabs.includes(id)) throw fail('forbidden', 'Operator closes only the tabs it opened.');
    await this.c.tabs.remove(id);
    await this.#forgetTab(id);
    return { closed: id };
  }

  async #context(role) {
    const [t] = await this.c.tabs.query({ active: true, lastFocusedWindow: true });
    if (!t) return { tab: null };
    const allowed = siteAllowed(await this.sites(), t.url);
    const out = { tab: this.#tabInfo(t, allowed || role === 'owner'), allowed };
    if (allowed) {
      const [sel] = await this.c.scripting.executeScript({ target: { tabId: t.id, frameIds: [0] }, func: () => String(getSelection?.() || '').slice(0, 5000) }).catch(() => [null]);
      out.selection = sel?.result || '';
    }
    return out;
  }

  async #ensureScripts(tabId) {
    await wakeTab(this.c, tabId);
    try { const ping = await answered(this.c.tabs.sendMessage(tabId, { type: 'OPERATOR_CS_PING' }, TOP)); if (ping?.ok) return; } catch (e) { if (e.code) throw e; /* not injected */ }
    await answered(this.c.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: SCRIPTS }));
  }

  async #observe(tabId) {
    for (let i = 0; ; i++) {
      try {
        await this.#ensureScripts(tabId);
        const r = await answered(this.c.tabs.sendMessage(tabId, { type: 'OPERATOR_CS_OBSERVE' }, TOP));
        if (r?.ok) return r.observation;
        throw fail('failed', r?.error || 'Could not read the page.');
      } catch (e) {
        if (i >= 2 || e.code === 'tab_frozen' || e.code === 'tab_unresponsive') throw fail(e.code || 'failed', `Could not read the page: ${e.message}`);
        await this.#complete(tabId, 5000);
        await sleep(300);
      }
    }
  }

  async #frames(tabId) {
    try { return pickFrames(await answered(this.c.scripting.executeScript({ target: { tabId, allFrames: true }, func: frameSnapshot }))); } catch { return []; }
  }

  async #read(p, role) {
    const t = await this.#allowedTab(p.tab, role);
    await this.#ensureScripts(t.id);
    const r = await answered(this.c.tabs.sendMessage(t.id, { type: 'OPERATOR_CS_EXECUTE', action: { type: 'extract', amount: Number(p.offset) || 0 } }, TOP));
    if (!r?.ok) throw fail('failed', r?.error || 'Could not read the page.');
    return { tab: t.id, ...r.extracted };
  }

  async #wait(p, role) {
    const t = await this.#allowedTab(p.tab, role);
    const end = Date.now() + Math.min(Number(p.timeout_ms) || 15000, 120000);
    for (;;) {
      const tab = await this.#complete(t.id, 5000);
      const o = await this.#observe(t.id).catch(() => null);
      const text = String(o?.visibleText || '').toLowerCase();
      const ok = (!p.text || text.includes(String(p.text).toLowerCase())) && (!p.url_includes || String(tab.url).includes(String(p.url_includes))) && (!p.gone || !text.includes(String(p.gone).toLowerCase()));
      if (ok && o) return { tab: t.id, met: true, url: tab.url, title: tab.title };
      if (Date.now() > end) return { tab: t.id, met: false, url: tab.url, title: tab.title };
      await sleep(400);
    }
  }

  async #screenshot(p, role) {
    const t = await this.#allowedTab(p.tab, role);
    const win = await this.c.windows.get(t.windowId);
    if (!t.active || win.state === 'minimized') throw fail('not_visible', 'Chrome only captures the tab on screen. Use page.observe for background tabs.');
    const data = await this.c.tabs.captureVisibleTab(t.windowId, { format: 'jpeg', quality: 60 });
    return { tab: t.id, image: data };
  }

  async #act(p, role) {
    const action = p.action || {};
    if (!ACTIONS.has(action.type)) throw fail('bad_request', `Unknown action ${action.type}.`);
    const t = await this.#allowedTab(p.tab, role);
    return this.#locked(t.id, async () => {
      const before = await this.#observe(t.id);
      if (before.securityChallenge?.detected) throw fail('unverified', `${before.securityChallenge.type} on this page needs you.`);
      const target = (before.elements || []).find((e) => e.operatorId === action.operatorId);
      if (['click', 'hover', 'right_click', 'type', 'select'].includes(action.type) && !target) throw fail('not_found', `Element ${action.operatorId} is not on the page any more. Observe the page again.`);
      if (p.approved && !sameTarget(p.approved, target || (before.elements || []).find((e) => e.isFocused), before.url)) throw fail('stale_approval', 'The page changed after this was approved, so nothing was done. Observe the page and ask again.');
      if (action.type === 'type' && target?.redacted && role !== 'owner') throw fail('forbidden', 'Operator does not type into password, card or code fields. You can do that in Chrome.');
      const r = await this.c.tabs.sendMessage(t.id, { type: 'OPERATOR_CS_EXECUTE', action }, TOP);
      if (!r?.ok) throw fail('failed', r?.error || 'The action did not run.');
      await sleep(Number(p.settle_ms) || 400);
      const done = await this.#complete(t.id, 15000);
      const after = await this.#observe(done.id).catch(() => null);
      const check = verifyAction(action, before, after, p.expect || {});
      this.event('page.acted', { tab: t.id, origin: originOf(done.url), action: action.type, verified: check.verified });
      return { tab: t.id, ok: true, message: r.message, value: r.extracted, verified: check.verified, evidence: check.evidence, observation: p.observe === false ? undefined : compactObservation(after, { maxText: 8000 }) };
    });
  }

  async #navigate(p, role) {
    const t = await this.#allowedTab(p.tab, role);
    const url = String(p.url || '');
    if (!originOf(url)) throw fail('bad_request', 'Operator opens http and https pages only.');
    if (role !== 'owner' && !siteAllowed(await this.sites(), url)) throw fail('not_authorized', `Operator is not allowed on ${originOf(url)}. Allow the site in Operator first.`);
    return this.#locked(t.id, async () => {
      await this.c.tabs.update(t.id, { url });
      await sleep(200);
      const done = await this.#complete(t.id, Number(p.timeout_ms) || 30000);
      return { tab: t.id, url: done.url, title: done.title, verified: originOf(done.url) === originOf(url) };
    });
  }

  // ---- downloads ----

  async #download(p, role) {
    const url = String(p.url || '');
    if (!originOf(url)) throw fail('bad_request', 'Operator downloads http and https files only.');
    if (role !== 'owner' && !siteAllowed(await this.sites(), url)) throw fail('not_authorized', `Operator is not allowed on ${originOf(url)}. Allow the site in Operator first.`);
    const filename = p.filename ? String(p.filename).replace(/\\/g, '/').split('/').filter((s) => s && s !== '..' && s !== '.').join('/').slice(0, 200) : undefined;
    const id = await this.c.downloads.download({ url, ...(filename ? { filename: `Operator/${filename}` } : {}), conflictAction: 'uniquify', saveAs: false });
    if (role !== 'owner') await this.#own('downloads', id);
    return { id, download: await this.#downloadInfo(id, 'owner') };
  }

  async #downloadInfo(id, role) {
    if (role !== 'owner' && !(await this.#owned()).downloads.includes(id)) throw fail('forbidden', 'Operator reads only the downloads it started.');
    const [d] = await this.c.downloads.search({ id });
    if (!d) throw fail('not_found', `There is no download ${id}.`);
    return { id: d.id, url: d.finalUrl || d.url, filename: d.filename, state: d.state, bytes: d.bytesReceived, total: d.totalBytes, mime: d.mime, error: d.error || undefined, exists: d.exists, started_at: d.startTime, ended_at: d.endTime || undefined };
  }

  async #downloadWait(p, role) {
    const id = Number(p.id);
    const end = Date.now() + Math.min(Number(p.timeout_ms) || 60000, 600000);
    for (;;) {
      const d = await this.#downloadInfo(id, role);
      if (d.state !== 'in_progress' || Date.now() > end) return { download: d, finished: d.state === 'complete' };
      await sleep(300);
    }
  }

  async #downloadList(p, role) {
    const owned = (await this.#owned()).downloads;
    const all = await this.c.downloads.search({ orderBy: ['-startTime'], limit: 100 });
    const mine = role === 'owner' && p.all ? all : all.filter((d) => owned.includes(d.id));
    return { downloads: await Promise.all(mine.slice(0, Number(p.limit) || 50).map((d) => this.#downloadInfo(d.id, 'owner'))) };
  }

  async #downloadCancel(p, role) {
    const id = Number(p.id);
    await this.#downloadInfo(id, role);
    await this.c.downloads.cancel(id);
    return { cancelled: id };
  }

  async #onDownload(delta) {
    if (!delta.state?.current || delta.state.current === 'in_progress') return;
    if (!(await this.#owned()).downloads.includes(delta.id)) return;
    this.event(`download.${delta.state.current === 'complete' ? 'complete' : 'interrupted'}`, { id: delta.id });
  }

  // ---- to Operator ----

  async #sendInfo() {
    if (this.state !== 'connected') return;
    const tabs = await this.c.tabs.query({}).catch(() => []);
    this.#post({ type: 'info', info: { tabs: tabs.length, sites: Object.keys(await this.sites()).length } });
  }

  /** The extension's memories join Operator's (once a day, or when asked). */
  async syncMemories({ force = false } = {}) {
    const last = (await this.c.storage.local.get(MEMORY_SYNC_KEY))[MEMORY_SYNC_KEY] || 0;
    if (!force && Date.now() - last < 24 * 3600e3) return { skipped: true };
    const all = (await this.c.storage.local.get('operator_memories')).operator_memories || [];
    const map = { personal: 'profile', preferences: 'preference', project: 'project', procedural: 'procedural', episodic: 'episodic' };
    const records = all.filter((m) => m?.id && m.text).map((m) => ({ id: m.id, text: m.text, type: map[m.type] || 'semantic', confidence: m.confidence, createdAt: m.createdAt }));
    let imported = 0;
    for (let i = 0; i < records.length; i += 200) imported += (await this.request('memory.import', { records: records.slice(i, i + 200) }, 60000)).imported;
    await this.c.storage.local.set({ [MEMORY_SYNC_KEY]: Date.now() });
    return { imported };
  }
}
