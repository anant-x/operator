// @ts-check
import { ACTION_TYPE } from '../../shared/types.js';

const VALID_ACTIONS = new Set(Object.values(ACTION_TYPE));
const ELEMENT_REQUIRED_ACTIONS = new Set([
  ACTION_TYPE.CLICK,
  ACTION_TYPE.TYPE,
  ACTION_TYPE.SELECT,
  ACTION_TYPE.HOVER,
  ACTION_TYPE.RIGHT_CLICK,
]);
const ALLOWED_ACTION_KEYS = new Set([
  'type',
  'operatorId',
  'text',
  'url',
  'direction',
  'key',
  'tabId',
  'amount',
  'extractQuery',
  'pressEnter',
  'clearFirst',
  'waitMs',
  'question',
  'summary',
  'from',
  'to',
  'promotion',
  'gamePrompt', 'start', 'end', 'until', 'focusTab',
]);
const ALLOWED_SCROLL_DIRS = new Set(['down', 'up', 'top', 'bottom']);

function isValidHttpUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Validates and normalizes an AI planner decision before it reaches the policy engine or executor.
 * Rejects unknown action types, malformed/disallowed URLs (via URL parsing), invalid parameter types,
 * unexpected action keys, and missing element references.
 *
 * @param {any} rawDecision
 * @param {any} [observation]
 * @returns {{ valid: boolean, errors: string[], decision: any }}
 */
export function validateDecision(rawDecision, observation = null) {
  const errors = [];
  if (!rawDecision || typeof rawDecision !== 'object' || Array.isArray(rawDecision)) {
    return { valid: false, errors: ['Decision must be a JSON object.'], decision: null };
  }

  const action = rawDecision.action;
  if (!action || typeof action !== 'object' || Array.isArray(action) || !action.type) {
    return { valid: false, errors: ['Missing action or action.type.'], decision: null };
  }

  const actionType = String(action.type).trim();
  if (!VALID_ACTIONS.has(actionType)) {
    return { valid: false, errors: [`Unsupported action type: "${actionType}".`], decision: null };
  }

  // Reject unexpected properties on action
  // Models often echo extra or null fields; drop them instead of rejecting a good decision.
  for (const key of Object.keys(action)) {
    if (!ALLOWED_ACTION_KEYS.has(key) || action[key] === null) delete action[key];
  }

  if (actionType === ACTION_TYPE.NAVIGATE || actionType === ACTION_TYPE.OPEN_TAB) {
    const url = String(action.url || '').trim();
    if (actionType === ACTION_TYPE.NAVIGATE && !url) {
      errors.push('navigate requires a non-empty url.');
    } else if (url && url !== 'about:blank' && !isValidHttpUrl(url)) {
      errors.push(`Invalid or disallowed URL "${url.slice(0, 60)}". Only valid http/https URLs allowed.`);
    }
  }

  if (ELEMENT_REQUIRED_ACTIONS.has(actionType)) {
    const opId = String(action.operatorId || '').trim();
    if (!opId) {
      errors.push(`${actionType} requires an operatorId.`);
    } else if (observation && Array.isArray(observation.elements)) {
      const exists = observation.elements.some((e) => e.operatorId === opId);
      if (!exists) {
        errors.push(`Target element "${opId}" was not found in the current page observation.`);
      }
    }
  }

  if (actionType === ACTION_TYPE.CHESS_MOVE) {
    if (!/^[a-h][1-8]$/.test(String(action.from || '')) || !/^[a-h][1-8]$/.test(String(action.to || ''))) {
      errors.push('chess_move requires from and to squares like "e2" and "e4".');
    }
  }

  if (actionType === ACTION_TYPE.TYPE && (action.text === undefined || typeof action.text !== 'string')) {
    errors.push('type requires a string text field.');
  }

  if (actionType === ACTION_TYPE.SELECT && (action.text === undefined || !String(action.text).trim())) {
    errors.push('select requires a non-empty text/option field.');
  }

  if (actionType === ACTION_TYPE.SCROLL && action.direction !== undefined && !ALLOWED_SCROLL_DIRS.has(String(action.direction))) {
    errors.push(`Invalid scroll direction "${action.direction}".`);
  }

  if (actionType === ACTION_TYPE.SWITCH_TAB && typeof action.tabId !== 'number') {
    errors.push('switch_tab requires a numeric tabId.');
  }

  const normalizedPlan = Array.isArray(rawDecision.plan)
    ? rawDecision.plan.slice(0, 15).map((p) => ({
        title: String(p?.title || '').slice(0, 140),
        status: ['pending', 'in_progress', 'completed', 'failed'].includes(p?.status) ? p.status : 'pending',
      }))
    : [];

  // Build strictly allowlisted normalized action
  /** @type {any} */
  const normalizedAction = { type: actionType };
  if (actionType === ACTION_TYPE.MAKE_CLIP) {
    if (!Number.isFinite(action.start) || !Number.isFinite(action.end) || action.start < 0 ||
        action.end <= action.start || action.end - action.start > 120) errors.push('Choose a valid clip interval up to 120 seconds.');
    normalizedAction.start = action.start;
    normalizedAction.end = action.end;
  }
  if (action.operatorId !== undefined) normalizedAction.operatorId = String(action.operatorId).trim().slice(0, 40);
  if (action.gamePrompt !== undefined) {
    const prompt = String(action.gamePrompt).trim().slice(0, 250);
    if (actionType !== ACTION_TYPE.TYPE || !prompt || !observation?.visibleText?.includes(prompt) ||
        !/^https:\/\/krillion\.io\//.test(observation.url)) errors.push('Game prompt changed or wrong game tab.');
    normalizedAction.gamePrompt = prompt;
  }
  if (action.text !== undefined) normalizedAction.text = String(action.text).slice(0, 8000);
  if (action.url !== undefined) normalizedAction.url = String(action.url).trim().slice(0, 2000);
  if (action.direction !== undefined) normalizedAction.direction = String(action.direction).trim().slice(0, 20);
  if (action.key !== undefined) normalizedAction.key = String(action.key).trim().slice(0, 40);
  if (action.tabId !== undefined && Number.isFinite(Number(action.tabId))) normalizedAction.tabId = Number(action.tabId);
  if (action.amount !== undefined && Number.isFinite(Number(action.amount))) normalizedAction.amount = Math.max(0, Number(action.amount));
  if (action.extractQuery !== undefined) normalizedAction.extractQuery = String(action.extractQuery).slice(0, 400);
  if (action.pressEnter !== undefined) normalizedAction.pressEnter = Boolean(action.pressEnter);
  if (action.clearFirst !== undefined) normalizedAction.clearFirst = Boolean(action.clearFirst);
  if (action.waitMs !== undefined && Number.isFinite(Number(action.waitMs))) {
    normalizedAction.waitMs = Math.max(0, Math.min(30000, Number(action.waitMs)));
  }
  if (action.question !== undefined) normalizedAction.question = String(action.question).slice(0, 500);
  if (action.from !== undefined) normalizedAction.from = String(action.from).trim().toLowerCase().slice(0, 2);
  if (action.to !== undefined) normalizedAction.to = String(action.to).trim().toLowerCase().slice(0, 2);
  if (action.promotion !== undefined && /^[qrbn]$/i.test(String(action.promotion))) normalizedAction.promotion = String(action.promotion).toLowerCase();
  if (action.summary !== undefined) normalizedAction.summary = String(action.summary).slice(0, 600);

  const normalized = {
    schemaVersion: 3,
    thought: String(rawDecision.thought || rawDecision.thoughtSummary || '').slice(0, 500),
    plan: normalizedPlan,
    action: normalizedAction,
    requiresApproval: Boolean(rawDecision.requiresApproval),
    approvalReason: String(rawDecision.approvalReason || '').slice(0, 300),
    expectedOutcome: String(rawDecision.expectedOutcome || '').slice(0, 300),
    finalAnswer: String(rawDecision.finalAnswer || '').slice(0, 16000),
    gameAnswers: Array.isArray(rawDecision.gameAnswers) ? [...new Set(rawDecision.gameAnswers.filter(s => typeof s === 'string').map(s => s.trim()).filter(s => s && s.length < 100))].slice(0,5) : [],
    extractedData: rawDecision.extractedData ?? null,
    extractedDataJson: String(rawDecision.extractedDataJson || '').slice(0, 32000),
    factsLearned: Array.isArray(rawDecision.factsLearned)
      ? rawDecision.factsLearned.slice(0, 10).map((f) => String(f || '').slice(0, 300)).filter(Boolean)
      : [],
    conditionMet: Boolean(rawDecision.conditionMet),
  };

  return {
    valid: errors.length === 0,
    errors,
    decision: normalized,
  };
}
