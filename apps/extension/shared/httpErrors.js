// @ts-check
// Trackers and error reporters fail all the time (blocked, rate limited) and say nothing about what
// was submitted. Known by their path, and only when another request did go through meanwhile: if the
// one that failed is all there was, it may have been the submit itself.
const TRACKER = /(^|[/_.-])(beacons?|telemetry|analytics|pixel|rum|sentry|g\/collect|metrics|csp-report|client-errors?)(?=$|[/_.-])/i;

/** The first request the page made (or the page load itself) since `before` that the server answered with an error. */
/** @param {any} before @param {any} after @returns {string} */
export function httpErrorSince(before, after) {
  const since = (/** @type {any[]} */ list) => (list || []).filter((x) => x.at >= (before?.timestamp ?? Infinity));
  const wentThrough = since(after?.httpOks).some((x) => !TRACKER.test(x.path));
  const e = since(after?.httpErrors).find((x) => !(wentThrough && TRACKER.test(x.path)));
  return e ? `HTTP ${e.status} from ${e.path}` : '';
}
