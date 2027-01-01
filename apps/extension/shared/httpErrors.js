// @ts-check
/** The first request the page made (or the page load itself) since `before` that the server answered with an error. */
/** @param {any} before @param {any} after @returns {string} */
export function httpErrorSince(before, after) {
  const e = (after?.httpErrors || []).find((/** @type {any} */ x) => x.at >= (before?.timestamp ?? Infinity));
  return e ? `HTTP ${e.status} from ${e.path}` : '';
}
