// Execution-layer authorization for agents running under operatord.
//
// Two layers, both outside the model's control:
//   1. the local ExecutionPolicy (rate limit, blocked domains, secret/card/destructive-command
//      detectors, protected apps) runs first and can refuse outright;
//   2. operatord's standing rules decide everything that is not a plain input action:
//      context-aware allow/deny/ask by category, agent kind, app, domain, goal, time and daily
//      limits. Purchases, credentials and questions always go to the owner.
// Approvals are queued in the daemon and decided by the owner (owner credentials only); the
// agent's task is blocked meanwhile, which frees the mouse and keyboard for other agents.
import { ExecutionPolicy, loadPolicy } from '../desktop/autopilot/policy.js';

const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase(); } catch { return undefined; } };

export class DaemonPolicy {
  constructor(ctx, local, { kind, app } = {}) {
    this.ctx = ctx;
    this.local = local;
    this.kind = kind || ctx.task.kind;
    this.app = app;
  }

  static async create(ctx, { home, kind, app } = {}) {
    return new DaemonPolicy(ctx, new ExecutionPolicy(await loadPolicy(home)), { kind, app });
  }

  /** ExecutionPolicy settings (maxDownloadMb, …) remain the local file's. */
  get policy() { return this.local.policy; }

  async evaluate(a) {
    const v = this.local.evaluate(a);
    if (v.decision === 'deny') return v;
    // Ordinary clicks and typing that the local detectors pass are not round-tripped.
    if (a.kind === 'input' && v.decision === 'allow') return v;
    const category = a.kind === 'approval' ? String(a.category || 'other')
      : v.category || (a.kind === 'open' || a.kind === 'download' ? 'navigate' : 'other');
    const autoApproved = a.kind === 'approval' && a.autonomy === 'full' && this.local.policy.autoApprove.includes(category);
    const summary = a.kind === 'approval' ? (a.summary || `${category} action`)
      : a.kind === 'open' ? `Open ${a.target}` : a.kind === 'download' ? `Download ${a.url}` : `${a.name}: ${JSON.stringify(a.input || {}).slice(0, 200)}`;
    const d = await this.ctx.client.call('authz.check', {
      category, summary: String(summary).slice(0, 1000), task_id: this.ctx.id, kind: this.kind, goal: this.ctx.task.goal,
      app: this.app, domain: hostOf(a.target) || hostOf(a.url),
      // The local verdict (or the run's autonomy) is the default when no standing rule applies.
      default: v.decision === 'allow' || autoApproved ? 'allow' : 'ask',
      create_approval: false,
    });
    if (d.decision === 'allow') return { decision: 'allow', category, reason: d.reason, rule: d.rule_id };
    if (d.decision === 'deny') return { decision: 'deny', category, reason: d.reason };
    return { decision: 'ask', category, reason: d.reason };
  }
}

/**
 * The `ask` handler for agents: questions and approvals go to the owner through the daemon's
 * approval queue. Returns {approved, answer}. Never throws for a refusal; the agent decides
 * what to do with "not approved".
 */
export function daemonAsk(ctx, { kind } = {}) {
  return async (q) => {
    const category = q.kind === 'question' ? 'question' : (q.category || 'other');
    const summary = String(q.text || '').slice(0, 1000);
    const d = await ctx.client.call('authz.check', {
      category, summary, task_id: ctx.id, kind: kind || ctx.task.kind, goal: ctx.task.goal,
      context: q.details ? String(q.details).slice(0, 2000) : undefined, default: 'ask', create_approval: true,
      expires_ms: 24 * 3600000,
    });
    if (d.decision === 'allow') return { approved: true, answer: '' };
    if (d.decision === 'deny') return { approved: false, answer: d.reason };
    const a = await ctx.whileBlocked(`${q.kind === 'question' ? 'Question for you' : 'Waiting for your approval'}: ${summary}`.slice(0, 480), async () => {
      for (;;) {
        ctx.throwIfCancelled();
        const r = await ctx.client.call('approval.wait', { id: d.approval_id, wait_ms: 25000 }, { retry: true });
        if (r.status !== 'pending') return r;
      }
    });
    return { approved: a.status === 'approved', answer: a.answer || '' };
  };
}
