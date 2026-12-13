// Connects the Autopilot agent to the dedicated Operator panel page.
// The panel calls window.operatorAutopilot({kind,...}); events flow back as
// `operator-autopilot` DOM events on the panel's window.
//
// One physical mouse and keyboard cannot serve two agents at once, so goals that
// arrive while a run is going are queued and run one after another instead of
// being rejected. The active run, its transcript and the queue are written to
// ~/.operator/autopilot-state.json as they change: after a crash or restart the
// panel offers to resume (never automatically: taking over the screen again is
// the owner's call). API keys are never written to disk.
import Anthropic from '@anthropic-ai/sdk';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Autopilot, AUTONOMY, DEFAULT_MODEL, KNOWN_MODELS } from './agent.js';

const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const FAST_MODELS = new Set(['claude-opus-5-5', 'claude-fable-5-2']);
const MAX_QUEUE = 10;

/**
 * Models Autopilot accepts: the priced ones, extra ids from OPERATOR_AUTOPILOT_MODELS
 * (comma separated), or any well-formed Claude model id. Unknown ids are billed
 * against the spending cap at the highest known price (see estimateCost).
 */
export function pickModel(requested, env = process.env) {
  const extra = String(env.OPERATOR_AUTOPILOT_MODELS || '').split(',').map((m) => m.trim()).filter(Boolean);
  if (typeof requested !== 'string') return DEFAULT_MODEL;
  if (KNOWN_MODELS.includes(requested) || extra.includes(requested)) return requested;
  return /^claude-[a-z0-9][a-z0-9.-]{2,60}$/.test(requested) ? requested : DEFAULT_MODEL;
}

/** Validated run settings, without the API key (which is kept only in memory). */
export function runSettings(request = {}) {
  const model = pickModel(request.model);
  return {
    autonomy: AUTONOMY.includes(request.autonomy) ? request.autonomy : 'full',
    model,
    effort: EFFORTS.has(request.effort) ? request.effort : 'medium',
    maxMinutes: clamp(request.maxMinutes, 1, 240, 45),
    maxCostUsd: clamp(request.maxCostUsd, 0.5, 200, 10),
    hide: request.hide !== false,
    fast: request.fast === true && FAST_MODELS.has(model),
  };
}

export function stateStore(dir) {
  const file = join(dir, 'autopilot-state.json');
  let writing = Promise.resolve();
  return {
    file,
    async read() {
      try { const v = JSON.parse(await readFile(file, 'utf8')); return v && typeof v === 'object' ? v : {}; }
      catch { return {}; }
    },
    /** Serialized, atomic writes: a crash mid-write leaves the previous state intact. */
    write(state) {
      writing = writing.then(async () => {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const tmp = `${file}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
        await rename(tmp, file);
      }).catch(() => {});
      return writing;
    },
  };
}

/**
 * `panel` is the dedicated browser page (v16), or null for the native workspace (v17), which
 * passes `emit(type, data)` for events and calls the handler from its own trusted channel.
 * `resolveKey()` supplies the Anthropic key from the OS credential store when a request has none.
 */
export function autopilotBridge(panel, url, { makeDriver, makeClient = (apiKey) => new Anthropic(apiKey ? { apiKey } : {}), window: win, home = homedir(), agentOptions = {}, store = stateStore(join(home, '.operator')), emit = null, resolveKey = null } = {}) {
  let agent = null;
  let current = null;            // {id, goal, settings, startedAt}
  let transcript = [];           // the Autopilot conversation: follow-up goals continue it until the owner starts a new one
  let queue = [];                // [{id, goal, settings, apiKey, fresh}]
  let interrupted = null;        // a run that was active when Operator last stopped unexpectedly
  const pending = new Map();
  const loaded = store.read().then((s) => {
    // `active` still set means the process ended mid-run; `interrupted` is one not yet resumed or discarded.
    const left = s.active?.goal ? s.active : s.interrupted?.goal ? s.interrupted : null;
    if (left) interrupted = { ...left, transcript: Array.isArray(left.transcript) ? left.transcript.slice(-30) : [] };
    if (Array.isArray(s.queue)) queue = s.queue.filter((q) => q?.goal).slice(0, MAX_QUEUE).map((q) => ({ ...q, apiKey: '' }));
    if (Array.isArray(s.transcript)) transcript = s.transcript.slice(-30);
  });

  const send = emit
    ? async (type, data = {}) => { try { emit(type, data); } catch { /* the window is gone */ } }
    : (type, data = {}) => panel.evaluate(([t, d]) => window.dispatchEvent(new CustomEvent('operator-autopilot', { detail: { type: t, ...d } })), [type, data]).catch(() => {});
  const show = () => win?.restore().catch(() => {});
  const hide = (enabled) => enabled ? win?.minimize().catch(() => {}) : Promise.resolve();
  const publicQueue = () => queue.map(({ id, goal }) => ({ id, goal: goal.slice(0, 200) }));
  const persist = (activeTranscript) => store.write({
    active: current ? { ...current, transcript: activeTranscript ?? agent?.transcript ?? transcript } : null,
    queue: queue.map(({ id, goal, settings, fresh }) => ({ id, goal, settings, fresh })),
    transcript,
    interrupted: interrupted ? { ...interrupted } : null,
  });

  const cancelPending = () => { for (const p of pending.values()) p.resolve({ approved: false, answer: '' }); pending.clear(); };
  const stop = (reason, { clearQueue = false } = {}) => {
    if (clearQueue) queue = [];
    agent?.stop(reason); cancelPending();
  };
  if (panel) {
    panel.on('close', () => stop('Operator panel closed.', { clearQueue: true }));
    panel.on('framenavigated', (frame) => { if (frame === panel.mainFrame()) stop('Operator panel reloaded.', { clearQueue: true }); });
  }

  async function launch({ id = randomUUID(), goal, settings, apiKey = '', fresh = false, history }) {
    if (fresh) transcript = [];
    const driver = makeDriver();
    if (!apiKey && resolveKey) apiKey = (await resolveKey().catch(() => '')) || '';
    const client = makeClient(apiKey);
    current = { id, goal, settings, startedAt: Date.now() };
    const run = agent = new Autopilot({
      ...agentOptions,
      client, driver, home, ...settings,
      history: history ?? transcript,
      ask: (q) => new Promise((resolve) => {
        pending.set(q.id, { resolve, hideAfter: settings.hide });
        show();
        send('ask', q);
      }),
    });
    for (const type of ['status', 'frame', 'thought', 'say', 'action', 'file']) run.on(type, (d) => send(type, d));
    // The panel hears that the run ended only once the saved state says so: a crash right after
    // "done" must not bring the finished task back as interrupted.
    let ending = null;
    for (const type of ['done', 'stopped']) run.on(type, (d) => { ending = [type, d]; });
    run.on('checkpoint', (c) => persist(c.transcript));
    await persist(run.transcript);
    await hide(settings.hide);
    run.run(goal).finally(async () => {
      transcript = run.transcript;
      if (agent === run) { agent = null; current = null; }
      cancelPending();
      await persist();
      if (ending) send(...ending);
      const next = queue.shift();
      if (next && !run.stopReasonIsOwner) {
        send('queue', { queue: publicQueue(), starting: { id: next.id, goal: next.goal } });
        try { await launch(next); return; }
        catch (e) { send('stopped', { reason: 'Could not start the next queued task: ' + e.message, error: true }); }
      } else if (next) {
        queue.unshift(next);
        await persist();
        send('queue', { queue: publicQueue() });
      }
      await show();
    });
    return { platform: driver.platform };
  }

  const handler = async ({ page, frame } = {}, request = {}) => {
    if (panel && (page !== panel || frame !== panel.mainFrame() || frame.url() !== url)) throw Error('Dedicated Operator panel only.');
    await loaded;
    switch (request.kind) {
      case 'status': {
        const extra = { running: Boolean(agent), queue: publicQueue(), interrupted: interrupted ? { goal: interrupted.goal.slice(0, 300), startedAt: interrupted.startedAt } : null };
        try { const d = makeDriver(); return { available: true, platform: d.platform, ...extra }; }
        catch (e) { return { available: false, reason: e.message, ...extra }; }
      }
      case 'stop': {
        // Stop from the owner halts the run and pauses the queue; queued goals stay listed.
        if (agent) agent.stopReasonIsOwner = true;
        stop('Stopped by you.');
        return { ok: true, queue: publicQueue() };
      }
      case 'message': {
        if (!agent) throw Error('Autopilot is not running. Send it as a new goal.');
        if (!agent.addMessage(request.text)) throw Error('Type a message first.');
        return { ok: true };
      }
      case 'reset': if (!agent) { transcript = []; await persist(); } return { ok: true };
      case 'answer': {
        const p = pending.get(request.id);
        if (!p) throw Error('That question has expired.');
        pending.delete(request.id);
        p.resolve({ approved: request.approved === true, answer: String(request.answer || '').slice(0, 4000) });
        if (p.hideAfter && agent) await hide(true);
        return { ok: true };
      }
      case 'start': {
        const goal = String(request.goal || '').trim();
        if (!goal || goal.length > 8000) throw Error('Describe the task (up to 8000 characters).');
        const job = { id: randomUUID(), goal, settings: runSettings(request), fresh: request.fresh === true,
          apiKey: typeof request.apiKey === 'string' && request.apiKey.startsWith('sk-ant-') ? request.apiKey.trim() : '' };
        if (agent) {
          if (queue.length >= MAX_QUEUE) throw Error(`The queue is full (${MAX_QUEUE} tasks). Wait for one to finish.`);
          queue.push(job);
          await persist();
          send('queue', { queue: publicQueue() });
          return { ok: true, queued: true, id: job.id, position: queue.length };
        }
        interrupted = null;
        const { platform } = await launch(job);
        return { ok: true, id: job.id, platform, continued: transcript.length > 0 };
      }
      case 'cancel': {
        const before = queue.length;
        queue = queue.filter((q) => q.id !== request.id);
        if (queue.length === before) throw Error('That task is no longer queued.');
        await persist();
        send('queue', { queue: publicQueue() });
        return { ok: true, queue: publicQueue() };
      }
      case 'resume': {
        if (agent) throw Error('Autopilot is running. Stop it first.');
        if (interrupted) {
          const run = interrupted;
          interrupted = null;
          const goal = `Continue this task, which was interrupted when Operator stopped unexpectedly: ${run.goal}\n` +
            'Check the screen and recall first: some steps may already be done. Never repeat an action that may already have happened (sending a message, submitting, paying, deleting) without seeing on screen that it did not happen.';
          const { platform } = await launch({ goal, settings: runSettings({ ...run.settings, ...request.settings }), apiKey: typeof request.apiKey === 'string' && request.apiKey.startsWith('sk-ant-') ? request.apiKey.trim() : '', history: run.transcript });
          return { ok: true, resumed: true, platform };
        }
        const next = queue.shift();
        if (!next) throw Error('Nothing to resume.');
        const { platform } = await launch({ ...next, apiKey: typeof request.apiKey === 'string' && request.apiKey.startsWith('sk-ant-') ? request.apiKey.trim() : next.apiKey });
        return { ok: true, resumed: true, platform };
      }
      case 'discard': {
        if (agent) throw Error('Autopilot is running. Stop it first.');
        interrupted = null;
        if (request.queue === true) queue = [];
        await persist();
        return { ok: true, queue: publicQueue() };
      }
      default: throw Error('Unknown Autopilot request.');
    }
  };
  /** True while an Autopilot run is open: an update waits for it. */
  handler.busy = () => Boolean(agent);
  /**
   * Stops the open run for an update without losing it: it is kept as interrupted (the panel
   * offers to resume it after the restart) and the queue stays paused.
   */
  handler.suspend = async (reason = 'Operator is restarting.') => {
    await loaded;
    const run = agent;
    if (!run) return;
    interrupted = { ...current, transcript: (run.transcript || transcript).slice(-30) };
    run.stopReasonIsOwner = true;
    stop(reason);
    const end = Date.now() + 15000;
    while (agent === run && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    await persist();
  };
  return handler;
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
