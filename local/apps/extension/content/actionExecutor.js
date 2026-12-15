// @ts-check
(function initActionExecutor(root) {
  const ns = (root.__operator = root.__operator || {});
  ns.elementMap = ns.elementMap || new Map();

  function resolveElement(operatorId, doc = root.document) {
    if (!operatorId) return null;
    const mapped = ns.elementMap.get(operatorId);
    if (mapped && (!doc?.contains || mapped.isConnected !== false && (doc.contains(mapped) || mapped.getRootNode?.()?.host?.isConnected))) {
      return mapped;
    }
    return null;
  }

  function highlightElement(el, doc = root.document, win = root) {
    if (!el || !doc?.createElement || typeof el.getBoundingClientRect !== 'function') return;
    try {
      const rect = el.getBoundingClientRect();
      const overlay = doc.createElement('div');
      overlay.setAttribute('data-operator-ui', 'highlight');
      overlay.style.cssText = [
        'position: fixed',
        `left: ${Math.max(0, rect.left - 3)}px`,
        `top: ${Math.max(0, rect.top - 3)}px`,
        `width: ${Math.max(8, rect.width + 6)}px`,
        `height: ${Math.max(8, rect.height + 6)}px`,
        'border: 2px solid #2563eb',
        'background: rgba(37, 99, 235, 0.12)',
        'border-radius: 6px',
        'z-index: 2147483647',
        'pointer-events: none',
        'transition: opacity 0.25s ease',
      ].join(';');
      doc.body?.appendChild(overlay);
      win.setTimeout?.(() => overlay.remove?.(), 900);
    } catch {
      // Ignore visual highlight errors
    }
  }

  function setNativeValue(el, value, doc = root.document) {
    const tag = (el.tagName || '').toLowerCase();
    if (el.isContentEditable || el.getAttribute?.('contenteditable') === 'true') {
      if (typeof doc.execCommand === 'function') {
        try {
          doc.execCommand('selectAll', false);
          if (doc.execCommand('insertText', false, value)) return;
        } catch {
          // fallback below
        }
      }
      el.textContent = value;
      return;
    }
    const proto =
      tag === 'textarea'
        ? root.HTMLTextAreaElement?.prototype
        : tag === 'select'
          ? root.HTMLSelectElement?.prototype
          : root.HTMLInputElement?.prototype;
    const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
    if (descriptor && typeof descriptor.set === 'function') {
      descriptor.set.call(el, value);
    } else {
      el.value = value;
    }
  }

  function dispatchEventSafe(el, eventName, EventCtor = root.Event, init = { bubbles: true }) {
    if (!el?.dispatchEvent || typeof EventCtor !== 'function') return;
    return el.dispatchEvent(new EventCtor(eventName, init));
  }

  function setActiveBadge(active, label = 'Operator active', onStop = null, doc = root.document) {
    if (!doc?.body) return;
    const existing = doc.querySelector?.('[data-operator-ui="badge"]');
    if (!active) {
      existing?.remove?.();
      return;
    }
    if (existing) return;

    const host = doc.createElement('div');
    host.setAttribute('data-operator-ui', 'badge');
    host.style.cssText = 'position:fixed;bottom:14px;right:14px;z-index:2147483647;';
    const shadow = host.attachShadow ? host.attachShadow({ mode: 'closed' }) : host;
    const pill = doc.createElement('div');
    pill.style.cssText =
      'display:flex;align-items:center;gap:8px;background:#0f172a;color:#fff;padding:7px 12px;border-radius:999px;font:600 12px/1 -apple-system,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,0.25);';
    const text = doc.createElement('span');
    text.textContent = label;
    const stopBtn = doc.createElement('button');
    stopBtn.textContent = 'Stop';
    stopBtn.style.cssText =
      'background:#dc2626;color:#fff;border:none;border-radius:999px;padding:3px 9px;font:600 11px/1.2 -apple-system,sans-serif;cursor:pointer;';
    stopBtn.addEventListener('click', () => {
      if (typeof onStop === 'function') onStop();
      host.remove();
    });
    pill.append(text, stopBtn);
    shadow.appendChild(pill);
    doc.body.appendChild(host);
  }

  /**
   * Executes a single browser action on the active page.
   */
  async function executeAction(action, doc = root.document, win = root) {
    if (!action || !action.type) {
      return { ok: false, error: 'Missing action type.' };
    }

    switch (action.type) {
      case 'chess_points': {
        const a = ns.chessSquarePoint?.(action.from, doc, win);
        const b = ns.chessSquarePoint?.(action.to, doc, win);
        if (!a || !b) return { ok: false, error: 'No chess board found on this page (or squares out of view).' };
        return { ok: true, points: [a, b], message: 'Resolved squares' };
      }
      case 'chess_move': {
        const a = ns.chessSquarePoint?.(action.from, doc, win);
        const b = ns.chessSquarePoint?.(action.to, doc, win);
        if (!a || !b) return { ok: false, error: 'No chess board found on this page (or squares out of view).' };
        const fire = (pt) => {
          const target = doc.elementFromPoint?.(pt.x, pt.y);
          if (!target) return false;
          const init = { bubbles: true, cancelable: true, clientX: pt.x, clientY: pt.y, button: 0, pointerId: 1, isPrimary: true, view: win };
          const PE = win.PointerEvent || win.MouseEvent;
          for (const [n, C] of [['pointerdown', PE], ['mousedown', win.MouseEvent], ['pointerup', PE], ['mouseup', win.MouseEvent], ['click', win.MouseEvent]]) target.dispatchEvent(new C(n, init));
          return true;
        };
        const ok1 = fire(a);
        await new Promise((r) => setTimeout(r, 220));
        const ok2 = fire(b);
        return ok1 && ok2 ? { ok: true, message: `Moved ${action.from}→${action.to} (synthetic clicks)` } : { ok: false, error: 'Could not click the squares.' };
      }
      case 'click': {
        const el = resolveElement(action.operatorId, doc);
        if (!el) {
          return { ok: false, error: `Element ${action.operatorId} not found on page.` };
        }
        el.scrollIntoView?.({ block: 'center', behavior: 'instant' });
        highlightElement(el, doc, win);
        el.focus?.();
        dispatchEventSafe(el, 'pointerdown', win.MouseEvent || win.Event, { bubbles: true, cancelable: true });
        dispatchEventSafe(el, 'mousedown', win.MouseEvent || win.Event, { bubbles: true, cancelable: true });
        dispatchEventSafe(el, 'mouseup', win.MouseEvent || win.Event, { bubbles: true, cancelable: true });
        if (typeof el.click === 'function') {
          el.click();
        } else {
          dispatchEventSafe(el, 'click', win.MouseEvent || win.Event, { bubbles: true, cancelable: true });
        }
        return {
          ok: true,
          message: `Clicked ${action.operatorId} (${(el.textContent || el.value || el.tagName || '').trim().slice(0, 60)})`,
        };
      }

      case 'hover': {
        const el = resolveElement(action.operatorId, doc);
        if (!el) return { ok: false, error: `Element ${action.operatorId} not found.` };
        el.scrollIntoView?.({ block: 'center', behavior: 'instant' });
        highlightElement(el, doc, win);
        dispatchEventSafe(el, 'pointerover', win.MouseEvent || win.Event, { bubbles: true });
        dispatchEventSafe(el, 'mouseover', win.MouseEvent || win.Event, { bubbles: true });
        dispatchEventSafe(el, 'mouseenter', win.MouseEvent || win.Event, { bubbles: false });
        return { ok: true, message: `Hovered over ${action.operatorId}` };
      }

      case 'right_click': {
        const el = resolveElement(action.operatorId, doc);
        if (!el) return { ok: false, error: `Element ${action.operatorId} not found.` };
        el.scrollIntoView?.({ block: 'center', behavior: 'instant' });
        highlightElement(el, doc, win);
        dispatchEventSafe(el, 'contextmenu', win.MouseEvent || win.Event, { bubbles: true, cancelable: true, button: 2 });
        return { ok: true, message: `Right-clicked ${action.operatorId}` };
      }

      case 'find_text': {
        const query = String(action.text || action.extractQuery || '').trim();
        if (!query) return { ok: false, error: 'Missing search text for find_text.' };
        const lower = query.toLowerCase();
        const textNodes = [];
        if (typeof doc.createTreeWalker === 'function' && typeof root.NodeFilter !== 'undefined' && doc.body) {
          const walker = doc.createTreeWalker(doc.body, root.NodeFilter.SHOW_TEXT, null);
          let node;
          while ((node = walker.nextNode())) {
            if ((node.nodeValue || '').toLowerCase().includes(lower)) {
              textNodes.push(node.parentElement);
            }
          }
        }
        if (textNodes[0]?.scrollIntoView) {
          textNodes[0].scrollIntoView({ block: 'center', behavior: 'smooth' });
          highlightElement(textNodes[0], doc, win);
        }
        return {
          ok: true,
          message: `Found ${textNodes.length} match(es) for "${query}"`,
          matchCount: textNodes.length,
        };
      }

      case 'type': {
        const el = resolveElement(action.operatorId, doc);
        if (action.gamePrompt && (win.location.hostname !== 'krillion.io' || !doc.body.innerText.includes(action.gamePrompt) ||
            el?.disabled || !el?.getClientRects().length || /chat|room code/i.test(el?.placeholder || ''))) {
          return { ok: false, error: 'The game prompt or answer field changed before submission.' };
        }
        if (!el) {
          return { ok: false, error: `Input element ${action.operatorId} not found on page.` };
        }
        el.scrollIntoView?.({ block: 'center', behavior: 'instant' });
        highlightElement(el, doc, win);
        el.focus?.();

        const nextText = String(action.text ?? '');
        const existing = el.isContentEditable ? el.textContent || '' : el.value || '';
        const finalValue = action.clearFirst === false ? `${existing}${nextText}` : nextText;
        setNativeValue(el, finalValue, doc);

        dispatchEventSafe(el, 'input', win.Event, { bubbles: true });
        dispatchEventSafe(el, 'change', win.Event, { bubbles: true });

        if (action.pressEnter) {
          const KeyEvt = win.KeyboardEvent || win.Event;
          const init = { bubbles: true, cancelable: true, key: 'Enter', code: 'Enter', keyCode: 13 };
          const form = el.closest?.('form');
          let submitted = false;
          const noteSubmit = () => { submitted = true; };
          form?.addEventListener('submit', noteSubmit, true);
          try {
            const allowed = dispatchEventSafe(el, 'keydown', KeyEvt, init);
            const pressed = allowed && dispatchEventSafe(el, 'keypress', KeyEvt, init);
            dispatchEventSafe(el, 'keyup', KeyEvt, init);
            if (pressed && !submitted && form?.isConnected && form.contains(el) && el.value === finalValue) form.requestSubmit?.();
          } finally {
            form?.removeEventListener('submit', noteSubmit, true);
          }
        }

        return {
          ok: true,
          message: `Typed "${finalValue.slice(0, 40)}" into ${action.operatorId}`,
          value: el.isContentEditable ? el.textContent : el.value,
        };
      }

      case 'select': {
        const el = resolveElement(action.operatorId, doc);
        if (!el || !el.options) {
          return { ok: false, error: `Select element ${action.operatorId} not found.` };
        }
        el.scrollIntoView?.({ block: 'center', behavior: 'instant' });
        highlightElement(el, doc, win);
        const target = String(action.text ?? '').trim().toLowerCase();
        const options = Array.from(el.options);
        const match =
          options.find((o) => String(o.value).toLowerCase() === target) ||
          options.find((o) => String(o.textContent || o.label || '').trim().toLowerCase() === target) ||
          options.find((o) => String(o.textContent || '').trim().toLowerCase().includes(target));

        if (!match) {
          return { ok: false, error: `Option "${action.text}" not found in ${action.operatorId}.` };
        }
        setNativeValue(el, match.value, doc);
        match.selected = true;
        dispatchEventSafe(el, 'input', win.Event, { bubbles: true });
        dispatchEventSafe(el, 'change', win.Event, { bubbles: true });
        return {
          ok: true,
          message: `Selected "${match.textContent?.trim() || match.value}" in ${action.operatorId}`,
        };
      }

      case 'scroll': {
        const docEl = doc.documentElement || {};
        const viewportH = win.innerHeight || docEl.clientHeight || 800;
        const amount = Number(action.amount) || Math.round(viewportH * 0.75);
        if (action.operatorId) {
          const el = resolveElement(action.operatorId, doc);
          if (el?.scrollIntoView) {
            el.scrollIntoView({ block: 'center', behavior: 'smooth' });
            return { ok: true, message: `Scrolled to ${action.operatorId}` };
          }
        }
        if (action.direction === 'top') {
          win.scrollTo?.(0, 0);
        } else if (action.direction === 'bottom') {
          win.scrollTo?.(0, docEl.scrollHeight || 99999);
        } else if (action.direction === 'up') {
          win.scrollBy?.(0, -amount);
        } else {
          win.scrollBy?.(0, amount);
        }
        return { ok: true, message: `Scrolled ${action.direction || 'down'}` };
      }

      case 'press_key': {
        const target = action.operatorId
          ? resolveElement(action.operatorId, doc)
          : doc.activeElement || doc.body;
        if (!target) {
          return { ok: false, error: 'No target element for key press.' };
        }
        const rawKey = String(action.key || 'Enter');
        const parts = rawKey.split('+').map((p) => p.trim());
        const key = parts[parts.length - 1] || 'Enter';
        const init = {
          bubbles: true,
          key,
          code: key,
          ctrlKey: parts.some((p) => /^ctrl|control$/i.test(p)),
          shiftKey: parts.some((p) => /^shift$/i.test(p)),
          altKey: parts.some((p) => /^alt$/i.test(p)),
          metaKey: parts.some((p) => /^meta|cmd$/i.test(p)),
        };
        const KeyEvt = win.KeyboardEvent || win.Event;
        dispatchEventSafe(target, 'keydown', KeyEvt, init);
        dispatchEventSafe(target, 'keyup', KeyEvt, init);
        return { ok: true, message: `Pressed ${rawKey}` };
      }

      case 'extract': {
        const query = String(action.extractQuery || '').toLowerCase();
        const text = (doc.body?.innerText || doc.body?.textContent || '').trim();
        const links = Array.from(doc.querySelectorAll?.('a[href]') || [])
          .slice(0, 40)
          .map((a) => ({
            text: (a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80),
            href: a.getAttribute?.('href') || '',
          }))
          .filter((l) => l.text);

        return {
          ok: true,
          message: `Extracted page content${query ? ` for "${action.extractQuery}"` : ''}`,
          extracted: {
            url: win.location?.href || '',
            title: doc.title || '',
            textSnippet: text.slice(Math.max(0, Number(action.amount) || 0), Math.max(0, Number(action.amount) || 0) + 8000),
            textOffset: Math.max(0, Number(action.amount) || 0),
            totalTextLength: text.length,
            links,
          },
        };
      }

      default:
        return { ok: false, error: `Unsupported DOM action: ${action.type}` };
    }
  }

  ns.executeAction = executeAction;
  ns.setActiveBadge = setActiveBadge;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { executeAction, setActiveBadge };
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
