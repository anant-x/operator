// Connects the Autopilot agent to the dedicated Operator panel page.
// The panel calls window.operatorAutopilot({kind,...}); events flow back as
// `operator-autopilot` DOM events on the panel's window.
import Anthropic from '@anthropic-ai/sdk';
import { Autopilot, AUTONOMY, DEFAULT_MODEL } from './agent.js';

const MODELS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2']);
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

export function autopilotBridge(panel, url, { makeDriver, makeClient = (apiKey) => new Anthropic(apiKey ? { apiKey } : {}), window: win } = {}) {
  let agent = null;
  let transcript = []; // the Autopilot conversation: follow-up goals continue it until the owner starts a new one
  const pending = new Map();
  const send = (type, data = {}) => panel.evaluate(([t, d]) => window.dispatchEvent(new CustomEvent('operator-autopilot', { detail: { type: t, ...d } })), [type, data]).catch(() => {});
  const show = () => win?.restore().catch(() => {});
  const hide = (enabled) => enabled ? win?.minimize().catch(() => {}) : Promise.resolve();

  const cancelPending = () => { for (const p of pending.values()) p.resolve({ approved: false, answer: '' }); pending.clear(); };
  const stop = (reason) => { agent?.stop(reason); cancelPending(); };
  panel.on('close', () => stop('Operator panel closed.'));
  panel.on('framenavigated', (frame) => { if (frame === panel.mainFrame()) stop('Operator panel reloaded.'); });

  return async ({ page, frame }, request = {}) => {
    if (page !== panel || frame !== panel.mainFrame() || frame.url() !== url) throw Error('Dedicated Operator panel only.');
    switch (request.kind) {
      case 'status': {
        try { const d = makeDriver(); return { available: true, platform: d.platform, running: Boolean(agent) }; }
        catch (e) { return { available: false, reason: e.message, running: false }; }
      }
      case 'stop': stop('Stopped by you.'); return { ok: true };
      case 'message': {
        if (!agent) throw Error('Autopilot is not running. Send it as a new goal.');
        if (!agent.addMessage(request.text)) throw Error('Type a message first.');
        return { ok: true };
      }
      case 'reset': if (!agent) transcript = []; return { ok: true };
      case 'answer': {
        const p = pending.get(request.id);
        if (!p) throw Error('That question has expired.');
        pending.delete(request.id);
        p.resolve({ approved: request.approved === true, answer: String(request.answer || '').slice(0, 4000) });
        if (p.hideAfter && agent) await hide(true);
        return { ok: true };
      }
      case 'start': {
        if (agent) throw Error('Autopilot is already running. Stop it first.');
        const goal = String(request.goal || '').trim();
        if (!goal || goal.length > 8000) throw Error('Describe the task (up to 8000 characters).');
        const autonomy = AUTONOMY.includes(request.autonomy) ? request.autonomy : 'full';
        if (request.fresh) transcript = [];
        const model = MODELS.has(request.model) ? request.model : DEFAULT_MODEL;
        const effort = EFFORTS.has(request.effort) ? request.effort : 'medium';
        const maxMinutes = clamp(request.maxMinutes, 1, 240, 45);
        const maxCostUsd = clamp(request.maxCostUsd, 0.5, 200, 10);
        const hideWindow = request.hide !== false;
        const driver = makeDriver();
        const client = makeClient(typeof request.apiKey === 'string' && request.apiKey.startsWith('sk-ant-') ? request.apiKey.trim() : '');
        const current = agent = new Autopilot({
          client, driver, model, effort, autonomy, maxMinutes, maxCostUsd, fast: request.fast === true && model === 'claude-opus-5-5',
          history: transcript,
          ask: (q) => new Promise((resolve) => {
            pending.set(q.id, { resolve, hideAfter: hideWindow });
            show();
            send('ask', q);
          }),
        });
        for (const type of ['status', 'frame', 'thought', 'say', 'action', 'file', 'done', 'stopped']) current.on(type, (d) => send(type, d));
        await hide(hideWindow);
        current.run(goal).finally(async () => {
          transcript = current.transcript;
          if (agent === current) agent = null;
          cancelPending();
          await show();
        });
        return { ok: true, platform: driver.platform, continued: transcript.length > 0 };
      }
      default: throw Error('Unknown Autopilot request.');
    }
  };
}

function clamp(v, lo, hi, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(Math.max(n, lo), hi) : fallback;
}

/** Minimise/restore the dedicated browser window through CDP so Autopilot sees the user's desktop. */
export async function windowControl(panel) {
  const session = await panel.context().newCDPSession(panel);
  const { windowId } = await session.send('Browser.getWindowForTarget');
  const set = (windowState) => session.send('Browser.setWindowBounds', { windowId, bounds: { windowState } });
  return {
    minimize: () => set('minimized'),
    restore: async () => { await set('normal'); await panel.bringToFront(); },
  };
}
