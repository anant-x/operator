// What counts as consequential in a browser, from the element and the page, whatever a model
// says: shared by the app's Chrome agent and the extension's engine (copied into the extension
// by scripts/sync-packages.js), so the same click needs the same authorization in both.

const RISK = [
  ['payment', /\b(pay( now)?|payment|send money|transfer|tip)\b/i],
  ['purchase', /\b(buy|purchase|place (your )?order|checkout|check out|subscribe|book now|reserve|rent)\b/i],
  ['delete', /\b(delete|remove|discard|trash|unsubscribe|cancel (my )?(account|subscription|order)|leave group|block)\b/i],
  ['account', /\b(password|two[- ]factor|2fa|security (key|settings)|sign out (of )?all|deactivate)\b/i],
  ['send', /\b(send|submit|post|publish|reply|comment|share|apply|turn in|hand in|upload|confirm|sign( and submit)?|save and submit|tweet|message)\b/i],
];
export const RANK = { none: 0, send: 1, delete: 2, account: 2, purchase: 3, payment: 3 };

/**
 * @param {string} type click | select | type | press_key | …
 * @param {{text?:string,label?:string,name?:string,value?:string,tag?:string,type?:string,role?:string}} [el]
 * @param {{url?:string, pressEnter?:boolean, game?:boolean}} [o] `game`: the engine recognised the
 *   field as a game's answer box (a Krillion round): typing an answer there sends nothing to anyone.
 */
export function inferConsequence(type, el = {}, { url = '', pressEnter = false, game = false } = {}) {
  const label = [el.text, el.label, el.name, el.value && el.tag === 'input' && /submit|button/.test(el.type || '') ? el.value : ''].filter(Boolean).join(' ');
  if (type === 'click' || type === 'select') {
    for (const [cat, re] of RISK) if (re.test(label)) return cat;
    if (el.tag === 'button' && String(el.type).toLowerCase() === 'submit') return 'send';
    if (el.tag === 'input' && /^(submit|image)$/i.test(el.type || '')) return 'send';
    return 'none';
  }
  if ((type === 'press_key' || type === 'type') && (pressEnter || type === 'press_key')) {
    if (game && type === 'type') return 'none';
    // Enter in a composer or a form field submits it (WhatsApp, chats, search boxes in forms).
    const composer = el.tag === 'textarea' || el.role === 'textbox' || /message|reply|comment|compose/i.test(label) || /web\.whatsapp\.com/.test(url);
    if (composer) return 'send';
    if (el.tag === 'input' && !/search/i.test(`${el.type} ${label}`)) return 'send';
  }
  return 'none';
}

/** The more consequential of two categories. */
export const stricter = (a, b) => ((RANK[a] ?? 0) >= (RANK[b] ?? 0) ? a : b);
