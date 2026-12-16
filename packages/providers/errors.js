// What a model provider's error means, and what to do about it (v18).
//
// v17.1 treated 404 and 400 as "not retryable" and everything else as "try the next provider",
// with one breaker per provider kept in memory. So a model Google retired (404 "no longer
// available to new users") was retried on every task after every restart, and an exhausted
// quota looked the same as a blip. Each error is now classified once:
//
//   kind              scope     retry   meaning
//   model_unavailable model     other   retired, renamed, never existed, or not offered to this key
//   auth              provider  other   key missing, invalid, revoked or without permission
//   quota             provider  other   spending limit, credit balance, or a quota of zero
//   rate_limit        model     other   too many requests for now (Retry-After honoured)
//   overloaded        model     other   provider busy (529/503)
//   server            provider  other   provider error (5xx)
//   timeout, network  provider  other   no answer
//   context_length    request   other   the conversation is too long for this model
//   bad_request       request   never   the request itself is malformed; other providers would refuse it too
//   content_policy    request   never   refused on safety grounds: not routed around
//   cancelled         request   never   the task was cancelled
//
// `replacement` is the model the provider itself names in the error ("Please update your code to
// use models/gemini-3.8-flash"), normalised without the "models/" prefix.

const MODEL_GONE = /no longer available|has been deprecated|is deprecated|decommissioned|been retired|does not exist|not found for api version|model_not_found|is not supported for generatecontent|unknown model|invalid model|not a valid model|no such model|model .{0,80}not found|not found.{0,40}model|try pulling it|unsupported model|model is not available|not available to new users/i;
const AUTH = /api key not valid|invalid api key|invalid_api_key|incorrect api key|invalid x-api-key|authentication|unauthenticated|unauthorized|permission denied|permission_denied|not authorized|api key.{0,30}(expired|revoked|disabled)/i;
const QUOTA = /insufficient_quota|exceeded your current quota|quota exceeded.*limit: ?0|billing|credit balance|insufficient balance|insufficient credits|payment required|out of credits|spend(ing)? limit|usage limit/i;
const CONTEXT = /context length|context window|maximum context|too many tokens|prompt is too long|input is too long|exceeds the (maximum|token)|token limit|request too large|reduce the length/i;
const POLICY = /safety|content policy|content_policy|content management policy|responsible ai|blocked by|prohibited content/i;
const NETWORK = /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|socket hang up|network error|other side closed/i;

/** The replacement model a provider names in its error message, or null. */
export function replacementFrom(message) {
  const s = String(message || '');
  const m = /(?:update your code to use|please use|use instead|migrate to|switch to|replaced by|replacement is|recommended model is|(?:deprecated|retired|discontinued)[^.]{0,40}?\buse)\s+[`'"]?(?:models\/)?([a-z][a-z0-9]*(?:[-.][a-z0-9]+)+)/i.exec(s);
  if (!m) return null;
  const id = m[1].replace(/[.,;:]+$/, '');
  return /\d/.test(id) ? id : null;
}

/** Model names are compared without Google's "models/" prefix and surrounding space. */
export function normalizeModel(model) {
  return String(model ?? '').trim().replace(/^models\//, '');
}

const RETRY_AFTER_CAP = 10 * 60000;

/**
 * @param {any} e an adapter error ({status, code, message, retryAfterMs?, name})
 * @returns {{kind:string, scope:'model'|'provider'|'request', retry:'other'|'never', status:number|null,
 *   code:string|null, message:string, replacement:string|null, retryAfterMs:number|null, cooldownMs:number|null, permanent:boolean}}
 */
export function classifyError(e) {
  const status = Number.isInteger(e?.status) ? e.status : null;
  const code = e?.code != null ? String(e.code) : e?.error?.error?.type ? String(e.error.error.type) : e?.error?.type ? String(e.error.type) : null;
  const message = String(e?.message || e || '').slice(0, 1000);
  const text = `${code || ''} ${message}`;
  let ra = Number.isFinite(e?.retryAfterMs) ? e.retryAfterMs : null;
  if (ra === null && typeof e?.headers?.get === 'function') { const v = Number(e.headers.get('retry-after')); if (Number.isFinite(v) && v >= 0) ra = v * 1000; }
  if (ra === null && e?.headers && typeof e.headers === 'object' && e.headers['retry-after']) { const v = Number(e.headers['retry-after']); if (Number.isFinite(v)) ra = v * 1000; }
  const retryAfterMs = ra === null ? null : Math.min(ra, RETRY_AFTER_CAP);
  const out = (kind, scope, retry, extra = {}) => ({ kind, scope, retry, status, code, message, replacement: null, retryAfterMs, cooldownMs: null, permanent: false, ...extra });

  if (e?.name === 'AbortError' || code === 'ABORT_ERR') return out('cancelled', 'request', 'never');
  // An unreadable success (an HTML page from a proxy, a cut-off body): try another provider for a minute.
  if (code === 'malformed_response') return out('server', 'provider', 'other', { cooldownMs: 60000 });
  if (e?.name === 'TimeoutError' || status === 408 || /timed? ?out|TimeoutError|ETIMEDOUT/i.test(text)) return out('timeout', 'provider', 'other');
  if (!status && NETWORK.test(text)) return out('network', 'provider', 'other');
  if ((status === 404 || status === 400 || status === 403 || status === 410) && MODEL_GONE.test(text) && /model|gemini|gpt|claude|grok|llama|mistral|deepseek|sonar/i.test(text)) {
    return out('model_unavailable', 'model', 'other', { replacement: replacementFrom(message), permanent: true });
  }
  if (status === 402 || QUOTA.test(text)) return out('quota', 'provider', 'other', { cooldownMs: retryAfterMs ?? 3600000 });
  if (status === 401 || (status === 403 && !/region|location|country/i.test(text)) || ((!status || status === 400) && AUTH.test(text))) return out('auth', 'provider', 'other', { cooldownMs: 6 * 3600000 });
  if (status === 429) return out('rate_limit', 'model', 'other', { cooldownMs: retryAfterMs ?? 30000 });
  if (status === 529 || status === 503 || /overloaded|over capacity|unavailable/i.test(text) && (status === null || status >= 500)) return out('overloaded', 'model', 'other', { cooldownMs: retryAfterMs ?? 20000 });
  if (status >= 500 && status < 600) return out('server', 'provider', 'other');
  if ((status === 400 || status === 413 || status === 422) && CONTEXT.test(text)) return out('context_length', 'request', 'other');
  if (status === 400 && POLICY.test(text)) return out('content_policy', 'request', 'never');
  if (status === 403) return out('auth', 'provider', 'other', { cooldownMs: 6 * 3600000 });
  if (status === 404) return out('model_unavailable', 'model', 'other', { replacement: replacementFrom(message), permanent: true });
  // A malformed request would be refused by the next provider too (v17 behaviour, kept); a
  // conflict or too-early answer is this provider's state.
  if (status === 409 || status === 425) return out('server', 'model', 'other', { cooldownMs: 10000 });
  if (status === 400 || status === 422) return out('bad_request', 'request', 'never');
  if (NETWORK.test(text)) return out('network', 'provider', 'other');
  return out('unknown', 'provider', 'other');
}

/** What the owner sees for each kind: what happened, and what they can do. */
export const KIND_ADVICE = {
  model_unavailable: { what: 'The model is no longer offered to this account.', action: 'Choose another model for this provider, or accept the replacement Operator suggests.' },
  auth: { what: 'The provider rejected the API key.', action: 'Check the key in Connections (it may be wrong, expired or missing permissions) and save it again.' },
  quota: { what: 'The provider refused because a spending limit or credit balance was reached.', action: 'Add credit or raise the limit with the provider, or let Operator use another provider.' },
  rate_limit: { what: 'The provider is limiting how often Operator may call it.', action: 'Nothing to do; Operator waits and uses another model meanwhile.' },
  overloaded: { what: 'The provider is overloaded.', action: 'Nothing to do; Operator retries later and uses another model meanwhile.' },
  server: { what: 'The provider returned an internal error.', action: 'Usually temporary; Operator uses another provider meanwhile.' },
  timeout: { what: 'The provider did not answer in time.', action: 'Check the internet connection; Operator retries with another provider.' },
  network: { what: 'Operator could not reach the provider.', action: 'Check the internet connection or VPN; Operator retries when the network is back.' },
  context_length: { what: 'The conversation is too long for this model.', action: 'Operator tries a model with a longer context; very long tasks can be split.' },
  bad_request: { what: 'The provider refused the request as malformed.', action: 'Export a diagnostic report from Health: this is a defect in Operator, not in your setup.' },
  content_policy: { what: 'The provider declined the request on safety grounds.', action: 'Rephrase the task. Operator does not route around a refusal.' },
  no_model: { what: 'No configured model can take this request.', action: 'Add a provider key, or choose a model that can see images and use tools, in Connections.' },
  budget: { what: 'Your spending limit for paid models is reached.', action: 'Raise the limit in Settings, or use a local model until it resets.' },
  cancelled: { what: 'The task was cancelled.', action: '' },
  unknown: { what: 'The provider returned an unexpected error.', action: 'Export a diagnostic report if it keeps happening.' },
};
