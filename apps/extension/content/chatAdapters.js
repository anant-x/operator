// @ts-check
// Chat-site adapters: read the open conversation deterministically (no AI) so Operator can tell
// incoming messages from the user's own, and never reply to its own messages.
(function initChatAdapters(root) {
  const ns = (root.__operator = root.__operator || {});

  function clean(str) {
    return String(str || '').replace(/[​-‏‪-‮﻿]/g, '').replace(/\s+/g, ' ').trim();
  }

  /** WhatsApp Web: rows carry class message-in / message-out and data-id ("false_..." incoming, "true_..." outgoing). */
  const whatsapp = {
    id: 'whatsapp',
    label: 'WhatsApp Web',
    match(doc = root.document, loc = root.location) {
      return loc?.hostname === 'web.whatsapp.com';
    },
    contact(doc = root.document) {
      const t = doc.querySelector('#main header [title], #main header span[dir="auto"]');
      return clean(t?.getAttribute('title') || t?.textContent || '').slice(0, 80);
    },
    readThread(doc = root.document) {
      const rows = doc.querySelectorAll('#main [data-id]');
      const messages = [];
      const seen = new Set();
      rows.forEach((n) => {
        const id = n.getAttribute('data-id') || '';
        if (!/^(true|false)_/.test(id) || seen.has(id)) return;
        const outgoing = /^true_/.test(id) || n.closest('.message-out') || n.querySelector(
          '.message-out, [data-icon="msg-check"], [data-icon="msg-dblcheck"], [data-icon="msg-time"], [data-icon="msg-dblcheck-light"], [data-icon="msg-check-light"]'
        );
        const dir = outgoing ? 'out' : 'in';
        const pre = n.querySelector('[data-pre-plain-text]')?.getAttribute('data-pre-plain-text') || '';
        const meta = pre.match(/^\[([^\]]+)\]\s*(.*?):\s*$/);
        const parts = Array.from(n.querySelectorAll('.selectable-text, [data-testid="selectable-text"]'))
          .map((x) => clean(x.textContent))
          .filter(Boolean);
        // Prefer top-level text nodes (avoid duplicating nested spans)
        const text = clean(parts.length ? Array.from(new Set(parts)).join(' ') : '');
        seen.add(id);
        messages.push({
          key: id,
          dir,
          text: text.slice(0, 1200),
          time: meta ? meta[1] : '',
          author: meta ? meta[2] : '',
        });
      });
      return { contact: whatsapp.contact(doc), messages };
    },
  };

  const adapters = [whatsapp];
  ns.chatAdapters = adapters;
  ns.getChatAdapter = (doc = root.document, loc = root.location) => adapters.find((a) => a.match(doc, loc)) || null;

  if (typeof module !== 'undefined' && module.exports) module.exports = { whatsapp };
})(typeof globalThis !== 'undefined' ? globalThis : window);
