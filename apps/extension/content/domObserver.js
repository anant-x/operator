// @ts-check
(function initDomObserver(root) {
  const ns = (root.__operator = root.__operator || {});
  ns.elementMap = ns.elementMap || new Map();

  const INTERACTIVE_SELECTOR = [
    'a[href]',
    'button',
    'input:not([type="hidden"])',
    'select',
    'textarea',
    '[role="button"]',
    '[role="link"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="option"]',
    '[role="combobox"]',
    '[role="textbox"]',
    '[contenteditable="true"]',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  function sanitizeZeroWidth(str) {
    return String(str || '').replace(/[\u200B-\u200D\uFEFF]/g, '');
  }

  /**
   * Queries matching elements across the document and any open Shadow DOMs.
   */
  function querySelectorAllDeep(rootNode, selector, results = []) {
    if (!rootNode?.querySelectorAll) return results;
    const direct = rootNode.querySelectorAll(selector);
    for (const el of direct) {
      results.push(el);
    }
    const allNodes = rootNode.querySelectorAll('*');
    for (const node of allNodes) {
      if (node.shadowRoot) {
        querySelectorAllDeep(node.shadowRoot, selector, results);
      }
    }
    return results;
  }

  function isElementVisible(el, win) {
    if (!el || el.nodeType !== 1) return false;
    if (el.getAttribute?.('aria-hidden') === 'true') return false;
    if (el.closest?.('[aria-hidden="true"]')) return false;
    if (el.hasAttribute && el.hasAttribute('hidden')) return false;

    const style = win.getComputedStyle ? win.getComputedStyle(el) : null;
    if (style) {
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
        return false;
      }
      if (style.fontSize === '0px') return false;
      if (style.clip === 'rect(0px, 0px, 0px, 0px)') return false;
    }

    if (typeof el.getBoundingClientRect === 'function') {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      if ((style?.position === 'absolute' || style?.position === 'fixed') && (rect.right < -50 || rect.bottom < -50)) {
        return false;
      }
      if (rect.right < -500) return false;
    }
    return true;
  }

  function cleanText(str, maxLen = 160) {
    return sanitizeZeroWidth(str)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, maxLen);
  }

  function getAccessibleLabel(el, doc) {
    const ariaLabel = el.getAttribute?.('aria-label');
    if (ariaLabel) return cleanText(ariaLabel, 100);

    const labelledBy = el.getAttribute?.('aria-labelledby');
    if (labelledBy && doc?.getElementById) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => doc.getElementById(id)?.textContent || '')
        .join(' ');
      if (text.trim()) return cleanText(text, 100);
    }

    if (el.id && doc?.querySelector) {
      const escapedId = root.CSS?.escape ? root.CSS.escape(el.id) : el.id;
      const labelEl = doc.querySelector(`label[for="${escapedId}"]`);
      if (labelEl?.textContent) return cleanText(labelEl.textContent, 100);
    }

    const parentLabel = el.closest?.('label');
    if (parentLabel?.textContent) return cleanText(parentLabel.textContent, 100);

    return cleanText(el.getAttribute?.('title') || '', 100);
  }

  function getSurroundingText(el) {
    const container = el.closest?.('form, section, [role="dialog"], article, tr');
    if (!container) return '';
    return cleanText(container.textContent || '', 140);
  }

  function findModalContainers(doc, win) {
    const modals = new Set();
    const candidates = querySelectorAllDeep(
      doc,
      '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]'
    );
    for (const m of candidates) {
      if (isElementVisible(m, win)) modals.add(m);
    }
    return Array.from(modals);
  }

  function extractVisibleText(doc, win) {
    const body = doc.body;
    if (!body) return '';

    if (typeof doc.createTreeWalker === 'function' && typeof root.NodeFilter !== 'undefined') {
      const chunks = [];
      let totalLen = 0;
      const walker = doc.createTreeWalker(body, root.NodeFilter.SHOW_TEXT, null);
      let node;
      while ((node = walker.nextNode())) {
        const parent = node.parentElement;
        if (!parent) continue;
        if (parent.closest?.('[data-operator-ui="badge"]')) continue;
        const tag = parent.tagName?.toLowerCase();
        if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') continue;
        if (!isElementVisible(parent, win)) continue;
        const txt = sanitizeZeroWidth(node.nodeValue || '').replace(/\s+/g, ' ').trim();
        if (!txt) continue;
        chunks.push(txt);
        totalLen += txt.length + 1;
        if (totalLen >= 10000) break;
      }
      return chunks.join(' ').slice(0, 10000);
    }

    const raw = typeof body.innerText === 'string' ? body.innerText : body.textContent || '';
    return sanitizeZeroWidth(raw)
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, 10000);
  }

  function detectSecurityChallenge(doc, win, visibleText) {
    const captchaSelectors = [
      'iframe[src*="recaptcha" i]',
      'iframe[src*="hcaptcha" i]',
      'iframe[src*="turnstile" i]',
      'iframe[src*="captcha" i]',
      '.g-recaptcha',
      '.h-captcha',
      '.cf-turnstile',
    ].join(',');

    const captchaEl = doc.querySelector?.(captchaSelectors);
    if (captchaEl && isElementVisible(captchaEl, win)) {
      return { detected: true, type: 'CAPTCHA' };
    }

    const lower = (visibleText || '').slice(0, 2500).toLowerCase();
    if (
      /\b(verify you are human|complete the captcha|security check required|i am not a robot)\b/i.test(lower)
    ) {
      return { detected: true, type: 'CAPTCHA / Bot Verification' };
    }
    if (
      /\b(two-factor authentication|enter verification code|2fa code|authenticator app|one-time passcode)\b/i.test(lower)
    ) {
      return { detected: true, type: 'MFA / Verification Code' };
    }

    return { detected: false, type: '' };
  }

  function extractHeadings(doc, win) {
    const list = [];
    const nodes = querySelectorAllDeep(doc, 'h1, h2, h3, h4');
    for (const h of nodes) {
      if (!isElementVisible(h, win)) continue;
      const text = cleanText(h.textContent, 120);
      if (text) list.push(`${h.tagName.toLowerCase()}: ${text}`);
      if (list.length >= 25) break;
    }
    return list;
  }

  function extractTables(doc, win) {
    const tables = [];
    const nodes = querySelectorAllDeep(doc, 'table');
    for (const table of nodes) {
      if (!isElementVisible(table, win)) continue;
      const headers = Array.from(table.querySelectorAll('thead th, tr:first-child th')).map((th) =>
        cleanText(th.textContent, 60)
      );
      const rows = [];
      const rowNodes = table.querySelectorAll('tbody tr, tr');
      for (const tr of rowNodes) {
        const cells = Array.from(tr.querySelectorAll('td')).map((td) => cleanText(td.textContent, 80));
        if (cells.length > 0) rows.push(cells);
        if (rows.length >= 15) break;
      }
      if (headers.length > 0 || rows.length > 0) {
        tables.push({ headers, rows });
      }
      if (tables.length >= 5) break;
    }
    return tables;
  }

  function detectPagination(doc, win) {
    const controls = [];
    const seen = new Set();
    const candidates = querySelectorAllDeep(
      doc,
      'nav[aria-label*="pagination" i] a, nav[aria-label*="pagination" i] button, .pagination a, .pagination button, a[rel="next"], a[rel="prev"], button, a'
    );
    const paginationRe = /^(next|prev|previous|load\s*more|show\s*more|more\s*results|\d+)$/i;
    for (const el of candidates) {
      if (!isElementVisible(el, win)) continue;
      const label = cleanText(el.textContent || el.getAttribute?.('aria-label') || '', 40);
      if (!label) continue;
      const isRel = el.getAttribute?.('rel') === 'next' || el.getAttribute?.('rel') === 'prev';
      const inPagNav = Boolean(el.closest?.('nav[aria-label*="pagination" i], .pagination'));
      if (isRel || inPagNav || paginationRe.test(label)) {
        if (!seen.has(label)) {
          seen.add(label);
          controls.push(label);
        }
      }
      if (controls.length >= 12) break;
    }
    return {
      hasPagination: controls.length > 0,
      controls,
    };
  }

  /**
   * Observes the current DOM (including open Shadow DOMs) without mutating page attributes.
   * @param {Document} [doc]
   * @param {Window} [win]
   */
  const SENSITIVE_FIELD_RE = /password|passcode|pin\b|otp|one[-_\s]?time|2fa|mfa|auth[-_\s]?code|verification[-_\s]?code|card[-_\s]?num|credit[-_\s]?card|cvv|cvc|csc|expir|ssn|social[-_\s]?security|passport|tax[-_\s]?id|routing|bank[-_\s]?account|secret|api[-_\s]?key|token/i;

  function redactElementValue(el, rawVal, labelText) {
    const type = (el.getAttribute?.('type') || '').toLowerCase();
    const ac = (el.getAttribute?.('autocomplete') || '').toLowerCase();
    const name = el.getAttribute?.('name') || '';
    const id = el.getAttribute?.('id') || '';
    const placeholder = el.getAttribute?.('placeholder') || '';
    const meta = `${type} ${ac} ${name} ${id} ${placeholder} ${labelText || ''}`;

    if (type === 'password' || ac.includes('password')) {
      return { value: '', redacted: true };
    }
    const clean = sanitizeZeroWidth(String(rawVal || '')).slice(0, 120);
    if (!clean) return { value: '', redacted: false };

    if (
      SENSITIVE_FIELD_RE.test(meta) ||
      ac.startsWith('cc-') ||
      /\b(?:\d[ -]*?){13,19}\b/.test(clean) ||
      /\b\d{3}-\d{2}-\d{4}\b/.test(clean)
    ) {
      return { value: '[REDACTED]', redacted: true };
    }
    return { value: clean, redacted: false };
  }

  function computeElementConfidence(item) {
    const hasLabel = Boolean(item.label || item.text || item.placeholder);
    const hasContext = Boolean(item.surroundingText || item.formAction || item.name);
    const notDisabled = !item.disabled;
    const hasBox = item.bbox && item.bbox.width > 0 && item.bbox.height > 0;
    const labelScore = item.label ? 1.0 : item.text ? 0.9 : item.placeholder ? 0.8 : 0.45;
    const contextScore = hasContext ? 0.95 : 0.75;
    const visibilityScore = hasBox && notDisabled ? 1.0 : 0.5;
    const overall = Number(((labelScore * 0.45 + contextScore * 0.25 + visibilityScore * 0.3)).toFixed(2));
    return { labelMatch: labelScore, contextMatch: contextScore, visibility: visibilityScore, overall };
  }

  function classifyPageType(doc, elements, visibleText, win) {
    const host = win?.location?.hostname?.toLowerCase() || '';
    if (host === 'web.whatsapp.com') return 'whatsapp_web';
    if (host === 'canvas.polyu.edu.hk') return 'canvas_lms';
    const text = (visibleText || '').slice(0, 3000).toLowerCase();
    const hasPassword = elements.some((e) => e.type === 'password');
    if (hasPassword || /\b(sign in|log in|forgot password)\b/.test(text)) return 'login';
    if (/\b(checkout|payment method|billing address|place order)\b/.test(text)) return 'checkout';
    if (/\b(add to cart|buy now|in stock|specifications)\b/.test(text)) return 'product_details';
    if (/\b(book|appointment|select a time|available slots|reserve)\b/.test(text)) return 'booking';
    if (elements.filter((e) => e.tag === 'input' || e.tag === 'textarea' || e.tag === 'select').length >= 3) return 'form';
    if (/\b(search results|showing results|filter by|sort by)\b/.test(text)) return 'search_results';
    if (doc.querySelectorAll && doc.querySelectorAll('article').length > 0) return 'article';
    return 'unknown';
  }

  function krillionState(doc, win, elements) {
    if (win.location?.hostname !== 'krillion.io') return undefined;
    const lines = (doc.body?.innerText || '').split(/\n+/).map(s => s.trim()).filter(Boolean);
    const field = elements.find(e => ['input','textarea'].includes(e.tag) && /answer|guess/i.test([e.label,e.placeholder].join(' ')) &&
      !/chat|room code/i.test([e.label,e.placeholder].join(' ')));
    const category = lines.find(s => /^(?:name|list|give|which|what)\s/i.test(s) && s.length > 7 && s.length <= 250) || '';
    return { mode: win.location.pathname.startsWith('/party') ? 'party' : 'dive', category,
      answerId: field?.operatorId, accepting: Boolean(field && !field.disabled), score: lines.includes('SCORE') ? lines[lines.indexOf('SCORE') + 1] : '',
      feedback: lines.filter(s => /already used|already guessed|try again|not accepted|not on the list|your turn|eliminated|winner/i.test(s)).slice(-4) };
  }

  /** A page that only the human can get past: QR-code sign-in (WhatsApp Web, Discord, Telegram...) or a sign-in wall. */
  function detectLoginRequired(doc, win, visibleText) {
    const host = win?.location?.hostname?.toLowerCase() || '';
    const lower = String(visibleText || '').slice(0, 3000).toLowerCase();
    const qrEl = doc.querySelector?.('canvas[aria-label*="scan" i], canvas[aria-label*="qr" i], [data-ref] canvas, img[alt*="qr code" i], [aria-label*="qr code" i], [data-testid*="qr" i]');
    const qrVisible = Boolean(qrEl && isElementVisible(qrEl, win));
    const qrText = /\b(scan (the |this )?qr code|scan to log ?in|log in with qr code|link with phone number|use whatsapp on your computer|steps to log in|log into whatsapp web)\b/i.test(lower);
    if (host === 'web.whatsapp.com') {
      const chatsLoaded = doc.querySelector?.('#pane-side, [aria-label="Chat list"], #side');
      if (!chatsLoaded && (qrVisible || qrText)) return { detected: true, type: 'qr', service: 'WhatsApp Web', hint: 'Open WhatsApp on your phone → Linked devices → Link a device, then scan the QR code.' };
      return { detected: false };
    }
    if (qrVisible && qrText) return { detected: true, type: 'qr', service: host, hint: 'Scan the QR code with your phone.' };
    return { detected: false };
  }

  function extractWhatsAppState(doc, win) {
    const host = win?.location?.hostname?.toLowerCase() || '';
    if (host !== 'web.whatsapp.com') return undefined;
    const headerEl = doc.querySelector?.('#main header [title], #main header span[dir="auto"]');
    const activeChatName = cleanText(headerEl?.getAttribute?.('title') || headerEl?.textContent || '', 80);
    const composer = doc.querySelector?.('#main footer [contenteditable="true"]');
    const draftText = cleanText(composer?.textContent || '', 500);
    const thread = ns.getChatAdapter?.(doc, win.location)?.readThread(doc);
    return { activeChatName: thread?.contact || activeChatName, draftText, messages: thread?.messages.slice(-20) || [] };
  }

  function squareFromTransform(el, size) {
    const m = (el.style?.transform || '').match(/translate\(\s*(-?[\d.]+)px\s*,\s*(-?[\d.]+)px/);
    if (!m || !size) return null;
    return { col: Math.round(Number(m[1]) / (size / 8)), row: Math.round(Number(m[2]) / (size / 8)) };
  }

  /** Reads the board (lichess + chess.com) into [{sq,p}] plus orientation and last-move highlight. */
  function extractChessState(doc, win) {
    const host = win?.location?.hostname?.toLowerCase() || '';
    const lichessBoard = doc.querySelector?.('cg-board');
    const comBoard = doc.querySelector?.('wc-chess-board, chess-board');
    const board = lichessBoard || comBoard;
    if (!board && !/chess\.com|lichess\.org/.test(host)) return undefined;
    if (!board) return { detected: false };
    const rect = board.getBoundingClientRect();
    const pieces = [];
    const files = 'abcdefgh';
    let flipped = false;
    let lastMove = [];
    let site = '';
    if (lichessBoard) {
      site = 'lichess';
      const wrap = lichessBoard.closest?.('.cg-wrap') || lichessBoard.parentElement;
      flipped = /orientation-black/.test(wrap?.className || '') || /orientation-black/.test(doc.querySelector?.('.cg-wrap')?.className || '');
      const size = rect.width;
      const toSq = (pos) => {
        if (!pos) return '';
        const f = flipped ? 7 - pos.col : pos.col;
        const r = flipped ? pos.row + 1 : 8 - pos.row;
        return f >= 0 && f < 8 && r >= 1 && r <= 8 ? files[f] + r : '';
      };
      lichessBoard.querySelectorAll('piece').forEach((el) => {
        const c = String(el.className || '');
        if (/ghost|dragging|fading/.test(c)) return;
        const color = /\bwhite\b/.test(c) ? 'w' : /\bblack\b/.test(c) ? 'b' : '';
        const role = (c.match(/\b(pawn|knight|bishop|rook|queen|king)\b/) || [])[1];
        const t = { pawn: 'p', knight: 'n', bishop: 'b', rook: 'r', queen: 'q', king: 'k' }[role];
        const sq = toSq(squareFromTransform(el, size));
        if (color && t && sq) pieces.push({ sq, p: color + t });
      });
      lastMove = Array.from(lichessBoard.querySelectorAll('square.last-move')).map((el) => toSq(squareFromTransform(el, size))).filter(Boolean);
    } else {
      site = 'chesscom';
      flipped = /\bflipped\b/.test(board.className || '') || board.hasAttribute?.('flipped');
      const toSq = (cls) => {
        const m = String(cls).match(/square-(\d)(\d)/);
        return m ? files[Number(m[1]) - 1] + m[2] : '';
      };
      board.querySelectorAll('.piece').forEach((el) => {
        const c = String(el.className || '');
        const m = c.match(/\b([wb])([pnbrqk])\b/);
        const sq = toSq(c);
        if (m && sq) pieces.push({ sq, p: m[1] + m[2] });
      });
      lastMove = Array.from(board.querySelectorAll('.highlight')).map((el) => toSq(el.className)).filter(Boolean);
    }
    const moveListEl = doc.querySelector?.('wc-simple-move-list, .moves, l4x, .move-list, rm6, .tview2');
    const recentMoves = cleanText(moveListEl?.textContent || '', 1200);
    const gameOverEl = doc.querySelector?.('.game-over-modal, .result-wrap, .game-result, .follow-up, .result');
    const opponent = doc.querySelector('.ruser-top, .player-top, [data-cy="player-top"]');
    const vsComputerHint = (host.endsWith('chess.com') && win.location.pathname === '/play/computer') ||
      (host === 'lichess.org' && /stockfish|computer level/i.test(opponent?.textContent || ''));
    return {
      detected: true,
      site,
      flipped,
      board: { left: Math.round(rect.left), top: Math.round(rect.top), size: Math.round(rect.width) },
      pieces: pieces.slice(0, 40),
      lastMove: lastMove.slice(0, 2),
      gameOver: Boolean(gameOverEl && /won|draw|checkmate|resign|stalemate|aborted/i.test(gameOverEl.textContent || '')),
      recentMoves,
      vsComputerHint,
    };
  }

  /** Centre of a square in viewport coordinates, from the observed board geometry. */
  ns.chessSquarePoint = function chessSquarePoint(sq, doc = root.document, win = root) {
    const st = extractChessState(doc, win);
    if (!st?.detected || !st.board?.size) return null;
    const f = 'abcdefgh'.indexOf(sq[0]);
    const r = Number(sq[1]);
    if (f < 0 || !(r >= 1 && r <= 8)) return null;
    const col = st.flipped ? 7 - f : f;
    const row = st.flipped ? r - 1 : 8 - r;
    const cell = st.board.size / 8;
    return { x: Math.round(st.board.left + (col + 0.5) * cell), y: Math.round(st.board.top + (row + 0.5) * cell) };
  };

  // ---------- Which row a control is in ----------
  // A list has the same button in every row ("Drop", "Drop", "Drop"). `context` is the text of the
  // row an element belongs to, so the owner can see which one they approve and the engines can tell
  // whether it is still that one (shared/vendor/target.js).
  const ROW = 'tr, li, article, form, section, fieldset, dialog, [role="row"], [role="listitem"], [role="dialog"], [role="alertdialog"], [role="group"], [role="region"]';
  const CONTEXT_MAX = 300;

  /** The element's ancestors below <body>, out through shadow roots. */
  function ancestorsOf(el) {
    const out = [];
    for (let n = el.parentNode; n && n.nodeType !== 9 && !/^(body|html)$/i.test(n.nodeName || ''); n = n.parentNode || n.host) out.push(n);
    return out;
  }

  /** The text in a node: all of it, and what is left without the words on its controls. What people type is neither. */
  function textIn(node, doc) {
    if (typeof doc.createTreeWalker !== 'function') return { all: '', plain: '' };
    const walker = doc.createTreeWalker(node, 4 /* text */, null);
    let all = '', plain = '';
    for (let t; (t = walker.nextNode()) && all.length < 20000;) {
      const at = t.parentElement;
      if (!cleanText(t.nodeValue, 10) || at?.closest?.('script, style, noscript, template, textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [data-operator-ui="badge"]')) continue;
      all += `${t.nodeValue} `;
      if (!at?.closest?.('button, select, [role="button"], [role="tab"], [role="menuitem"]')) plain += `${t.nodeValue} `;
    }
    return { all: cleanText(all, 20000), plain: cleanText(plain, 20000) };
  }

  /** Without what ticks by itself, which says nothing about which row this is. */
  const COUNTS = /\b\d[\d,.]*k? ?((seats?|places?|spots?|tickets?) (left|remaining|available|taken|free)|views?|viewers?|(people )?(viewing|watching|online)( now)?|likes?|unread|followers?)\b/gi;
  const steady = (text) => text.replace(COUNTS, ' ').replace(/\b(\d+|an?|a few) ?(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?) ago\b|\bjust now\b|\b\d{1,2}:\d\d:\d\d\b/gi, ' ').replace(/\s+/g, ' ').trim();

  /** A long part of the page goes by its first heading and the one right above the element: the rest of it lives its own life. */
  function headingsFor(el, scope) {
    const above = [...(scope.querySelectorAll?.('h1, h2, h3, h4, h5, h6, legend, caption, header, [role="heading"]') || [])]
      .filter((h) => !h.contains(el) && h.compareDocumentPosition(el) & 4 /* el follows */);
    return [...new Set([above[0], above.at(-1)].filter(Boolean).map((h) => cleanText(h.textContent, 120)).filter(Boolean))].join(' ');
  }

  /** Cut for display, with a digest of the whole, so a change past the cut still shows. */
  function brief(text) {
    if (text.length <= CONTEXT_MAX) return text;
    return `${text.slice(0, CONTEXT_MAX)}… #${hash(text)}`;
  }

  // Which element this is, for as long as the page lives. Ids are positions and are given out anew.
  const known = (ns.knownElements = ns.knownElements || { ids: new WeakMap(), page: Math.random().toString(36).slice(2, 8), last: 0 });
  const nodeOf = (el) => { if (!known.ids.has(el)) known.ids.set(el, `${known.page}${++known.last}`); return known.ids.get(el); };

  const hash = (text) => { let h = 2166136261; for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619); return (h >>> 0).toString(36); };

  /** What a row carries that is not shown: the record's id in an attribute, a link or a hidden field. */
  function hiddenIn(row) {
    return [row, ...(row.querySelectorAll?.('*') || [])].slice(0, 80).flatMap((n) => [...(n.attributes || [])]
      .filter((a) => /^(id|name|value|href|action|formaction|for|data-.+)$/i.test(a.name)).map((a) => `${a.name}=${a.value}`)).join('|');
  }

  function addContexts(elements, chat = '') {
    const doc = root.document;
    const groups = new Map(); // controls that look the same
    for (const item of elements) {
      const el = ns.elementMap.get(item.operatorId);
      if (!el?.parentNode) { item.context = ''; continue; }
      const key = [item.tag, item.type, item.text, item.label, item.href].join('|');
      groups.set(key, [...(groups.get(key) || []), { item, el, up: ancestorsOf(el) }]);
    }
    const texts = new Map();
    const read = (n) => { if (!texts.has(n)) texts.set(n, textIn(n, doc)); return texts.get(n); };
    for (const group of groups.values()) {
      const inside = new Map();
      for (const g of group) for (const n of g.up) inside.set(n, (inside.get(n) || 0) + 1);
      for (const g of group) {
        const own = cleanText(g.el.textContent || '', 20000);
        // Its own row: nothing that also holds another control like it, and with something to say
        // beside its label. Words on other buttons count only when there is nothing else.
        const alone = g.up.filter((n) => inside.get(n) === 1);
        const said = alone.filter((n) => read(n).plain && read(n).plain !== own);
        const only = said.length ? said : alone.filter((n) => read(n).all && read(n).all !== own);
        const rows = only.filter((n) => n.matches?.(ROW));
        const short = (list) => list.filter((n) => read(n).all.length <= CONTEXT_MAX);
        g.at = group.length > 1 ? short(rows).at(-1) || rows[0] || short(only).at(-1) || only[0] : rows[0] || only[0];
        g.text = g.at ? read(g.at).all : '';
      }
      if (group.length === 1) {
        const [{ item, el, at, text }] = group;
        // A message goes to the open chat, whatever else the page says around it.
        if (chat && el.closest?.('#main footer')) item.context = chat;
        else item.context = (text.length > CONTEXT_MAX && headingsFor(el, at)) || brief(steady(text));
        continue;
      }
      // Alike in every way: the owner sees which one by its order, and the engines go by what the row
      // carries unseen, or else by the very element.
      const distinct = new Set(group.map((g) => steady(g.text))).size === group.length;
      const seen = new Map();
      for (const g of group) seen.set(g.text, [...(seen.get(g.text) || []), g]);
      for (const [text, same] of seen) {
        const shown = brief(distinct ? steady(text) : text);
        if (same.length === 1) { same[0].item.context = shown; continue; }
        const carried = same.map((g) => hash(hiddenIn(g.at || g.el)));
        same.forEach((g, i) => {
          g.item.context = `${shown} (${i + 1} of ${same.length})`.trim();
          g.item.identity = carried.filter((c) => c === carried[i]).length === 1 ? carried[i] : `${carried[i]}@${nodeOf(g.el)}`;
        });
      }
    }
  }

  function observePage(doc = root.document, win = root) {
    ns.elementMap.clear();
    const modals = findModalContainers(doc, win);
    const rawElements = querySelectorAllDeep(doc, INTERACTIVE_SELECTOR);
    const elements = [];
    let counter = 1;

    for (const el of rawElements) {
      if (el.closest?.('[data-operator-ui="badge"]')) continue;
      if (!isElementVisible(el, win)) continue;
      const operatorId = `op-${counter++}`;
      ns.elementMap.set(operatorId, el);

      const tag = (el.tagName || '').toLowerCase();
      const role = el.getAttribute?.('role') || '';
      const type = el.getAttribute?.('type') || '';
      const rect =
        typeof el.getBoundingClientRect === 'function'
          ? el.getBoundingClientRect()
          : { x: 0, y: 0, width: 0, height: 0 };

      const inModal = modals.some((m) => m === el || m.contains?.(el));
      const accLabel = getAccessibleLabel(el, doc);
      const valInfo = 'value' in el && el.value != null
        ? redactElementValue(el, el.value, accLabel)
        : { value: '', redacted: false };
      const item = {
        operatorId,
        tag,
        role,
        type,
        text: valInfo.redacted ? '' : cleanText(el.textContent || el.value || '', 120),
        label: accLabel,
        placeholder: cleanText(el.getAttribute?.('placeholder') || '', 80),
        name: el.getAttribute?.('name') || '',
        value: valInfo.value,
        redacted: valInfo.redacted || undefined,
        href: el.getAttribute?.('href') || '',
        formAction: el.form?.getAttribute?.('action') || '',
        surroundingText: getSurroundingText(el),
        checked: Boolean(el.checked),
        disabled: Boolean(el.disabled || el.getAttribute?.('aria-disabled') === 'true'),
        inModal,
        isFocused: doc.activeElement === el,
        bbox: {
          x: Math.round(rect.x || 0),
          y: Math.round(rect.y || 0),
          width: Math.round(rect.width || 0),
          height: Math.round(rect.height || 0),
        },
      };

      if (tag === 'select' && el.options) {
        item.options = Array.from(el.options)
          .slice(0, 25)
          .map((opt) => ({
            value: String(opt.value || ''),
            text: cleanText(opt.textContent || opt.label || '', 60),
          }));
      }

      item.confidence = computeElementConfidence(item);
      elements.push(item);
      if (elements.length >= 150) break;
    }
    addContexts(elements, extractWhatsAppState(doc, win)?.activeChatName);

    const docEl = doc.documentElement || {};
    const scrollY = Math.round(win.scrollY || docEl.scrollTop || 0);
    const viewportHeight = Math.round(win.innerHeight || docEl.clientHeight || 800);
    const scrollHeight = Math.round(docEl.scrollHeight || doc.body?.scrollHeight || viewportHeight);
    const visibleText = extractVisibleText(doc, win);
    const securityChallenge = detectSecurityChallenge(doc, win, visibleText);

    return {
      url: win.location?.href || '',
      title: cleanText(doc.title || '', 160),
      scrollY,
      scrollHeight,
      viewportHeight,
      hasMoreAbove: scrollY > 20,
      hasMoreBelow: scrollY + viewportHeight < scrollHeight - 20,
      pageType: classifyPageType(doc, elements, visibleText, win),
      whatsapp: extractWhatsAppState(doc, win),
      chess: extractChessState(doc, win),
      krillion: krillionState(doc, win, elements),
      iframeCount: doc.querySelectorAll ? doc.querySelectorAll('iframe').length : 0,
      hasModal: modals.length > 0,
      securityChallenge,
      loginRequired: detectLoginRequired(doc, win, visibleText),
      headings: extractHeadings(doc, win),
      visibleText,
      tables: extractTables(doc, win),
      pagination: detectPagination(doc, win),
      elements,
      ...httpAnswers(win),
      timestamp: Date.now(),
    };
  }

  /** How the server answered this page's requests and the page load itself: errors, and requests that went through. */
  function httpAnswers(win) {
    const perf = win.performance;
    if (typeof perf?.getEntriesByType !== 'function') return { httpErrors: [], httpOks: [] };
    const loads = perf.getEntriesByType('navigation');
    const requests = perf.getEntriesByType('resource').filter((e) => /^(fetch|xmlhttprequest)$/.test(e.initiatorType));
    const brief = (list) => list.slice(-20).map((e) => {
      let path = '';
      try { path = new URL(e.name).pathname.slice(0, 120); } catch { /* not a URL */ }
      return { status: e.responseStatus, path, at: Math.round(perf.timeOrigin + e.startTime) };
    });
    return {
      // 404 is left out for requests: pages probe for optional things all the time.
      httpErrors: brief([...loads.filter((e) => e.responseStatus >= 400), ...requests.filter((e) => e.responseStatus >= 400 && e.responseStatus !== 404)]),
      httpOks: brief(requests.filter((e) => e.responseStatus >= 200 && e.responseStatus < 400)),
    };
  }

  ns.observePage = observePage;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { observePage };
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
