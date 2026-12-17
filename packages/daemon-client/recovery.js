// Task recovery (v18): what a failed attempt means for the task.
//
// v17.1 retried a task only when its handler flagged the error retryable, and every retry used
// one of the task's attempts. So a task that ran while the Wi-Fi dropped, while the Mac slept,
// or while a provider was overloaded failed for good, and the owner had to notice and retry it.
//
// Each failure is now one of:
//   transient  the network, the Mac sleeping, the core restarting, Chrome reconnecting, a
//              provider's rate limit or outage. Retried later without using an attempt; the core
//              doubles the wait each time (up to 15 min) and gives up after MAX_TRANSIENT_RETRIES
//              (native/operatord/src/store/tasks.rs).
//   retryable  the handler said so (Retryable): retried, using one of the task's attempts.
//   final      the owner must act (key refused, quota, retired model, spending limit), the
//              request itself is wrong, a step's outcome is unknown, or nothing says otherwise.
//
// A step whose outcome is unknown (ReconcileRequired) is never retried blindly, even after sleep.
import { classifyError, KIND_ADVICE } from '../providers/errors.js';

/** A wall-clock gap this much larger than the process's own running time means the Mac slept. */
export const SLEEP_GAP_MS = 60000;

/** First wait before a transient retry, by kind (the core doubles it on each repeat). */
const TRANSIENT = {
  network: 30000, timeout: 30000, rate_limit: 60000, overloaded: 60000, server: 60000,
  sleep: 5000, chrome_disconnected: 30000, core_restarted: 3000,
};
// Kinds a later attempt cannot fix: the owner (or a code change) has to.
const FINAL = new Set(['auth', 'quota', 'model_unavailable', 'budget', 'no_model', 'bad_request', 'content_policy', 'context_length', 'cancelled', 'uncertain_action', 'not_authorized']);

/** What the owner sees for each kind of task failure, and what they can do. */
export const TASK_ADVICE = {
  ...KIND_ADVICE,
  sleep: { what: 'The Mac slept while the task ran.', action: 'Nothing to do; Operator resumes the task.' },
  chrome_disconnected: { what: 'Chrome disconnected from Operator during the task.', action: 'Nothing to do if Chrome is open; otherwise open Chrome, or use Repair Chrome Connection in Health.' },
  core_restarted: { what: 'Operator\'s background service restarted during the task.', action: 'Nothing to do; Operator resumes the task.' },
  uncertain_action: { what: 'A step of an earlier attempt may or may not have happened (the connection dropped while it ran).', action: 'Check the result in the application (was the message sent, the form submitted?), then mark it in Tasks and retry.' },
  not_authorized: { what: 'A step needed your approval and was declined or not answered.', action: 'Retry the task and approve the step, or add a standing rule in Settings.' },
  task: { what: 'The task stopped with an error it marked as final.', action: 'Read the error in Tasks; retry once the cause is fixed.' },
};

/**
 * @param {any} e the error a task handler threw
 * @param {{sleptMs?: number}} o how long the Mac slept while this attempt ran
 * @returns {{retryable:boolean, transient:boolean, kind:string, retryInMs:number|null}}
 */
export function taskRecovery(e, { sleptMs = 0 } = {}) {
  const final = (kind) => ({ retryable: false, transient: false, kind, retryInMs: null });
  if (e?.name === 'ReconcileRequired') return final('uncertain_action');
  if (e?.name === 'NotAuthorized') return final('not_authorized');
  if (e?.retryable === false) return final(typeof e.kind === 'string' && e.kind ? e.kind : 'task');
  const c = kindOf(e);
  if (!FINAL.has(c.kind) && sleptMs >= SLEEP_GAP_MS) return { retryable: true, transient: true, kind: 'sleep', retryInMs: TRANSIENT.sleep };
  if (TRANSIENT[c.kind]) {
    const wait = e?.retryInMs ?? c.retryAfterMs ?? TRANSIENT[c.kind];
    return { retryable: true, transient: true, kind: c.kind, retryInMs: Math.max(1000, wait) };
  }
  if (e?.retryable === true && !FINAL.has(c.kind)) return { retryable: true, transient: false, kind: c.kind === 'unknown' ? 'task' : c.kind, retryInMs: e.retryInMs ?? null };
  return final(c.kind);
}

function kindOf(e) {
  // The router's "no provider could answer" error carries the kind that explains it best.
  if (typeof e?.kind === 'string' && e.kind) return { kind: e.kind, retryAfterMs: null };
  if (e?.name === 'DaemonError' || typeof e?.code === 'string') {
    if (e.code === 'disconnected') return { kind: 'core_restarted', retryAfterMs: null };
    if (e.code === 'unavailable' || e.code === 'interrupted') return { kind: 'chrome_disconnected', retryAfterMs: null };
  }
  let c = classifyError(e);
  // Node's fetch says only "fetch failed"; the reason (ENOTFOUND, ECONNRESET) is in its cause.
  if (c.kind === 'unknown' && e?.cause) c = classifyError({ message: `${e.cause.code || ''} ${e.cause.message || ''}` });
  return { kind: c.kind, retryAfterMs: c.retryAfterMs };
}
