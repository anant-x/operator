// HTTP for application actions: JSON in and out, bounded time and size, and errors that say which
// system refused what. Credentials are added by the caller from the OS credential store; they are
// never logged, returned or shown to a model.

export class ApiError extends Error {
  /** status: the HTTP status (0 when the system was not reached). uncertain: the request may have taken effect. */
  constructor(message, { status = 0, body = null, uncertain = false, retryable = false } = {}) {
    super(message);
    this.name = 'ApiError'; this.status = status; this.body = body; this.uncertain = uncertain; this.retryable = retryable;
  }
}

const SAFE = new Set(['GET', 'HEAD']);

/**
 * One request. A timeout or a dropped connection on a request that changes something is
 * `uncertain`: it may have taken effect, so the journal must settle it before anything repeats it.
 */
export async function requestJson(fetchImpl, url, { method = 'GET', headers = {}, body, timeoutMs = 30000, maxBytes = 10_000_000, raw = false, label = '' } = {}) {
  const init = { method, headers: { accept: 'application/json', ...headers }, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) };
  if (body !== undefined) {
    if (typeof body === 'string' || body instanceof Uint8Array) init.body = body;
    else { init.body = JSON.stringify(body); init.headers['content-type'] ??= 'application/json'; }
  }
  let res;
  try { res = await fetchImpl(url, init); }
  catch (e) {
    throw new ApiError(`${label || new URL(url).host} could not be reached: ${e.cause?.code || e.message}`, { uncertain: !SAFE.has(method), retryable: true });
  }
  const buf = Buffer.from(await res.arrayBuffer().catch(() => new ArrayBuffer(0)));
  if (buf.length > maxBytes) throw new ApiError(`${label}: response larger than ${maxBytes} bytes`, { status: res.status });
  const text = buf.toString('utf8');
  let json = null;
  if (!raw && text) { try { json = JSON.parse(text); } catch { /* not JSON */ } }
  if (!res.ok) {
    const why = json?.message || json?.error?.message || json?.error_description || (typeof json?.error === 'string' ? json.error : '') || text.slice(0, 300);
    throw new ApiError(`${label || new URL(url).host} answered ${res.status}${why ? `: ${why}` : ''}`, {
      status: res.status, body: json ?? text.slice(0, 2000), retryable: res.status === 429 || res.status >= 500,
      // A 5xx after a write may still have applied it.
      uncertain: !SAFE.has(method) && res.status >= 500,
    });
  }
  return { status: res.status, headers: res.headers, json, text };
}

/** Fills {name} placeholders in a path with URL-encoded values; refuses missing ones. */
export function fillPath(path, values = {}) {
  return path.replace(/\{(\w+)\}/g, (_, k) => {
    if (values[k] === undefined || values[k] === null || values[k] === '') throw new ApiError(`missing path parameter ${k}`);
    return encodeURIComponent(String(values[k]));
  });
}
