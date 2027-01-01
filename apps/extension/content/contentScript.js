// @ts-check
(function initContentScript(root) {
  if (root.__operatorContentScriptLoaded) return;
  root.__operatorContentScriptLoaded = true;

  const ns = (root.__operator = root.__operator || {});

  // When this page began to be left, 0 while it stays (read by shared/pageReady.js).
  root.__operatorLeaving = 0;
  root.addEventListener?.('beforeunload', () => { root.__operatorLeaving = Date.now(); }, true);

  // ---------- Live watch (real-time page monitoring, no LLM calls) ----------
  ns.watches = ns.watches || new Map();

  function hashString(str) {
    let h = 5381;
    for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
    return String(h >>> 0);
  }

  function buildMatcher(pattern) {
    const raw = String(pattern || '');
    const m = raw.match(/^\/(.+)\/([gimsuy]*)$/);
    if (m) {
      try {
        const re = new RegExp(m[1], m[2].replace('g', ''));
        return (text) => {
          const hit = text.match(re);
          return hit ? hit[0] : null;
        };
      } catch {
        /* fall through to substring */
      }
    }
    const needle = raw.toLowerCase();
    return (text) => (needle && text.toLowerCase().includes(needle) ? raw : null);
  }

  function stopWatch(id) {
    const w = ns.watches.get(id);
    if (!w) return;
    w.observer?.disconnect?.();
    clearInterval(w.timer);
    clearTimeout(w.debounce);
    clearTimeout(w.st?.quietTimer);
    ns.watches.delete(id);
  }

  // ---------- Chat watch: detect NEW incoming messages (never the user's own) ----------
  function startChatWatch(cfg) {
    stopWatch(cfg.id);
    const adapter = ns.getChatAdapter?.();
    if (!adapter) throw new Error('This page is not a supported chat site (WhatsApp Web is supported).');
    const quietMs = Math.max(1500, (cfg.quietSec || 4) * 1000);
    const filter = String(cfg.contactFilter || '').trim().toLowerCase();
    const st = { contact: '', tail: '', quietTimer: null, pending: new Map(), sending: false };
    const reset = (thread) => {
      clearTimeout(st.quietTimer);
      st.quietTimer = null;
      st.contact = thread.contact;
      st.tail = thread.messages.at(-1)?.key || '';
      st.pending.clear();
    };
    reset(adapter.readThread());

    const flush = async () => {
      st.quietTimer = null;
      const thread = adapter.readThread();
      if (thread.contact !== st.contact || !filter || thread.contact.toLowerCase() !== filter) {
        reset(thread);
        return;
      }
      if (!st.pending.size || st.sending) return;
      const incoming = [...st.pending.values()];
      st.sending = true;
      try {
        const ack = await chrome.runtime.sendMessage({
          type: 'OPERATOR_WATCH_TRIGGERED', watchId: cfg.id, kind: 'incoming',
          url: location.href, contact: thread.contact, incoming, thread: thread.messages.slice(-16),
        });
        if (ack?.ok) incoming.forEach(m => st.pending.delete(m.key));
      } catch {
        // Keep the batch until the background worker acknowledges it.
      } finally {
        st.sending = false;
      }
    };
    const check = () => {
      const thread = adapter.readThread();
      if (thread.contact !== st.contact || !filter || thread.contact.toLowerCase() !== filter) {
        reset(thread);
        return;
      }
      // Only accept rows appended after a known anchor. Loading older history is not an arrival.
      const offset = st.tail ? thread.messages.findIndex(m => m.key === st.tail) : -1;
      if (st.tail && offset < 0) return;
      const appended = thread.messages.slice(offset + 1);
      const lastOut = appended.findLastIndex(m => m.dir === 'out');
      if (lastOut >= 0) st.pending.clear();
      const fresh = appended.slice(lastOut + 1).filter(m => m.dir === 'in' && m.text);
      for (const m of fresh) st.pending.set(m.key, m);
      if (appended.length) st.tail = appended.at(-1).key;
      if (fresh.length) clearTimeout(st.quietTimer);
      if (st.pending.size && (fresh.length || !st.quietTimer) && !st.sending) st.quietTimer = setTimeout(flush, quietMs);
    };

    const w = { cfg, st };
    w.timer = setInterval(check, 1500);
    if (typeof MutationObserver !== 'undefined') {
      w.observer = new MutationObserver(() => {
        clearTimeout(w.debounce);
        w.debounce = setTimeout(check, 400);
      });
      w.observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    }
    ns.watches.set(cfg.id, w);
    chrome.runtime.sendMessage({ type: 'OPERATOR_WATCH_TRIGGERED', watchId: cfg.id, kind: 'tick', checkedAt: Date.now() }).catch(() => {});
  }

  function startWatch(cfg) {
    const current = ns.watches.get(cfg.id)?.cfg;
    if (current && ['mode','pattern','selector','contactFilter','intervalSec','quietSec'].every(k => current[k] === cfg[k])) return;
    stopWatch(cfg.id);
    if (cfg.mode === 'chat') return startChatWatch(cfg);
    const readText = () => {
      const el = cfg.selector ? document.querySelector(cfg.selector) : document.body;
      return (el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim();
    };
    const matcher = cfg.mode === 'text' ? buildMatcher(cfg.pattern) : null;
    const state = { wasMatching: false, lastHash: cfg.lastHash || '', lastFire: 0, lastTick: 0 };

    const send = (payload) =>
      chrome.runtime.sendMessage({ type: 'OPERATOR_WATCH_TRIGGERED', watchId: cfg.id, url: location.href, title: document.title, ...payload }).catch(() => {});

    const check = (initial = false) => {
      const text = readText();
      const hash = hashString(text);
      if (cfg.mode === 'text') {
        const hit = matcher(text);
        if (hit && !state.wasMatching) {
          const idx = text.toLowerCase().indexOf(String(hit).toLowerCase());
          const snippet = idx >= 0 ? text.slice(Math.max(0, idx - 80), idx + 160) : '';
          send({ kind: 'fire', message: `Found "${String(hit).slice(0, 60)}" on the page`, snippet, hash });
        }
        state.wasMatching = Boolean(hit);
      } else if (state.lastHash && hash !== state.lastHash && Date.now() - state.lastFire > 1000) {
        state.lastFire = Date.now();
        send({ kind: 'fire', message: initial ? 'Page changed while it was reloading' : 'Page content changed', snippet: text.slice(0, 220), hash });
      }
      if (!state.lastHash || hash !== state.lastHash) state.lastHash = hash;
      if (initial || Date.now() - state.lastTick >= 3500) {
        state.lastTick = Date.now();
        send({ kind: 'tick', hash, checkedAt: Date.now() });
      }
    };

    const w = { cfg };
    w.timer = setInterval(() => check(false), Math.max(5000, (cfg.intervalSec || 5) * 1000));
    if (typeof MutationObserver !== 'undefined') {
      w.observer = new MutationObserver(() => {
        clearTimeout(w.debounce);
        w.debounce = setTimeout(() => check(false), 800); // near-instant reaction to live DOM updates
      });
      w.observer.observe(document.body || document.documentElement, { childList: true, subtree: true, characterData: true });
    }
    ns.watches.set(cfg.id, w);
    check(true);
  }

  ns.startWatch = startWatch;
  ns.stopWatch = stopWatch;

  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || !message.type) return false;

      if (message.type === 'OPERATOR_CS_PING') {
        sendResponse({ ok: true });
        return false;
      }

      if (message.type === 'OPERATOR_CS_SET_ACTIVE_BADGE') {
        ns.setActiveBadge?.(
          Boolean(message.active),
          message.label || 'Operator active',
          () => chrome.runtime.sendMessage({ type: 'OPERATOR_STOP_TASK' }).catch(() => {}),
          document
        );
        sendResponse({ ok: true });
        return false;
      }

      if (message.type === 'OPERATOR_CS_WATCH_START') {
        try {
          startWatch(message.watch);
          sendResponse({ ok: true });
        } catch (err) {
          sendResponse({ ok: false, error: err?.message || 'Watch failed' });
        }
        return false;
      }

      if (message.type === 'OPERATOR_CS_WATCH_STOP') {
        stopWatch(message.id);
        sendResponse({ ok: true });
        return false;
      }

      if (message.type === 'OPERATOR_CS_CHAT_PROBE') {
        const a = ns.getChatAdapter?.();
        sendResponse({ ok: true, supported: Boolean(a), site: a?.id || '', contact: a ? a.readThread().contact : '' });
        return false;
      }

      if (message.type === 'OPERATOR_CS_OBSERVE') {
        try {
          const observation = ns.observePage(document, window);
          sendResponse({ ok: true, observation });
        } catch (err) {
          sendResponse({ ok: false, error: err?.message || 'Failed to observe page.' });
        }
        return false;
      }

      if (message.type === 'OPERATOR_CS_EXECUTE') {
        if (message.replyTarget) {
          const { contact, key, typed } = message.replyTarget;
          const thread = ns.getChatAdapter?.()?.readThread();
          const index = thread?.messages.findIndex(m => m.key === key && m.dir === 'in') ?? -1;
          const action = message.action;
          const footer = document.querySelector('#main footer');
          const composer = footer?.querySelector('[contenteditable="true"]');
          const el = ns.elementMap?.get(action.operatorId) || document.activeElement;
          const draft = (composer?.textContent || '').trim();
          const send = footer?.querySelector('[data-icon="send"], [data-testid="send"]')?.closest('button, [role="button"]');
          const typing = action.type === 'type' && el === composer && !draft && !typed;
          const submitting = typed && draft === typed && (
            (action.type === 'click' && send && (el === send || send.contains(el))) ||
            (action.type === 'press_key' && action.key === 'Enter' && el === composer)
          );
          if (!thread || thread.contact !== contact || index < 0 || thread.messages.slice(index + 1).some(m => m.dir === 'out') ||
              !composer || !(typing || submitting)) {
            sendResponse({ ok: false, error: 'The trigger, conversation, or reply field changed. No message sent.' });
            return false;
          }
        }
        Promise.resolve(ns.executeAction(message.action, document, window))
          .then((result) => sendResponse(result))
          .catch((err) => sendResponse({ ok: false, error: err?.message || 'Action execution failed.' }));
        return true;
      }

      return false;
    });
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
