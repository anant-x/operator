// One browser engine (v18.1). A browser task started in the app runs on the Chrome extension's
// engine, the same agents the side panel runs: screenshots, the game players (Krillion, chess),
// verified actions, completion checks, its memory of earlier chats. This worker starts the task
// there, follows it, shows its progress (phase, step, the tab it controls, a provider retry and
// its countdown), and keeps the app's guarantees:
//   * every consequential action is authorized by the daemon's policy (a standing rule, or the
//     owner in the app) and journaled, by the same rules the app's own agents use
//     (packages/routing/consequence.js), whatever the extension's own permission mode is;
//   * only sites the owner allowed for the app are read or used (checked by the extension's
//     bridge on every step; the task waits, saying which site, until the owner allows it);
//   * the models are the app's: the extension plans each step through the "models" endpoint.
// An extension from before 18.1 (no 'agent' capability) keeps the app's own Chrome agent.
import { CHROME } from './chromeAgent.js';

const TERMINAL = new Set(['completed', 'failed', 'stopped']);
const WAITING_CHROME = 'Waiting for Chrome to reconnect to Operator.';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };

/** Does the connected extension run browser tasks for the app (18.1 and later)? */
export async function sharedEngine(client, { timeoutMs = 8000 } = {}) {
  const st = await client.callEndpoint(CHROME, 'status', {}, { effect: 'read', timeoutMs }).catch(() => null);
  return Array.isArray(st?.capabilities) && st.capabilities.includes('agent');
}

/** What the app shows while the task runs: compact, and only what the bridge let through. */
export function progressOf(v) {
  const tab = v?.tab ? { id: v.tab.id, title: String(v.tab.title || '').slice(0, 160), host: hostOf(v.tab.url) || (v.tab.origin ? hostOf(v.tab.origin) : ''), allowed: v.tab.allowed !== false } : null;
  return {
    engine: 'chrome', phase: v?.status === 'queued' ? 'queued' : String(v?.phase || v?.status || ''), detail: String(v?.detail || '').slice(0, 300), step: v?.steps || 0, tab,
    ...(v?.retry ? { retry: { kind: v.retry.kind, provider: v.retry.provider, model: v.retry.model, attempt: v.retry.attempt, of: v.retry.of, next_at: v.retry.next_at, reason: String(v.retry.reason || '').slice(0, 200) } } : {}),
    ...(v?.model ? { model: { provider: v.model.provider, model: v.model.model, via: v.model.via } } : {}),
    ...(v?.pending_site ? { site: v.pending_site.origin } : {}),
  };
}
const progressKey = (p) => JSON.stringify({ ...p, retry: p.retry ? { ...p.retry } : null });

function describe(pa) {
  const a = pa.action || {};
  const what = a.type === 'type' ? `Type "${String(a.text).slice(0, 120)}"${a.target ? ` into ${a.target}` : ''}`
    : a.type === 'click' || a.type === 'select' ? `${a.type === 'click' ? 'Click' : 'Choose'} ${a.target ? `"${a.target}"` : 'an element'}`
      : `${a.type || 'Act'}${a.target ? ` on "${a.target}"` : ''}`;
  return `${what}${String(a.near || '').slice(0, 130)} on ${pa.domain || 'the page'}`.slice(0, 480);
}

/** The extension's failure, as an error the app's recovery understands. */
export function failureOf(v) {
  const f = v?.failure;
  const e = new Error(String(v?.error || f?.what || 'The browser task failed in Chrome.').slice(0, 1000));
  if (f?.kind) {
    // A provider failure the extension already waited out in place: the app's recovery decides
    // (later, with its own backoff, for an overloaded or unreachable provider).
    e.kind = f.kind;
    e.attempts = f.attempts || [];
  }
  e.provider = f?.provider || undefined;
  return e;
}

/**
 * @param {import('../../packages/daemon-client/worker.js').TaskContext} ctx
 * @param {{pollMs?: number}} [o]
 */
export async function runSharedBrowserTask(ctx, { pollMs = 700, reconnectPollMs = 3000 } = {}) {
  const input = ctx.task.input || {};
  const call = (method, params = {}, effect = 'read', timeoutMs = 30000) =>
    ctx.client.callEndpoint(CHROME, method, { task_id: ctx.id, ...params }, { effect, timeoutMs });
  const unreachable = (e) => ['unavailable', 'timeout', 'not_found', 'interrupted', 'disconnected'].includes(e?.code) && e?.message !== 'No task from Operator with that id is running in Chrome.';

  /** Waits (freeing this task's slot) until Chrome answers again; the task kept running there. */
  async function reconnect() {
    await ctx.progress({ engine: 'chrome', phase: 'waiting_chrome', detail: WAITING_CHROME });
    await ctx.whileBlocked(WAITING_CHROME, async () => {
      for (;;) {
        ctx.throwIfCancelled();
        await sleep(reconnectPollMs);
        if (await sharedEngine(ctx.client, { timeoutMs: 5000 })) return;
      }
    });
  }

  const note = typeof input.context === 'string' ? input.context : input.start_url ? `The owner sent this from this page in Chrome: ${String(input.start_url).slice(0, 500)}` : '';
  const goal = [ctx.task.goal, note ? `\n\nContext from Operator: ${note.slice(0, 1000)}` : ''].join('');
  let v;
  for (;;) {
    try {
      v = await call('agent.start', { goal, ...(input.route ? { route: String(input.route) } : {}), ...(Number.isInteger(input.tab) ? { tab: input.tab } : {}),
        ...(input.keep_tabs ? { keep_tabs: true } : {}) }, 'act');
      break;
    } catch (e) { if (!unreachable(e)) throw e; await reconnect(); }
  }

  const decided = new Set();
  let shown = '';
  try {
    for (;;) {
      ctx.throwIfCancelled();
      const p = progressOf(v);
      const key = progressKey(p);
      if (key !== shown) { shown = key; await ctx.progress(p); }

      if (v.status === 'completed' || v.status === 'monitoring') {
        return {
          result: {
            summary: v.final_answer || 'Done.', ...(v.extracted != null ? { data: v.extracted } : {}), engine: 'chrome-extension', steps: v.steps,
            ...(p.tab ? { tab: p.tab } : {}), ...(v.model ? { model: v.model } : {}), ...(v.status === 'monitoring' ? { monitoring: true } : {}),
          },
          // The engine does not finish a task its completion check rejected.
          verified: v.status === 'completed',
        };
      }
      if (v.status === 'failed') throw failureOf(v);
      if (v.status === 'stopped') throw Object.assign(new Error('Stopped in Chrome.'), { retryable: false, kind: 'cancelled' });
      if (v.status === 'unknown') throw Object.assign(new Error('The task is no longer in Chrome (the extension was reset). Start it again.'), { retryable: false });

      if (v.status === 'waiting_approval' && v.pending_approval?.authority === 'operator' && !decided.has(v.pending_approval.id)) {
        const pa = v.pending_approval;
        decided.add(pa.id);
        v = await approve(pa);
        continue;
      }
      if (v.status === 'waiting_user_input' || v.status === 'paused') {
        const reason = v.pending_site ? `Allow ${hostOf(v.pending_site.origin) || v.pending_site.origin} for Operator so the task can continue.`
          : v.status === 'paused' ? 'Paused in Chrome. Resume it in the side panel.'
            : `Waiting for your answer in Chrome: ${String(v.pending_question || '').slice(0, 300)}`;
        const from = v.status;
        v = await ctx.whileBlocked(reason.slice(0, 480), async () => {
          for (;;) {
            ctx.throwIfCancelled();
            await sleep(Math.max(pollMs, 1500));
            const now = await call('agent.get').catch((e) => (unreachable(e) ? null : Promise.reject(e)));
            if (now && (now.status !== from || (now.pending_site?.origin || '') !== (v.pending_site?.origin || ''))) return now;
          }
        });
        continue;
      }
      await sleep(pollMs);
      try { v = await call('agent.get'); }
      catch (e) { if (!unreachable(e)) throw e; await reconnect(); v = await call('agent.get'); }
    }
  } catch (e) {
    // Cancelled here (by the owner, or the lease was lost): the run in Chrome stops too.
    if (ctx.signal.aborted) await call('agent.cancel').catch(() => {});
    throw e;
  }

  /** The daemon's policy decides; the decision and the action are journaled; then Chrome is told. */
  async function approve(pa) {
    const summary = describe(pa);
    try {
      await ctx.authorize({ category: pa.consequence || 'send', summary, domain: pa.domain || '' });
    } catch (e) {
      if (e?.name !== 'NotAuthorized') throw e;
      await call('agent.reject', { approval: pa.id, reason: `Not authorized in Operator: ${String(e.message).slice(0, 200)}` }).catch(() => {});
      throw e;
    }
    // One journal entry per approval request (a new run in Chrome, or a request asked again after
    // the page changed, has a new id), so a repeat never reuses an earlier decision.
    const key = `${ctx.id}:chrome-engine:${pa.id}`;
    const run = () => ctx.act(`chrome.${pa.action?.type || 'act'}`, { describe: summary, url: pa.action?.url || undefined, domain: pa.domain, consequence: pa.consequence },
      async () => {
        const now = await call('agent.approve', { approval: pa.id }, 'act');
        // The page had changed: Chrome did nothing and looks again. The journal must not say it was done.
        if (now?.last_approval?.id === pa.id && now.last_approval.used === false) throw Object.assign(new Error(`Nothing was done: ${now.last_approval.reason}`), { unused: now });
        return now;
      }, { key });
    let done;
    try { done = await run(); }
    catch (e) {
      if (e?.unused) return e.unused;
      if (e?.name !== 'ReconcileRequired') throw e;
      // An earlier attempt began this approval and stopped before Chrome answered. Chrome still
      // asking for this very step means it was not given: record that, then give it.
      const now = await call('agent.get');
      if (now.status !== 'waiting_approval' || now.pending_approval?.id !== pa.id) throw e;
      await ctx.reconcile(e.action.id, 'not_happened', 'Chrome was still waiting for this approval: it had not been given.');
      done = await run();
    }
    return done.duplicate ? call('agent.get') : (done.result || call('agent.get'));
  }
}
