// @ts-check
import { MSG_TYPE } from '../shared/types.js';
import { needsHuman } from './router.js';

/**
 * Real-time page watcher. Content scripts watch the DOM (MutationObserver + interval) with zero LLM cost;
 * this manager owns persistence, re-arming after reloads/navigation, optional auto-reload polling,
 * notifications, and optionally launching a follow-up task when a watch triggers.
 */
export class WatchManager {
  /**
   * @param {{
   *  store: any,
   *  sendToTab: (tabId:number, msg:any) => Promise<any>,
   *  listTabs: () => Promise<any[]>,
   *  reloadTab: (tabId:number) => Promise<any>,
   *  notify: (title:string, message:string) => void,
   *  startFollowUp?: (goal:string) => Promise<any>,
   *  onChange?: () => void,
   * }} deps
   */
  constructor(deps) {
    this.d = deps;
    this.lastReload = new Map();
    this.replyLocks = new Map();
    this.lastFollowUp = new Map(); // watchId -> timestamp (cooldown for ordinary watches)
  }

  async _resolveTab(watch) {
    const tabs = await this.d.listTabs();
    const eligible = tabs.filter(t => {
      try {
        const url = new URL(t.url);
        if (watch.mode === 'chat' && url.origin !== 'https://web.whatsapp.com') return false;
        if (!watch.urlPattern) return t.id === watch.tabId;
        const scope = new URL(watch.urlPattern);
        return url.origin === scope.origin && url.pathname.startsWith(scope.pathname);
      } catch { return false; }
    });
    return eligible.find(t => t.id === watch.tabId) || eligible[0] || null;
  }

  async addWatch(spec) {
    const tabs = await this.d.listTabs();
    const tab = tabs.find((t) => t.id === spec.tabId) || tabs.find((t) => t.active);
    let urlPattern = spec.urlPattern || '';
    if (!urlPattern && tab?.url) {
      try {
        const u = new URL(tab.url);
        urlPattern = u.origin + u.pathname;
      } catch {
        urlPattern = '';
      }
    }
    // Prevent duplicate monitoring jobs for the same URL, mode, pattern, selector (and chat contact)
    const mode = ['change', 'chat'].includes(spec.mode) ? spec.mode : 'text';
    const existing = await this.d.store.getWatches();
    const dup = existing.find(
      (w) =>
        w.urlPattern === urlPattern &&
        w.mode === mode &&
        (w.pattern || '') === (spec.pattern || '') &&
        (w.selector || '') === (spec.selector || '') &&
        (w.contactFilter || '') === (spec.contactFilter || '')
    );
    if (mode === 'chat' && !spec.contactFilter?.trim()) throw new Error('Open the intended WhatsApp conversation first.');
    if (dup) {
      if (!dup.enabled) await this.toggle(dup.id, true);
      return dup;
    }
    const watch = await this.d.store.addWatch({ ...spec, intervalSec: Math.max(2, Number(spec.intervalSec) || 5), tabId: tab?.id ?? spec.tabId ?? null, urlPattern });
    if (spec.autoReload) await this.d.store.updateWatch(watch.id, { autoReload: true });
    await this.arm({ ...watch, autoReload: Boolean(spec.autoReload) });
    this.d.onChange?.();
    return watch;
  }

  async arm(watch) {
    if (!watch.enabled || (await this.d.store.getSettings?.())?.emergencyStop) return false;
    const tab = await this._resolveTab(watch);
    if (!tab || !/^https?:/i.test(tab.url || '')) return false;
    if (tab.id !== watch.tabId) await this.d.store.updateWatch(watch.id, { tabId: tab.id });
    try {
      const res = await this.d.sendToTab(tab.id, { type: MSG_TYPE.CS_WATCH_START, watch });
      return Boolean(res?.ok);
    } catch {
      return false;
    }
  }

  async armAll() {
    const list = await this.d.store.getWatches();
    for (const w of list) if (w.enabled) {
      await this.arm(w);
      if (w.pendingReply) await this.handleIncoming(w, null);
    }
  }

  async disarm(watch) {
    const tab = await this._resolveTab(watch);
    if (tab) await this.d.sendToTab(tab.id, { type: MSG_TYPE.CS_WATCH_STOP, id: watch.id }).catch(() => {});
  }

  async remove(id) {
    const list = await this.d.store.getWatches();
    const w = list.find((x) => x.id === id);
    if (w) await this.disarm(w);
    await this.d.store.removeWatch(id);
    this.d.onChange?.();
  }

  async toggle(id, enabled) {
    const w = (await this.d.store.getWatches()).find((x) => x.id === id);
    if (!w) return null;
    const updated = await this.d.store.updateWatch(id, { enabled: Boolean(enabled) });
    if (enabled) await this.arm(updated);
    else await this.disarm(updated);
    this.d.onChange?.();
    return updated;
  }

  /** Called when a tab finishes loading so watches survive navigation/reloads. */
  async onTabComplete(tabId, tab) {
    const list = await this.d.store.getWatches();
    for (const w of list) {
      if (!w.enabled) continue;
      const matches = w.tabId === tabId;
      if (matches) await this.arm({ ...w, tabId });
    }
  }

  /** Called from a periodic alarm: reloads tabs for watches that need fresh server data. */
  async pollReloads(now = Date.now()) {
    const list = await this.d.store.getWatches();
    for (const w of list) {
      if (!w.enabled || !w.autoReload) continue;
      const last = this.lastReload.get(w.id) || 0;
      if (now - last < Math.max(30, w.intervalSec) * 1000) continue;
      const tab = await this._resolveTab(w);
      if (!tab) continue;
      this.lastReload.set(w.id, now);
      await this.d.reloadTab(tab.id).catch(() => {});
    }
  }

  /** A new batch of incoming chat messages: decide whether (and how) to answer on the user's behalf. */
  async handleIncoming(watch, msg) {
    const id = watch.id;
    const previous = this.replyLocks.get(id) || Promise.resolve();
    const next = previous.catch(() => {}).then(() => this._acceptIncoming(id, msg));
    this.replyLocks.set(id, next);
    try { return await next; }
    finally { if (this.replyLocks.get(id) === next) this.replyLocks.delete(id); }
  }

  async _acceptIncoming(id, msg) {
    const w = (await this.d.store.getWatches()).find(x => x.id === id);
    if (!w?.enabled || w.mode !== 'chat') return { ok: true, ignored: true };
    let batch = w.pendingReply;
    if (msg) {
      if (!w.contactFilter || w.contactFilter.toLowerCase() !== msg.contact?.toLowerCase()) return { ok: true, ignored: true };
      const seen = new Set([...(w.handledKeys || []), ...(batch?.incoming || []).map(m => m.key)]);
      const fresh = (msg.incoming || []).filter(m => /^false_/.test(m.key) && m.dir !== 'out' && !seen.has(m.key));
      if (fresh.length) {
        batch = { contact: msg.contact, thread: msg.thread || [], incoming: [...(batch?.incoming || []), ...fresh] };
        await this.d.store.updateWatch(id, { pendingReply: batch });
      }
    }
    if (!batch?.incoming.length) return { ok: true, ignored: true };
    const now = Date.now();
    const times = (w.replyTimes || []).filter(t => now - t < 600000);
    const handledKeys = [...(w.handledKeys || []), ...batch.incoming.map(m => m.key)].slice(-256);
    if (needsHuman(batch.incoming.map(m => m.text))) {
      await this.d.store.updateWatch(id, { pendingReply: null, handledKeys, lastMessage: 'Sensitive message needs your reply.' });
      this.d.notify('Operator: reply needed', batch.contact);
      return { ok: true, skipped: 'sensitive' };
    }
    if (times.length >= (w.maxRepliesPer10Min || 8) || await this.d.isFollowUpActive?.(id)) {
      return { ok: true, queued: true };
    }
    await this.d.startReplyTask({ watch: w, ...batch });
    await this.d.store.updateWatch(id, { pendingReply: null, handledKeys, replyTimes: [...times, now],
      triggerCount: (w.triggerCount || 0) + 1, lastTriggerAt: now, lastMessage: `Reply task started for ${batch.contact}` });
    this.d.onChange?.();
    return { ok: true, replying: true };
  }

  async onTaskFinished(task) {
    if (task?.watchId && task.autoReply && ['failed','stopped'].includes(task.status)) {
      await this.d.store.updateWatch(task.watchId,{unconfirmedReply:{id:task.id,at:Date.now()},lastMessage:'Reply delivery unconfirmed. Check the conversation.'});
      this.d.notify?.('Operator: check reply delivery',task.replyContext?.contact || 'WhatsApp');
    }
    if (task?.watchId) await this.handleIncoming({ id: task.watchId }, null);
  }

  /** Handles WATCH_TRIGGERED messages (kind: 'tick' | 'fire' | 'incoming') from content scripts. */
  async handleMessage(msg, senderTabId) {
    const w = (await this.d.store.getWatches()).find((x) => x.id === msg.watchId);
    if (!w?.enabled || w.tabId !== senderTabId) return { ok: true, ignored: true };
    if (msg.kind === 'incoming') return this.handleIncoming(w, msg);

    if (msg.kind === 'tick') {
      await this.d.store.updateWatch(w.id, { lastCheckedAt: msg.checkedAt || Date.now(), lastHash: msg.hash || w.lastHash });
      this.d.onChange?.();
      return { ok: true };
    }

    const message = `${msg.message || 'Triggered'}${msg.title ? ` — ${String(msg.title).slice(0, 60)}` : ''}`;
    const patch = {
      triggerCount: (w.triggerCount || 0) + 1,
      lastTriggerAt: Date.now(),
      lastMessage: `${message}${msg.snippet ? `: ${String(msg.snippet).slice(0, 160)}` : ''}`,
      lastHash: msg.hash || w.lastHash,
      lastUrl: msg.url || '',
    };
    if (w.stopAfterTrigger) patch.enabled = false;
    await this.d.store.updateWatch(w.id, patch);
    if (w.stopAfterTrigger) await this.disarm(w);
    this.d.notify(`Operator watch: ${w.label}`, message.slice(0, 180));
    const lastFU = this.lastFollowUp.get(w.id) || 0;
    const busy = await this.d.isFollowUpActive?.(w.id);
    if (w.onTriggerGoal && this.d.startFollowUp && !busy && Date.now() - lastFU > Math.max(30, w.intervalSec || 0) * 1000) {
      this.lastFollowUp.set(w.id, Date.now());
      await this.d.startFollowUp(w, `${w.onTriggerGoal}\n\n(Triggered by live watch "${w.label}": ${patch.lastMessage})`).catch(() => {});
    }
    this.d.onChange?.();
    return { ok: true, fired: true };
  }
}
