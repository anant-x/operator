// Whether an element is still the one the owner approved, and how to name it so that the owner can
// tell it from its neighbours: shared by the app and the extension's engine (copied into the
// extension by scripts/sync-packages.js).

const FIELDS = ['tag', 'type', 'text', 'label', 'href', 'context', 'identity'];
const str = (v) => String(v ?? '');

/**
 * Is this still the element and the page the owner approved? Element ids are renumbered when a page
 * changes, and a list has the same button in every row, so the row (`context`, from
 * content/domObserver.js) has to be the same too. The whole address counts: many sites keep what is
 * open after the "#". A field left out of `approved` (an app from before it existed) is not compared.
 * @param {any} approved {url, tag, type, text, label, href, context, value?}
 * @param {any} target the element with that id now
 * @param {string} url the page now
 */
export function sameTarget(approved, target, url) {
  return Boolean(target) && str(approved.url) === str(url) && [...FIELDS, 'value'].every((k) => !(k in approved) || str(approved[k]) === str(target[k]));
}

/**
 * The approved element on the page as it is now, or null. Element ids are positions: a banner on top
 * shifts them all, and the button that was approved is still that button. It has to be the only one
 * that matches; without an id (a key press) it has to have the focus.
 */
export function findApproved(approved, elements = [], url, operatorId) {
  const same = elements.filter((e) => sameTarget(approved, e, url) && (operatorId || e.isFocused));
  // An app from before rows were sent cannot tell rows apart: then only the id it named will do.
  return 'context' in approved ? (same.length === 1 ? same[0] : null) : same.find((e) => !operatorId || e.operatorId === operatorId) || null;
}

/** What the owner approves: the element as it was shown. Enter sends what a field holds, so its value counts there. */
export function approvedTarget(el, url, type) {
  return { url: str(url), ...Object.fromEntries(FIELDS.map((k) => [k, str(el?.[k])])), ...(type === 'press_key' ? { value: str(el?.value) } : {}) };
}

/** The elements another one on the page looks just like: only their rows tell those apart. */
export function lookAlikes(elements = []) {
  const look = (e) => [e.tag, e.type, e.text, e.label].map(str).join('|');
  const n = new Map();
  for (const e of elements) n.set(look(e), (n.get(look(e)) || 0) + 1);
  return new Set(elements.filter((e) => n.get(look(e)) > 1));
}

/** ' next to "COMP1011 Programming"': the row an element is in, without its own label. '' when there is none. */
export function nextTo(el, max = 100) {
  const own = [el?.text, el?.label].filter(Boolean).map(str).sort((a, b) => b.length - a.length);
  let near = str(el?.context).replace(/… #\w+$/, '');
  for (const o of own) near = near.replace(o, ' ');
  near = near.replace(/["“”]/g, "'").replace(/\s+/g, ' ').trim();
  return near ? ` next to "${near.length > max ? `${near.slice(0, max - 1)}…` : near}"` : '';
}
