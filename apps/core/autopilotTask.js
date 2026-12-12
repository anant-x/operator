// Runs an Autopilot (computer-use agent) as an operatord task: the daemon's policy decides,
// every effectful step is journaled, progress is checkpointed so a crashed run resumes, and an
// earlier attempt's uncertain actions must be reconciled before new consequential ones.
import { homedir } from 'node:os';
import { Autopilot } from '../desktop/autopilot/agent.js';
import { DaemonPolicy, daemonAsk } from './policy.js';
import { DaemonMemory, NO_MEMORY } from './knowledge.js';

// Tool calls that only observe: not journaled.
const READ_ONLY = new Set(['screenshot', 'zoom', 'cursor_position', 'wait', 'watch_screen', 'recall', 'ask_user', 'request_approval',
  'reconcile_action', 'consult_ai', 'mouse_move']);
const CONSEQUENTIAL = new Set(['left_click', 'double_click', 'triple_click', 'right_click', 'middle_click', 'type', 'key', 'left_click_drag',
  'open', 'download_file', 'left_mouse_up']);

function summarize(content) {
  if (typeof content === 'string') return content.slice(0, 500);
  if (Array.isArray(content)) return content.filter((c) => c?.type === 'text').map((c) => c.text).join(' ').slice(0, 500) || 'OK';
  return 'OK';
}

/** Host tools available to every Autopilot agent run by the core. */
export function hostTools({ ctx, router, uncertain }) {
  const tools = [];
  if (uncertain.length) {
    tools.push({
      name: 'reconcile_action',
      description: 'Settle an action from an earlier, interrupted attempt whose outcome is unknown. Look at the screen (sent folder, order history, saved file…) and report whether it happened. Required before any new send/submit/purchase/delete.',
      input_schema: { type: 'object', properties: { action_id: { type: 'string' }, outcome: { type: 'string', enum: ['happened', 'not_happened', 'unknown'] }, evidence: { type: 'string' } }, required: ['action_id', 'outcome', 'evidence'], additionalProperties: false },
      async run(i) {
        const a = uncertain.find((u) => u.id === i.action_id);
        if (!a) throw Error('No such uncertain action.');
        await ctx.reconcile(a.id, i.outcome, i.evidence);
        a.settled = i.outcome !== 'unknown';
        return `Recorded: ${a.intent?.describe || a.kind} → ${i.outcome}.`;
      },
    });
  }
  if (router && Object.keys(router.providers).some((p) => p !== 'anthropic')) {
    tools.push({
      name: 'consult_ai',
      description: 'Ask other AI models (other providers) for an independent opinion when you are unsure: a plan, a factual question, how to use an app. Their answers come back to you; you decide and act.',
      input_schema: { type: 'object', properties: { question: { type: 'string' }, context: { type: 'string' } }, required: ['question', 'context'], additionalProperties: false },
      async run(i) {
        const r = await router.consult({ question: String(i.question), context: String(i.context || ''), exclude: ['anthropic'], taskId: ctx.id, signal: ctx.signal });
        return r.responses.map((x) => x.error ? `${x.provider}: (no answer: ${x.error})` : `${x.provider}/${x.model} (confidence ${x.confidence ?? '?'}): ${x.answer}${x.caveats?.length ? ' Caveats: ' + x.caveats.join('; ') : ''}`).join('\n\n');
      },
    });
  }
  return tools;
}

/**
 * @param {import('../../packages/daemon-client/worker.js').TaskContext} ctx
 * @param {{client:any, driver?:any, router?:any, lock?:string|string[], home?:string, opener?:Function,
 *          settings?:object, systemExtra?:string, makeDriver?:(resource:string)=>any, openerFor?:(resource:string)=>Function}} o
 *   lock: resource(s) held for the run (the first free of several); makeDriver/openerFor build the
 *   driver and opener for whichever resource was taken (e.g. a virtual display).
 */
export async function runAutopilotTask(ctx, { client, driver, router, lock, home = homedir(), opener, settings = {}, systemExtra = '', makeDriver, openerFor, memory: useMemory = true }) {
  const input = ctx.task.input || {};
  const uncertain = (await ctx.uncertainActions()).map((a) => ({ ...a }));
  const checkpoint = ctx.checkpoint || {};
  let held = null;
  if (lock) held = await ctx.lock(lock, { ttlMs: 30000 });
  const activeDriver = makeDriver ? makeDriver(held?.resource) : driver;
  const activeOpener = openerFor ? openerFor(held?.resource) : opener;

  const policy = await DaemonPolicy.create(ctx, { home, kind: ctx.task.kind });
  const memory = useMemory ? new DaemonMemory(ctx.client, {
    taskId: ctx.id, source: `agent:${ctx.task.kind}`,
    steps: async () => (await ctx.client.call('journal.list', { task_id: ctx.id })).filter((a) => ['succeeded', 'verified'].includes(a.status)).map((a) => a.intent?.describe),
  }) : NO_MEMORY;
  // Reconciliation is enforced here, not just requested in the prompt.
  const baseEvaluate = policy.evaluate.bind(policy);
  policy.evaluate = async (a) => {
    // Looking around (clicks, scrolling, opening the sent folder) stays allowed; anything the
    // model declares as a send/submit/purchase/delete waits until the earlier outcome is known.
    const open = uncertain.filter((u) => !u.settled);
    if (open.length && a.kind === 'approval') {
      return { decision: 'deny', category: 'reconcile', reason: `First settle what happened to ${open.length} interrupted action(s) with reconcile_action.` };
    }
    return baseEvaluate(a);
  };

  const verifier = router && Object.keys(router.providers).length
    ? async ({ goal, summary, evidence, image, signal }) => {
      const v = await router.verify({ goal, summary, evidence, image, actor: 'anthropic', taskId: ctx.id, signal });
      return { verified: v.verified, reason: `${v.reason} (checked by ${v.provider}/${v.model}${v.independent ? ', independent of the acting model' : ''})`, costUsd: v.costUsd };
    }
    : undefined;

  let goal = ctx.task.goal;
  if (uncertain.length) {
    goal = `${goal}\n\nTHIS TASK WAS INTERRUPTED. These actions from the earlier attempt may or may not have happened:\n` +
      uncertain.map((u) => `- action_id ${u.id}: ${u.intent?.describe || u.kind}`).join('\n') +
      '\nBefore anything else, check the screen and call reconcile_action for each one. Never repeat an action that already happened.';
  } else if (checkpoint.transcript?.length) {
    goal = `Continue this task (it was interrupted; check the screen first, some steps may be done): ${goal}`;
  }

  const agent = new Autopilot({
    client, driver: activeDriver, home, opener: activeOpener,
    model: settings.model || input.model, effort: settings.effort || input.effort || 'medium',
    autonomy: settings.autonomy || input.autonomy || 'balanced',
    maxMinutes: settings.maxMinutes || input.maxMinutes || 45, maxCostUsd: settings.maxCostUsd || input.maxCostUsd || 10,
    history: checkpoint.transcript || [], policy, memory,
    ask: daemonAsk(ctx),
    verifier,
    systemExtra: [systemExtra, input.context ? 'CONTEXT FROM THE TASK THAT CREATED THIS ONE:\n' + String(input.context).slice(0, 4000) : ''].filter(Boolean).join('\n\n'),
    extraTools: hostTools({ ctx, router, uncertain }),
    journal: async (use, describe, run) => {
      if (READ_ONLY.has(use.name)) return run();
      let content;
      const intent = { tool: use.name, describe, input: JSON.parse(JSON.stringify(use.input || {}, (k, v) => (typeof v === 'string' ? v.slice(0, 500) : v))) };
      await ctx.act(`autopilot.${use.name}`, intent, async () => { content = await run(); return summarize(content); },
        { key: `${ctx.id}:${use.id}`, consequential: CONSEQUENTIAL.has(use.name) });
      return content;
    },
  });
  ctx.signal.addEventListener('abort', () => agent.stop(ctx.signal.reason?.message || 'Cancelled.'), { once: true });
  let lastProgress = 0;
  const publish = (type, data) => ctx.client.call('event.publish', { type: `agent.${type}`, task_id: ctx.id, data }).catch(() => {});
  agent.on('status', (s) => { if (Date.now() - lastProgress > 1500) { lastProgress = Date.now(); ctx.progress({ phase: s.phase, turn: s.turn, cost: s.cost }); } });
  agent.on('say', (s) => publish('say', { text: String(s.text).slice(0, 1000) }));
  agent.on('action', (a) => publish('action', { name: a.name, text: String(a.text || a.error || '').slice(0, 300), error: Boolean(a.error) }));
  agent.on('checkpoint', (c) => ctx.save({ transcript: c.transcript, turns: c.turns, cost: c.cost }).catch(() => {}));

  try {
    const result = await agent.run(goal);
    if (result.ok && result.verified) {
      return { result: { summary: result.summary, evidence: result.evidence, check: result.reason, cost: agent.cost, turns: agent.turns, actions: agent.actions }, verified: true };
    }
    ctx.throwIfCancelled();
    const reason = result.error || (result.status === 'unverified' ? `Not confirmed as done: ${result.reason}` : result.summary) || 'Autopilot stopped.';
    throw Object.assign(new Error(reason), { retryable: false });
  } finally {
    await held?.release().catch(() => {});
  }
}
