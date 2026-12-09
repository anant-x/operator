// Operator v7 shared contracts. Zero dependencies, no Chrome APIs: usable in the extension, the API and workers.
export const SCHEMA_VERSION = 7;

export const TASK_STATES = ['draft', 'queued', 'running', 'waiting_approval', 'paused', 'completed', 'failed', 'cancelled'];
const TASK_TRANSITIONS = {
  draft: ['queued', 'cancelled'],
  queued: ['running', 'cancelled'],
  running: ['waiting_approval', 'paused', 'completed', 'failed', 'cancelled', 'queued'],
  waiting_approval: ['running', 'cancelled', 'failed'], // never silently "completed"
  paused: ['running', 'cancelled'],
  completed: [],
  failed: ['queued'], // retry
  cancelled: [],
};
export function canTransition(from, to) {
  return (TASK_TRANSITIONS[from] || []).includes(to);
}

export const MEMORY_TYPES = ['profile', 'semantic', 'episodic', 'procedural', 'project', 'preference', 'task', 'decision'];
export const RISK_LEVELS = ['low', 'medium', 'high', 'critical'];
export const RUNTIMES = ['browser', 'computer', 'cloud_browser', 'cloud_worker'];
export const AUTONOMY_LEVELS = ['observe', 'research', 'draft', 'act_with_approval'];

const isStr = (v, max = 100000) => typeof v === 'string' && v.length <= max;
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

function check(rules, obj) {
  const errors = [];
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, errors: ['must be an object'] };
  for (const [key, rule] of Object.entries(rules)) {
    const v = obj[key];
    if (v === undefined || v === null) {
      if (rule.required) errors.push(`${key} is required`);
      continue;
    }
    if (!rule.test(v)) errors.push(`${key} is invalid`);
  }
  return { ok: errors.length === 0, errors };
}
const req = (test) => ({ required: true, test });
const opt = (test) => ({ required: false, test });
const oneOf = (list) => (v) => list.includes(v);
const arrOf = (t) => (v) => Array.isArray(v) && v.every(t);

export const schemas = {
  task: {
    id: req((v) => isStr(v, 120) && v.length > 0),
    goal: req((v) => isStr(v, 20000) && v.trim().length > 0),
    status: req(oneOf(TASK_STATES)),
    userId: opt((v) => isStr(v, 120)),
    projectId: opt((v) => isStr(v, 120)),
    dotId: opt((v) => isStr(v, 120)),
    runtime: opt(oneOf(RUNTIMES)),
    dependencies: opt(arrOf((x) => isStr(x, 120))),
    budgetUsd: opt(isNum),
    createdAt: opt(isNum),
    updatedAt: opt(isNum),
  },
  dot: {
    id: req((v) => isStr(v, 120)),
    name: req((v) => isStr(v, 200)),
    instructions: req((v) => isStr(v, 20000)),
    status: opt(oneOf(['active', 'paused', 'archived'])),
    autonomy: opt((v) => v && AUTONOMY_LEVELS.includes(v.level) && (v.maxActionsPerCycle === undefined || isNum(v.maxActionsPerCycle)) && (v.maxBudgetUsd === undefined || isNum(v.maxBudgetUsd))),
  },
  memory: {
    id: req((v) => isStr(v, 120)),
    type: req(oneOf(MEMORY_TYPES)),
    content: req((v) => isStr(v, 20000) && v.trim().length > 0),
    confidence: opt((v) => isNum(v) && v >= 0 && v <= 1),
    scope: opt(oneOf(['private', 'shared', 'project'])),
    provenance: opt((v) => v && typeof v === 'object'),
    expiresAt: opt(isNum),
  },
  approval: {
    id: req((v) => isStr(v, 120)),
    taskId: req((v) => isStr(v, 120)),
    reason: req((v) => isStr(v, 2000)),
    riskLevel: req(oneOf(RISK_LEVELS)),
    status: req(oneOf(['pending', 'approved', 'rejected', 'expired'])),
  },
  proposal: {
    id: req((v) => isStr(v, 120)),
    title: req((v) => isStr(v, 300)),
    actionType: req(oneOf(['research', 'draft', 'notify', 'act'])),
    riskLevel: req(oneOf(RISK_LEVELS)),
    status: req(oneOf(['proposed', 'approved', 'rejected', 'executed', 'expired'])),
  },
  connector: {
    id: req((v) => isStr(v, 60)),
    capabilities: req(arrOf((x) => /^[a-z]+\.[a-z_]+$/.test(x))),
  },
  event: {
    id: req((v) => isStr(v, 120)),
    type: req((v) => isStr(v, 80)),
    at: req(isNum),
  },
};

export function validate(kind, obj) {
  const rules = schemas[kind];
  if (!rules) return { ok: false, errors: [`unknown schema ${kind}`] };
  return check(rules, obj);
}
export function assertValid(kind, obj) {
  const r = validate(kind, obj);
  if (!r.ok) throw new Error(`Invalid ${kind}: ${r.errors.join('; ')}`);
  return obj;
}
