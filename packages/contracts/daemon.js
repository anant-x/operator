// Typed contract for operatord's local protocol (NDJSON over a Unix socket). The method table is
// generated from the daemon's Rust source (daemon.generated.js); this module validates calls
// against it and documents the records the daemon returns.
import { DAEMON_CONTRACT } from './daemon.generated.js';

/** Version of the shared contracts (the extension's storage schema is SCHEMA_VERSION in index.js). */
export const CONTRACTS_VERSION = 9;
export const DAEMON_PROTOCOL = 1;
export { DAEMON_CONTRACT };
export const TASK_STATUSES = ['queued', 'running', 'waiting', 'completed', 'failed', 'cancelled'];
export const ITEM_STATUSES = ['open', 'done', 'dismissed', 'snoozed', 'accepted'];

/**
 * A paired device on another machine (remote.list). The token is shown once, by remote.pair.
 * @typedef {object} DaemonRemoteDevice
 * @property {string} id            dev_… — prefix of its worker ids, lock holders and lock resources
 * @property {string} name
 * @property {string[]} kinds       task kinds it may lease
 * @property {number} created_at
 * @property {number|null} last_seen
 * @property {number|null} revoked_at
 */

/**
 * @typedef {object} DaemonTask
 * @property {string} id
 * @property {string|null} parent_id
 * @property {string} kind               browser | desktop | api | research | communication | development | …
 * @property {string} goal
 * @property {object} input
 * @property {number} priority
 * @property {'queued'|'running'|'waiting'|'completed'|'failed'|'cancelled'} status
 * @property {string|null} waiting_reason
 * @property {object|null} result
 * @property {string|null} error
 * @property {boolean|null} verified     an independent check confirmed the result
 * @property {string|null} source        e.g. automation:<id>, item:<id>
 * @property {number} created_at
 * @property {number|null} started_at
 * @property {number|null} finished_at
 *
 * @typedef {object} DaemonItem
 * @property {string} id
 * @property {'commitment'|'deadline'|'event'|'suggestion'|'message'|'opportunity'|'travel'|'document'|'notice'|'followup'} kind
 * @property {string} title
 * @property {string|null} detail
 * @property {string} source
 * @property {string|null} external_id   unique per source; connectors re-sync without duplicates
 * @property {number|null} due_at
 * @property {number} importance         0..1
 * @property {'open'|'done'|'dismissed'|'snoozed'|'accepted'} status
 * @property {{task?: {kind: string, goal: string, input?: object}, url?: string}|null} data
 * @property {number} [score]            importance and urgency combined (item.list)
 *
 * @typedef {object} DaemonMemory
 * @property {string} id
 * @property {'episodic'|'semantic'|'procedural'|'preference'|'profile'|'project'|'task'|'decision'} type
 * @property {string} content
 * @property {number} confidence
 * @property {string} source
 * @property {object|null} provenance
 * @property {'active'|'superseded'|'deleted'} status
 * @property {string|null} superseded_by
 * @property {number} updated_at
 *
 * @typedef {object} DaemonApproval
 * @property {string} id
 * @property {string} category           purchase | credentials | question | send | delete | system | …
 * @property {string} summary
 * @property {'pending'|'approved'|'denied'|'expired'} status
 * @property {string|null} task_id
 * @property {string|null} answer
 *
 * @typedef {object} DaemonEvent
 * @property {number} seq
 * @property {string} type               task.*, approval.*, item.*, screen.*, connector.*, …
 * @property {string|null} task_id
 * @property {object} data
 * @property {number} ts
 */

const TYPE_OK = {
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  boolean: (v) => typeof v === 'boolean',
  strings: (v) => typeof v === 'string' || (Array.isArray(v) && v.every((x) => typeof x === 'string')),
  any: () => true,
};

/**
 * Checks a call against the daemon's contract: the method exists, required parameters are
 * present, and known parameters have the right type. Unknown extra parameters are allowed.
 * @returns {{ok: boolean, errors: string[], owner: boolean}}
 */
export function validateCall(method, params = {}) {
  const spec = DAEMON_CONTRACT.methods[method];
  if (!spec) return { ok: false, errors: [`unknown method ${method}`], owner: false };
  if (params === null || typeof params !== 'object' || Array.isArray(params)) return { ok: false, errors: ['params must be an object'], owner: spec.owner };
  const errors = [];
  for (const [key, rule] of Object.entries(spec.params)) {
    const v = params[key];
    if (v === undefined || v === null) {
      if (rule.required) errors.push(`${key} is required`);
    } else if (!TYPE_OK[rule.type](v)) errors.push(`${key} must be ${rule.type === 'strings' ? 'a string or a list of strings' : `a ${rule.type}`}`);
  }
  return { ok: errors.length === 0, errors, owner: spec.owner };
}

/** Whether agents (not only the owner) may publish an event of this type. */
export function agentMayPublish(type) {
  return !DAEMON_CONTRACT.reserved_event_prefixes.some((p) => String(type).startsWith(p));
}
