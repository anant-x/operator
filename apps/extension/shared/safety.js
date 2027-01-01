// @ts-check
// Backward-compatible facade over shared/policy/policyEngine.js
import {
  evaluateActionPolicy,
  extractHostname,
  isDomainAllowed,
  isDomainBlocked,
  findApprovedElement, isApprovalStale,
} from './policy/policyEngine.js';

export { extractHostname, isDomainAllowed, isDomainBlocked, findApprovedElement, isApprovalStale, evaluateActionPolicy };

/**
 * Evaluates whether a planned action requires explicit user approval before execution.
 *
 * @param {any} action
 * @param {any} targetElement
 * @param {{ requiresApproval?: boolean, approvalReason?: string }} aiDecision
 * @param {any} [settings]
 * @param {any} [observation]
 * @param {{ originDomain?: string, goal?: string, managedTabIds?: number[], dotPermissions?: string }} [taskContext]
 */
export function evaluateActionSafety(
  action,
  targetElement,
  aiDecision = {},
  settings = {},
  observation = undefined,
  taskContext = {}
) {
  return evaluateActionPolicy(action, targetElement, aiDecision, settings, observation, taskContext);
}
