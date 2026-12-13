// Execution receipts: what a task actually did, assembled from the daemon's own records (the task,
// its journal of side effects, its approvals, its events and its measured model calls). Nothing
// here is estimated: a figure the daemon did not record is reported as unknown, and a task that
// says it finished without independent verification is marked as reported, not verified.

const CLASS = {
  verified: 'Completed and verified against real state',
  reported: 'Completed as reported by the agent (not independently verified)',
  failed: 'Failed',
  cancelled: 'Cancelled',
  running: 'In progress',
  queued: 'Waiting to run',
  blocked: 'Waiting on you or another task',
};

export function outcomeClass(task) {
  if (!task) return 'unknown';
  if (task.status === 'completed') return task.verified === true ? 'verified' : 'reported';
  if (['failed', 'cancelled', 'running', 'queued', 'blocked'].includes(task.status)) return task.status;
  return task.status || 'unknown';
}

const sum = (list, key) => {
  const vals = list.map((m) => m[key]).filter((v) => typeof v === 'number' && Number.isFinite(v));
  return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
};

/**
 * @param {{call:(method:string, params?:object)=>Promise<any>}} owner  the owner's daemon client
 * @param {string} id  task id
 */
export async function buildReceipt(owner, id) {
  if (typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id)) throw Error('Choose a task.');
  const task = await owner.call('task.get', { id });
  const [actions, events, metrics] = await Promise.all([
    owner.call('journal.list', { task_id: id, limit: 500 }).catch(() => []),
    owner.call('event.list', { task_id: id, limit: 1000 }).catch(() => []),
    owner.call('metrics.for_task', { task_id: id }).catch(() => []),
  ]);
  const evs = Array.isArray(events) ? events : events?.events || [];
  const started = task.started_at ?? evs.find((e) => e.type === 'task.leased')?.at ?? null;
  const finished = task.finished_at ?? null;
  const calls = (metrics || []).filter((m) => m.kind === 'model_call');
  const cls = outcomeClass(task);
  const acts = (Array.isArray(actions) ? actions : []).map((a) => ({
    id: a.id, kind: a.kind, summary: String(a.intent?.summary || a.intent?.description || a.idempotency_key || a.kind).slice(0, 300), status: a.status,
    consequential: a.consequential, attempts: a.attempts, at: a.updated_at, verified: a.status === 'verified', verification: a.verification ?? null,
    error: a.error ?? null,
  }));
  return {
    id: task.id, kind: task.kind, goal: task.goal, status: task.status, outcome: cls, outcome_text: CLASS[cls] || cls,
    created_at: task.created_at, started_at: started, finished_at: finished,
    duration_ms: started && finished ? finished - started : null,
    attempts: task.attempts ?? null, priority: task.priority ?? 0, deadline: task.deadline ?? null,
    result: task.result ?? null, error: task.error ?? null, verification: task.verified ?? null,
    actions: acts,
    side_effects: { total: acts.length, verified: acts.filter((a) => a.verified).length, succeeded: acts.filter((a) => a.status === 'succeeded').length,
      uncertain: acts.filter((a) => a.status === 'uncertain').length, failed: acts.filter((a) => a.status === 'failed').length },
    approvals: evs.filter((e) => e.type === 'approval.requested' || e.type === 'approval.decided')
      .map((e) => ({ at: e.at, type: e.type, id: e.data?.id, summary: e.data?.summary ?? null, approved: e.data?.approved ?? null })),
    // Measured, from the daemon's metrics table. Null means "not recorded", never zero by guess.
    measured: {
      model_calls: calls.length,
      cost_usd: sum(calls, 'cost_usd'),
      input_tokens: sum(calls, 'input_tokens'),
      output_tokens: sum(calls, 'output_tokens'),
      model_latency_ms: sum(calls, 'latency_ms'),
      models: [...new Set(calls.map((m) => [m.provider, m.model].filter(Boolean).join('/')).filter(Boolean))],
    },
    timeline: evs.slice(-200).map((e) => ({ at: e.at, type: e.type, source: e.source, data: e.data })),
  };
}
